// SPDX-License-Identifier: Apache-2.0
import { Worker } from "node:worker_threads";
import {
  type ControlCapability,
  type ScriptErrorCode,
  type ScriptResult,
  WIRE_LIMITS,
} from "@belljar/contracts";
import {
  createScriptHost,
  dispatchHostOp,
  type ExecuteSandboxedScriptOptions,
  type ScriptHost,
  type ScriptRuntimeTarget,
} from "./script-host.ts";
import { VM_BOOTSTRAP_SOURCE, WORKER_RUNNER_SOURCE } from "./script-worker.ts";

export type { ScriptRuntimeTarget } from "./script-host.ts";

const MAX_LOG_ENTRY_CHARS = 2_048;
const MAX_RPC_ARGS_BYTES = 512 * 1024;
const MAX_RPC_REPLY_BYTES = WIRE_LIMITS.MAX_JSON_OUTPUT_BYTES;

function classifyScriptError(message: string, explicitCode?: string): ScriptErrorCode {
  if (
    explicitCode === "sandbox_violation" ||
    explicitCode === "max_ops_exceeded" ||
    explicitCode === "timeout" ||
    explicitCode === "result_too_large" ||
    explicitCode === "capability_denied" ||
    explicitCode === "lease_closed"
  ) {
    return explicitCode;
  }
  const lower = message.toLowerCase();
  if (
    lower.includes("script_timeout") ||
    lower.includes("timed out") ||
    lower.includes("script execution timed out")
  ) {
    return "timeout";
  }
  if (lower.includes("max_ops_exceeded") || lower.includes("operation limit")) {
    return "max_ops_exceeded";
  }
  if (
    lower.includes("result_too_large") ||
    lower.includes("rpc_args_too_large") ||
    lower.includes("byte limit") ||
    lower.includes("out of memory") ||
    explicitCode === "ERR_WORKER_OUT_OF_MEMORY"
  ) {
    return "result_too_large";
  }
  if (lower.includes("capability_read_only") || lower.includes("capability_requires_full")) {
    return "capability_denied";
  }
  if (lower.includes("lease_closed") || lower.includes("lease_ended")) {
    return "lease_closed";
  }
  if (
    lower.includes("code generation from strings disallowed") ||
    lower.includes("wasm code generation disallowed") ||
    lower.includes("dynamic import") ||
    lower.includes("process is not defined") ||
    lower.includes("require is not defined") ||
    lower.includes("fetch is not defined") ||
    lower.includes("bun is not defined") ||
    lower.includes("webassembly is not defined")
  ) {
    return "sandbox_violation";
  }
  return "runtime_error";
}

interface WorkerRpcMessage {
  type: "rpc";
  callId: number;
  method: string;
  argsJson: string;
}

interface WorkerLogMessage {
  type: "log";
  entry: string;
}

interface WorkerCompleteMessage {
  type: "complete";
  ok: boolean;
  payload?: string;
  error?: string;
  errorCode?: string;
}

type WorkerInboundMessage = WorkerRpcMessage | WorkerLogMessage | WorkerCompleteMessage;

interface QueuedRpcCall {
  callId: number;
  method: string;
  argsJson: string;
}

function scriptLimits(options: ExecuteSandboxedScriptOptions) {
  const timeoutMs = Math.max(
    1,
    Math.min(
      WIRE_LIMITS.SCRIPT_MAX_TIMEOUT_MS,
      Math.floor(options.timeoutMs ?? WIRE_LIMITS.SCRIPT_DEFAULT_TIMEOUT_MS),
    ),
  );
  const maxOps = Math.max(
    1,
    Math.min(WIRE_LIMITS.SCRIPT_MAX_OPS, Math.floor(options.maxOps ?? WIRE_LIMITS.SCRIPT_DEFAULT_MAX_OPS)),
  );
  const maxLogs = Math.max(
    0,
    Math.min(WIRE_LIMITS.SCRIPT_MAX_LOGS, Math.floor(options.maxLogs ?? WIRE_LIMITS.SCRIPT_MAX_LOGS)),
  );
  const maxResultBytes = Math.max(
    1_024,
    Math.min(
      WIRE_LIMITS.SCRIPT_MAX_RESULT_BYTES,
      Math.floor(options.maxResultBytes ?? WIRE_LIMITS.SCRIPT_MAX_RESULT_BYTES),
    ),
  );
  const capability: ControlCapability = options.capability ?? "full";
  return { timeoutMs, maxOps, maxLogs, maxResultBytes, capability };
}
function createRpcQueue(
  host: ScriptHost,
  maxOps: number,
  getWorker: () => Worker | null,
  stopping: () => boolean,
) {
  let inFlightBrowserOp: Promise<void> | null = null;
  const queuedRpcCalls: QueuedRpcCall[] = [];

  const postRpcReply = (callId: number, ok: boolean, payload: string, errCode?: string): void => {
    const worker = getWorker();
    if (stopping() || !worker) return;
    try {
      worker.postMessage({
        type: "rpc_reply",
        callId,
        ok,
        payload,
        ...(errCode ? { errCode } : {}),
      });
    } catch {
      // Worker already terminated
    }
  };

  const pumpRpcQueue = (): void => {
    if (stopping() || inFlightBrowserOp !== null) return;
    const next = queuedRpcCalls.shift();
    if (!next) return;

    let parsedArgs: unknown;
    try {
      parsedArgs = next.argsJson ? JSON.parse(next.argsJson) : null;
    } catch {
      postRpcReply(next.callId, false, "Invalid JSON arguments", "runtime_error");
      pumpRpcQueue();
      return;
    }

    // Strictly serialize one browser op at a time and hold custody until actual settlement.
    const opPromise = (async () => {
      try {
        const res = await dispatchHostOp(host, next.method, parsedArgs);
        if (stopping()) return;
        const encoded = res === undefined ? "" : JSON.stringify(res);
        const replyBytes = Buffer.byteLength(encoded, "utf8");
        if (replyBytes > MAX_RPC_REPLY_BYTES) {
          postRpcReply(
            next.callId,
            false,
            `script_result_too_large: page.${next.method} response (${replyBytes} bytes) exceeded ${MAX_RPC_REPLY_BYTES} byte limit`,
            "result_too_large",
          );
        } else {
          postRpcReply(next.callId, true, encoded);
        }
      } catch (err: unknown) {
        if (stopping()) return;
        const msg = err instanceof Error ? err.message : String(err);
        const rawCode =
          err && typeof err === "object" && "code" in err && typeof err.code === "string"
            ? err.code
            : undefined;
        postRpcReply(next.callId, false, msg, rawCode);
      } finally {
        inFlightBrowserOp = null;
        if (!stopping()) {
          pumpRpcQueue();
        }
      }
    })();
    inFlightBrowserOp = opPromise;
  };
  return {
    clear() {
      queuedRpcCalls.length = 0;
    },
    get active() {
      return inFlightBrowserOp;
    },
    enqueue(msg: WorkerRpcMessage) {
      if (queuedRpcCalls.length >= maxOps) {
        postRpcReply(
          msg.callId,
          false,
          `script_max_ops_exceeded: pending op queue exceeded limit (${maxOps})`,
          "max_ops_exceeded",
        );
        return;
      }
      queuedRpcCalls.push({
        callId: msg.callId,
        method: String(msg.method),
        argsJson: typeof msg.argsJson === "string" ? msg.argsJson : "",
      });
      pumpRpcQueue();
    },
  };
}
export async function executeSandboxedScript<T = unknown>(
  runtime: ScriptRuntimeTarget,
  code: string,
  options: ExecuteSandboxedScriptOptions = {},
): Promise<ScriptResult<T>> {
  const startedPerf = performance.now();
  const { timeoutMs, maxOps, maxLogs, maxResultBytes, capability } = scriptLimits(options);
  const deadlineMs = Date.now() + timeoutMs;

  const logs: string[] = [];
  let stopping = false;
  let settled = false;
  let abortedReason: { code: ScriptErrorCode; message: string } | null = null;
  const scriptAbortController = new AbortController();
  const host = createScriptHost(
    runtime,
    options,
    { timeoutMs, deadlineMs, maxOps, capability },
    scriptAbortController,
    () => abortedReason,
    () => stopping,
  );

  const makeFailure = (errorCode: ScriptErrorCode, error: string): ScriptResult<T> => ({
    ok: false,
    error,
    errorCode,
    logs: [...logs],
    opsExecuted: host.opsExecuted,
    durationMs: Math.max(1, Math.round(performance.now() - startedPerf)),
  });
  if (options.signal?.aborted) {
    return makeFailure("lease_closed", "lease_closed: script cancelled before start");
  }

  // Reject static/dynamic import statements early as fail-closed defense-in-depth.
  if (/\bimport\s*\(/.test(code) || /\bimport\.meta\b/.test(code)) {
    return makeFailure("sandbox_violation", "Dynamic import is disallowed in Belljar script sandbox");
  }

  return new Promise<ScriptResult<T>>((resolveResult) => {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let worker: Worker | null = null;
    const queue = createRpcQueue(
      host,
      maxOps,
      () => worker,
      () => stopping,
    );

    const finish = (buildResult: () => ScriptResult<T>, abortReasonMessage?: string) => {
      if (stopping) return;
      stopping = true;
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onExternalAbort);
      // Drop any queued-but-not-yet-dispatched ops so they never touch the browser after stop/return.
      queue.clear();
      const reasonMsg = abortReasonMessage ?? abortedReason?.message ?? "script_finished";
      host.cancelPendingSleeps(reasonMsg);
      if (!scriptAbortController.signal.aborted) {
        scriptAbortController.abort(new Error(reasonMsg));
      }

      const activeOp = queue.active;
      const activeWorker = worker;
      worker = null;
      const terminatePromise = activeWorker ? activeWorker.terminate().catch(() => 0) : Promise.resolve(0);

      // Hold op-lane custody until BOTH worker termination and any in-flight browser op have settled.
      const settleAll = activeOp
        ? Promise.allSettled([terminatePromise, activeOp])
        : terminatePromise.then(() => undefined);

      void settleAll.then(() => {
        if (settled) return;
        settled = true;
        resolveResult(buildResult());
      });
    };

    const onExternalAbort = () => {
      const reason = {
        code: "lease_closed" as const,
        message: "lease_closed: lease ended during script execution",
      };
      abortedReason = reason;
      finish(() => makeFailure("lease_closed", reason.message), reason.message);
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    deadlineTimer = setTimeout(() => {
      const reason = {
        code: "timeout" as const,
        message: `script_timeout: Script execution timed out after ${timeoutMs}ms`,
      };
      abortedReason = reason;
      finish(() => makeFailure("timeout", reason.message), reason.message);
    }, timeoutMs);
    deadlineTimer.unref?.();

    try {
      worker = new Worker(WORKER_RUNNER_SOURCE, {
        eval: true,
        workerData: {
          code,
          bootstrapSource: VM_BOOTSTRAP_SOURCE,
          maxResultBytes,
          maxRpcArgsBytes: Math.min(MAX_RPC_ARGS_BYTES, Math.max(maxResultBytes * 2, 64 * 1024)),
          maxLogs,
          maxLogEntryChars: MAX_LOG_ENTRY_CHARS,
          timeoutMs,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: 64,
          maxYoungGenerationSizeMb: 16,
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const rawCode =
        error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : undefined;
      finish(() => makeFailure(classifyScriptError(msg, rawCode), msg));
      return;
    }

    watchWorker(
      worker,
      host,
      logs,
      { maxLogs, maxResultBytes, startedPerf },
      queue,
      () => stopping,
      finish,
      makeFailure,
    );
  });
}
function watchWorker<T>(
  worker: Worker,
  host: ScriptHost,
  logs: string[],
  { maxLogs, maxResultBytes, startedPerf }: { maxLogs: number; maxResultBytes: number; startedPerf: number },
  queue: ReturnType<typeof createRpcQueue>,
  stopping: () => boolean,
  finish: (buildResult: () => ScriptResult<T>, reason?: string) => void,
  makeFailure: (code: ScriptErrorCode, error: string) => ScriptResult<T>,
) {
  worker.on("message", (raw: unknown) => {
    if (stopping() || !raw || typeof raw !== "object" || !("type" in raw)) return;
    const msg = raw as WorkerInboundMessage;

    if (msg.type === "log") {
      if (logs.length >= maxLogs) return;
      const text = String(msg.entry ?? "");
      logs.push(
        text.length > MAX_LOG_ENTRY_CHARS ? `${text.slice(0, MAX_LOG_ENTRY_CHARS)}...[truncated]` : text,
      );
      return;
    }

    if (msg.type === "rpc") {
      queue.enqueue(msg);
      return;
    }

    if (msg.type === "complete") {
      if (!msg.ok) {
        const errText = String(msg.error ?? "script_failed");
        const classified = classifyScriptError(errText, msg.errorCode);
        finish(() => makeFailure(classified, errText), errText);
        return;
      }
      const payload = typeof msg.payload === "string" ? msg.payload : "";
      const bytes = Buffer.byteLength(payload, "utf8");
      if (bytes > maxResultBytes) {
        const errText = `script_result_too_large: serialized result (${bytes} bytes) exceeded ${maxResultBytes} byte limit`;
        finish(() => makeFailure("result_too_large", errText), errText);
        return;
      }
      try {
        const decoded = JSON.parse(payload) as { ok: true; value?: T; hasValue?: boolean };
        finish(
          () => ({
            ok: true,
            ...(decoded.hasValue ? { value: decoded.value } : {}),
            logs: [...logs],
            opsExecuted: host.opsExecuted,
            durationMs: Math.max(1, Math.round(performance.now() - startedPerf)),
          }),
          "script_completed",
        );
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        finish(() => makeFailure("runtime_error", errText), errText);
      }
    }
  });

  worker.on("error", (err: Error & { code?: string }) => {
    if (stopping()) return;
    const msg = err instanceof Error ? err.message : String(err);
    const code = typeof err?.code === "string" ? err.code : undefined;
    finish(() => makeFailure(classifyScriptError(msg, code), msg), msg);
  });

  worker.on("exit", (exitCode: number) => {
    if (stopping()) return;
    const msg =
      exitCode === 0
        ? "script_exited_without_result"
        : `script_worker_exited: worker exited unexpectedly with code ${exitCode}`;
    finish(() => makeFailure("runtime_error", msg), msg);
  });
}
