// SPDX-License-Identifier: Apache-2.0
// The thread a script runs in, as source: threads and contexts are made from text. Between the script and this
// thread go only strings, because an object from outside would lead the script out of its context.
import { attachSnapshotHelpers } from "@belljar/contracts";

const INSIDE = `(ask, log, done, failed) => {
  "use strict";
  const attach = (${attachSnapshotHelpers});
  const helpers = (snapshot) =>
    attach(snapshot, (message) => Object.assign(new Error(message), { reason: "ambiguous_ref" }));
  const withHelpers = (receipt) => {
    if (receipt?.snapshot) helpers(receipt.snapshot);
    return receipt;
  };
  const call = (method, args = {}, read = withHelpers) =>
    new Promise((resolve, reject) => {
      ask(method, JSON.stringify(args), (value, error, code) => {
        if (error === undefined) resolve(read(value === undefined ? undefined : JSON.parse(value)));
        else reject(Object.assign(new Error(error), { code }));
      });
    });
  const isTarget = (value) => typeof value === "string" || typeof value?.ref === "string";
  const page = Object.freeze({
    __proto__: null,
    goto: (url, options) => call("goto", { url, options }),
    snapshot: (options) => call("snapshot", { options }, helpers),
    act: (step, options) => call("act", { step, options }),
    run: (steps, options) => call("run", { steps, options }),
    click: (target, options) => call("click", { target, options }),
    fill: (target, value, options) => call("fill", { target, value, options }),
    select: (target, value, options) => call("select", { target, value, options }),
    press: (key, target, options) =>
      call("press", isTarget(target) ? { key, target, options } : { key, options: target }),
    scroll: (spec, options) => call("scroll", { spec, options }),
    extract: (spec, options) => call("extract", { spec, options }),
    detectHandoff: () => call("detectHandoff"),
    sleep: (ms) => call("sleep", { ms }),
  });
  const show = (value) => {
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };
  Object.defineProperties(globalThis, {
    page: { value: page, enumerable: true },
    log: { value: (...values) => log(values.map(show).join(" ")), enumerable: true },
  });
  return (work) =>
    work.then((value) => JSON.stringify(value)).then(done, (error) =>
      failed(String(error?.message ?? error), String(error?.code ?? "")),
    );
}`;

export const SCRIPT_WORKER = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const { code, timeoutMs, maxResultBytes, maxArgsBytes } = workerData;
const asked = new Map();
let calls = 0;
let hasEnded = false;
const end = (message) => {
  if (!hasEnded) parentPort.postMessage(message);
  hasEnded = true;
};
const failed = (error, code) => end({ error, code });
const isTooLarge = (json, limit) => json !== undefined && Buffer.byteLength(json) > limit;
const done = (json) =>
  isTooLarge(json, maxResultBytes)
    ? failed("script_result_too_large: more than " + maxResultBytes + " bytes", "result_too_large")
    : end({ done: json });
const ask = (method, args, settle) => {
  if (isTooLarge(args, maxArgsBytes))
    return settle(undefined, "script_rpc_args_too_large: more than " + maxArgsBytes + " bytes", "result_too_large");
  asked.set(++calls, settle);
  parentPort.postMessage({ call: calls, method, args });
};
const log = (line) => {
  if (!hasEnded) parentPort.postMessage({ log: line });
};
parentPort.on("message", ({ call, value, error, code }) => {
  const settle = asked.get(call);
  asked.delete(call);
  settle(value, error, code);
});
try {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const settle = new vm.Script(${JSON.stringify(INSIDE)}).runInContext(context)(ask, log, done, failed);
  const importModuleDynamically = () => {
    throw new Error("Dynamic import is disallowed in Belljar script sandbox");
  };
  const script = new vm.Script("(async () => {\\n\\"use strict\\";\\n" + code + "\\n})()", { importModuleDynamically });
  settle(script.runInContext(context, { timeout: timeoutMs }));
} catch (error) {
  failed(String(error?.message ?? error), String(error?.code ?? ""));
}
`;
