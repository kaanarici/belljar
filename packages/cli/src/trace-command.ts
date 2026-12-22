// SPDX-License-Identifier: Apache-2.0
// `belljar trace compile|replay` and remote `belljar view` trace fetching with fail-closed key pinning.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isValidTraceId, MAX_TRACE_BYTES, readSecretFile } from "@belljar/contracts";
import {
  CompiledWorkflowDriftError,
  type CompiledWorkflowResult,
  compileTrace,
  createBrowser,
  parseAndVerifyTrace,
  runCompiledWorkflow,
  TraceCompileError,
  TraceVerificationError,
  validateRemoteEndpointUrl,
} from "@belljar/sdk";
import { buildCliEgressPolicy, parseAllowList } from "./allow.ts";
import {
  type CliCommandSpec,
  emitError,
  emitOutput,
  flag,
  formatCommandUsage,
  getStringList,
  getTrimmedString,
  option,
  type ParsedCliArgs,
  parseCommandArgs,
} from "./args.ts";
import { EXIT_ERROR, EXIT_OK } from "./browse-state.ts";

const TRACE_COMMAND_SPEC: CliCommandSpec = {
  name: "trace",
  usageLine: "trace <compile|replay> <file.belljartrace> [options]",
  summary: "Compile or deterministically replay a signed .belljartrace file (fail-closed key pinning).",
  allowPositionals: true,
  options: {
    "public-key": option("<pem-file>", "Pinned Ed25519 public key PEM file"),
    "allow-unpinned": flag("Explicitly allow verifying against the trace's embedded public key"),
    out: option("<file.ts>", "compile: write generated TypeScript module here (default: stdout)"),
    fn: option("<name>", "compile: exported function name (default: runCompiledTrace)"),
    allow: { type: "string", multiple: true, valueName: "<origin>", help: "replay: allowed egress origin" },
    "allow-loopback-egress": flag("replay: permit loopback origins in --allow"),
    endpoint: option("<url>", "replay: remote daemon or router URL (or BELLJAR_ENDPOINT)"),
    "api-key-file": option("<file>", "replay: API key file for --endpoint (or BELLJAR_API_KEY_FILE)"),
    param: { type: "string", multiple: true, valueName: "<k=v>", help: "replay: workflow parameter binding" },
    json: flag("Emit JSON output"),
  },
};

type Env = Readonly<Record<string, string | undefined>>;

const MAX_PUBLIC_KEY_BYTES = 64 * 1024;

function readBoundedTextFile(filePath: string, maxBytes: number, label: string): string {
  const st = statSync(filePath);
  if (!st.isFile() || st.size > maxBytes) {
    throw new Error(`Invalid or oversized ${label} (max ${maxBytes} bytes): ${filePath}`);
  }
  const text = readFileSync(filePath, "utf8");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`${label} exceeds ${maxBytes} bytes: ${filePath}`);
  }
  return text;
}

function readTraceFile(filePath: string): string {
  return readBoundedTextFile(filePath, MAX_TRACE_BYTES, "trace file");
}

function parseParams(rawList: readonly string[]): Record<string, string> {
  const params: Record<string, string> = {};
  for (const entry of rawList) {
    const idx = entry.indexOf("=");
    if (idx <= 0) throw new Error(`Invalid --param "${entry}" (expected k=v)`);
    params[entry.slice(0, idx)] = entry.slice(idx + 1);
  }
  return params;
}

function resolveRemoteAuth(endpointFlag: string | undefined, keyFileFlag: string | undefined, env: Env) {
  const endpoint = endpointFlag ?? env.BELLJAR_ENDPOINT?.trim() ?? undefined;
  if (!endpoint) return null;
  validateRemoteEndpointUrl(endpoint);
  const keyFile = keyFileFlag ?? env.BELLJAR_API_KEY_FILE?.trim() ?? undefined;
  const apiKey = keyFile
    ? readSecretFile(keyFile, { label: "API key" }).trim()
    : (env.BELLJAR_API_KEY?.trim() ?? "");
  if (!apiKey)
    throw new Error("--endpoint requires --api-key-file, BELLJAR_API_KEY_FILE, or BELLJAR_API_KEY");
  return { endpoint, apiKey };
}

function verifyPinned(ndjson: string, publicKeyPath: string | undefined, allowUnpinned: boolean) {
  if (publicKeyPath !== undefined && allowUnpinned) {
    throw new TraceCompileError("unpinned_trace_key", "pass either --public-key or --allow-unpinned");
  }
  if (publicKeyPath === undefined && !allowUnpinned) {
    throw new TraceCompileError(
      "unpinned_trace_key",
      "refusing unpinned trace: pass --public-key <pem-file> or explicit --allow-unpinned",
    );
  }
  const pem =
    publicKeyPath !== undefined
      ? readBoundedTextFile(publicKeyPath, MAX_PUBLIC_KEY_BYTES, "public key file")
      : undefined;
  return parseAndVerifyTrace(ndjson, pem);
}

function errorCodeFor(error: unknown): string {
  const isNamed = [TraceCompileError, TraceVerificationError, CompiledWorkflowDriftError].some(
    (kind) => error instanceof kind,
  );
  return isNamed ? (error as TraceCompileError).code : "trace_failed";
}

function runCompile(parsed: ParsedCliArgs, filePath: string, jsonOnly: boolean): number {
  const allowUnpinned = parsed.values["allow-unpinned"] === true;
  const outPath = getTrimmedString(parsed.values.out);
  const fnName = getTrimmedString(parsed.values.fn);
  const pubKey = getTrimmedString(parsed.values["public-key"]);
  const verified = verifyPinned(readTraceFile(filePath), pubKey, allowUnpinned);
  const compiled = compileTrace(verified, { allowUnpinnedKey: !verified.keyPinned && allowUnpinned });
  const code = compiled.toTypeScript(fnName ? { functionName: fnName } : undefined);
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, code, "utf8");
  }
  const summary = {
    ok: true,
    traceId: compiled.traceId,
    sha256: compiled.traceSha256,
    entryCount: verified.entries.length,
    stepCount: compiled.steps.length,
    keyPinned: verified.keyPinned,
    requiresBrowser: compiled.requiresBrowser,
    params: compiled.params,
    ...(outPath ? { outPath } : { code }),
  };
  if (jsonOnly) emitOutput(true, summary);
  else if (outPath) console.log(outPath);
  else process.stdout.write(code);
  return EXIT_OK;
}

async function runReplay(parsed: ParsedCliArgs, filePath: string, jsonOnly: boolean, env: Env) {
  const allowUnpinned = parsed.values["allow-unpinned"] === true;
  const params = parseParams(getStringList(parsed.values.param));
  const pubKey = getTrimmedString(parsed.values["public-key"]);
  const verified = verifyPinned(readTraceFile(filePath), pubKey, allowUnpinned);
  const compiled = compileTrace(verified, { allowUnpinnedKey: !verified.keyPinned && allowUnpinned });
  const done = (result: CompiledWorkflowResult, msg: string) => {
    emitOutput(jsonOnly, { ...result, keyPinned: verified.keyPinned }, msg);
    return EXIT_OK;
  };
  const allowCheck = parseAllowList(getStringList(parsed.values.allow), {
    allowLoopback: parsed.values["allow-loopback-egress"] === true,
    requireNonEmpty: true,
    flagName: "--allow",
    loopbackHint: "add --allow-loopback-egress",
  });
  if (!allowCheck.ok) return emitError(jsonOnly, allowCheck.code, allowCheck.message, EXIT_ERROR);
  const egressPolicy = buildCliEgressPolicy(allowCheck.value);
  const ep = getTrimmedString(parsed.values.endpoint);
  const kf = getTrimmedString(parsed.values["api-key-file"]);
  const remote = resolveRemoteAuth(ep, kf, env);
  if (!compiled.requiresBrowser) {
    const res = await runCompiledWorkflow(compiled, { egressPolicy, params, forbidSecrets: true });
    return done(res, `Replayed ${res.stepsExecuted} HTTP step(s) (${res.traceId})`);
  }
  const browser = createBrowser(remote ?? { warmPoolSize: 0, maxConcurrent: 1 });
  try {
    const session = await browser.open({ allow: [...allowCheck.value.entries], egressPolicy });
    try {
      const res = await runCompiledWorkflow(compiled, {
        session,
        egressPolicy,
        params,
        forbidSecrets: true,
      });
      return done(res, `Replayed ${res.stepsExecuted} step(s) (${res.traceId})`);
    } finally {
      await session.close("completed");
    }
  } finally {
    await browser.close();
  }
}

/** Entrypoint for `belljar trace compile|replay`. */
export async function runTraceCommand(argv: readonly string[], env: Env = process.env): Promise<number> {
  const usageText = formatCommandUsage(TRACE_COMMAND_SPEC);
  const parsed = parseCommandArgs(argv, TRACE_COMMAND_SPEC.options, true, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return EXIT_OK;
  }
  if (parsed.kind === "error") {
    return emitError(argv.includes("--json"), "bad_request", parsed.message, EXIT_ERROR);
  }
  const jsonOnly = parsed.values.json === true;
  const [sub, filePath, ...extra] = parsed.positionals;
  if ((sub !== "compile" && sub !== "replay") || !filePath || extra.length > 0) {
    return emitError(
      jsonOnly,
      "bad_request",
      `Expected: compile|replay <file.belljartrace>\n\n${usageText}`,
      EXIT_ERROR,
    );
  }
  try {
    return sub === "compile"
      ? runCompile(parsed, filePath, jsonOnly)
      : await runReplay(parsed, filePath, jsonOnly, env);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return emitError(jsonOnly, errorCodeFor(error), msg, EXIT_ERROR);
  }
}

function looksLikeLocalPath(target: string): boolean {
  return /[\\/]/.test(target) || /^[A-Za-z]:/.test(target) || target.startsWith(".");
}

/** Resolves `belljar view <file | leaseHandle[:traceId]>`, verifying remote traces on download. */
export async function resolveViewTraceSource(
  target: string,
  options: { endpoint?: string; apiKeyFile?: string; env?: Env } = {},
): Promise<{ ndjson: string; label: string }> {
  const explicitRemote = options.endpoint !== undefined;
  if (!explicitRemote && existsSync(target)) {
    return { ndjson: readBoundedTextFile(target, MAX_TRACE_BYTES, "trace file"), label: target };
  }
  if (looksLikeLocalPath(target)) {
    throw new Error(explicitRemote ? `Invalid remote trace target: ${target}` : `File not found: ${target}`);
  }
  const remote = resolveRemoteAuth(options.endpoint, options.apiKeyFile, options.env ?? process.env);
  if (!remote) {
    throw new Error(`File not found: ${target} (pass --endpoint or BELLJAR_ENDPOINT for remote traces)`);
  }
  if (target.startsWith(":")) throw new Error(`Invalid remote trace target: "${target}"`);
  const sep = target.lastIndexOf(":");
  const leaseHandle = sep > 0 ? target.slice(0, sep) : target;
  const reqId = sep > 0 ? target.slice(sep + 1) : undefined;
  if (reqId !== undefined && !isValidTraceId(reqId)) throw new Error(`Invalid traceId in "${target}"`);
  const browser = createBrowser(remote);
  try {
    let traceId = reqId;
    if (!traceId) {
      const listed = await browser.listLeaseTraces(leaseHandle);
      const latest = [...listed.traces].sort((a, b) => a.stoppedAtMs - b.stoppedAtMs).at(-1);
      if (!latest) throw new Error(`No finalized traces found for lease "${leaseHandle}"`);
      traceId = latest.traceId;
    }
    const dl = await browser.downloadLeaseTrace(leaseHandle, traceId);
    return { ndjson: dl.ndjson, label: `${leaseHandle}:${dl.traceId}.belljartrace` };
  } finally {
    await browser.close();
  }
}
