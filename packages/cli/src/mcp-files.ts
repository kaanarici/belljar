// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { downloadSaveName, placeWithoutReplacing, saveAtomically, WIRE_LIMITS } from "@belljar/contracts";
import type { BrowserSession } from "@belljar/sdk";
import { bool, readOnly, sessionSchema } from "./mcp-actions.ts";
import type { SessionRegistry } from "./mcp-registry.ts";
import { str, type ToolDef, ToolError, textResult } from "./mcp-tools.ts";

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const outPathSchema = str(
  "New file inside the server's output dir (absolute or relative to it; never overwritten); default: the file's own name in a fresh subdir",
);

export type OutputRoot = { configuredRoot: string; canonicalRoot: string };

/** The one directory MCP may write into: `--output-dir`, else a private temp dir made on first use. */
export function outputRoot(configured: string | undefined): () => OutputRoot {
  let root: OutputRoot | undefined;
  return () => {
    if (root) return root;
    const dir = configured ?? mkdtempSync(join(tmpdir(), "belljar-mcp-out-"));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    root = { configuredRoot: resolve(dir), canonicalRoot: realpathSync(dir) };
    return root;
  };
}

const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
const escapes = () => new ToolError("outPath must stay inside the MCP output dir", "out_path_outside_root");

/** Resolves `raw` strictly inside `root`: no `..` segments, no symlinked parent, no existing file. */
export function outputPath(
  { configuredRoot, canonicalRoot: root }: OutputRoot,
  raw: string | undefined,
  fallbackName: string,
): string {
  if (raw === undefined) return join(mkdtempSync(join(root, "out-")), fallbackName);
  if (raw.split(/[\\/]/).includes("..")) throw escapes();
  const absolute = resolve(root, raw);
  const path =
    isAbsolute(raw) && inside(configuredRoot, absolute)
      ? resolve(root, relative(configuredRoot, absolute))
      : absolute;
  if (path === root || !inside(root, path)) throw escapes();
  let ancestor = root;
  for (const part of relative(root, dirname(path)).split(sep)) {
    const next = join(ancestor, part);
    const stat = lstatSync(next, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw escapes();
    ancestor = next;
  }
  if (!inside(root, realpathSync(ancestor))) throw escapes();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!inside(root, realpathSync(dirname(path)))) throw escapes();
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink()) throw escapes();
    throw new ToolError("outPath already exists", "out_path_exists");
  }
  return path;
}

export const rethrowExists = (error: unknown): never => {
  if ((error as NodeJS.ErrnoException).code === "EEXIST")
    throw new ToolError("outPath already exists", "out_path_exists");
  throw error;
};

/** Streams into a private staging dir under the root, then links into place, failing instead of replacing. */
async function saveDownload(session: BrowserSession, root: string, filename: string, path: string) {
  const stage = mkdtempSync(join(root, ".stage-"));
  try {
    const file = await session.downloadFile(filename, join(stage, "file"));
    try {
      placeWithoutReplacing(join(stage, "file"), path);
    } catch (error) {
      rethrowExists(error);
    }
    return { ...file, path };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Downloads, uploads and PDF tools. Files land only as new files inside the operator's output dir, so page
 * content cannot be written over host files, and uploads take caller-supplied bytes, never a host path, so a
 * page cannot pull host files either.
 */
export function fileTools(reg: SessionRegistry, root: () => OutputRoot): ToolDef[] {
  return [
    {
      name: "browser_downloads",
      description:
        "List files the session downloaded with filename, bytes, sha256 and the page's suggested filename. Two same-name downloads are two entries.",
      inputSchema: sessionSchema(),
      annotations: readOnly("List downloads"),
      run: reg.withSession(async (session) => textResult({ downloads: await session.listDownloads() })),
    },
    {
      name: "browser_download",
      description:
        "Save one download (by filename or a unique suggested filename) to a new file and return its path, bytes and sha256.",
      inputSchema: sessionSchema(
        { filename: str("Filename from browser_downloads"), outPath: outPathSchema },
        "filename",
      ),
      annotations: {
        title: "Save download",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      run: reg.withSession(async (session, args) => {
        const filename = args.need("filename");
        const outPath = args.str("outPath");
        const saveAs = outPath ?? downloadSaveName(await session.listDownloads(), filename);
        const path = outputPath(root(), outPath, saveAs);
        const file = await saveDownload(session, root().canonicalRoot, filename, path);
        return textResult({
          filename: file.filename,
          path: file.path,
          bytes: file.bytes,
          sha256: file.sha256,
        });
      }),
    },
    {
      name: "browser_upload",
      description: `Stage base64 bytes (up to ${WIRE_LIMITS.MAX_JSON_UPLOAD_BYTES} bytes) as a file for an upload step; pass the returned path as files[] of an {op:"upload"} step.`,
      inputSchema: sessionSchema(
        { filename: str("File name the page will see"), contentBase64: str("File content, base64") },
        "filename",
        "contentBase64",
      ),
      annotations: {
        title: "Stage upload",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      run: reg.withSession(async (session, args) => {
        const content = args.need("contentBase64");
        if (content.length % 4 !== 0 || !BASE64_RE.test(content))
          throw new ToolError("contentBase64 is not base64");
        if ((content.length / 4) * 3 > WIRE_LIMITS.MAX_JSON_UPLOAD_BYTES + 2) {
          throw new ToolError("contentBase64 exceeds the upload limit", "payload_too_large");
        }
        return textResult(await session.uploadFile(args.need("filename"), Buffer.from(content, "base64")));
      }),
    },
    {
      name: "browser_pdf",
      description:
        "Print the current page to PDF (Page.printToPDF), save it to a new file and return path, pageCount, bytes and sha256.",
      inputSchema: sessionSchema({
        outPath: outPathSchema,
        landscape: bool("Landscape orientation"),
        printBackground: bool("Print CSS backgrounds"),
        pageRanges: str('Pages to print, e.g. "1-3, 5"'),
      }),
      annotations: { title: "Print PDF", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: reg.withSession(async (session, args) => {
        const path = outputPath(root(), args.str("outPath"), "page.pdf");
        const pdf = await session.pdf({
          ...(args.bool("landscape") !== undefined ? { landscape: args.bool("landscape") } : {}),
          ...(args.bool("printBackground") !== undefined
            ? { printBackground: args.bool("printBackground") }
            : {}),
          ...(args.str("pageRanges") !== undefined ? { pageRanges: args.str("pageRanges") } : {}),
        });
        await saveAtomically(path, pdf.data, WIRE_LIMITS.MAX_PDF_BYTES, { exclusive: true }).catch(
          rethrowExists,
        );
        return textResult({
          path,
          pageCount: pdf.pageCount,
          bytes: pdf.bytes,
          sha256: pdf.sha256,
          mimeType: pdf.mimeType,
        });
      }),
    },
  ];
}
