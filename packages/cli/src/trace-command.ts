// SPDX-License-Identifier: Apache-2.0
// `belljar trace compile|replay` and remote `belljar view` trace fetching with fail-closed key pinning.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { readSecretFile } from "@belljar/contracts";
import { isValidTraceId, MAX_TRACE_BYTES } from "@belljar/contracts/traces";
import {
  type CompiledStep,
  type CompiledStepResult,
  CompiledWorkflowDriftError,
  type CompiledWorkflowResult,
  compileTrace,
  createBrowser,
  createHermeticReplayer,
  diffJsonShape,
  HermeticReplayMissError,
  parseAndVerifyTrace,
  runCompiledWorkflow,
  TraceCompileError,
  TraceVerificationError,
  type VerifiedTrace,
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
    hermetic: flag("replay: replay offline with zero Chrome and zero network"),
    allow: { type: "string", multiple: true, valueName: "<origin>", help: "replay: allowed egress origin" },
    "allow-loopback-egress": flag("replay: permit loopback origins in --allow"),
    endpoint: option("<url>", "replay: remote daemon or router URL (or BELLJAR_ENDPOINT)"),
    "api-key-file": option("<file>", "replay: API key file for --endpoint (or BELLJAR_API_KEY_FILE)"),
    param: { type: "string", multiple: true, valueName: "<k=v>", help: "replay: workflow parameter binding" },
    json: flag("Emit JSON output"),
  },
};

type Env = Readonly<Record<string, string | undefined>>;

/** Streams a Response body with a hard byte cap, cancelling early if exceeded. */
export async function readBoundedResponseBytes(res: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (declared > limit) {
    await res.body?.cancel().catch((err: unknown) => console.debug(`trace: cancel failed: ${String(err)}`));
    throw new Error(`trace_too_large: content-length ${declared} exceeds ${limit}`);
  }
  let data = new Uint8Array(Number.isSafeInteger(declared) && declared >= 0 ? declared : 64 * 1024);
  let bytes = 0;
  for await (const chunk of res.body ?? []) {
    const end = bytes + chunk.byteLength;
    if (end > limit) {
      await res.body?.cancel().catch((err: unknown) => console.debug(`trace: cancel failed: ${String(err)}`));
      throw new Error(`trace_too_large: response exceeds ${limit} bytes`);
    }
    if (end > data.byteLength) {
      const grown = new Uint8Array(Math.min(limit, Math.max(end, data.byteLength * 2)));
      grown.set(data.subarray(0, bytes));
      data = grown;
    }
    data.set(chunk, bytes);
    bytes = end;
  }
  return data.subarray(0, bytes);
}

function readTraceFile(filePath: string): string {
  const st = statSync(filePath);
  if (!st.isFile() || st.size > MAX_TRACE_BYTES) {
    throw new Error(`Invalid or oversized trace file (max ${MAX_TRACE_BYTES} bytes): ${filePath}`);
  }
  const ndjson = readFileSync(filePath, "utf8");
  if (Buffer.byteLength(ndjson, "utf8") > MAX_TRACE_BYTES) {
    throw new Error(`Trace file exceeds MAX_TRACE_BYTES: ${filePath}`);
  }
  return ndjson;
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
  const pem = publicKeyPath !== undefined ? readFileSync(publicKeyPath, "utf8") : undefined;
  return parseAndVerifyTrace(ndjson, pem);
}

/** Deterministic offline replay over a verified trace: zero Chrome, zero network, fail-closed on drift. */
export function replayTraceHermetic(
  verified: VerifiedTrace,
  steps: readonly CompiledStep[],
): CompiledWorkflowResult {
  const started = performance.now();
  const replayer = createHermeticReplayer(verified);
  const results: CompiledStepResult[] = [];
  let httpReplayCount = 0;
  let browserStepCount = 0;
  for (const [stepIndex, step] of steps.entries()) {
    if (step.kind === "http_replay") {
      httpReplayCount++;
      const entry = replayer.fetchRecorded(step.method, step.url);
      if (entry.status !== step.expectedStatus) {
        const { expectedStatus } = step;
        throw new CompiledWorkflowDriftError({
          kind: "http_status_drift",
          stepIndex,
          step,
          retryable: true,
          expectedStatus,
          actualStatus: entry.status,
        });
      }
      const diffs = diffJsonShape(step.expectedSchema, entry.responseBody);
      if (diffs.length > 0) {
        throw new CompiledWorkflowDriftError({
          kind: "schema_drift",
          stepIndex,
          step,
          retryable: true,
          diffs,
        });
      }
      results.push({ kind: "http_replay", seq: step.seq, status: entry.status, body: entry.responseBody });
    } else if (step.kind === "navigate") {
      browserStepCount++;
      results.push({ kind: "navigate", seq: step.seq, finalUrl: step.expectedFinalUrl ?? step.url });
    } else {
      browserStepCount++;
      const out = replayer.replayAction(step.step);
      if (!out.ok) {
        const detail = `expected ${JSON.stringify(out.drift.expected)}, got ${JSON.stringify(out.drift.actual)}`;
        throw new CompiledWorkflowDriftError({
          kind: "action_refused",
          stepIndex,
          step,
          retryable: false,
          reason: "hermetic_replay_drift",
          detail,
        });
      }
      results.push({
        kind: "browser_action",
        seq: step.seq,
        effect: out.entry.effect,
        url: out.entry.urlAfter,
      });
    }
  }
  return {
    ok: true,
    traceId: verified.header.traceId,
    stepsExecuted: results.length,
    httpReplayCount,
    browserStepCount,
    results,
    durationMs: Math.max(1, Math.round(performance.now() - started)),
  };
}

function errorCodeFor(error: unknown): string {
  if (error instanceof TraceCompileError || error instanceof TraceVerificationError) return error.code;
  if (error instanceof HermeticReplayMissError || error instanceof CompiledWorkflowDriftError) {
    return error.code;
  }
  return "trace_failed";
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
  const done = (result: CompiledWorkflowResult, mode: string, msg: string) => {
    emitOutput(jsonOnly, { ...result, mode, keyPinned: verified.keyPinned }, msg);
    return EXIT_OK;
  };
  if (parsed.values.hermetic === true) {
    const res = replayTraceHermetic(verified, compiled.steps);
    return done(res, "hermetic", `Replayed ${res.stepsExecuted} step(s) hermetically (${res.traceId})`);
  }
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
    const res = await runCompiledWorkflow(compiled, { egressPolicy, params });
    return done(res, "compiled", `Replayed ${res.stepsExecuted} HTTP step(s) (${res.traceId})`);
  }
  const browser = createBrowser(remote ?? { warmPoolSize: 0, maxConcurrent: 1 });
  try {
    const session = await browser.open({ allow: [...allowCheck.value.entries], egressPolicy });
    try {
      const res = await runCompiledWorkflow(compiled, { session, egressPolicy, params });
      return done(res, "compiled", `Replayed ${res.stepsExecuted} step(s) (${res.traceId})`);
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

/** Resolves `belljar view <file | leaseHandle[:traceId]>`, verifying remote traces on download. */
export async function resolveViewTraceSource(
  target: string,
  options: { endpoint?: string; apiKeyFile?: string; env?: Env } = {},
): Promise<{ ndjson: string; label: string }> {
  if (existsSync(target)) return { ndjson: readFileSync(target, "utf8"), label: target };
  const remote = resolveRemoteAuth(options.endpoint, options.apiKeyFile, options.env ?? process.env);
  if (!remote) {
    throw new Error(`File not found: ${target} (pass --endpoint or BELLJAR_ENDPOINT for remote traces)`);
  }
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
