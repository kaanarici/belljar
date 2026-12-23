// SPDX-License-Identifier: Apache-2.0
// Runs JavaScript of the caller's in a thread that has a `page` and a `log` and nothing else: no process, no files,
// no network. Its operations on the page are taken one at a time.
import { Worker } from "node:worker_threads";
import {
  type ActionStep,
  type ActOptions,
  type ActReceipt,
  type BatchActionReceipt,
  type BatchRunOptions,
  type HandoffDetection,
  isPlainObject,
  messageOf,
  type NavigateOptions,
  type NavigateResult,
  type PageSnapshot,
  type ScriptErrorCode,
  type ScriptOptions,
  type ScriptResult,
  type SnapshotOptions,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { SCRIPT_WORKER } from "./script-worker.ts";
import { until } from "./waiting.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OPS = 50;
const MAX_OPS = 100;
const MAX_LOGS = 100;
const MAX_LOG_CHARS = 2_048;
const MAX_RESULT_BYTES = 256 * 1024;
const MIN_RESULT_BYTES = 1_024;
const MAX_ARGS_BYTES = 512 * 1024;
const SCROLL_PX = 400;

/** What `page` in a script stands for. */
export interface ScriptPage {
  goto(url: string, options?: NavigateOptions): Promise<NavigateResult>;
  snapshot(options?: SnapshotOptions): Promise<PageSnapshot>;
  act(step: ActionStep, options?: ActOptions): Promise<ActReceipt>;
  run(steps: readonly ActionStep[], options?: BatchRunOptions): Promise<BatchActionReceipt>;
  detectHandoff(): Promise<HandoffDetection>;
}

const fault = (code: ScriptErrorCode, message: string) => Object.assign(new Error(message), { code });
/** What errors that are not ours mean, by their code or their words. */
const FAULTS: readonly (readonly [RegExp, ScriptErrorCode])[] = [
  [/^timeout|timed out/i, "timeout"],
  [/^max_ops/, "max_ops_exceeded"],
  [/^result_too|out.of.memory/i, "result_too_large"],
  [/capability/i, "capability_denied"],
  [/^lease_/i, "lease_closed"],
  [
    /^sandbox|code generation|dynamic import|\b(?:process|require|fetch|bun|webassembly) is not defined/i,
    "sandbox_violation",
  ],
];
/** As much of an error as can be sent to a script. */
const wordsOf = (error: unknown) => ({ error: messageOf(error), code: `${Object(error).code ?? ""}` });

/** What a script passes on comes as JSON, and may be anything. The page itself refuses what makes no sense. */
interface Args {
  readonly url: string;
  readonly step: ActionStep;
  readonly steps: ActionStep[];
  readonly target: string;
  readonly value: string;
  readonly key: string;
  readonly ms: number;
  /** A distance or a selector, or a step without its `op`. */
  readonly spec?: string | number | object;
  readonly options?: object;
}
interface Call {
  readonly call: number;
  readonly method: string;
  readonly args: string;
}
type FromWorker = Call | { log: string } | { done?: string } | ReturnType<typeof wordsOf>;

function stepOf(method: string, { step, target, value, key, spec }: Args): ActionStep {
  if (method === "act" && isPlainObject(step)) return step;
  if (method === "click") return { op: method, target };
  if (method === "fill" || method === "select") return { op: method, target, value };
  if (method === "press") return { op: method, key, target };
  if (method === "extract")
    return { op: method, ...(typeof spec === "object" ? spec : { selector: `${spec ?? ""}` || undefined }) };
  if (method !== "scroll") throw new Error(`page.${method} cannot do that`);
  if (typeof spec === "object") return { op: method, ...spec };
  return typeof spec === "number"
    ? { op: method, deltaY: spec }
    : { op: method, target: spec, deltaY: SCROLL_PX };
}

async function perform(page: ScriptPage, method: string, args: Args, signal: AbortSignal): Promise<unknown> {
  const options = { ...args.options, signal };
  switch (method) {
    case "goto":
      return page.goto(args.url, options);
    case "snapshot":
      return page.snapshot(options);
    case "run":
      return page.run(args.steps, options);
    case "detectHandoff":
      return page.detectHandoff();
    case "sleep": {
      const wakeAt = Date.now() + (Number(args.ms) || 0);
      await until(() => wakeAt - Date.now(), Number.POSITIVE_INFINITY, [], signal);
      return undefined;
    }
    case "extract":
      return (await page.act(stepOf(method, args), options)).value ?? null;
    default:
      return page.act(stepOf(method, args), options);
  }
}

export async function executeSandboxedScript<T = unknown>(
  page: ScriptPage,
  code: string,
  options: ScriptOptions = {},
): Promise<ScriptResult<T>> {
  const from = performance.now();
  const within = (asked: number, least: number, most: number) =>
    Math.max(least, Math.min(most, Math.floor(asked)));
  const timeoutMs = within(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS);
  const maxOps = within(options.maxOps ?? DEFAULT_MAX_OPS, 1, MAX_OPS);
  const maxLogs = within(options.maxLogs ?? MAX_LOGS, 0, MAX_LOGS);
  const maxResultBytes = within(
    options.maxResultBytes ?? MAX_RESULT_BYTES,
    MIN_RESULT_BYTES,
    MAX_RESULT_BYTES,
  );
  const logs: string[] = [];
  let opsExecuted = 0;
  let calls = 0;
  const over = new AbortController();
  const end = Promise.withResolvers<Pick<ScriptResult<T>, "ok" | "value" | "error" | "errorCode">>();
  const fail = ({ error, code }: ReturnType<typeof wordsOf>) => {
    const known = FAULTS.find(([pattern]) => pattern.test(code) || pattern.test(error));
    end.resolve({ ok: false, error, errorCode: known?.[1] ?? "runtime_error" });
  };
  const limitOps = () =>
    fault("max_ops_exceeded", `script_max_ops_exceeded: limit is ${maxOps} ops per script`);

  const workerData = { code, timeoutMs, maxResultBytes, maxArgsBytes: MAX_ARGS_BYTES };
  const resourceLimits = { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 };
  const worker = new Worker(SCRIPT_WORKER, { eval: true, workerData, resourceLimits });

  async function answer({ call, method, args: json }: Call): Promise<void> {
    if (over.signal.aborted) return;
    try {
      const args: Args = JSON.parse(json);
      const cost = method === "run" ? args.steps.length : 1;
      if (opsExecuted + cost > maxOps) throw limitOps();
      opsExecuted += cost;
      const value = JSON.stringify(await perform(page, method, args, over.signal));
      if (Buffer.byteLength(value ?? "") > WIRE_LIMITS.MAX_JSON_OUTPUT_BYTES)
        throw fault("result_too_large", `script_result_too_large: the answer of page.${method}`);
      worker.postMessage({ call, value });
    } catch (error) {
      worker.postMessage({ call, ...wordsOf(error) });
    }
  }
  let queue = Promise.resolve();
  worker.on("message", (message: FromWorker) => {
    if ("log" in message) {
      const { log } = message;
      const line = log.length > MAX_LOG_CHARS ? `${log.slice(0, MAX_LOG_CHARS)}...[truncated]` : log;
      if (logs.length < maxLogs) logs.push(line);
    } else if ("error" in message) fail(message);
    else if (!("call" in message))
      end.resolve({ ok: true, value: message.done === undefined ? undefined : JSON.parse(message.done) });
    else if (++calls > maxOps) worker.postMessage({ call: message.call, ...wordsOf(limitOps()) });
    else queue = queue.then(() => answer(message));
  });
  worker.on("error", (error) => fail(wordsOf(error)));
  worker.on("exit", () => fail(wordsOf("script_exited_without_result")));
  const limit = setTimeout(
    () => fail({ code: "timeout", error: `script_timeout: Script execution timed out after ${timeoutMs}ms` }),
    timeoutMs,
  );
  const result = await end.promise;
  clearTimeout(limit);
  over.abort(new Error(result.error ?? "script_finished"));
  // Whoever has the page next must not meet an operation of this script.
  await Promise.all([worker.terminate(), queue]);
  return { ...result, logs, opsExecuted, durationMs: Math.max(1, Math.round(performance.now() - from)) };
}
