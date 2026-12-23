// SPDX-License-Identifier: Apache-2.0
// `belljar trace compile|replay`, and the recordings that `belljar view` shows.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isValidTraceId, MAX_TRACE_BYTES } from "@belljar/contracts";
import { compileTrace, createBrowser, parseAndVerifyTrace } from "@belljar/sdk";
import { RemoteFiles, RemoteServer, runCompiledWorkflow } from "@belljar/sdk/internal";
import { parseAllow, policyFor } from "./allow.ts";
import { badRequest, type Command, type Flags, flag, option, repeated } from "./command.ts";
import { namedServer } from "./local-daemon.ts";

const MAX_KEY_BYTES = 64 * 1024;

function readBounded(path: string, maxBytes: number, what: string): string {
  const stat = statSync(path);
  if (stat.isFile() && stat.size <= maxBytes) return readFileSync(path, "utf8");
  throw new Error(`Invalid or oversized ${what} (max ${maxBytes} bytes): ${path}`);
}

/** A trace that was signed by who the caller says, or by whoever, if the caller says that will do. */
function compiled(path: string, flags: Flags) {
  const keyFile = flags.text("public-key");
  const key = keyFile && readBounded(keyFile, MAX_KEY_BYTES, "public key file");
  const verified = parseAndVerifyTrace(readBounded(path, MAX_TRACE_BYTES, "trace file"), key);
  return { verified, workflow: compileTrace(verified, { allowUnpinnedKey: flags.on("allow-unpinned") }) };
}

function paramsFrom(flags: Flags): Record<string, string> {
  return Object.fromEntries(
    flags.list("param").map((entry) => {
      const at = entry.indexOf("=");
      if (at <= 0) throw badRequest(`Invalid --param "${entry}" (expected k=v)`);
      return [entry.slice(0, at), entry.slice(at + 1)];
    }),
  );
}

export const TRACE: Command = {
  usage: "trace <compile|replay> <file.belljartrace> [options]",
  summary: "Compile or deterministically replay a signed .belljartrace file (fail-closed key pinning).",
  takes: [2, 2],
  options: {
    "public-key": option("<pem-file>", "Pinned Ed25519 public key PEM file"),
    "allow-unpinned": flag("Explicitly allow verifying against the trace's embedded public key"),
    out: option("<file.ts>", "compile: write generated TypeScript module here (default: stdout)"),
    fn: option("<name>", "compile: exported function name (default: runCompiledTrace)"),
    allow: repeated("<origin>", "replay: allowed egress origin"),
    "allow-loopback-egress": flag("replay: permit loopback origins in --allow"),
    endpoint: option("<url>", "replay: remote daemon or router URL (or BELLJAR_ENDPOINT)"),
    "api-key-file": option("<file>", "replay: API key file for --endpoint (or BELLJAR_API_KEY_FILE)"),
    param: repeated("<k=v>", "replay: workflow parameter binding"),
    json: flag("Emit JSON output"),
  },
  async run([action = "", path = ""], flags) {
    if (!["compile", "replay"].includes(action)) throw badRequest(`Usage: belljar ${this.usage}`);
    const { verified, workflow } = compiled(path, flags);
    const { keyPinned, entries } = verified;
    if (action === "compile") {
      const out = flags.text("out");
      const code = workflow.toTypeScript({ functionName: flags.text("fn") });
      if (out) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, code);
      }
      const { traceId, traceSha256: sha256, steps, requiresBrowser, params } = workflow;
      const about = { traceId, sha256, entryCount: entries.length, stepCount: steps.length };
      const saved = out ? { outPath: out } : { code };
      return {
        payload: { ok: true, ...about, keyPinned, requiresBrowser, params, ...saved },
        text: out ?? code.replace(/\n$/, ""),
      };
    }
    const params = paramsFrom(flags);
    const isLoopbackAllowed = flags.on("allow-loopback-egress");
    const allow = parseAllow(flags.list("allow"), { isRequired: true, isLoopbackAllowed });
    const run = { egressPolicy: policyFor(allow), params, forbidSecrets: true };
    const server = namedServer(flags);
    if (!workflow.requiresBrowser) {
      const result = await runCompiledWorkflow(workflow, run);
      const text = `Replayed ${result.stepsExecuted} HTTP step(s) (${result.traceId})`;
      return { payload: { ...result, keyPinned }, text };
    }
    await using browser = createBrowser(server ?? { endpoint: "", warmPoolSize: 0, maxConcurrent: 1 });
    await using session = await browser.open({ allow });
    const result = await runCompiledWorkflow(workflow, { ...run, session });
    const text = `Replayed ${result.stepsExecuted} step(s) (${result.traceId})`;
    return { payload: { ...result, keyPinned }, text };
  },
};

/** What `belljar view` is to show: a file, or a trace that a server keeps. */
export async function viewSource(target: string, flags: Flags): Promise<{ text: string; label: string }> {
  const isRemote = flags.text("endpoint") !== undefined;
  if (!isRemote && existsSync(target))
    return { text: readBounded(target, MAX_TRACE_BYTES, "trace file"), label: target };
  const server = namedServer(flags);
  const [, handle, id] = /^([^:/\\.][^:/\\]*)(?::([^:]*))?$/.exec(target) ?? [];
  if (!handle || !server)
    throw new Error(
      `File not found: ${target}${handle ? " (pass --endpoint or BELLJAR_ENDPOINT for remote traces)" : ""}`,
    );
  if (id !== undefined && !isValidTraceId(id)) throw new Error(`Invalid traceId in "${target}"`);
  const files = new RemoteFiles(new RemoteServer(server), handle);
  const { traces } = id ? { traces: [] } : await files.traces();
  const latest = traces.toSorted((a, b) => a.stoppedAtMs - b.stoppedAtMs).at(-1);
  const traceId = id ?? latest?.traceId;
  if (!traceId) throw new Error(`No finalized traces found for lease "${handle}"`);
  const { ndjson } = await files.trace(traceId);
  return { text: ndjson, label: `${handle}:${traceId}.belljartrace` };
}
