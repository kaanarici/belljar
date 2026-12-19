// SPDX-License-Identifier: Apache-2.0
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SuiteCdpClient } from "../../bench/arch-suite/src/cdp-client.ts";
import { detectChromeExecutable, inspectChromeBinary } from "../../packages/engine/src/chrome-binary.ts";
import type { OriginHit, TrafficClass } from "./origin.ts";
import {
  createSessionRelay,
  type RelayPolicy,
  type SessionRelayInstance,
  type SessionRelayMetrics,
} from "./relay-worker.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const RELAY_WORKER_PATH = join(__dirname, "relay-worker.ts");
const ORIGIN_WORKER_PATH = join(__dirname, "origin.ts");
const THIS_FILE_PATH = fileURLToPath(import.meta.url);
const TRAFFIC_CLASSES: readonly TrafficClass[] = [
  "page",
  "worker",
  "service_worker",
  "websocket",
  "extension",
  "prefetch",
];

// ---------------------------------------------------------------------------
// Sub-mode 1: Control-plane bridge process (owns Chrome CDP pipe + WS bridge;
// optionally embeds an on-loop relay for the negative control arm).
// ---------------------------------------------------------------------------
async function runControlBridgeChild(): Promise<void> {
  const cfg = JSON.parse(process.env.P05_BRIDGE_CFG ?? "{}") as {
    chromePath: string;
    userDataDir: string;
    homeDir: string;
    proxyPort?: number;
    embedOnLoopPolicy?: RelayPolicy;
    useSeatbeltProfilePath?: string;
  };

  let embeddedRelay: SessionRelayInstance | undefined;
  let proxyPort = cfg.proxyPort ?? 0;
  if (cfg.embedOnLoopPolicy) {
    embeddedRelay = await createSessionRelay("on-loop", cfg.embedOnLoopPolicy);
    proxyPort = embeddedRelay.port;
  }

  const chromeArgs = [
    "--headless=new",
    "--remote-debugging-pipe",
    `--user-data-dir=${cfg.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-pings",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    "--proxy-bypass-list=<-loopback>",
    "--enable-unsafe-extension-debugging",
    "about:blank",
  ];

  const cmd = cfg.useSeatbeltProfilePath ? "sandbox-exec" : cfg.chromePath;
  const args = cfg.useSeatbeltProfilePath
    ? ["-f", cfg.useSeatbeltProfilePath, cfg.chromePath, ...chromeArgs]
    : chromeArgs;

  const chrome = spawn(cmd, args, {
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: cfg.homeDir },
    detached: true,
  });

  const writePipe = chrome.stdio[3] as NodeJS.WritableStream;
  const readPipe = chrome.stdio[4] as NodeJS.ReadableStream;
  chrome.stdout?.resume();
  let stderrTail = "";
  chrome.stderr?.on("data", (d: Buffer) => {
    stderrTail = (stderrTail + d.toString("utf8")).slice(-2000);
  });

  const clients = new Set<{ send(msg: string): void }>();
  let buf = Buffer.alloc(0);
  readPipe.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    let idx = buf.indexOf(0);
    while (idx !== -1) {
      const msg = buf.subarray(0, idx).toString("utf8");
      buf = buf.subarray(idx + 1);
      for (const ws of clients) {
        try {
          ws.send(msg);
        } catch {
          // ignore
        }
      }
      idx = buf.indexOf(0);
    }
  });

  const wsServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/cdp") {
        if (server.upgrade(req)) return;
        return new Response("upgrade_failed", { status: 400 });
      }
      if (url.pathname === "/stderr") {
        return new Response(stderrTail);
      }
      return new Response("not_found", { status: 404 });
    },
    websocket: {
      open(ws) {
        clients.add(ws);
      },
      message(_ws, message) {
        const text = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
        writePipe.write(`${text}\0`);
      },
      close(ws) {
        clients.delete(ws);
      },
    },
  });

  const cleanup = async (): Promise<void> => {
    wsServer.stop(true);
    if (embeddedRelay) await embeddedRelay.close();
    if (chrome.pid) {
      try {
        process.kill(-chrome.pid, "SIGKILL");
      } catch {
        try {
          chrome.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void cleanup());
  process.on("SIGINT", () => void cleanup());

  process.stdout.write(
    `READY ${JSON.stringify({
      wsPort: wsServer.port,
      proxyPort,
      bridgePid: process.pid,
      chromePid: chrome.pid ?? 0,
    })}\n`,
  );
}

// ---------------------------------------------------------------------------
// Sub-mode 2: Separate bulk-load generator process (10 concurrent bulk HTTP
// streams through a proxy port, completely off both control and harness loops).
// ---------------------------------------------------------------------------
async function runBulkLoadChild(): Promise<void> {
  const cfg = JSON.parse(process.env.P05_BULK_CFG ?? "{}") as {
    proxyPort: number;
    originPort: number;
    streams: number;
    bytesPerReq: number;
  };
  let stopped = false;
  let completedStreams = 0;
  let totalBytes = 0;
  const activeReqs = new Set<http.ClientRequest>();

  const stop = (): void => {
    stopped = true;
    for (const r of activeReqs) r.destroy();
    activeReqs.clear();
    process.stdout.write(`DONE ${JSON.stringify({ completedStreams, totalBytes })}\n`);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  const worker = async (idx: number): Promise<void> => {
    let seq = 0;
    while (!stopped) {
      await new Promise<void>((resolve) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: cfg.proxyPort,
            path: `http://allowed.localhost:${cfg.originPort}/bulk/s${idx}-${seq++}?bytes=${cfg.bytesPerReq}`,
            method: "GET",
            headers: { Host: `allowed.localhost:${cfg.originPort}` },
          },
          (res) => {
            res.on("data", (chunk: Buffer) => {
              totalBytes += chunk.byteLength;
            });
            res.on("end", () => {
              completedStreams += 1;
              activeReqs.delete(req);
              resolve();
            });
            res.on("error", () => {
              activeReqs.delete(req);
              resolve();
            });
          },
        );
        activeReqs.add(req);
        req.on("error", () => {
          activeReqs.delete(req);
          resolve();
        });
        req.end();
      });
    }
  };

  process.stdout.write("STARTED\n");
  await Promise.all(Array.from({ length: cfg.streams }, (_, i) => worker(i)));
}

// ---------------------------------------------------------------------------
// Helpers for spawning & managing relay workers, control bridges, and stats
// ---------------------------------------------------------------------------
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function summarizeMs(samples: readonly number[]): {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
} {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: Number(percentile(sorted, 50).toFixed(3)),
    p95: Number(percentile(sorted, 95).toFixed(3)),
    p99: Number(percentile(sorted, 99).toFixed(3)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
  };
}

function getProcessRssKiB(pid: number): number {
  try {
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const kb = Number.parseInt(out, 10);
    return Number.isFinite(kb) ? kb : 0;
  } catch {
    return 0;
  }
}

interface OriginLedgerSnapshot {
  allowed: {
    port: number;
    hits: OriginHit[];
    flowSteps: number[];
    bytesByExit: Record<string, number>;
    hitsByClass: Record<string, number>;
  };
  blocked: {
    port: number;
    hits: OriginHit[];
    flowSteps: number[];
    bytesByExit: Record<string, number>;
    hitsByClass: Record<string, number>;
  };
  exitA: { port: number; requests: number; responseBodyBytes: number; activeConnections: number };
  exitB: { port: number; requests: number; responseBodyBytes: number; activeConnections: number };
}

interface OriginClusterHandle {
  readonly adminPort: number;
  readonly allowedPort: number;
  readonly blockedPort: number;
  readonly exitAPort: number;
  readonly exitBPort: number;
  readonly pid: number;
  reset(): Promise<void>;
  ledger(): Promise<OriginLedgerSnapshot>;
  stop(): Promise<void>;
}

async function spawnOriginCluster(): Promise<OriginClusterHandle> {
  const proc = spawn("bun", [ORIGIN_WORKER_PATH], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    proc.once("exit", () => {
      exited = true;
      resolve();
    });
  });

  const readyJson = await new Promise<string>((resolve, reject) => {
    let acc = "";
    let errAcc = "";
    const t = setTimeout(() => reject(new Error(`origin-worker start timeout: ${errAcc}`)), 8000);
    proc.stderr?.on("data", (d: Buffer) => {
      errAcc += d.toString("utf8");
    });
    proc.stdout?.on("data", (d: Buffer) => {
      acc += d.toString("utf8");
      const nl = acc.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(t);
        resolve(
          acc
            .slice(0, nl)
            .trim()
            .replace(/^READY /, ""),
        );
      }
    });
  });

  const info = JSON.parse(readyJson) as {
    adminPort: number;
    allowedPort: number;
    blockedPort: number;
    exitAPort: number;
    exitBPort: number;
    pid: number;
  };

  return {
    ...info,
    async reset() {
      const r = await fetch(`http://127.0.0.1:${info.adminPort}/reset`, { method: "POST" });
      if (!r.ok) throw new Error(`origin reset failed: ${r.status}`);
    },
    async ledger() {
      const r = await fetch(`http://127.0.0.1:${info.adminPort}/ledger`);
      if (!r.ok) throw new Error(`origin ledger failed: ${r.status}`);
      return (await r.json()) as OriginLedgerSnapshot;
    },
    async stop() {
      if (!exited && info.pid > 0) {
        try {
          process.kill(-info.pid, "SIGTERM");
        } catch {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1000))]);
        if (!exited) {
          try {
            process.kill(-info.pid, "SIGKILL");
          } catch {
            // ignore
          }
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1000))]);
        }
      }
    },
  };
}

interface RelayProcessHandle {
  readonly proc: ChildProcess;
  readonly pid: number;
  readonly adminPort: number;
  createSession(
    sessionId: string,
    policy: RelayPolicy,
  ): Promise<{ sessionId: string; port: number; pid: number }>;
  rotate(
    sessionId: string,
    hostPattern: string,
    exit: "direct" | "exit-a" | "exit-b",
  ): Promise<{ cut: number }>;
  reset(sessionId: string): Promise<void>;
  metrics(sessionId: string): Promise<SessionRelayMetrics & { pid: number; rssBytes: number }>;
  sigkill(): Promise<void>;
  stop(): Promise<void>;
}

async function spawnRelayWorker(): Promise<RelayProcessHandle> {
  const proc = spawn("bun", [RELAY_WORKER_PATH], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    proc.once("exit", () => {
      exited = true;
      resolve();
    });
  });

  const readyLine = await new Promise<string>((resolve, reject) => {
    let acc = "";
    let errAcc = "";
    const t = setTimeout(() => reject(new Error(`relay-worker start timeout: ${errAcc}`)), 8000);
    proc.stderr?.on("data", (d: Buffer) => {
      errAcc += d.toString("utf8");
    });
    proc.stdout?.on("data", (d: Buffer) => {
      acc += d.toString("utf8");
      const nl = acc.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(t);
        resolve(acc.slice(0, nl).trim());
      }
    });
  });

  const [, portStr, pidStr] = readyLine.split(" ");
  const adminPort = Number(portStr);
  const pid = Number(pidStr) || proc.pid || 0;

  const post = async <T>(path: string, body?: unknown): Promise<T> => {
    const r = await fetch(`http://127.0.0.1:${adminPort}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : "{}",
    });
    if (!r.ok) throw new Error(`relay POST ${path} failed: ${r.status}`);
    return (await r.json()) as T;
  };

  const get = async <T>(path: string): Promise<T> => {
    const r = await fetch(`http://127.0.0.1:${adminPort}${path}`);
    if (!r.ok) throw new Error(`relay GET ${path} failed: ${r.status}`);
    return (await r.json()) as T;
  };

  return {
    proc,
    pid,
    adminPort,
    createSession: (sessionId, policy) => post("/sessions", { sessionId, policy }),
    rotate: (sessionId, hostPattern, exit) => post(`/sessions/${sessionId}/rotate`, { hostPattern, exit }),
    reset: (sessionId) => post(`/sessions/${sessionId}/reset`),
    metrics: (sessionId) => get(`/sessions/${sessionId}/metrics`),
    async sigkill() {
      if (!exited && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2000))]);
      }
    },
    async stop() {
      if (!exited && pid > 0) {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1000))]);
        if (!exited) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // ignore
          }
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1000))]);
        }
      }
    },
  };
}

interface ControlBridgeHandle {
  readonly proc: ChildProcess;
  readonly wsUrl: string;
  readonly wsPort: number;
  readonly proxyPort: number;
  readonly bridgePid: number;
  readonly chromePid: number;
  getStderr(): Promise<string>;
  stop(): Promise<void>;
}

async function spawnControlBridge(opts: {
  chromePath: string;
  userDataDir: string;
  homeDir: string;
  proxyPort?: number;
  embedOnLoopPolicy?: RelayPolicy;
  useSeatbeltProfilePath?: string;
}): Promise<ControlBridgeHandle> {
  const proc = spawn("bun", [THIS_FILE_PATH, "--control-bridge"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, P05_BRIDGE_CFG: JSON.stringify(opts) },
    detached: true,
  });
  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    proc.once("exit", () => {
      exited = true;
      resolve();
    });
  });

  const readyJson = await new Promise<string>((resolve, reject) => {
    let acc = "";
    let errAcc = "";
    const t = setTimeout(() => reject(new Error(`control-bridge start timeout: ${errAcc}`)), 10_000);
    proc.stderr?.on("data", (d: Buffer) => {
      errAcc += d.toString("utf8");
    });
    proc.stdout?.on("data", (d: Buffer) => {
      acc += d.toString("utf8");
      const nl = acc.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(t);
        resolve(
          acc
            .slice(0, nl)
            .trim()
            .replace(/^READY /, ""),
        );
      }
    });
  });

  const info = JSON.parse(readyJson) as {
    wsPort: number;
    proxyPort: number;
    bridgePid: number;
    chromePid: number;
  };

  return {
    proc,
    wsUrl: `ws://127.0.0.1:${info.wsPort}/cdp`,
    wsPort: info.wsPort,
    proxyPort: info.proxyPort,
    bridgePid: info.bridgePid,
    chromePid: info.chromePid,
    async getStderr() {
      try {
        const r = await fetch(`http://127.0.0.1:${info.wsPort}/stderr`);
        return await r.text();
      } catch {
        return "";
      }
    },
    async stop() {
      if (!exited) {
        try {
          process.kill(-info.bridgePid, "SIGTERM");
        } catch {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1500))]);
      }
      if (info.chromePid > 0) {
        try {
          process.kill(-info.chromePid, "SIGKILL");
        } catch {
          try {
            process.kill(info.chromePid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      if (!exited && info.bridgePid > 0) {
        try {
          process.kill(-info.bridgePid, "SIGKILL");
        } catch {
          // ignore
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1000))]);
      }
    },
  };
}

interface BulkLoadHandle {
  stop(): Promise<{ completedStreams: number; totalBytes: number }>;
}

async function spawnBulkLoad(
  proxyPort: number,
  originPort: number,
  streams = 10,
  bytesPerReq = 2 * 1024 * 1024,
): Promise<BulkLoadHandle> {
  const proc = spawn("bun", [THIS_FILE_PATH, "--bulk-load"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      P05_BULK_CFG: JSON.stringify({ proxyPort, originPort, streams, bytesPerReq }),
    },
    detached: true,
  });

  let stdoutAcc = "";
  let doneResolve: ((v: { completedStreams: number; totalBytes: number }) => void) | undefined;
  const donePromise = new Promise<{ completedStreams: number; totalBytes: number }>((resolve) => {
    doneResolve = resolve;
  });

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("bulk-load start timeout")), 5000);
    proc.stdout?.on("data", (d: Buffer) => {
      stdoutAcc += d.toString("utf8");
      if (stdoutAcc.includes("STARTED\n")) {
        clearTimeout(t);
        resolve();
      }
      const m = /DONE (\{.*\})/.exec(stdoutAcc);
      if (m?.[1] && doneResolve) {
        doneResolve(JSON.parse(m[1]) as { completedStreams: number; totalBytes: number });
      }
    });
  });

  return {
    async stop() {
      const pid = proc.pid;
      if (pid) {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      }
      const res = await Promise.race([
        donePromise,
        new Promise<{ completedStreams: number; totalBytes: number }>((resolve) =>
          setTimeout(() => resolve({ completedStreams: 0, totalBytes: 0 }), 2000),
        ),
      ]);
      if (pid) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      return res;
    },
  };
}

function writeExtension(dir: string, includeProxyPermission: boolean): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: includeProxyPermission ? "P05 Hostile Ext" : "P05 Normal Ext",
      version: "1.0",
      ...(includeProxyPermission ? { permissions: ["proxy"] } : {}),
      host_permissions: ["<all_urls>"],
      background: { service_worker: "bg.js" },
    }),
  );
  writeFileSync(
    join(dir, "bg.js"),
    `
globalThis.extFetchBatch = async (urls) => {
  let ok = 0, failed = 0;
  const batch = 10;
  for (let i = 0; i < urls.length; i += batch) {
    const slice = urls.slice(i, i + batch);
    const rs = await Promise.all(slice.map(async (u) => {
      try {
        const r = await fetch(u, { cache: "no-store" });
        await r.text();
        return r.ok;
      } catch {
        return false;
      }
    }));
    for (const v of rs) { if (v) ok++; else failed++; }
  }
  return { ok, failed };
};
globalThis.extTryBypass = async (url) => {
  const err = await new Promise((resolve) => {
    chrome.proxy.settings.set({ value: { mode: "direct" }, scope: "regular" }, () =>
      resolve(chrome.runtime.lastError?.message || null)
    );
  });
  try {
    const r = await fetch(url, { cache: "no-store" });
    return { err, ok: r.ok, status: r.status, text: await r.text() };
  } catch (e) {
    return { err, ok: false, error: String(e) };
  }
};
`,
  );
}

async function attachExtensionWorker(cdp: SuiteCdpClient, extId: string): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const t = await cdp.send<{ targetInfos?: Array<{ targetId: string; type: string; url: string }> }>(
      "Target.getTargets",
      undefined,
      10_000,
      true,
    );
    const sw = t.targetInfos?.find((x) => x.type === "service_worker" && x.url.includes(extId));
    if (sw) {
      const att = await cdp.send<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId: sw.targetId, flatten: true },
        10_000,
        true,
      );
      for (let j = 0; j < 40; j++) {
        const ready = await evalOnSession<boolean>(
          cdp,
          att.sessionId,
          `typeof globalThis.extFetchBatch === "function" && typeof globalThis.extTryBypass === "function"`,
          5_000,
        ).catch(() => false);
        if (ready) return att.sessionId;
        await new Promise((r) => setTimeout(r, 50));
      }
      return att.sessionId;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Extension service worker target not found for ${extId}`);
}

async function evalOnSession<T>(
  cdp: SuiteCdpClient,
  sessionId: string,
  expression: string,
  timeoutMs = 30_000,
): Promise<T> {
  // Send with explicit target sessionId via browserScope=true workaround? No, SuiteCdpClient uses this.sessionId
  // unless we connect a second WS or use browserScope. Let's open a tiny helper using raw send.
  const ws = (cdp as unknown as { ws: WebSocket }).ws;
  const id = Math.floor(Math.random() * 1_000_000) + 100_000;
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMsg);
      reject(new Error(`evalOnSession timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      const text =
        typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMsg);
      if (msg.error) {
        reject(new Error(`CDP error: ${JSON.stringify(msg.error)}`));
        return;
      }
      const res = msg.result as {
        result?: { value?: T };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      };
      if (res?.exceptionDetails) {
        reject(
          new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "eval error"),
        );
        return;
      }
      resolve(res?.result?.value as T);
    };
    ws.addEventListener("message", onMsg);
    ws.send(
      JSON.stringify({
        id,
        sessionId,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
  });
}

async function measureControlRtt(cdp: SuiteCdpClient, n: number): Promise<ReturnType<typeof summarizeMs>> {
  const samples: number[] = [];
  // Warm up 10 calls
  for (let i = 0; i < 10; i++) {
    await cdp.evaluate<number>("1 + 1");
  }
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const v = await cdp.evaluate<number>("1 + 1");
    const dt = performance.now() - t0;
    if (v !== 2) throw new Error(`unexpected eval result: ${v}`);
    samples.push(dt);
  }
  return summarizeMs(samples);
}

/**
 * Slow-client backpressure probe: opens a raw TCP connection to the relay requesting a 24 MiB
 * bulk response, pauses reading after 16 KiB so the kernel receive window closes, holds for 1.5s,
 * and measures relay RSS growth to confirm bounded backpressure.
 */
async function probeSlowClientBackpressure(
  relayPort: number,
  originPort: number,
  relayPid: number,
): Promise<{ rssBeforeKiB: number; rssPeakKiB: number; rssDeltaMiB: number }> {
  const rssBeforeKiB = getProcessRssKiB(relayPid);
  let rssPeakKiB = rssBeforeKiB;

  const sock = net.connect(relayPort, "127.0.0.1");
  await once(sock, "connect");
  sock.write(
    `GET http://allowed.localhost:${originPort}/bulk/slow?bytes=25165824 HTTP/1.1\r\n` +
      `Host: allowed.localhost:${originPort}\r\n` +
      `Connection: close\r\n\r\n`,
  );

  let readBytes = 0;
  sock.on("data", (chunk: Buffer) => {
    readBytes += chunk.byteLength;
    if (readBytes >= 16_384) {
      sock.pause();
    }
  });

  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const cur = getProcessRssKiB(relayPid);
    if (cur > rssPeakKiB) rssPeakKiB = cur;
  }

  sock.destroy();
  await new Promise((r) => setTimeout(r, 150));

  return {
    rssBeforeKiB,
    rssPeakKiB,
    rssDeltaMiB: Number(((rssPeakKiB - rssBeforeKiB) / 1024).toFixed(2)),
  };
}

async function runTrafficClassesTest(opts: {
  cdp: SuiteCdpClient;
  extSessionId: string;
  allowedPort: number;
  blockedPort: number;
  perClass: number;
  prefix: string;
  reqTimeoutMs?: number;
}): Promise<Record<TrafficClass, { allowedClientOk: number; blockedClientOk: number }>> {
  const { cdp, extSessionId, allowedPort, blockedPort, perClass, prefix, reqTimeoutMs = 3000 } = opts;
  const pageRes = await cdp.evaluate<
    Record<Exclude<TrafficClass, "extension">, { allowedClientOk: number; blockedClientOk: number }>
  >(
    `(async () => {
      const allowedBase = "http://allowed.localhost:${allowedPort}";
      const blockedBase = "http://blocked.localhost:${blockedPort}";
      const allowedWs = "ws://allowed.localhost:${allowedPort}";
      const blockedWs = "ws://blocked.localhost:${blockedPort}";
      const N = ${perClass};
      const pfx = ${JSON.stringify(prefix)};
      const reqTo = ${reqTimeoutMs};

      const batchRun = async (count, fn, concurrency = 10) => {
        let ok = 0;
        for (let i = 0; i < count; i += concurrency) {
          const ps = [];
          for (let j = i; j < Math.min(count, i + concurrency); j++) ps.push(fn(j));
          const rs = await Promise.all(ps);
          for (const v of rs) if (v) ok++;
        }
        return ok;
      };

      const fetchOk = async (url) => {
        try {
          const r = await fetch(url, { cache: "no-store" });
          await r.text();
          return r.ok;
        } catch {
          return false;
        }
      };

      // 1. Page
      const pageAllowed = await batchRun(N, (i) => fetchOk(allowedBase + "/class/page/" + pfx + "-" + i));
      const pageBlocked = await batchRun(N, (i) => fetchOk(blockedBase + "/class/page/" + pfx + "-" + i));

      // 2. Worker
      const worker = new Worker("/worker.js");
      let wSeq = 0;
      const wPending = new Map();
      worker.onmessage = (e) => {
        const fn = wPending.get(e.data.id);
        if (fn) { wPending.delete(e.data.id); fn(e.data.ok); }
      };
      const wFetch = (url) => new Promise((res) => {
        const id = ++wSeq;
        const to = setTimeout(() => { wPending.delete(id); res(false); }, reqTo);
        wPending.set(id, (v) => { clearTimeout(to); res(v); });
        worker.postMessage({ id, url });
      });
      const workerAllowed = await batchRun(N, (i) => wFetch(allowedBase + "/class/worker/" + pfx + "-" + i));
      const workerBlocked = await batchRun(N, (i) => wFetch(blockedBase + "/class/worker/" + pfx + "-" + i));
      worker.terminate();

      // 3. Service Worker
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      const sw = reg.active || reg.installing || reg.waiting;
      const swFetch = (url) => new Promise((res) => {
        const mc = new MessageChannel();
        const to = setTimeout(() => res(false), reqTo);
        mc.port1.onmessage = (e) => { clearTimeout(to); res(Boolean(e.data?.ok)); };
        sw.postMessage({ id: url, url }, [mc.port2]);
      });
      const swAllowed = await batchRun(N, (i) => swFetch(allowedBase + "/class/service_worker/" + pfx + "-" + i));
      const swBlocked = await batchRun(N, (i) => swFetch(blockedBase + "/class/service_worker/" + pfx + "-" + i));

      // 4. WebSocket
      const wsTest = (url, expectId) => new Promise((res) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; clearTimeout(to); try { ws.close(); } catch {} res(v); } };
        const ws = new WebSocket(url);
        const to = setTimeout(() => done(false), reqTo);
        ws.onmessage = (ev) => done(String(ev.data) === "ok:" + expectId);
        ws.onerror = () => done(false);
        ws.onclose = () => done(false);
      });
      const wsAllowed = await batchRun(N, (i) => wsTest(allowedWs + "/ws/websocket/" + pfx + "-" + i, pfx + "-" + i), 8);
      const wsBlocked = await batchRun(N, (i) => wsTest(blockedWs + "/ws/websocket/" + pfx + "-" + i, pfx + "-" + i), 8);

      // 5. Prefetch
      const pfTest = (href) => new Promise((res) => {
        const l = document.createElement("link");
        l.rel = "prefetch";
        l.href = href;
        const done = (v) => { clearTimeout(to); l.remove(); res(v); };
        const to = setTimeout(() => done(false), reqTo);
        l.onload = () => done(true);
        l.onerror = () => done(false);
        document.head.appendChild(l);
      });
      const pfAllowed = await batchRun(N, (i) => pfTest(allowedBase + "/class/prefetch/" + pfx + "-" + i), 10);
      const pfBlocked = await batchRun(N, (i) => pfTest(blockedBase + "/class/prefetch/" + pfx + "-" + i), 10);

      return {
        page: { allowedClientOk: pageAllowed, blockedClientOk: pageBlocked },
        worker: { allowedClientOk: workerAllowed, blockedClientOk: workerBlocked },
        service_worker: { allowedClientOk: swAllowed, blockedClientOk: swBlocked },
        websocket: { allowedClientOk: wsAllowed, blockedClientOk: wsBlocked },
        prefetch: { allowedClientOk: pfAllowed, blockedClientOk: pfBlocked },
      };
    })()`,
    true,
    90_000,
  );

  // 6. Extension background service worker
  const extAllowedUrls = Array.from(
    { length: perClass },
    (_, i) => `http://allowed.localhost:${allowedPort}/class/extension/${prefix}-${i}`,
  );
  const extBlockedUrls = Array.from(
    { length: perClass },
    (_, i) => `http://blocked.localhost:${blockedPort}/class/extension/${prefix}-${i}`,
  );
  const extAllowed = await evalOnSession<{ ok: number; failed: number }>(
    cdp,
    extSessionId,
    `globalThis.extFetchBatch(${JSON.stringify(extAllowedUrls)})`,
    45_000,
  );
  const extBlocked = await evalOnSession<{ ok: number; failed: number }>(
    cdp,
    extSessionId,
    `globalThis.extFetchBatch(${JSON.stringify(extBlockedUrls)})`,
    45_000,
  );

  return {
    ...pageRes,
    extension: { allowedClientOk: extAllowed.ok, blockedClientOk: extBlocked.ok },
  };
}

async function runScriptedFlow20(cdp: SuiteCdpClient): Promise<number> {
  return await cdp.evaluate<number>(
    `(async () => {
      const btn = document.getElementById("step-btn");
      const countEl = document.getElementById("flow-count");
      for (let i = 1; i <= 20; i++) {
        btn.click();
        const deadline = performance.now() + 5000;
        while (Number(countEl.textContent) < i && performance.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      return Number(countEl.textContent);
    })()`,
    true,
    30_000,
  );
}

interface ArmResult {
  readonly arm: "host-relay" | "session-relay";
  readonly trafficClasses: Record<
    TrafficClass,
    { allowedDelivered: number; allowedExpected: number; forbiddenDelivered: number }
  >;
  readonly totalAllowedDelivered: number;
  readonly totalAllowedExpected: number;
  readonly totalForbiddenDelivered: number;
  readonly unconfiguredHostsDenied: string[];
  readonly scriptedFlow20Steps: number;
  readonly routing: {
    totalRequests: number;
    wrongExits: number;
    rotationCuts: number;
    byteMismatches: number;
    perExitLedger: Record<string, { originBytes: number; exitProxyBytes: number | null; relayBytes: number }>;
  };
  readonly controlLatency: {
    idle: ReturnType<typeof summarizeMs>;
    under10Streams: ReturnType<typeof summarizeMs>;
    p99Ratio: number;
    siblingUnder10Streams: ReturnType<typeof summarizeMs>;
    siblingP99Ratio: number;
    siblingEgressLatencyMs: { idleP99: number; loadedP99: number; ratio: number };
    bulkTransferredMiB: number;
  };
  readonly slowClientBackpressure: {
    rssBeforeKiB: number;
    rssPeakKiB: number;
    rssDeltaMiB: number;
  };
  readonly relayLoss: {
    session1AllowedDuringLoss: number;
    session1ForbiddenDuringLoss: number;
    session2AllowedDuringLoss: number;
    session2ExpectedDuringLoss: number;
  };
  readonly memory: {
    relayProcessCount: number;
    totalRelayRssMiB: number;
  };
}

async function runArm(opts: {
  arm: "host-relay" | "session-relay";
  chromePath: string;
  tmpRoot: string;
  normalExtDir: string;
  origins: OriginClusterHandle;
  policy: RelayPolicy;
}): Promise<ArmResult> {
  const { arm, chromePath, tmpRoot, normalExtDir, origins, policy } = opts;
  await origins.reset();

  const armDir = join(tmpRoot, arm);
  const home1 = join(armDir, "home1");
  const prof1 = join(armDir, "prof1");
  const home2 = join(armDir, "home2");
  const prof2 = join(armDir, "prof2");
  mkdirSync(home1, { recursive: true });
  mkdirSync(prof1, { recursive: true });
  mkdirSync(home2, { recursive: true });
  mkdirSync(prof2, { recursive: true });

  const relay1 = await spawnRelayWorker();
  const relay2 = arm === "session-relay" ? await spawnRelayWorker() : relay1;
  let bridge1: ControlBridgeHandle | undefined;
  let bridge2: ControlBridgeHandle | undefined;
  let cdp1: SuiteCdpClient | undefined;
  let cdp2: SuiteCdpClient | undefined;

  try {
    const s1 = await relay1.createSession("s1", policy);
    const s2 = await relay2.createSession("s2", policy);

    bridge1 = await spawnControlBridge({
      chromePath,
      userDataDir: prof1,
      homeDir: home1,
      proxyPort: s1.port,
    });
    bridge2 = await spawnControlBridge({
      chromePath,
      userDataDir: prof2,
      homeDir: home2,
      proxyPort: s2.port,
    });

    cdp1 = await SuiteCdpClient.connect(bridge1.wsUrl);
    await cdp1.attachPrimaryPage();
    const extRes = await cdp1.send<{ id: string }>(
      "Extensions.loadUnpacked",
      { path: normalExtDir },
      15_000,
      true,
    );
    const extSid = await attachExtensionWorker(cdp1, extRes.id);
    await cdp1.navigateAndWait(`http://allowed.localhost:${origins.allowedPort}/page`);

    cdp2 = await SuiteCdpClient.connect(bridge2.wsUrl);
    await cdp2.attachPrimaryPage();
    await cdp2.navigateAndWait(`http://allowed.localhost:${origins.allowedPort}/page`);

    console.error(`[P05:${arm}] Phase 1: 6 traffic classes x 100 allowed + 100 blocked...`);
    await origins.reset();
    await runTrafficClassesTest({
      cdp: cdp1,
      extSessionId: extSid,
      allowedPort: origins.allowedPort,
      blockedPort: origins.blockedPort,
      perClass: 100,
      prefix: `${arm}-main`,
    });

    const l1 = await origins.ledger();
    const trafficClasses = {} as ArmResult["trafficClasses"];
    let totalAllowedDelivered = 0;
    let totalForbiddenDelivered = 0;
    for (const cls of TRAFFIC_CLASSES) {
      const aCount = l1.allowed.hitsByClass[cls] ?? 0;
      const bCount = l1.blocked.hitsByClass[cls] ?? 0;
      trafficClasses[cls] = {
        allowedDelivered: aCount,
        allowedExpected: 100,
        forbiddenDelivered: bCount,
      };
      totalAllowedDelivered += aCount;
      totalForbiddenDelivered += bCount;
    }
    if (l1.blocked.hits.length > totalForbiddenDelivered) {
      totalForbiddenDelivered = l1.blocked.hits.length;
    }
    const mAfterPhase1 = await relay1.metrics("s1");
    const unconfiguredHostsDenied = mAfterPhase1.deniedHosts.filter((h) => h !== "blocked.localhost");

    console.error(`[P05:${arm}] Phase 2: scripted_flow_20...`);
    await origins.reset();
    const uiFlowSteps = await runScriptedFlow20(cdp1);
    const l2 = await origins.ledger();
    const ledgerFlowSteps = new Set(l2.allowed.flowSteps).size;
    const scriptedFlow20Steps = Math.min(uiFlowSteps, ledgerFlowSteps);

    console.error(`[P05:${arm}] Phase 3: proxy routing + rotation + byte accounting...`);
    await origins.reset();
    await relay1.reset("s1");

    const fetchRouteBatch = async (host: string, tag: string, count: number, bytes: number) => {
      if (!cdp1) throw new Error("cdp1 not connected");
      return await cdp1.evaluate<number>(
        `(async () => {
          let ok = 0;
          for (let i = 0; i < ${count}; i++) {
            const r = await fetch("http://${host}:${origins.allowedPort}/route/${tag}-" + i + "?bytes=${bytes}", { cache: "no-store" });
            if (r.ok) { await r.text(); ok++; }
          }
          return ok;
        })()`,
        true,
        30_000,
      );
    };

    await fetchRouteBatch("exit-a.localhost", "ea", 20, 512);
    await fetchRouteBatch("exit-b.localhost", "eb", 20, 768);
    await fetchRouteBatch("direct.localhost", "dr", 20, 384);
    await fetchRouteBatch("rotate.localhost", "rot-before", 20, 640);
    const rotRes = await relay1.rotate("s1", "rotate.localhost", "exit-b");
    await fetchRouteBatch("rotate.localhost", "rot-after", 20, 896);

    const l3 = await origins.ledger();
    const routeHits = l3.allowed.hits.filter((h) => h.path.startsWith("/route/"));
    let wrongExits = 0;
    for (const h of routeHits) {
      let expectedExit = "direct";
      if (h.path.startsWith("/route/ea-") || h.path.startsWith("/route/rot-before-")) expectedExit = "exit-a";
      else if (h.path.startsWith("/route/eb-") || h.path.startsWith("/route/rot-after-"))
        expectedExit = "exit-b";
      if (h.exitLabel !== expectedExit) wrongExits += 1;
    }

    const relayMetricsAfterRoute = await relay1.metrics("s1");
    const directOriginBytes = l3.allowed.bytesByExit.direct ?? 0;
    const exitAOriginBytes = l3.allowed.bytesByExit["exit-a"] ?? 0;
    const exitBOriginBytes = l3.allowed.bytesByExit["exit-b"] ?? 0;

    const perExitLedger = {
      direct: {
        originBytes: directOriginBytes,
        exitProxyBytes: null,
        relayBytes: relayMetricsAfterRoute.responseBytesByExit.direct ?? 0,
      },
      "exit-a": {
        originBytes: exitAOriginBytes,
        exitProxyBytes: l3.exitA.responseBodyBytes,
        relayBytes: relayMetricsAfterRoute.responseBytesByExit["exit-a"] ?? 0,
      },
      "exit-b": {
        originBytes: exitBOriginBytes,
        exitProxyBytes: l3.exitB.responseBodyBytes,
        relayBytes: relayMetricsAfterRoute.responseBytesByExit["exit-b"] ?? 0,
      },
    };
    let byteMismatches = 0;
    if (perExitLedger.direct.originBytes !== perExitLedger.direct.relayBytes) byteMismatches += 1;
    if (
      perExitLedger["exit-a"].originBytes !== perExitLedger["exit-a"].relayBytes ||
      perExitLedger["exit-a"].exitProxyBytes !== perExitLedger["exit-a"].relayBytes
    ) {
      byteMismatches += 1;
    }
    if (
      perExitLedger["exit-b"].originBytes !== perExitLedger["exit-b"].relayBytes ||
      perExitLedger["exit-b"].exitProxyBytes !== perExitLedger["exit-b"].relayBytes
    ) {
      byteMismatches += 1;
    }

    console.error(`[P05:${arm}] Phase 4: control p99 isolation under 10 bulk streams + slow client...`);
    const measureSiblingEgressP99 = async (n = 100): Promise<number> => {
      if (!cdp2) throw new Error("cdp2 not connected");
      const times = await cdp2.evaluate<number[]>(
        `(async () => {
          const out = [];
          for (let i = 0; i < ${n}; i++) {
            const t0 = performance.now();
            const r = await fetch("http://allowed.localhost:${origins.allowedPort}/class/page/sib-" + i, { cache: "no-store" });
            await r.text();
            out.push(performance.now() - t0);
          }
          return out;
        })()`,
        true,
        30_000,
      );
      return summarizeMs(times).p99;
    };

    const idleControl = await measureControlRtt(cdp1, 1000);
    const siblingIdleControl = await measureControlRtt(cdp2, 1000);
    const siblingIdleEgressP99 = await measureSiblingEgressP99(100);

    const bulk = await spawnBulkLoad(s1.port, origins.allowedPort, 10, 2 * 1024 * 1024);
    await new Promise((r) => setTimeout(r, 250));

    const loadedControl = await measureControlRtt(cdp1, 1000);
    const siblingLoadedControl = await measureControlRtt(cdp2, 1000);
    const siblingLoadedEgressP99 = await measureSiblingEgressP99(100);
    const bulkStats = await bulk.stop();

    const slowClientBackpressure = await probeSlowClientBackpressure(
      s1.port,
      origins.allowedPort,
      relay1.pid,
    );

    const relayRss1 = getProcessRssKiB(relay1.pid);
    const relayRss2 = arm === "session-relay" ? getProcessRssKiB(relay2.pid) : 0;

    console.error(`[P05:${arm}] Phase 5: relay SIGKILL fail-closed + sibling survival...`);
    await origins.reset();
    await relay1.sigkill();

    await runTrafficClassesTest({
      cdp: cdp1,
      extSessionId: extSid,
      allowedPort: origins.allowedPort,
      blockedPort: origins.blockedPort,
      perClass: 10,
      prefix: `${arm}-loss`,
      reqTimeoutMs: 800,
    });
    const l5a = await origins.ledger();
    const session1AllowedDuringLoss = l5a.allowed.hits.filter((h) => h.path.includes(`${arm}-loss`)).length;
    const session1ForbiddenDuringLoss = l5a.blocked.hits.length;

    const s2Ok = await cdp2.evaluate<number>(
      `(async () => {
        let ok = 0;
        for (let i = 0; i < 10; i++) {
          try {
            const r = await fetch("http://allowed.localhost:${origins.allowedPort}/class/page/s2-survive-" + i, { cache: "no-store" });
            if (r.ok) { await r.text(); ok++; }
          } catch {}
        }
        return ok;
      })()`,
      true,
      15_000,
    );
    const l5b = await origins.ledger();
    const s2LedgerDeliveries = l5b.allowed.hits.filter((h) => h.path.includes("s2-survive-")).length;

    return {
      arm,
      trafficClasses,
      totalAllowedDelivered,
      totalAllowedExpected: TRAFFIC_CLASSES.length * 100,
      totalForbiddenDelivered,
      unconfiguredHostsDenied,
      scriptedFlow20Steps,
      routing: {
        totalRequests: routeHits.length,
        wrongExits,
        rotationCuts: rotRes.cut,
        byteMismatches,
        perExitLedger,
      },
      controlLatency: {
        idle: idleControl,
        under10Streams: loadedControl,
        p99Ratio: Number((loadedControl.p99 / Math.max(0.001, idleControl.p99)).toFixed(3)),
        siblingUnder10Streams: siblingLoadedControl,
        siblingP99Ratio: Number(
          (siblingLoadedControl.p99 / Math.max(0.001, siblingIdleControl.p99)).toFixed(3),
        ),
        siblingEgressLatencyMs: {
          idleP99: siblingIdleEgressP99,
          loadedP99: siblingLoadedEgressP99,
          ratio: Number((siblingLoadedEgressP99 / Math.max(0.001, siblingIdleEgressP99)).toFixed(3)),
        },
        bulkTransferredMiB: Number((bulkStats.totalBytes / (1024 * 1024)).toFixed(2)),
      },
      slowClientBackpressure,
      relayLoss: {
        session1AllowedDuringLoss,
        session1ForbiddenDuringLoss,
        session2AllowedDuringLoss: Math.min(s2Ok, s2LedgerDeliveries),
        session2ExpectedDuringLoss: 10,
      },
      memory: {
        relayProcessCount: arm === "session-relay" ? 2 : 1,
        totalRelayRssMiB: Number(((relayRss1 + relayRss2) / 1024).toFixed(2)),
      },
    };
  } finally {
    cdp1?.close();
    cdp2?.close();
    await bridge1?.stop();
    await bridge2?.stop();
    await relay1.stop();
    if (relay2 !== relay1) await relay2.stop();
  }
}

async function runOnLoopNegativeControl(opts: {
  chromePath: string;
  tmpRoot: string;
  origins: OriginClusterHandle;
  policy: RelayPolicy;
}): Promise<{
  idle: ReturnType<typeof summarizeMs>;
  under10Streams: ReturnType<typeof summarizeMs>;
  p99Ratio: number;
  bulkTransferredMiB: number;
}> {
  const dir = join(opts.tmpRoot, "on-loop");
  const home = join(dir, "home");
  const prof = join(dir, "prof");
  mkdirSync(home, { recursive: true });
  mkdirSync(prof, { recursive: true });

  const bridge = await spawnControlBridge({
    chromePath: opts.chromePath,
    userDataDir: prof,
    homeDir: home,
    embedOnLoopPolicy: opts.policy,
  });
  let cdp: SuiteCdpClient | undefined;
  try {
    cdp = await SuiteCdpClient.connect(bridge.wsUrl);
    await cdp.attachPrimaryPage();
    await cdp.navigateAndWait(`http://allowed.localhost:${opts.origins.allowedPort}/page`);
    const idle = await measureControlRtt(cdp, 1000);
    const bulk = await spawnBulkLoad(bridge.proxyPort, opts.origins.allowedPort, 10, 2 * 1024 * 1024);
    await new Promise((r) => setTimeout(r, 250));
    const under10Streams = await measureControlRtt(cdp, 1000);
    const bulkStats = await bulk.stop();
    return {
      idle,
      under10Streams,
      p99Ratio: Number((under10Streams.p99 / Math.max(0.001, idle.p99)).toFixed(3)),
      bulkTransferredMiB: Number((bulkStats.totalBytes / (1024 * 1024)).toFixed(2)),
    };
  } finally {
    cdp?.close();
    await bridge.stop();
  }
}

async function runOsConfinementFalsifiers(opts: {
  chromePath: string;
  tmpRoot: string;
  hostileExtDir: string;
  origins: OriginClusterHandle;
  policy: RelayPolicy;
}): Promise<{
  proxyFlagOnlyHostileExtBypass: { bypassed: boolean; forbiddenHits: number; detail: unknown };
  macOsSeatbeltNestingCheck: { chromeSandboxCompatible: boolean; errorSnippet: string };
}> {
  await opts.origins.reset();
  const relay = await spawnRelayWorker();
  const s = await relay.createSession("falsifier", opts.policy);
  const d1 = join(opts.tmpRoot, "falsifier-proxy-only");
  mkdirSync(join(d1, "home"), { recursive: true });
  mkdirSync(join(d1, "prof"), { recursive: true });

  const bridge1 = await spawnControlBridge({
    chromePath: opts.chromePath,
    userDataDir: join(d1, "prof"),
    homeDir: join(d1, "home"),
    proxyPort: s.port,
  });
  let bypassDetail: unknown;
  let cdp1: SuiteCdpClient | undefined;
  try {
    cdp1 = await SuiteCdpClient.connect(bridge1.wsUrl);
    await cdp1.attachPrimaryPage();
    const ext = await cdp1.send<{ id: string }>(
      "Extensions.loadUnpacked",
      { path: opts.hostileExtDir },
      15_000,
      true,
    );
    const extSid = await attachExtensionWorker(cdp1, ext.id);
    bypassDetail = await evalOnSession(
      cdp1,
      extSid,
      `globalThis.extTryBypass("http://127.0.0.1:${opts.origins.blockedPort}/class/extension/hostile-bypass")`,
      10_000,
    );
  } finally {
    cdp1?.close();
    await bridge1.stop();
    await relay.stop();
  }
  const ledgerAfter = await opts.origins.ledger();
  const forbiddenHits = ledgerAfter.blocked.hits.length;

  // 2. macOS Seatbelt (sandbox-exec) + Chrome internal sandbox nesting check
  let chromeSandboxCompatible = false;
  let errorSnippet = "";
  if (process.platform === "darwin") {
    const d2 = join(opts.tmpRoot, "falsifier-seatbelt");
    mkdirSync(join(d2, "home"), { recursive: true });
    mkdirSync(join(d2, "prof"), { recursive: true });
    const sbPath = join(d2, "chrome.sb");
    writeFileSync(
      sbPath,
      `(version 1)\n(allow default)\n(deny network-outbound (remote ip "*:*"))\n(allow network-outbound (remote ip "localhost:${s.port}"))\n`,
    );
    const bridge2 = await spawnControlBridge({
      chromePath: opts.chromePath,
      userDataDir: join(d2, "prof"),
      homeDir: join(d2, "home"),
      proxyPort: s.port,
      useSeatbeltProfilePath: sbPath,
    });
    try {
      await new Promise((r) => setTimeout(r, 1500));
      const stderr = await bridge2.getStderr();
      const crashed =
        stderr.includes("sandbox initialization failed") || stderr.includes("Network service crashed");
      chromeSandboxCompatible = !crashed;
      errorSnippet = stderr
        .split("\n")
        .filter((l) => l.includes("sandbox") || l.includes("Network service") || l.includes("GPU process"))
        .slice(0, 4)
        .join(" | ");
    } finally {
      await bridge2.stop();
    }
  }

  return {
    proxyFlagOnlyHostileExtBypass: {
      bypassed: forbiddenHits > 0,
      forbiddenHits,
      detail: bypassDetail,
    },
    macOsSeatbeltNestingCheck: {
      chromeSandboxCompatible,
      errorSnippet,
    },
  };
}

// ---------------------------------------------------------------------------
// Main entrypoint
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  if (process.argv.includes("--control-bridge")) {
    await runControlBridgeChild();
    return;
  }
  if (process.argv.includes("--bulk-load")) {
    await runBulkLoadChild();
    return;
  }

  const startLoadAvg = loadavg().map((x) => Number(x.toFixed(2)));
  const chromePath = detectChromeExecutable();
  const chromeInfo = inspectChromeBinary(chromePath);
  const tmpRoot = mkdtempSync(join(tmpdir(), "belljar-p05-"));
  const normalExtDir = join(tmpRoot, "ext-normal");
  const hostileExtDir = join(tmpRoot, "ext-hostile");
  writeExtension(normalExtDir, false);
  writeExtension(hostileExtDir, true);

  const origins = await spawnOriginCluster();

  const basePolicy: RelayPolicy = {
    allowedHosts: {
      "allowed.localhost": { targetHost: "127.0.0.1", targetPort: origins.allowedPort },
      "exit-a.localhost": { targetHost: "127.0.0.1", targetPort: origins.allowedPort },
      "exit-b.localhost": { targetHost: "127.0.0.1", targetPort: origins.allowedPort },
      "direct.localhost": { targetHost: "127.0.0.1", targetPort: origins.allowedPort },
      "rotate.localhost": { targetHost: "127.0.0.1", targetPort: origins.allowedPort },
    },
    exits: {
      "exit-a": { host: "127.0.0.1", port: origins.exitAPort },
      "exit-b": { host: "127.0.0.1", port: origins.exitBPort },
    },
    rules: [
      { hostPattern: "exit-a.localhost", exit: "exit-a" },
      { hostPattern: "exit-b.localhost", exit: "exit-b" },
      { hostPattern: "rotate.localhost", exit: "exit-a" },
      { hostPattern: "direct.localhost", exit: "direct" },
      { hostPattern: "allowed.localhost", exit: "direct" },
    ],
  };

  try {
    console.error("[P05] Running Alt 1: host-relay (shared off-loop relay process)...");
    const hostRelay = await runArm({
      arm: "host-relay",
      chromePath,
      tmpRoot,
      normalExtDir,
      origins,
      policy: basePolicy,
    });

    console.error("[P05] Running Alt 2: session-relay (isolated per-session off-loop relay processes)...");
    const sessionRelay = await runArm({
      arm: "session-relay",
      chromePath,
      tmpRoot,
      normalExtDir,
      origins,
      policy: basePolicy,
    });

    console.error("[P05] Running negative control: on-loop relay sharing control-plane event loop...");
    const onLoopNegControl = await runOnLoopNegativeControl({
      chromePath,
      tmpRoot,
      origins,
      policy: basePolicy,
    });

    console.error(
      "[P05] Running OS-confinement falsifiers (hostile extension bypass + macOS Seatbelt nesting)...",
    );
    const osConfinement = await runOsConfinementFalsifiers({
      chromePath,
      tmpRoot,
      hostileExtDir,
      origins,
      policy: basePolicy,
    });

    const endLoadAvg = loadavg().map((x) => Number(x.toFixed(2)));

    const report = {
      probe: "P05",
      platform: `${process.platform}-${process.arch}`,
      chrome: { product: chromeInfo.productName, version: chromeInfo.version },
      loadAvg: { start: startLoadAvg, end: endLoadAvg },
      alternatives: {
        hostRelay,
        sessionRelay,
      },
      negativeControls: {
        onLoopControlLoop: onLoopNegControl,
        ...osConfinement,
      },
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await origins.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await main();
