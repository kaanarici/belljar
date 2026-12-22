// SPDX-License-Identifier: Apache-2.0
// MCP tools that read or write files: in one folder of the operator's, and never over a file that is there already.
// So no page can have a file of this machine changed, or sent to it.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { downloadName, MAX_TRACE_BYTES, moveToFree, saveAtomically, WIRE_LIMITS } from "@belljar/contracts";
import { compileTrace, parseAndVerifyTrace, runCompiledWorkflow } from "@belljar/sdk";
import { CliError } from "./command.ts";
import type { McpSessions } from "./mcp-sessions.ts";
import {
  adding,
  answer,
  bool,
  changing,
  invalid,
  looking,
  loose,
  oneOf,
  type Tool,
  text,
} from "./mcp-tool.ts";

const MAX_KEY_BYTES = 64 * 1024;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const isInside = (root: string, path: string) => path.startsWith(root + sep);

export class OutputDir {
  #paths?: { readonly given: string; readonly real: string };

  constructor(private readonly configured?: string) {}

  /** As it was named, and as it really is. Without a name it is a private one, made when it is first needed. */
  get #root() {
    const dir = this.configured ?? this.#paths?.given ?? mkdtempSync(join(tmpdir(), "belljar-mcp-out-"));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#paths ??= { given: resolve(dir), real: realpathSync(dir) };
    return this.#paths;
  }

  /** A path in it. No part of it may be a link, or lead out again. */
  #within(raw: string, field: string): string {
    const { given, real } = this.#root;
    const path = resolve(real, isAbsolute(raw) && isInside(given, resolve(raw)) ? relative(given, raw) : raw);
    const parts = relative(real, path).split(sep);
    const isLinked = parts.some((_, i) =>
      lstatSync(join(real, ...parts.slice(0, i + 1)), { throwIfNoEntry: false })?.isSymbolicLink(),
    );
    if (isLinked || raw.split(/[\\/]/).includes("..") || !isInside(real, path))
      throw new CliError("out_path_outside_root", `${field} must stay inside the MCP output dir`);
    return path;
  }

  read(raw: string, field: string, maxBytes: number): string {
    const path = this.#within(raw, field);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new CliError("file_not_found", `${field} does not exist`);
    if (stat.size > maxBytes) throw new CliError("payload_too_large", `${field} exceeds size limit`);
    return readFileSync(path, "utf8");
  }

  /** Has `write` make a new file, at `raw` or in a folder of its own, and returns its path. */
  async save(
    raw: string | undefined,
    name: string,
    write: (path: string) => Promise<unknown>,
  ): Promise<string> {
    const { real } = this.#root;
    const path =
      raw === undefined
        ? join(mkdtempSync(join(real, "out-")), basename(name))
        : this.#within(raw, "outPath");
    const exists = () => new CliError("out_path_exists", "outPath already exists");
    if (lstatSync(path, { throwIfNoEntry: false })) throw exists();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Finished elsewhere first, so that nobody finds half a file.
    const stage = mkdtempSync(join(real, ".stage-"));
    try {
      await write(join(stage, "file"));
      moveToFree(join(stage, "file"), path);
      return path;
    } catch (error) {
      throw (error as NodeJS.ErrnoException).code === "EEXIST" ? exists() : error;
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  /** The bytes are asked for once there is a place for them. */
  async saveBytes(raw: string | undefined, name: string, bytesOf: () => Promise<string | Uint8Array>) {
    let written = { bytes: 0, sha256: "" };
    const path = await this.save(raw, name, async (draft) => {
      const bytes = Buffer.from(await bytesOf());
      written = await saveAtomically(draft, bytes, bytes.length);
    });
    return { path, ...written };
  }
}

const OUT = text(
  "New file inside the server's output dir (absolute or relative to it; never overwritten); default: the file's own name in a fresh subdir",
);

export const fileTools = (sessions: McpSessions, dir: OutputDir): Tool[] => [
  sessions.tool({
    name: "browser_downloads",
    description:
      "List files the session downloaded with filename, bytes, sha256 and the page's suggested filename. Two same-name downloads are two entries.",
    hints: looking("List downloads"),
    run: async ({ session }) => answer({ downloads: await session.listDownloads() }),
  }),
  sessions.tool({
    name: "browser_download",
    description:
      "Save one download (by filename or a unique suggested filename) to a new file and return its path, bytes and sha256.",
    fields: { filename: text("Filename from browser_downloads"), outPath: OUT },
    needs: ["filename"],
    hints: adding("Save download"),
    async run({ session }, { filename: wanted, outPath }) {
      let about = {};
      const name = outPath ?? downloadName(await session.listDownloads(), wanted);
      const path = await dir.save(outPath, name, async (draft) => {
        const { filename, bytes, sha256 } = await session.downloadFile(wanted, draft);
        about = { filename, bytes, sha256 };
      });
      return answer({ ...about, path });
    },
  }),
  sessions.tool({
    name: "browser_upload",
    description: `Stage base64 bytes (up to ${WIRE_LIMITS.MAX_JSON_UPLOAD_BYTES} bytes) as a file for an upload step; pass the returned path as files[] of an {op:"upload"} step.`,
    fields: { filename: text("File name the page will see"), contentBase64: text("File content, base64") },
    needs: ["filename", "contentBase64"],
    hints: adding("Stage upload"),
    async run({ session }, { filename, contentBase64 }) {
      if (contentBase64.length > (WIRE_LIMITS.MAX_JSON_UPLOAD_BYTES * 4) / 3 + 4)
        throw new CliError("payload_too_large", "contentBase64 exceeds the upload limit");
      if (!BASE64.test(contentBase64)) throw invalid("contentBase64 is not base64");
      return answer(await session.uploadFile(filename, Buffer.from(contentBase64, "base64")));
    },
  }),
  sessions.tool({
    name: "browser_pdf",
    description:
      "Print the current page to PDF (Page.printToPDF), save it to a new file and return path, pageCount, bytes and sha256.",
    fields: {
      outPath: OUT,
      landscape: bool("Landscape orientation"),
      printBackground: bool("Print CSS backgrounds"),
      pageRanges: text('Pages to print, e.g. "1-3, 5"'),
    },
    hints: adding("Print PDF"),
    async run({ session }, { outPath, ...how }) {
      const { data, pageCount, mimeType } = await session.pdf(how);
      const file = await dir.saveBytes(outPath, "page.pdf", async () => data);
      return answer({ ...file, pageCount, mimeType });
    },
  }),
  sessions.tool({
    name: "browser_trace",
    description:
      "Start, stop, list, or download signed .belljartrace recordings on a session. Files stay inside the output dir with 0600 permissions.",
    fields: {
      action: oneOf(
        ["start", "stop", "list", "download"],
        'Trace operation: "start", "stop", "list", or "download"',
      ),
      traceId: text("Trace id (optional for start, required for download)"),
      recordCredentialedGets: bool("start: include credentialed JSON GET metadata (default: false)"),
      out: text("stop/download: new file path inside the MCP output dir (never overwritten)"),
    },
    needs: ["action"],
    hints: adding("Record or download trace"),
    async run(on, { action, traceId, recordCredentialedGets, out }) {
      const { session } = on;
      if (action === "list") return answer({ ok: true, ...(await session.listTraces()) });
      if (action === "start") {
        if (on.trace)
          throw new CliError("trace_already_active", "Trace recording already active on this session");
        const trace = session.startTraceRecording({ traceId, recordCredentialedGets });
        await trace.ready;
        on.trace = trace;
        return answer({ ok: true, active: true, traceId: trace.traceId, startedAtMs: trace.startedAtMs });
      }
      if (action === "download") {
        if (!traceId) throw invalid('action "download" requires traceId');
        const { ndjson, publicKeyPem, keyPinned } = await session.downloadTrace(traceId);
        const file = await dir.saveBytes(out, `${traceId}.belljartrace`, async () => ndjson);
        return answer({ ok: true, traceId, publicKeyPem, keyPinned, ...file });
      }
      const { trace } = on;
      if (!trace) throw new CliError("no_active_trace", "No active trace recording on this session");
      let signed = {};
      const file = await dir.saveBytes(out, `${trace.traceId}.belljartrace`, async () => {
        on.trace = undefined;
        const { ndjson, ...about } = await trace.stop();
        signed = about;
        return ndjson;
      });
      return answer({ ok: true, ...signed, ...file });
    },
  }),
  sessions.tool({
    name: "browser_trace_replay",
    description:
      "Verify, compile, and deterministically replay a signed .belljartrace by traceId or confined tracePath. Fails closed without a pinned key unless allowUnpinned is true; never authorizes secrets.",
    fields: {
      traceId: text("Trace id recorded on or archived for this session"),
      tracePath: text("Path to a .belljartrace file inside the MCP output dir"),
      publicKeyPath: text("Path to a pinned Ed25519 public key PEM inside the MCP output dir"),
      allowUnpinned: bool("Allow tracePath verified only against its embedded key (default: false)"),
      params: loose<Record<string, string>>("Optional string parameter map for compiled workflow steps"),
    },
    hints: changing("Replay signed trace"),
    async run({ session, policy }, { traceId, tracePath, publicKeyPath, allowUnpinned, params = {} }) {
      if (Boolean(traceId) === Boolean(tracePath))
        throw invalid("Provide exactly one of traceId or tracePath");
      const bad = Object.entries(params).find(([, value]) => typeof value !== "string");
      if (bad) throw invalid(`params.${bad[0]} must be a string`);
      const key = publicKeyPath && dir.read(publicKeyPath, "publicKeyPath", MAX_KEY_BYTES);
      const ndjson = tracePath
        ? dir.read(tracePath, "tracePath", MAX_TRACE_BYTES)
        : (await session.downloadTrace(traceId ?? "")).ndjson;
      const workflow = compileTrace(parseAndVerifyTrace(ndjson, key), { allowUnpinnedKey: allowUnpinned });
      const run = { session, egressPolicy: policy, forbidSecrets: true, params };
      return answer(await runCompiledWorkflow(workflow, run));
    },
  }),
];
