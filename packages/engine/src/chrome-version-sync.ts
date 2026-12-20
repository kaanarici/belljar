// SPDX-License-Identifier: Apache-2.0
import { Worker } from "node:worker_threads";
import { signalProcessGroup } from "./process-group.ts";

const SYNC_PROBE_WORKER_CODE = `
const { workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const { sab, executablePath, timeoutMs } = workerData;
const ctrl = new Int32Array(sab, 0, 2);
const payload = new Uint8Array(sab, 8);
const finish = (obj) => {
  const bytes = Buffer.from(JSON.stringify(obj), "utf8");
  const len = Math.min(bytes.length, payload.length);
  payload.set(bytes.subarray(0, len));
  Atomics.store(ctrl, 0, len + 1);
  Atomics.notify(ctrl, 0);
};
let child;
try {
  child = spawn(executablePath, ["--version"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
} catch (error) {
  finish({ ok: false, code: error?.code, message: String(error?.message ?? error) });
  process.exit(0);
}
if (typeof child.pid === "number") Atomics.store(ctrl, 1, child.pid);
let stdout = "";
let stderr = "";
let settled = false;
const killGroup = () => {
  if (typeof child.pid === "number") {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
};
const timer = setTimeout(() => {
  if (settled) return;
  settled = true;
  killGroup();
  finish({ ok: false, code: "ETIMEDOUT", stderr });
}, timeoutMs);
timer.unref?.();
child.stdout?.on("data", (chunk) => {
  if (stdout.length < 4096) stdout += chunk.toString("utf8");
});
child.stderr?.on("data", (chunk) => {
  stderr = (stderr + chunk.toString("utf8")).slice(-2048);
});
child.once("error", (error) => {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  killGroup();
  finish({ ok: false, code: error?.code, message: String(error?.message ?? error), stderr });
});
child.once("close", (status, signal) => {
  killGroup();
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  finish({ ok: status === 0, status, signal, stdout, stderr });
});
`;

interface SyncProbeResult {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  status?: number | null;
  signal?: string | null;
  code?: string;
  message?: string;
}

/**
 * Runs `<executablePath> --version` synchronously in a detached process group via a worker thread
 * so a timeout or lingering descendant is SIGKILLed as a whole group.
 */
export function runChromeVersionProbeSync(executablePath: string, timeoutMs: number): string {
  const sab = new SharedArrayBuffer(8 + 16_384);
  const ctrl = new Int32Array(sab, 0, 2);
  const worker = new Worker(SYNC_PROBE_WORKER_CODE, {
    eval: true,
    workerData: { sab, executablePath, timeoutMs },
  });
  worker.unref();
  try {
    Atomics.wait(ctrl, 0, 0, timeoutMs + 500);
    const len = Atomics.load(ctrl, 0) - 1;
    if (len < 0) {
      const childPid = Atomics.load(ctrl, 1);
      if (childPid > 0) signalProcessGroup(childPid, "SIGKILL");
      throw Object.assign(new Error(`Chrome --version timed out after ${timeoutMs}ms`), {
        code: "ETIMEDOUT",
      });
    }
    const res = JSON.parse(Buffer.from(sab, 8, len).toString("utf8")) as SyncProbeResult;
    if (res.ok) return res.stdout ?? "";
    throw Object.assign(new Error(res.message ?? "Chrome --version failed"), {
      code: res.code,
      status: res.status ?? null,
      stderr: res.stderr ?? "",
    });
  } finally {
    void worker.terminate();
  }
}
