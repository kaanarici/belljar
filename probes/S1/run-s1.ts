// SPDX-License-Identifier: Apache-2.0
// S1 Harness (matches L1 P01 harness & thresholds):
//   100 restarts x 50 real Playwright connectOverCDP sockets (+ 1 spare session = 51 Chromiums).
//   Thresholds: 0 client drops, max adoption <= 1000 ms, 50/50 final sockets answering, 0 leftovers.
// Arms:
//   libc-fd-prestart       : Bun native (bun:ffi -> libc), listener fd + unread client TCP fd handoff
//   libc-clientfd-prestart : Bun native (bun:ffi -> libc), listener fd + 50 live client+sess fds handoff
//   helper-fd-prestart     : Bun + tiny C helper (libfdpass), listener fd + unread client TCP fd handoff
//   helper-clientfd-prestart: Bun + tiny C helper (libfdpass), listener fd + 50 live client+sess fds handoff
//   per-owner-bind         : Pure Bun JS (zero FFI), each owner binds its own TCP port + client-reconnect test

import { chromium, type Browser, type Page } from "playwright-core";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

type Arm =
  | "libc-fd-prestart"
  | "libc-clientfd-prestart"
  | "helper-fd-prestart"
  | "helper-clientfd-prestart"
  | "per-owner-bind";

const arm = (process.argv[2] ?? "libc-fd-prestart") as Arm;
const N = Number(process.env.N ?? "50");
const R = Number(process.env.R ?? "100");
const CHROME =
  process.env.CHROMIUM_BIN ??
  (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/chromium");
const COMPILED_BIN = process.env.S1_COMPILED_BIN ?? "";
const OUT_PATH = process.env.S1_OUT ?? path.join(os.tmpdir(), `s1-result-${os.platform()}-${arm}.json`);

const { mode, backend } = (() => {
  if (arm === "per-owner-bind") return { mode: "per-owner-bind", backend: "libc" };
  if (arm === "libc-fd-prestart") return { mode: "fd-prestart", backend: "libc" };
  if (arm === "libc-clientfd-prestart") return { mode: "clientfd-prestart", backend: "libc" };
  if (arm === "helper-fd-prestart") return { mode: "fd-prestart", backend: "helper" };
  if (arm === "helper-clientfd-prestart") return { mode: "clientfd-prestart", backend: "helper" };
  throw new Error(`unknown arm: ${arm}`);
})();

const dir = mkdtempSync(path.join(os.tmpdir(), "s1-run-"));
mkdirSync(`${dir}/home`, { recursive: true });
const env = { ...process.env, HOME: `${dir}/home` };
const port = 22000 + Math.floor(Math.random() * 15000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? +s[Math.min(s.length - 1, Math.floor(p * s.length))]!.toFixed(2) : null;
};

type Hello = { id: string; pid: number; chromePid: number; port?: number };
type Agent = { proc: ChildProcess; ready: any; exited: Promise<number | null> };
const pids = new Set<number>();
const pgids = new Set<number>();

function startAgent(ver: string, epoch: number, spawnN: number, handoffFrom?: string): Promise<Agent> {
  const execBin = COMPILED_BIN || process.execPath;
  const scriptArgs = COMPILED_BIN ? [] : [path.join(import.meta.dir, "owner-bun.ts")];
  const args = [
    ...scriptArgs,
    "agent",
    "--dir",
    dir,
    "--mode",
    mode,
    "--backend",
    backend,
    "--port",
    String(port),
    "--spawn",
    String(spawnN),
    "--chrome",
    CHROME,
    "--epoch",
    String(epoch),
    "--version",
    ver,
  ];
  if (COMPILED_BIN) args.push("--compiled", "true");
  if (handoffFrom) args.push("--handoff-from", handoffFrom);

  const proc = spawn(execBin, args, {
    env,
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  pids.add(proc.pid!);
  const exited = new Promise<number | null>((resolve) => proc.once("exit", (c) => resolve(c)));
  return new Promise((resolve, reject) => {
    let settled = false;
    readline.createInterface({ input: proc.stdout! }).on("line", (l) => {
      if (!l.trim().startsWith("{")) return;
      const e = JSON.parse(l);
      if (e.event === "ready") {
        for (const s of (e.sessions ?? []) as Hello[]) {
          pids.add(s.pid);
          pgids.add(s.chromePid);
        }
        settled = true;
        resolve({ proc, ready: e, exited });
      }
    });
    proc.once("exit", (c) => {
      if (!settled) reject(new Error(`agent exit ${c} before ready`));
    });
  });
}

function health(): Promise<boolean> {
  return new Promise((res) => {
    const s = net.connect(port, "127.0.0.1");
    let buf = "";
    s.setTimeout(500, () => {
      s.destroy();
      res(false);
    });
    s.on("connect", () => s.write("GET /health HTTP/1.1\r\nHost: x\r\n\r\n"));
    s.on("data", (d) => {
      buf += d;
      if (buf.endsWith("ok")) {
        res(true);
        s.destroy();
      }
    });
    s.on("close", () => res(false));
    s.on("error", () => res(false));
  });
}

function routePort(id: string): Promise<number> {
  if (mode !== "per-owner-bind") return Promise.resolve(port);
  return new Promise((res, rej) => {
    const s = net.connect(port, "127.0.0.1");
    let buf = "";
    s.setTimeout(2000, () => {
      s.destroy();
      rej(new Error(`route ${id} timeout`));
    });
    s.on("connect", () => s.write(`GET /route/${id} HTTP/1.1\r\nHost: x\r\n\r\n`));
    s.on("data", (d) => {
      buf += d;
      const bodyIdx = buf.indexOf("\r\n\r\n");
      if (bodyIdx >= 0) {
        const body = buf.slice(bodyIdx + 4);
        if (body.endsWith("}")) {
          s.destroy();
          res(JSON.parse(body).port);
        }
      }
    });
    s.on("error", rej);
  });
}

async function newConnect(id: string): Promise<number> {
  const t = now();
  const targetPort = await routePort(id);
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${targetPort}/s/${id}`);
    const to = setTimeout(() => {
      ws.close();
      rej(new Error("newConnect timeout"));
    }, 5000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    ws.onmessage = (m) => {
      if (JSON.parse(String(m.data)).id === 1) ws.close();
    };
    ws.onclose = () => {
      clearTimeout(to);
      res(now() - t);
    };
    ws.onerror = () => {
      clearTimeout(to);
      rej(new Error("newConnect error"));
    };
  });
}

type Client = {
  id: string;
  targetPort: number;
  browser: Browser;
  page: Page;
  n: number;
  dropped: boolean;
  replaced: number;
  errors: number;
  lastErr?: string;
};
const samples: [number, number][] = [];
let running = true;

async function probeLoop(c: Client) {
  while (running && !c.dropped) {
    const t = now();
    try {
      const v = await c.page.evaluate(() => ++(globalThis as any).__n);
      samples.push([t, now() - t]);
      if (v !== c.n + 1) c.replaced++;
      c.n = v;
    } catch (e) {
      c.errors++;
      c.lastErr = String(e).slice(0, 200);
    }
    await sleep(100);
  }
}

function cleanup() {
  for (const g of pgids) {
    try {
      process.kill(-g, "SIGKILL");
    } catch {}
  }
  for (const p of pids) {
    try {
      process.kill(p, "SIGKILL");
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
}
process.on("exit", cleanup);

const result: any = {
  arm,
  mode,
  backend: mode === "per-owner-bind" ? "none" : backend,
  compiled: Boolean(COMPILED_BIN),
  bunVersion: Bun.version,
  N,
  R,
  host: {
    platform: os.platform(),
    arch: os.arch(),
    release: os.release(),
    cpus: os.cpus().length,
    memGiB: +(os.totalmem() / 2 ** 30).toFixed(2),
    loadStart: os.loadavg(),
  },
};

async function main() {
  let agent = await startAgent("v1", 0, N + 1);
  const orig = new Map((agent.ready.sessions as Hello[]).map((s) => [s.id, s]));
  const ids = [...orig.keys()].sort().slice(0, N);
  const spare = [...orig.keys()].sort()[N]!;

  // Connect all N real Playwright sockets in small batches
  const tc = now();
  const clients: Client[] = [];
  for (let i = 0; i < ids.length; i += 10) {
    const batch = await Promise.all(
      ids.slice(i, i + 10).map(async (id) => {
        const targetPort = mode === "per-owner-bind" ? orig.get(id)!.port! : port;
        const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${targetPort}/s/${id}`, { timeout: 60000 });
        const ctx = browser.contexts()[0]!;
        const page = ctx.pages()[0] ?? (await ctx.newPage());
        await page.evaluate(() => ((globalThis as any).__n = 0));
        const c: Client = { id, targetPort, browser, page, n: 0, dropped: false, replaced: 0, errors: 0 };
        browser.on("disconnected", () => {
          c.dropped = true;
        });
        return c;
      }),
    );
    clients.push(...batch);
  }
  result.connectMs = +(now() - tc).toFixed(1);

  const loops = clients.map(probeLoop);
  await sleep(1000);

  const rs: any[] = [];
  let healthProbesDuringCutover = 0;
  let healthFailuresDuringCutover = 0;

  for (let r = 1; r <= R; r++) {
    const prev = agent;
    const tStart = now();

    let probing = true;
    const cutoverProbe = (async () => {
      while (probing) {
        healthProbesDuringCutover++;
        const ok = await health();
        if (!ok) healthFailuresDuringCutover++;
        await sleep(2);
      }
    })();

    const nextAgent = await startAgent(r % 2 ? "v2" : "v1", r, 0, prev.ready.handoffSock);
    const prevExitCode = await prev.exited;
    const totalWallMs = now() - tStart;
    probing = false;
    await cutoverProbe;

    agent = nextAgent;
    const got = agent.ready.sessions as Hello[];
    const mismatched =
      got.filter((s) => {
        const o = orig.get(s.id);
        return !o || o.pid !== s.pid || o.chromePid !== s.chromePid;
      }).length +
      (orig.size - got.length);

    let newConnMs: number | null = null;
    let newConnErr: string | null = null;
    try {
      newConnMs = await newConnect(spare);
    } catch (e) {
      newConnErr = String(e);
    }

    rs.push({
      r,
      version: agent.ready.version,
      totalWallMs: +totalWallMs.toFixed(2),
      agentTotalMs: agent.ready.totalMs,
      adoptOnlyMs: agent.ready.adoptOnlyMs,
      handoffMs: agent.ready.handoffMs,
      transferredPairs: agent.ready.transferredPairs,
      prevExitCode,
      mismatched,
      lost: (agent.ready.lost ?? []).length,
      newConnMs: newConnMs != null ? +newConnMs.toFixed(2) : null,
      newConnErr,
      dropsSoFar: clients.filter((c) => c.dropped).length,
    });
    await sleep(150);
  }

  // Final explicit evaluation on every single client socket after all 100 restarts
  const finalOk = (
    await Promise.all(clients.map((c) => c.page.evaluate(() => (globalThis as any).__n).then(() => true, () => false)))
  ).filter(Boolean).length;

  const totalWalls = rs.map((x) => x.totalWallMs);
  const handoffs = rs.map((x) => x.handoffMs);
  const adopts = rs.map((x) => x.adoptOnlyMs);
  const drops = clients.filter((c) => c.dropped).length;
  const maxAdopt = Math.max(...totalWalls);

  result.restarts = {
    n: rs.length,
    drops,
    finalAnswering: finalOk,
    of: clients.length,
    jsHeapResets: clients.reduce((a, c) => a + c.replaced, 0),
    pidOrChromeMismatches: rs.reduce((a, x) => a + x.mismatched, 0),
    probeErrors: clients.reduce((a, c) => a + c.errors, 0),
    firstErr: clients.find((c) => c.lastErr)?.lastErr ?? null,
    totalWallMs: { p50: pct(totalWalls, 0.5), p95: pct(totalWalls, 0.95), p99: pct(totalWalls, 0.99), max: maxAdopt },
    handoffMs: { p50: pct(handoffs, 0.5), p95: pct(handoffs, 0.95), p99: pct(handoffs, 0.99), max: Math.max(...handoffs) },
    adoptOnlyMs: { p50: pct(adopts, 0.5), p95: pct(adopts, 0.95), max: Math.max(...adopts) },
    over1000ms: totalWalls.filter((x) => x > 1000).length,
    transferredPairsMinMax: [
      Math.min(...rs.map((x) => x.transferredPairs)),
      Math.max(...rs.map((x) => x.transferredPairs)),
    ],
    cutoverHealthProbes: healthProbesDuringCutover,
    cutoverHealthFailures: healthFailuresDuringCutover,
    newConn: {
      ok: rs.filter((x) => x.newConnMs != null).length,
      p50: pct(
        rs.filter((x) => x.newConnMs != null).map((x) => x.newConnMs),
        0.5,
      ),
      max: pct(
        rs.filter((x) => x.newConnMs != null).map((x) => x.newConnMs),
        1,
      ),
      firstErr: rs.find((x) => x.newConnErr)?.newConnErr ?? null,
    },
    versions: [...new Set(rs.map((x) => x.version))],
    pass: drops === 0 && maxAdopt <= 1000 && finalOk === clients.length,
  };

  const lat = samples.map(([, d]) => d);
  result.probeLatencyMs = { n: lat.length, p50: pct(lat, 0.5), p99: pct(lat, 0.99), max: pct(lat, 1) };

  running = false;
  await Promise.all(loops);

  // For per-owner-bind: also measure forced client reconnect across all 50 sockets
  // (what happens when a port/owner drops its socket and clients must reconnect via connectOverCDP).
  if (mode === "per-owner-bind") {
    const preCounts = new Map(clients.map((c) => [c.id, c.n]));
    const dropStart = now();
    let forcedDrops = 0;
    const reconnectTimes: number[] = [];
    let jsHeapPreserved = 0;

    await Promise.all(
      clients.map(async (c) => {
        const disconnP = new Promise<void>((res) => {
          if (c.dropped) return res();
          c.browser.once("disconnected", () => res());
        });
        // Tell owner to drop the client TCP connection (simulating socket loss on restart)
        await new Promise<void>((res) => {
          Bun.connect({
            unix: path.join(dir, `${c.id}.ctl`),
            socket: {
              open(s) {
                s.write("DROP_CLIENT\n");
              },
              data(s) {
                s.end();
                res();
              },
              close() {
                res();
              },
              error() {
                res();
              },
            },
          }).catch(() => res());
        });
        await disconnP;
        forcedDrops++;
        const tr = now();
        const b2 = await chromium.connectOverCDP(`ws://127.0.0.1:${c.targetPort}/s/${c.id}`, { timeout: 30000 });
        reconnectTimes.push(now() - tr);
        const p2 = b2.contexts()[0]?.pages()[0];
        if (p2) {
          const v2 = await p2.evaluate(() => (globalThis as any).__n);
          if (v2 === preCounts.get(c.id)) jsHeapPreserved++;
        }
        await b2.close();
      }),
    );

    result.forcedClientReconnect = {
      n: clients.length,
      drops: forcedDrops,
      reconnected: reconnectTimes.length,
      jsHeapPreserved,
      totalWaveMs: +(now() - dropStart).toFixed(2),
      perClientMs: {
        p50: pct(reconnectTimes, 0.5),
        p95: pct(reconnectTimes, 0.95),
        p99: pct(reconnectTimes, 0.99),
        max: pct(reconnectTimes, 1),
      },
    };
  }

  result.perRestart = rs;
}

try {
  await main();
} catch (e) {
  result.error = String((e as Error)?.stack ?? e);
} finally {
  result.host.loadEnd = os.loadavg();
  cleanup();
  await sleep(500);
  result.leftover = {
    pids: [...pids].filter(alive).length,
    chromeGroups: [...pgids].filter((g) => alive(-g)).length,
  };
  writeFileSync(OUT_PATH, JSON.stringify(result, null, 2));
  console.log(
    JSON.stringify(
      {
        arm,
        compiled: result.compiled,
        bunVersion: result.bunVersion,
        restarts: result.restarts,
        forcedClientReconnect: result.forcedClientReconnect,
        probeLatencyMs: result.probeLatencyMs,
        leftover: result.leftover,
        host: result.host,
        error: result.error,
      },
      null,
      2,
    ),
  );
  process.exit(result.error ? 1 : 0);
}
