// SPDX-License-Identifier: Apache-2.0
// Static MCP tools for `.belljartrace` recording, download, and fail-closed deterministic replay.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { saveAtomically, sha256Hex } from "@belljar/contracts";
import { isValidTraceId, MAX_TRACE_BYTES } from "@belljar/contracts/traces";
import {
  type BrowserSession,
  compileTrace,
  parseAndVerifyTrace,
  runCompiledWorkflow,
  type SessionTraceHandle,
} from "@belljar/sdk";
import { bool, enumStr, sessionSchema } from "./mcp-actions.ts";
import { type OutputRoot, outputPath, rethrowExists } from "./mcp-files.ts";
import type * as McpRegistry from "./mcp-registry.ts";
import { opt, str, type ToolArgs, type ToolDef, ToolError, textResult } from "./mcp-tools.ts";
import { replayTraceHermetic } from "./trace-command.ts";

const TRACE_ACTIONS = ["start", "stop", "list", "download"] as const;
const REPLAY_MODES = ["compiled", "hermetic"] as const;
const MAX_PUBLIC_KEY_BYTES = 64 * 1024;
const activeTraces = new WeakMap<BrowserSession, SessionTraceHandle>();

const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
const escapes = (field: string) =>
  new ToolError(`${field} must stay inside the MCP output dir`, "out_path_outside_root");

function assertConfinedTarget(outRoot: OutputRoot, raw: string, field: string): string {
  if (raw.split(/[\\/]/).includes("..")) throw escapes(field);
  const root = outRoot.canonicalRoot;
  const absolute = resolve(root, raw);
  const path =
    isAbsolute(raw) && inside(outRoot.configuredRoot, absolute)
      ? resolve(root, relative(outRoot.configuredRoot, absolute))
      : absolute;
  if (path === root || !inside(root, path)) throw escapes(field);
  let ancestor = root;
  for (const part of relative(root, path).split(sep)) {
    const next = join(ancestor, part);
    const stat = lstatSync(next, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw escapes(field);
    ancestor = next;
  }
  if (!inside(root, realpathSync(ancestor))) throw escapes(field);
  return path;
}

function readConfinedFile(outRoot: OutputRoot, raw: string, maxBytes: number, field: string): string {
  const path = assertConfinedTarget(outRoot, raw, field);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw new ToolError(`${field} does not exist`, "file_not_found");
  if (stat.isSymbolicLink() || !stat.isFile()) throw escapes(field);
  if (!inside(outRoot.canonicalRoot, realpathSync(path))) throw escapes(field);
  if (stat.size > maxBytes) throw new ToolError(`${field} exceeds size limit`, "payload_too_large");
  const text = readFileSync(path, "utf8");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new ToolError(`${field} exceeds size limit`, "payload_too_large");
  }
  return text;
}

function assertTraceId(id: string): string {
  if (!isValidTraceId(id)) throw new ToolError(`Invalid traceId: ${JSON.stringify(id)}`, "invalid_trace_id");
  return id;
}

function parseParams(args: ToolArgs): Record<string, string> | undefined {
  const raw = args.get("params");
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ToolError("params must be an object mapping parameter names to strings");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") throw new ToolError(`params.${k} must be a string`);
    out[k] = v;
  }
  return out;
}

async function runTraceAction(session: BrowserSession, args: ToolArgs, outRoot: OutputRoot) {
  const action = args.need("action");
  if (action === "start") {
    if (activeTraces.has(session)) {
      throw new ToolError("Trace recording already active on this session", "trace_already_active");
    }
    const traceId = args.str("traceId");
    if (traceId !== undefined) assertTraceId(traceId);
    const handle = session.startTraceRecording({
      ...opt("traceId", traceId),
      ...opt("recordCredentialedGets", args.bool("recordCredentialedGets")),
    });
    if (handle.ready) await handle.ready;
    activeTraces.set(session, handle);
    return textResult({ ok: true, active: true, traceId: handle.traceId, startedAtMs: handle.startedAtMs });
  }
  if (action === "stop") {
    const handle = activeTraces.get(session);
    if (!handle) throw new ToolError("No active trace recording on this session", "no_active_trace");
    const outArg = args.str("out");
    const prevalidatedPath =
      outArg !== undefined ? outputPath(outRoot, outArg, "trace.belljartrace") : undefined;
    let signed: Awaited<ReturnType<SessionTraceHandle["stop"]>>;
    try {
      signed = await handle.stop();
    } finally {
      activeTraces.delete(session);
    }
    const path = prevalidatedPath ?? outputPath(outRoot, undefined, `${signed.traceId}.belljartrace`);
    const bytes = Buffer.from(signed.ndjson, "utf8");
    await saveAtomically(path, bytes, MAX_TRACE_BYTES, { exclusive: true }).catch(rethrowExists);
    return textResult({
      ok: true,
      traceId: signed.traceId,
      sha256: sha256Hex(bytes),
      bodySha256: signed.sha256,
      entryCount: signed.entryCount,
      bytes: bytes.byteLength,
      publicKeyPem: signed.publicKeyPem,
      ...opt("droppedExchanges", signed.droppedExchanges),
      ...opt("droppedEntries", signed.droppedEntries),
      path,
    });
  }
  if (action === "list") return textResult({ ok: true, ...(await session.listTraces()) });
  if (action === "download") {
    const traceId = assertTraceId(args.need("traceId"));
    const path = outputPath(outRoot, args.str("out"), `${traceId}.belljartrace`);
    const dl = await session.downloadTrace(traceId);
    const bytes = Buffer.from(dl.ndjson, "utf8");
    await saveAtomically(path, bytes, MAX_TRACE_BYTES, { exclusive: true }).catch(rethrowExists);
    return textResult({
      ok: true,
      traceId: dl.traceId,
      sha256: dl.sha256,
      bodySha256: dl.bodySha256,
      bytes: dl.bytes,
      publicKeyPem: dl.publicKeyPem,
      keyPinned: dl.keyPinned,
      path,
    });
  }
  throw new ToolError(`action must be one of ${TRACE_ACTIONS.join(", ")}`);
}

async function resolveVerifiedTrace(session: BrowserSession, args: ToolArgs, outRoot: OutputRoot) {
  const traceId = args.str("traceId");
  const tracePath = args.str("tracePath");
  if ((traceId !== undefined) === (tracePath !== undefined)) {
    throw new ToolError("Provide exactly one of traceId or tracePath");
  }
  const publicKeyPath = args.str("publicKeyPath");
  const allowUnpinned = args.bool("allowUnpinned") === true;
  const pubKeyPem =
    publicKeyPath !== undefined
      ? readConfinedFile(outRoot, publicKeyPath, MAX_PUBLIC_KEY_BYTES, "publicKeyPath")
      : undefined;
  if (pubKeyPem === undefined && !allowUnpinned) {
    throw new ToolError(
      "Replaying a trace requires publicKeyPath or explicit allowUnpinned: true",
      "unpinned_trace_key",
    );
  }
  if (pubKeyPem !== undefined && allowUnpinned) {
    throw new ToolError("Pass either publicKeyPath or allowUnpinned: true", "unpinned_trace_key");
  }
  if (traceId !== undefined) {
    const dl = await session.downloadTrace(
      assertTraceId(traceId),
      undefined,
      pubKeyPem !== undefined ? { publicKeyPem: pubKeyPem } : undefined,
    );
    return { verified: parseAndVerifyTrace(dl.ndjson, pubKeyPem), allowUnpinned };
  }
  const ndjson = readConfinedFile(outRoot, tracePath as string, MAX_TRACE_BYTES, "tracePath");
  return { verified: parseAndVerifyTrace(ndjson, pubKeyPem), allowUnpinned };
}

/** Static trace tools (`browser_trace`, `browser_trace_replay`) confined to `root()`. */
export function traceTools(reg: McpRegistry.SessionRegistry, root: () => OutputRoot): ToolDef[] {
  return [
    {
      name: "browser_trace",
      description:
        "Start, stop, list, or download signed .belljartrace recordings on a session. Files stay inside the output dir with 0600 permissions.",
      inputSchema: sessionSchema(
        {
          action: enumStr(TRACE_ACTIONS, 'Trace operation: "start", "stop", "list", or "download"'),
          traceId: str("Trace id (optional for start, required for download)"),
          recordCredentialedGets: bool("start: include credentialed JSON GET metadata (default: false)"),
          out: str("stop/download: new file path inside the MCP output dir (never overwritten)"),
        },
        "action",
      ),
      annotations: {
        title: "Record or download trace",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      run: reg.withSession((session, args) => runTraceAction(session, args, root())),
    },
    {
      name: "browser_trace_replay",
      description:
        "Verify, compile, and deterministically replay a signed .belljartrace by traceId or confined tracePath. Fails closed without a pinned key unless allowUnpinned is true; never authorizes secrets.",
      inputSchema: sessionSchema({
        traceId: str("Trace id recorded on or archived for this session"),
        tracePath: str("Path to a .belljartrace file inside the MCP output dir"),
        publicKeyPath: str("Path to a pinned Ed25519 public key PEM inside the MCP output dir"),
        allowUnpinned: bool("Allow tracePath verified only against its embedded key (default: false)"),
        mode: enumStr(REPLAY_MODES, 'Replay mode: "compiled" (default) or "hermetic" (no browser/network)'),
        params: { type: "object", description: "Optional string parameter map for compiled workflow steps" },
      }),
      annotations: {
        title: "Replay signed trace",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      run: reg.withSession(async (session, args, entry) => {
        const mode = args.str("mode") ?? "compiled";
        const params = parseParams(args);
        if (mode === "hermetic" && params && Object.keys(params).length > 0) {
          throw new ToolError("params are not supported in hermetic replay mode", "invalid_argument");
        }
        const { verified, allowUnpinned } = await resolveVerifiedTrace(session, args, root());
        const compiled = compileTrace(verified, { allowUnpinnedKey: !verified.keyPinned && allowUnpinned });
        if (mode === "hermetic") {
          return textResult({ ...replayTraceHermetic(verified, compiled.steps), mode: "hermetic" });
        }
        for (const step of compiled.steps) {
          if (step.kind === "browser_action" && "secret" in step.step && step.step.secret !== undefined) {
            throw new ToolError(
              `Trace step seq ${step.seq} (${step.step.op}) references secret ${JSON.stringify(step.step.secret)}; browser_trace_replay never authorizes secrets`,
              "secret_replay_forbidden",
            );
          }
        }
        const result = await runCompiledWorkflow(compiled, {
          session,
          egressPolicy: entry.policy,
          forbidSecrets: true,
          ...(params ? { params } : {}),
        });
        return textResult({ ...result, mode: "compiled" });
      }),
    },
  ];
}
