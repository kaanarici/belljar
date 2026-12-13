// SPDX-License-Identifier: Apache-2.0
import { attachSnapshotHelpers } from "@belljar/contracts";
export const VM_BOOTSTRAP_SOURCE = `
(function __belljarBootstrap__(hostDispatch, hostLog, onComplete) {
  "use strict";

  const attachVmSnapshotHelpers = (${attachSnapshotHelpers.toString()});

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

export const WORKER_RUNNER_SOURCE = `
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
