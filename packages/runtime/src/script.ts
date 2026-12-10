// SPDX-License-Identifier: Apache-2.0
import { Worker } from "node:worker_threads";
import {
  type ActionStep,
  type ActOptions,
  type ActReceipt,
  type BatchActionReceipt,
  type BatchRunOptions,
  type ControlCapability,
  type ExtractFieldSpec,
  type HandoffDetection,
  type NavigateOptions,
  type NavigateResult,
  type PageSnapshot,
  type ScriptErrorCode,
  type ScriptOptions,
  type ScriptResult,
  type SnapshotOptions,
  WIRE_LIMITS,
} from "@belljar/contracts";

export interface ScriptRuntimeTarget {
  goto(url: string, options?: NavigateOptions): Promise<NavigateResult>;
  snapshot(options?: SnapshotOptions): Promise<PageSnapshot>;
  act(step: ActionStep, options?: ActOptions): Promise<ActReceipt>;
  run(steps: readonly ActionStep[], options?: BatchRunOptions): Promise<BatchActionReceipt>;
  detectHandoff(): Promise<HandoffDetection>;
}

export interface ExecuteSandboxedScriptOptions extends ScriptOptions {
  capability?: ControlCapability;
  signal?: AbortSignal;
  assertAuthorized?: () => void;
}

const MAX_LOG_ENTRY_CHARS = 2_048;
const MAX_RPC_ARGS_BYTES = 512 * 1024;
const MAX_RPC_REPLY_BYTES = WIRE_LIMITS.MAX_JSON_OUTPUT_BYTES;

const VM_BOOTSTRAP_SOURCE = `
(function __belljarBootstrap__(hostDispatch, hostLog, onComplete) {
  "use strict";

  function attachVmSnapshotHelpers(snap) {
    if (!snap || typeof snap !== "object" || !snap.nodes || typeof snap.nodes !== "object") {
      return snap;
    }
    const matches = (node, query) => {
      if (!node || typeof node !== "object") return false;
      if (query && query.role !== undefined && String(node.role || "").toLowerCase() !== String(query.role).toLowerCase()) {
        return false;
      }
      if (query && query.tag !== undefined && String(node.tag || "").toLowerCase() !== String(query.tag).toLowerCase()) {
        return false;
      }
      if (query && query.name !== undefined) {
        const label = String(node.name || "");
        if (query.name instanceof RegExp) {
          if (!query.name.test(label)) return false;
        } else if (!label.toLowerCase().includes(String(query.name).toLowerCase())) {
          return false;
        }
      }
      return true;
    };
    const findAll = (query) => {
      const out = [];
      const vals = Object.values(snap.nodes);
      for (let i = 0; i < vals.length; i++) {
        if (matches(vals[i], query)) out.push(vals[i]);
      }
      return out;
    };
    const find = (query) => {
      const list = findAll(query);
      if (list.length <= 1 || !query || typeof query.name !== "string") {
        return list[0];
      }
      const exactName = query.name.trim().toLowerCase();
      for (let i = 0; i < list.length; i++) {
        if (String(list[i].name || "").trim().toLowerCase() === exactName) {
          return list[i];
        }
      }
      return list[0];
    };
    Object.defineProperties(snap, {
      find: { value: find, enumerable: false, configurable: false, writable: false },
      findAll: { value: findAll, enumerable: false, configurable: false, writable: false },
    });
    return snap;
  }

  function invokeHost(method, args, transform) {
    return new Promise((resolve, reject) => {
      let serialized;
      try {
        serialized = JSON.stringify(args === undefined ? null : args);
      } catch (err) {
        reject(new Error("Invalid arguments for page." + method + ": " + String(err && err.message ? err.message : err)));
        return;
      }
      hostDispatch(method, serialized, (ok, payload, errCode) => {
        if (ok) {
          try {
            const parsed = payload === undefined || payload === "" ? undefined : JSON.parse(payload);
            resolve(transform ? transform(parsed) : parsed);
          } catch (err) {
            reject(new Error("Failed to parse result for page." + method + ": " + String(err && err.message ? err.message : err)));
          }
        } else {
          const e = new Error(String(payload || "page." + method + " failed"));
          if (errCode) e.code = String(errCode);
          reject(e);
        }
      });
    });
  }

  const page = Object.create(null);
  page.goto = function goto(url, options) {
    return invokeHost("goto", { url, options });
  };
  page.snapshot = function snapshot(options) {
    return invokeHost("snapshot", options || {}, attachVmSnapshotHelpers);
  };
  page.act = function act(step, options) {
    return invokeHost("act", { step, options }, (receipt) => {
      if (receipt && receipt.snapshot) attachVmSnapshotHelpers(receipt.snapshot);
      return receipt;
    });
  };
  page.run = function run(steps, options) {
    return invokeHost("run", { steps, options }, (receipt) => {
      if (receipt && receipt.snapshot) attachVmSnapshotHelpers(receipt.snapshot);
      return receipt;
    });
  };
  page.click = function click(target, options) {
    return invokeHost("click", { target, options }, (receipt) => {
      if (receipt && receipt.snapshot) attachVmSnapshotHelpers(receipt.snapshot);
      return receipt;
    });
  };
  page.fill = function fill(target, value, options) {
    return invokeHost("fill", { target, value, options }, (receipt) => {
      if (receipt && receipt.snapshot) attachVmSnapshotHelpers(receipt.snapshot);
      return receipt;
    });
  };
  page.press = function press(key, targetOrOptions, maybeOptions) {
    let target;
    let options;
    if (typeof targetOrOptions === "string" || (targetOrOptions && typeof targetOrOptions === "object" && typeof targetOrOptions.ref === "string")) {
      target = targetOrOptions;
      options = maybeOptions;
    } else {
      options = targetOrOptions;
    }
    return invokeHost("press", { key, target, options }, (receipt) => {
      if (receipt && receipt.snapshot) attachVmSnapshotHelpers(receipt.snapshot);
      return receipt;
    });
  };
  page.scroll = function scroll(targetOrSpec, options) {
    return invokeHost("scroll", { targetOrSpec, options }, (receipt) => {
      if (receipt && receipt.snapshot) attachVmSnapshotHelpers(receipt.snapshot);
      return receipt;
    });
  };
  page.select = function select(target, value, options) {
    return invokeHost("select", { target, value, options }, (receipt) => {
      if (receipt && receipt.snapshot) attachVmSnapshotHelpers(receipt.snapshot);
      return receipt;
    });
  };
  page.extract = function extract(selectorOrSpec, options) {
    return invokeHost("extract", { selectorOrSpec, options });
  };
  page.detectHandoff = function detectHandoff() {
    return invokeHost("detectHandoff", {});
  };
  page.sleep = function sleep(ms) {
    return invokeHost("sleep", { ms });
  };
  Object.freeze(page);

  function formatLogArg(arg) {
    if (typeof arg === "string") return arg;
    if (arg === undefined) return "undefined";
    if (arg === null) return "null";
    if (typeof arg === "number" || typeof arg === "boolean" || typeof arg === "bigint") {
      return String(arg);
    }
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  }

  function log() {
    const parts = [];
    for (let i = 0; i < arguments.length; i++) {
      parts.push(formatLogArg(arguments[i]));
    }
    hostLog(parts.join(" "));
  }

  Object.defineProperty(globalThis, "page", {
    value: page,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(globalThis, "log", {
    value: log,
    writable: false,
    enumerable: true,
    configurable: false,
  });

  return function __settlePromise__(promise) {
    Promise.resolve(promise).then(
      (value) => {
        try {
          const encoded = JSON.stringify({ ok: true, value: value === undefined ? null : value, hasValue: value !== undefined });
          onComplete(true, encoded, "");
        } catch (err) {
          onComplete(false, String(err && err.message ? err.message : err), "runtime_error");
        }
      },
      (err) => {
        const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
        const code = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : "";
        onComplete(false, msg, code);
      },
    );
  };
})
`;

const WORKER_RUNNER_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const {
  code,
  bootstrapSource,
  maxResultBytes,
  maxRpcArgsBytes,
  maxLogs,
  maxLogEntryChars,
  timeoutMs,
} = workerData;

let nextCallId = 1;
let completed = false;
let logsSent = 0;
const pendingCalls = new Map();

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "rpc_reply") {
    const cb = pendingCalls.get(msg.callId);
    if (!cb) return;
    pendingCalls.delete(msg.callId);
    cb(Boolean(msg.ok), typeof msg.payload === "string" ? msg.payload : "", msg.errCode ? String(msg.errCode) : undefined);
  }
});

const hostDispatch = (method, argsJson, cb) => {
  if (completed) {
    cb(false, "script_settled", "runtime_error");
    return;
  }
  const argsText = typeof argsJson === "string" ? argsJson : "";
  const argBytes = Buffer.byteLength(argsText, "utf8");
  if (argBytes > maxRpcArgsBytes) {
    cb(false, "script_rpc_args_too_large: serialized arguments (" + argBytes + " bytes) exceeded " + maxRpcArgsBytes + " byte limit", "result_too_large");
    return;
  }
  const callId = nextCallId++;
  pendingCalls.set(callId, cb);
  parentPort.postMessage({
    type: "rpc",
    callId,
    method: String(method),
    argsJson: argsText,
  });
};

const hostLog = (entry) => {
  if (completed || logsSent >= maxLogs) return;
  logsSent += 1;
  const text = String(entry);
  const clipped = text.length > maxLogEntryChars ? text.slice(0, maxLogEntryChars) + "...[truncated]" : text;
  parentPort.postMessage({ type: "log", entry: clipped });
};

const onComplete = (ok, payload, errCode) => {
  if (completed) return;
  completed = true;
  if (!ok) {
    parentPort.postMessage({
      type: "complete",
      ok: false,
      error: String(payload || "script_failed"),
      errorCode: String(errCode || ""),
    });
    return;
  }
  const payloadText = typeof payload === "string" ? payload : "";
  const bytes = Buffer.byteLength(payloadText, "utf8");
  if (bytes > maxResultBytes) {
    parentPort.postMessage({
      type: "complete",
      ok: false,
      error: "script_result_too_large: serialized result (" + bytes + " bytes) exceeded " + maxResultBytes + " byte limit",
      errorCode: "result_too_large",
    });
    return;
  }
  parentPort.postMessage({
    type: "complete",
    ok: true,
    payload: payloadText,
  });
};

try {
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });
  const bootstrapScript = new vm.Script(bootstrapSource, {
    filename: "belljar-sandbox-bootstrap.js",
  });
  const bootstrapFn = bootstrapScript.runInContext(context, { timeout: 1000 });
  const settlePromise = bootstrapFn(hostDispatch, hostLog, onComplete);

  const wrappedSource = "(async () => {\\n\\"use strict\\";\\n" + code + "\\n})()";
  const userScript = new vm.Script(wrappedSource, {
    filename: "belljar-user-script.js",
    importModuleDynamically: () => {
      throw new Error("Dynamic import is disallowed in Belljar script sandbox");
    },
  });

  const userPromise = userScript.runInContext(context, {
    timeout: Math.max(1, timeoutMs),
  });
  settlePromise(userPromise);
} catch (error) {
  const msg = error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
  const rawCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
  onComplete(false, msg, rawCode);
}
`;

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

export async function executeSandboxedScript<T = unknown>(
  runtime: ScriptRuntimeTarget,
  code: string,
  options: ExecuteSandboxedScriptOptions = {},
): Promise<ScriptResult<T>> {
  const startedPerf = performance.now();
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
  const deadlineMs = Date.now() + timeoutMs;

  const logs: string[] = [];
  let opsExecuted = 0;
  let stopping = false;
  let settled = false;
  let abortedReason: { code: ScriptErrorCode; message: string } | null = null;
  const scriptAbortController = new AbortController();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeSleepRejectors = new Set<(err: Error) => void>();

  const cancelPendingSleeps = (message: string) => {
    for (const t of activeTimers) {
      clearTimeout(t);
    }
    activeTimers.clear();
    const rejectors = [...activeSleepRejectors];
    activeSleepRejectors.clear();
    for (const rej of rejectors) {
      rej(new Error(message));
    }
  };

  const makeFailure = (errorCode: ScriptErrorCode, error: string): ScriptResult<T> => ({
    ok: false,
    error,
    errorCode,
    logs: [...logs],
    opsExecuted,
    durationMs: Math.max(1, Math.round(performance.now() - startedPerf)),
  });

  if (options.signal?.aborted) {
    return makeFailure("lease_closed", "lease_closed: script cancelled before start");
  }

  // Reject static/dynamic import statements early as fail-closed defense-in-depth.
  if (/\bimport\s*\(/.test(code) || /\bimport\.meta\b/.test(code)) {
    return makeFailure("sandbox_violation", "Dynamic import is disallowed in Belljar script sandbox");
  }

  const checkNotAborted = (): void => {
    if (options.signal?.aborted) {
      throw Object.assign(new Error("lease_closed: lease ended during script execution"), {
        code: "lease_closed",
      });
    }
    if (abortedReason) {
      throw Object.assign(new Error(abortedReason.message), { code: abortedReason.code });
    }
    if (stopping || scriptAbortController.signal.aborted) {
      throw Object.assign(new Error("script_aborted: script execution cancelled"), { code: "runtime_error" });
    }
    if (Date.now() > deadlineMs) {
      throw Object.assign(new Error(`script_timeout: Script execution timed out after ${timeoutMs}ms`), {
        code: "timeout",
      });
    }
    options.assertAuthorized?.();
  };

  const chargeOps = (cost: number): void => {
    const safeCost = Math.max(1, Math.floor(cost));
    if (opsExecuted + safeCost > maxOps) {
      throw Object.assign(new Error(`script_max_ops_exceeded: limit is ${maxOps} ops per script`), {
        code: "max_ops_exceeded",
      });
    }
    opsExecuted += safeCost;
  };

  const assertStepAllowed = (step: ActionStep): void => {
    if (capability === "read" && step.op !== "extract") {
      throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
    }
    if (capability !== "full" && step.op === "eval") {
      throw Object.assign(new Error("capability_requires_full"), { code: "capability_denied" });
    }
  };

  const dispatchHostOp = async (method: string, args: unknown): Promise<unknown> => {
    checkNotAborted();
    const obj = isPlainRecord(args) ? args : {};
    const opSignal = scriptAbortController.signal;

    switch (method) {
      case "goto": {
        if (capability === "read") {
          throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
        }
        const url = typeof obj.url === "string" ? obj.url : "";
        if (!url) throw new Error("page.goto requires a non-empty url string");
        chargeOps(1);
        const navOpts = isPlainRecord(obj.options) ? (obj.options as NavigateOptions) : undefined;
        return runtime.goto(url, { ...(navOpts ?? {}), signal: opSignal });
      }
      case "snapshot": {
        chargeOps(1);
        const snapOpts = isPlainRecord(args) ? (args as SnapshotOptions) : undefined;
        return runtime.snapshot({ ...(snapOpts ?? {}), signal: opSignal });
      }
      case "act": {
        const step = obj.step as ActionStep | undefined;
        if (!step || typeof step !== "object" || typeof step.op !== "string") {
          throw new Error("page.act requires a valid step object");
        }
        assertStepAllowed(step);
        chargeOps(1);
        const actOpts = isPlainRecord(obj.options) ? (obj.options as ActOptions) : undefined;
        return runtime.act(step, { ...(actOpts ?? {}), signal: opSignal });
      }
      case "run": {
        const steps = Array.isArray(obj.steps) ? (obj.steps as ActionStep[]) : [];
        if (steps.length === 0) throw new Error("page.run requires a non-empty steps array");
        if (steps.length > WIRE_LIMITS.MAX_BATCH_STEPS) {
          throw new Error(`page.run exceeds max batch steps (${WIRE_LIMITS.MAX_BATCH_STEPS})`);
        }
        for (const step of steps) {
          assertStepAllowed(step);
        }
        chargeOps(steps.length);
        const runOpts = isPlainRecord(obj.options) ? (obj.options as BatchRunOptions) : undefined;
        return runtime.run(steps, { ...(runOpts ?? {}), signal: opSignal });
      }
      case "click": {
        if (capability === "read") {
          throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
        }
        const target = obj.target as string | undefined;
        if (!target) throw new Error("page.click requires a target");
        chargeOps(1);
        const actOpts = isPlainRecord(obj.options) ? (obj.options as ActOptions) : undefined;
        return runtime.act({ op: "click", target }, { ...(actOpts ?? {}), signal: opSignal });
      }
      case "fill": {
        if (capability === "read") {
          throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
        }
        const target = obj.target as string | undefined;
        const value = typeof obj.value === "string" ? obj.value : "";
        if (!target) throw new Error("page.fill requires a target");
        chargeOps(1);
        const actOpts = isPlainRecord(obj.options) ? (obj.options as ActOptions) : undefined;
        return runtime.act({ op: "fill", target, value }, { ...(actOpts ?? {}), signal: opSignal });
      }
      case "press": {
        if (capability === "read") {
          throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
        }
        const key = typeof obj.key === "string" ? obj.key : "";
        if (!key) throw new Error("page.press requires a key");
        chargeOps(1);
        const target = obj.target as string | undefined;
        const actOpts = isPlainRecord(obj.options) ? (obj.options as ActOptions) : undefined;
        return runtime.act(
          { op: "press", key, ...(target !== undefined ? { target } : {}) },
          { ...(actOpts ?? {}), signal: opSignal },
        );
      }
      case "scroll": {
        if (capability === "read") {
          throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
        }
        chargeOps(1);
        const spec = obj.targetOrSpec;
        const actOpts = isPlainRecord(obj.options) ? (obj.options as ActOptions) : undefined;
        let step: Extract<ActionStep, { op: "scroll" }>;
        if (typeof spec === "number") {
          step = { op: "scroll", deltaY: spec };
        } else if (typeof spec === "string") {
          step = { op: "scroll", target: spec, deltaY: 400 };
        } else if (isPlainRecord(spec)) {
          step = {
            op: "scroll",
            ...(spec.target !== undefined ? { target: spec.target as string } : {}),
            ...(typeof spec.y === "number" ? { y: spec.y } : {}),
            ...(typeof spec.deltaY === "number" ? { deltaY: spec.deltaY } : {}),
          };
        } else {
          step = { op: "scroll", deltaY: 400 };
        }
        return runtime.act(step, { ...(actOpts ?? {}), signal: opSignal });
      }
      case "select": {
        if (capability === "read") {
          throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
        }
        const target = obj.target as string | undefined;
        const value = typeof obj.value === "string" ? obj.value : "";
        if (!target) throw new Error("page.select requires a target");
        chargeOps(1);
        const actOpts = isPlainRecord(obj.options) ? (obj.options as ActOptions) : undefined;
        return runtime.act({ op: "select", target, value }, { ...(actOpts ?? {}), signal: opSignal });
      }
      case "extract": {
        chargeOps(1);
        const spec = obj.selectorOrSpec;
        const actOpts = isPlainRecord(obj.options) ? (obj.options as ActOptions) : undefined;
        let step: Extract<ActionStep, { op: "extract" }>;
        if (typeof spec === "string") {
          step = { op: "extract", selector: spec };
        } else if (isPlainRecord(spec)) {
          step = {
            op: "extract",
            ...(typeof spec.selector === "string" ? { selector: spec.selector } : {}),
            ...(isPlainRecord(spec.schema)
              ? { schema: spec.schema as Record<string, ExtractFieldSpec> }
              : {}),
            ...(typeof spec.all === "boolean" ? { all: spec.all } : {}),
          };
        } else {
          step = { op: "extract" };
        }
        const receipt = await runtime.act(step, { ...(actOpts ?? {}), signal: opSignal });
        return receipt.value ?? null;
      }
      case "detectHandoff": {
        chargeOps(1);
        return runtime.detectHandoff();
      }
      case "sleep": {
        chargeOps(1);
        const rawMs = typeof obj.ms === "number" && Number.isFinite(obj.ms) ? obj.ms : 0;
        const remaining = Math.max(0, deadlineMs - Date.now());
        const sleepMs = Math.max(0, Math.min(rawMs, remaining));
        if (sleepMs === 0) return null;
        await new Promise<void>((resolve, reject) => {
          const onReject = (err: Error) => {
            clearTimeout(t);
            activeTimers.delete(t);
            activeSleepRejectors.delete(onReject);
            reject(err);
          };
          const t = setTimeout(() => {
            activeTimers.delete(t);
            activeSleepRejectors.delete(onReject);
            resolve();
          }, sleepMs);
          t.unref?.();
          activeTimers.add(t);
          activeSleepRejectors.add(onReject);
        });
        checkNotAborted();
        return null;
      }
      default:
        throw new Error(`Unknown page method: ${method}`);
    }
  };

  return new Promise<ScriptResult<T>>((resolveResult) => {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let worker: Worker | null = null;
    let inFlightBrowserOp: Promise<void> | null = null;
    const queuedRpcCalls: QueuedRpcCall[] = [];

    const postRpcReply = (callId: number, ok: boolean, payload: string, errCode?: string): void => {
      if (stopping || !worker) return;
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
      if (stopping || inFlightBrowserOp !== null) return;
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
          const res = await dispatchHostOp(next.method, parsedArgs);
          if (stopping) return;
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
          if (stopping) return;
          const msg = err instanceof Error ? err.message : String(err);
          const rawCode =
            err && typeof err === "object" && "code" in err && typeof err.code === "string"
              ? err.code
              : undefined;
          postRpcReply(next.callId, false, msg, rawCode);
        } finally {
          inFlightBrowserOp = null;
          if (!stopping) {
            pumpRpcQueue();
          }
        }
      })();
      inFlightBrowserOp = opPromise;
    };

    const finish = (buildResult: () => ScriptResult<T>, abortReasonMessage?: string) => {
      if (stopping) return;
      stopping = true;
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onExternalAbort);
      // Drop any queued-but-not-yet-dispatched ops so they never touch the browser after stop/return.
      queuedRpcCalls.length = 0;
      const reasonMsg = abortReasonMessage ?? abortedReason?.message ?? "script_finished";
      cancelPendingSleeps(reasonMsg);
      if (!scriptAbortController.signal.aborted) {
        scriptAbortController.abort(new Error(reasonMsg));
      }

      const activeOp = inFlightBrowserOp;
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

    worker.on("message", (raw: unknown) => {
      if (stopping || !raw || typeof raw !== "object" || !("type" in raw)) return;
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
              opsExecuted,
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
      if (stopping) return;
      const msg = err instanceof Error ? err.message : String(err);
      const code = typeof err?.code === "string" ? err.code : undefined;
      finish(() => makeFailure(classifyScriptError(msg, code), msg), msg);
    });

    worker.on("exit", (exitCode: number) => {
      if (stopping) return;
      const msg =
        exitCode === 0
          ? "script_exited_without_result"
          : `script_worker_exited: worker exited unexpectedly with code ${exitCode}`;
      finish(() => makeFailure("runtime_error", msg), msg);
    });
  });
}
