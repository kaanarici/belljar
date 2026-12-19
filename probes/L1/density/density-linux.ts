// SPDX-License-Identifier: Apache-2.0
// L1 Density Linux Probe:
// Real /proc/<pid>/smaps_rollup PSS measurements on Linux for:
//   1. Bare Chromium (--headless=new default vs --disable-gpu)
//   2. Per Chrome BrowserContext vs per Tab (same context) at 1, 10, 30
//   3. Per-session relay process vs shared host relay (Go native AND Bun JS) at 1, 10, 30
//   4. Candidate A (dedicated session process + per-session relay) vs
//      Candidate B (shared host process + shared host relay) at 1, 10, 30
//      under BOTH shared-Chrome N contexts and isolated-Chrome N sessions.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { loadavg } from "node:os";
import { join } from "node:path";

const WORK_DIR = process.env.L1_DENS_WORK ?? "/tmp/l1-density";
const CHROMIUM = process.env.CHROMIUM_BIN ?? "/usr/lib/chromium/chromium";
const HOST_PROCS_BIN = join(WORK_DIR, "host-procs");
const BUN_RELAY_SCRIPT = join(WORK_DIR, "bun-relay-mini.ts");
const OUT_PATH = join(WORK_DIR, "density-linux-result.json");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r2 = (x: number) => Math.round(x * 100) / 100;
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? r2(s[Math.min(s.length - 1, Math.floor(p * s.length))]!) : 0;
};
const mean = (xs: number[]) => (xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

// ---------- /proc/<pid>/smaps_rollup reader ----------

interface SmapsStats {
  pssKiB: number;
  pssAnonKiB: number;
  pssFileKiB: number;
  pssShmemKiB: number;
  privateDirtyKiB: number;
  privateCleanKiB: number;
  rssKiB: number;
}

function readSmapsRollup(pid: number): SmapsStats | null {
  try {
    const txt = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const get = (k: string) => {
      const m = new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, "m").exec(txt);
      return m ? Number(m[1]) : 0;
    };
    return {
      pssKiB: get("Pss"),
      pssAnonKiB: get("Pss_Anon"),
      pssFileKiB: get("Pss_File"),
      pssShmemKiB: get("Pss_Shmem"),
      privateDirtyKiB: get("Private_Dirty"),
      privateCleanKiB: get("Private_Clean"),
      rssKiB: get("Rss"),
    };
  } catch {
    return null;
  }
}

function collectDescendants(rootPid: number): number[] {
  const seen = new Set<number>();
  const q = [rootPid];
  while (q.length > 0) {
    const pid = q.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      for (const tid of readdirSync(`/proc/${pid}/task`)) {
        try {
          const ch = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim();
          if (!ch) continue;
          for (const part of ch.split(/\s+/)) {
            const c = Number(part);
            if (c > 0 && !seen.has(c)) q.push(c);
          }
        } catch {}
      }
    } catch {}
  }
  return [...seen];
}

function classifyChromePid(pid: number): string {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    const m = /--type=([^\s]+)/.exec(cmd);
    if (!m) return "browser";
    const t = m[1]!;
    if (t === "renderer") return "renderer";
    if (t === "gpu-process") return "gpu";
    if (t === "zygote") return "zygote";
    if (t === "utility") {
      if (cmd.includes("NetworkService")) return "network";
      return "utility";
    }
    return "other";
  } catch {
    return "other";
  }
}

interface GroupMem {
  pidCount: number;
  pssMiB: number;
  pssAnonMiB: number;
  pssFileMiB: number;
  pssShmemMiB: number;
  privateDirtyMiB: number;
  rssMiB: number;
  rssOvercount: number;
  byRole?: Record<string, { count: number; pssMiB: number; rssMiB: number }>;
}

function samplePids(pids: number[], classifyChrome = false): GroupMem {
  const uniq = [...new Set(pids)];
  let pss = 0,
    pssAnon = 0,
    pssFile = 0,
    pssShmem = 0,
    privDirty = 0,
    rss = 0,
    aliveCount = 0;
  const byRole: Record<string, { count: number; pssKiB: number; rssKiB: number }> = {};

  for (const pid of uniq) {
    const s = readSmapsRollup(pid);
    if (!s) continue;
    aliveCount++;
    pss += s.pssKiB;
    pssAnon += s.pssAnonKiB;
    pssFile += s.pssFileKiB;
    pssShmem += s.pssShmemKiB;
    privDirty += s.privateDirtyKiB;
    rss += s.rssKiB;
    if (classifyChrome) {
      const role = classifyChromePid(pid);
      if (!byRole[role]) byRole[role] = { count: 0, pssKiB: 0, rssKiB: 0 };
      byRole[role]!.count++;
      byRole[role]!.pssKiB += s.pssKiB;
      byRole[role]!.rssKiB += s.rssKiB;
    }
  }

  const out: GroupMem = {
    pidCount: aliveCount,
    pssMiB: r2(pss / 1024),
    pssAnonMiB: r2(pssAnon / 1024),
    pssFileMiB: r2(pssFile / 1024),
    pssShmemMiB: r2(pssShmem / 1024),
    privateDirtyMiB: r2(privDirty / 1024),
    rssMiB: r2(rss / 1024),
    rssOvercount: pss > 0 ? r2(rss / pss) : 0,
  };
  if (classifyChrome) {
    out.byRole = {};
    for (const [k, v] of Object.entries(byRole)) {
      out.byRole[k] = { count: v.count, pssMiB: r2(v.pssKiB / 1024), rssMiB: r2(v.rssKiB / 1024) };
    }
  }
  return out;
}

function killTree(pid: number): void {
  for (const p of collectDescendants(pid).reverse()) {
    try {
      process.kill(p, "SIGKILL");
    } catch {}
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
}

// ---------- Minimal WS CDP Client ----------

class WsCdp {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: any }>();
  private waiters: Array<{ method: string; sessionId?: string; resolve: (v: any) => void; timer: any }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id === "number") {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } else if (msg.method) {
          for (let i = this.waiters.length - 1; i >= 0; i--) {
            const w = this.waiters[i]!;
            if (w.method === msg.method && (w.sessionId === undefined || w.sessionId === msg.sessionId)) {
              this.waiters.splice(i, 1);
              clearTimeout(w.timer);
              w.resolve(msg.params);
            }
          }
        }
      } catch {}
    };
  }

  static connect(url: string): Promise<WsCdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve(new WsCdp(ws));
      ws.onerror = () => reject(new Error(`WS error: ${url}`));
    });
  }

  send<T = any>(method: string, params?: Record<string, any>, sessionId?: string, timeoutMs = 15000): Promise<T> {
    const id = this.nextId++;
    const payload: Record<string, any> = { id, method };
    if (params) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  waitForEvent(method: string, sessionId?: string, timeoutMs = 15000): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Event timeout: ${method}`)), timeoutMs);
      this.waiters.push({ method, sessionId, resolve, timer });
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {}
  }
}

async function launchChrome(opts: { disableGpu: boolean; tmpRoot: string; tag: string }) {
  const dir = join(opts.tmpRoot, opts.tag);
  const home = join(dir, "home");
  const udd = join(dir, "udd");
  mkdirSync(home, { recursive: true });
  mkdirSync(udd, { recursive: true });

  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${udd}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--metrics-recording-only",
    "--disable-default-apps",
    "--mute-audio",
    "--window-size=1280,720",
    ...(opts.disableGpu ? ["--disable-gpu"] : []),
    "about:blank",
  ];
  const proc = spawn(CHROMIUM, args, {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache") },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let errBuf = "";
    const timer = setTimeout(() => reject(new Error(`Chrome launch timeout: ${errBuf.slice(-400)}`)), 15000);
    proc.stderr?.on("data", (d: Buffer) => {
      errBuf += d.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(errBuf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    });
    proc.once("exit", (c) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited (${c}): ${errBuf.slice(-400)}`));
    });
  });

  return {
    pid: proc.pid!,
    wsUrl,
    close: () => {
      killTree(proc.pid!);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function spawnJsonReady(cmd: string, args: string[]): Promise<{ proc: ChildProcess; ready: any }> {
  const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "inherit"] });
  const ready = await new Promise<any>((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error(`Timeout waiting ready for ${cmd} ${args.join(" ")}`)), 15000);
    proc.stdout?.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (const l of buf.split("\n")) {
        if (!l.trim().startsWith("{")) continue;
        try {
          const obj = JSON.parse(l);
          if (obj.event === "ready") {
            clearTimeout(t);
            resolve(obj);
          }
        } catch {}
      }
    });
    proc.once("exit", (c) => {
      clearTimeout(t);
      reject(new Error(`${cmd} exited ${c}`));
    });
  });
  return { proc, ready };
}

async function warmupProxyPort(port: number, count = 5): Promise<void> {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "GET",
          path: "http://fixture.local/flow",
          headers: { Host: "fixture.local" },
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve());
        },
      );
      req.once("error", reject);
      req.end();
    });
  }
}

function writeMiniBunRelay(path: string): void {
  writeFileSync(
    path,
    `
import http from "node:http";
const listeners = Number(process.argv[2] ?? "1");
const originHost = process.argv[3] ?? "127.0.0.1";
const originPort = Number(process.argv[4] ?? "19001");
const ports: number[] = [];
const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
for (let i = 0; i < listeners; i++) {
  const srv = http.createServer((req, res) => {
    const out = http.request({ host: originHost, port: originPort, path: "/flow", method: req.method, agent }, (up) => {
      res.writeHead(up.statusCode ?? 200, up.headers);
      up.pipe(res);
    });
    out.on("error", () => { res.writeHead(502); res.end("err"); });
    req.pipe(out);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  ports.push((srv.address() as any).port);
}
console.log(JSON.stringify({ event: "ready", pid: process.pid, ports }));
await new Promise(() => {});
`,
  );
}

async function startFixtureServer(): Promise<{ port: number; close: () => void }> {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Flow</title></head><body><h1 id="heading">Belljar Flow Fixture</h1><form><input name="q" value="item"/><button>Go</button></form></body></html>`;
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return { port: (srv.address() as any).port, close: () => srv.close() };
}

async function navAndSettle(cdp: WsCdp, sid: string, url: string) {
  await cdp.send("Page.enable", {}, sid);
  const loaded = cdp.waitForEvent("Page.loadEventFired", sid, 15000);
  await cdp.send("Page.navigate", { url }, sid);
  await loaded;
  await cdp.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sid);
  await sleep(150);
}

async function main() {
  const loadStart = loadavg();
  const tmpRoot = mkdtempSync("/tmp/l1-dens-run-");
  writeMiniBunRelay(BUN_RELAY_SCRIPT);
  const fixture = await startFixtureServer();
  const originUrl = `http://127.0.0.1:${fixture.port}`;

  const out: any = {
    host: { loadStart, chromium: CHROMIUM },
  };

  try {
    // ------------------------------------------------------------------
    // 1. Bare Chromium baseline (n=5 default vs n=5 --disable-gpu)
    // ------------------------------------------------------------------
    const bareDefault: GroupMem[] = [];
    const bareNoGpu: GroupMem[] = [];
    for (let i = 0; i < 5; i++) {
      const c1 = await launchChrome({ disableGpu: false, tmpRoot, tag: `bare-def-${i}` });
      await sleep(700);
      bareDefault.push(samplePids(collectDescendants(c1.pid), true));
      c1.close();
      await sleep(200);

      const c2 = await launchChrome({ disableGpu: true, tmpRoot, tag: `bare-nogpu-${i}` });
      await sleep(700);
      bareNoGpu.push(samplePids(collectDescendants(c2.pid), true));
      c2.close();
      await sleep(200);
    }
    out.bareChrome = {
      n: 5,
      default: {
        pssMiB: { p50: pct(bareDefault.map((x) => x.pssMiB), 0.5), min: pct(bareDefault.map((x) => x.pssMiB), 0), max: pct(bareDefault.map((x) => x.pssMiB), 1) },
        rssMiB: { p50: pct(bareDefault.map((x) => x.rssMiB), 0.5) },
        rssOvercount: mean(bareDefault.map((x) => x.rssOvercount)),
        sampleRoles: bareDefault[2]!.byRole,
      },
      disableGpu: {
        pssMiB: { p50: pct(bareNoGpu.map((x) => x.pssMiB), 0.5), min: pct(bareNoGpu.map((x) => x.pssMiB), 0), max: pct(bareNoGpu.map((x) => x.pssMiB), 1) },
        rssMiB: { p50: pct(bareNoGpu.map((x) => x.rssMiB), 0.5) },
        rssOvercount: mean(bareNoGpu.map((x) => x.rssOvercount)),
        sampleRoles: bareNoGpu[2]!.byRole,
      },
    };

    // ------------------------------------------------------------------
    // 2A. Per Chrome BrowserContext (1, 10, 30 contexts on /flow, plus blank n=10)
    // ------------------------------------------------------------------
    {
      const c = await launchChrome({ disableGpu: true, tmpRoot, tag: "ctx-flow" });
      const cdp = await WsCdp.connect(c.wsUrl);
      await sleep(500);
      const baseSnap = samplePids(collectDescendants(c.pid), true);
      let prevPss = baseSnap.pssMiB;
      let prevRenderers = baseSnap.byRole?.renderer?.count ?? 0;
      const deltas: number[] = [];
      const rendererDeltas: number[] = [];
      const checkpoints: Record<number, GroupMem> = {};

      for (let i = 1; i <= 30; i++) {
        const ctx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
        const tgt = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: ctx.browserContextId,
        });
        const att = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: tgt.targetId,
          flatten: true,
        });
        await navAndSettle(cdp, att.sessionId, `${originUrl}/flow?ctx=${i}`);
        const snap = samplePids(collectDescendants(c.pid), true);
        deltas.push(r2(snap.pssMiB - prevPss));
        const curRenderers = snap.byRole?.renderer?.count ?? 0;
        rendererDeltas.push(curRenderers - prevRenderers);
        prevPss = snap.pssMiB;
        prevRenderers = curRenderers;
        if (i === 1 || i === 10 || i === 30) checkpoints[i] = snap;
      }
      cdp.close();
      c.close();
      await sleep(300);

      // Blank context delta (n=10)
      const cb = await launchChrome({ disableGpu: true, tmpRoot, tag: "ctx-blank" });
      const cdpb = await WsCdp.connect(cb.wsUrl);
      await sleep(500);
      let prevB = samplePids(collectDescendants(cb.pid), true).pssMiB;
      const blankDeltas: number[] = [];
      for (let i = 1; i <= 10; i++) {
        const ctx = await cdpb.send<{ browserContextId: string }>("Target.createBrowserContext");
        const tgt = await cdpb.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: ctx.browserContextId,
        });
        const att = await cdpb.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: tgt.targetId,
          flatten: true,
        });
        await cdpb.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, att.sessionId);
        await sleep(150);
        const curB = samplePids(collectDescendants(cb.pid), true).pssMiB;
        blankDeltas.push(r2(curB - prevB));
        prevB = curB;
      }
      cdpb.close();
      cb.close();
      await sleep(300);

      out.perBrowserContext = {
        base: baseSnap,
        flowDeltasMiB: { n: deltas.length, p50: pct(deltas, 0.5), p95: pct(deltas, 0.95), mean: mean(deltas), min: pct(deltas, 0), max: pct(deltas, 1) },
        meanRenderersAddedPerCtx: mean(rendererDeltas),
        blankDeltasMiB: { n: blankDeltas.length, p50: pct(blankDeltas, 0.5), mean: mean(blankDeltas) },
        checkpoints,
      };
    }

    // ------------------------------------------------------------------
    // 2B. Per Chrome Tab in SAME BrowserContext (1, 10, 30 tabs on /flow, plus blank n=10)
    // ------------------------------------------------------------------
    {
      const c = await launchChrome({ disableGpu: true, tmpRoot, tag: "tab-flow" });
      const cdp = await WsCdp.connect(c.wsUrl);
      await sleep(500);
      const baseSnap = samplePids(collectDescendants(c.pid), true);
      let prevPss = baseSnap.pssMiB;
      let prevRenderers = baseSnap.byRole?.renderer?.count ?? 0;
      const deltas: number[] = [];
      const rendererDeltas: number[] = [];
      const checkpoints: Record<number, GroupMem> = {};

      for (let i = 1; i <= 30; i++) {
        const tgt = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
        const att = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: tgt.targetId,
          flatten: true,
        });
        await navAndSettle(cdp, att.sessionId, `${originUrl}/flow?tab=${i}`);
        const snap = samplePids(collectDescendants(c.pid), true);
        deltas.push(r2(snap.pssMiB - prevPss));
        const curRenderers = snap.byRole?.renderer?.count ?? 0;
        rendererDeltas.push(curRenderers - prevRenderers);
        prevPss = snap.pssMiB;
        prevRenderers = curRenderers;
        if (i === 1 || i === 10 || i === 30) checkpoints[i] = snap;
      }
      cdp.close();
      c.close();
      await sleep(300);

      // Blank tab delta (n=10)
      const cb = await launchChrome({ disableGpu: true, tmpRoot, tag: "tab-blank" });
      const cdpb = await WsCdp.connect(cb.wsUrl);
      await sleep(500);
      let prevB = samplePids(collectDescendants(cb.pid), true).pssMiB;
      const blankDeltas: number[] = [];
      for (let i = 1; i <= 10; i++) {
        const tgt = await cdpb.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
        const att = await cdpb.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: tgt.targetId,
          flatten: true,
        });
        await cdpb.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, att.sessionId);
        await sleep(150);
        const curB = samplePids(collectDescendants(cb.pid), true).pssMiB;
        blankDeltas.push(r2(curB - prevB));
        prevB = curB;
      }
      cdpb.close();
      cb.close();
      await sleep(300);

      out.perTabSameContext = {
        base: baseSnap,
        flowDeltasMiB: { n: deltas.length, p50: pct(deltas, 0.5), p95: pct(deltas, 0.95), mean: mean(deltas), min: pct(deltas, 0), max: pct(deltas, 1) },
        meanRenderersAddedPerTab: mean(rendererDeltas),
        blankDeltasMiB: { n: blankDeltas.length, p50: pct(blankDeltas, 0.5), mean: mean(blankDeltas) },
        checkpoints,
      };
    }

    // ------------------------------------------------------------------
    // 3. Per-Session Relay Process vs Shared Host Relay (Go native AND Bun JS) at N = 1, 10, 30
    // ------------------------------------------------------------------
    out.relays = { goPerSession: {}, goSharedHost: {}, bunPerSession: {}, bunSharedHost: {} };
    for (const N of [1, 10, 30]) {
      // Go per-session relays
      {
        const procs: ChildProcess[] = [];
        const pids: number[] = [];
        for (let i = 0; i < N; i++) {
          const { proc, ready } = await spawnJsonReady(HOST_PROCS_BIN, [
            "relay-proc",
            "-listeners",
            "1",
            "-origin",
            `127.0.0.1:${fixture.port}`,
          ]);
          procs.push(proc);
          pids.push(ready.pid);
          await warmupProxyPort(ready.ports[0]!, 3);
        }
        await sleep(200);
        out.relays.goPerSession[N] = samplePids(pids);
        for (const p of procs) {
          try { process.kill(p.pid!, "SIGKILL"); } catch {}
        }
        await sleep(150);
      }

      // Go shared host relay
      {
        const { proc, ready } = await spawnJsonReady(HOST_PROCS_BIN, [
          "relay-proc",
          "-listeners",
          String(N),
          "-origin",
          `127.0.0.1:${fixture.port}`,
        ]);
        for (const pt of ready.ports as number[]) await warmupProxyPort(pt, 3);
        await sleep(200);
        out.relays.goSharedHost[N] = samplePids([ready.pid]);
        try { process.kill(proc.pid!, "SIGKILL"); } catch {}
        await sleep(150);
      }

      // Bun per-session relays
      {
        const procs: ChildProcess[] = [];
        const pids: number[] = [];
        for (let i = 0; i < N; i++) {
          const { proc, ready } = await spawnJsonReady(process.execPath, [
            "run",
            BUN_RELAY_SCRIPT,
            "1",
            "127.0.0.1",
            String(fixture.port),
          ]);
          procs.push(proc);
          pids.push(ready.pid);
          await warmupProxyPort(ready.ports[0]!, 3);
        }
        await sleep(200);
        out.relays.bunPerSession[N] = samplePids(pids);
        for (const p of procs) {
          try { process.kill(p.pid!, "SIGKILL"); } catch {}
        }
        await sleep(150);
      }

      // Bun shared host relay
      {
        const { proc, ready } = await spawnJsonReady(process.execPath, [
          "run",
          BUN_RELAY_SCRIPT,
          String(N),
          "127.0.0.1",
          String(fixture.port),
        ]);
        for (const pt of ready.ports as number[]) await warmupProxyPort(pt, 3);
        await sleep(200);
        out.relays.bunSharedHost[N] = samplePids([ready.pid]);
        try { process.kill(proc.pid!, "SIGKILL"); } catch {}
        await sleep(150);
      }
    }

    // ------------------------------------------------------------------
    // 4A. Candidate A vs B on SHARED CHROME with 1, 10, 30 BrowserContexts
    // ------------------------------------------------------------------
    out.sharedChromeCompare = {};
    for (const N of [1, 10, 30]) {
      const c = await launchChrome({ disableGpu: true, tmpRoot, tag: `cmp-shared-${N}` });
      const cdp = await WsCdp.connect(c.wsUrl);
      const specs: Array<{ id: string; wsUrl: string; sessionId: string }> = [];
      for (let i = 0; i < N; i++) {
        const ctx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
        const tgt = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: ctx.browserContextId,
        });
        const att = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: tgt.targetId,
          flatten: true,
        });
        await navAndSettle(cdp, att.sessionId, `${originUrl}/flow?shared=${N}-${i}`);
        // Get page-level WS URL or browser WS URL + targetId; use browser WS + page WS URL via /json/list
        specs.push({ id: `s${i}`, wsUrl: c.wsUrl, sessionId: att.sessionId });
      }
      // Fetch per-page WS URLs so each process can attach cleanly without stealing the harness sessionId
      const pageList = (await (await fetch(c.wsUrl.replace("ws://", "http://").replace(/\/devtools\/browser\/.*/, "/json/list"))).json()) as any[];
      const flowPages = pageList.filter((p) => String(p.url).includes("/flow?shared=")).slice(0, N);
      const pageSpecs = flowPages.map((p, i) => ({ id: `s${i}`, wsUrl: p.webSocketDebuggerUrl as string, sessionId: "" }));

      // Candidate A: N dedicated Go session-procs + N dedicated Go relay-procs
      const candAProcs: ChildProcess[] = [];
      const sessPids: number[] = [];
      const relayPids: number[] = [];
      for (let i = 0; i < pageSpecs.length; i++) {
        const sp = pageSpecs[i]!;
        const s = await spawnJsonReady(HOST_PROCS_BIN, [
          "session-proc",
          "-id",
          sp.id,
          "-ws-url",
          sp.wsUrl,
          "-ctl-sock",
          join(tmpRoot, `a-${N}-${i}.ctl`),
        ]);
        candAProcs.push(s.proc);
        sessPids.push(s.ready.pid);

        const r = await spawnJsonReady(HOST_PROCS_BIN, [
          "relay-proc",
          "-listeners",
          "1",
          "-origin",
          `127.0.0.1:${fixture.port}`,
        ]);
        candAProcs.push(r.proc);
        relayPids.push(r.ready.pid);
        await warmupProxyPort(r.ready.ports[0]!, 2);
      }
      await sleep(300);
      const chromePidsA = collectDescendants(c.pid);
      const snapA_chrome = samplePids(chromePidsA, true);
      const snapA_sess = samplePids(sessPids);
      const snapA_relay = samplePids(relayPids);
      const snapA_total = samplePids([...chromePidsA, ...sessPids, ...relayPids]);

      for (const p of candAProcs) {
        try { process.kill(p.pid!, "SIGKILL"); } catch {}
      }
      await sleep(250);

      // Candidate B: 1 shared Go host-proc (N actors) + 1 shared Go relay-proc (N listeners)
      const targetsPath = join(tmpRoot, `b-shared-${N}.json`);
      writeFileSync(targetsPath, JSON.stringify(pageSpecs));
      const hostP = await spawnJsonReady(HOST_PROCS_BIN, [
        "host-proc",
        "-targets-file",
        targetsPath,
        "-ctl-sock",
        join(tmpRoot, `b-${N}.ctl`),
      ]);
      const relayB = await spawnJsonReady(HOST_PROCS_BIN, [
        "relay-proc",
        "-listeners",
        String(N),
        "-origin",
        `127.0.0.1:${fixture.port}`,
      ]);
      for (const pt of relayB.ready.ports as number[]) await warmupProxyPort(pt, 2);
      await sleep(300);

      const chromePidsB = collectDescendants(c.pid);
      const snapB_chrome = samplePids(chromePidsB, true);
      const snapB_host = samplePids([hostP.ready.pid]);
      const snapB_relay = samplePids([relayB.ready.pid]);
      const snapB_total = samplePids([...chromePidsB, hostP.ready.pid, relayB.ready.pid]);

      try { process.kill(hostP.proc.pid!, "SIGKILL"); } catch {}
      try { process.kill(relayB.proc.pid!, "SIGKILL"); } catch {}
      cdp.close();
      c.close();
      await sleep(300);

      const savingsPct = snapA_total.pssMiB > 0 ? r2(((snapA_total.pssMiB - snapB_total.pssMiB) / snapA_total.pssMiB) * 100) : 0;
      const controlSavingsPct =
        snapA_sess.pssMiB + snapA_relay.pssMiB > 0
          ? r2((((snapA_sess.pssMiB + snapA_relay.pssMiB) - (snapB_host.pssMiB + snapB_relay.pssMiB)) / (snapA_sess.pssMiB + snapA_relay.pssMiB)) * 100)
          : 0;

      out.sharedChromeCompare[N] = {
        candidateA: {
          chrome: snapA_chrome,
          sessionProcs: snapA_sess,
          relayProcs: snapA_relay,
          total: snapA_total,
          pssPerContextMiB: r2(snapA_total.pssMiB / N),
        },
        candidateB: {
          chrome: snapB_chrome,
          hostProc: snapB_host,
          relayProc: snapB_relay,
          total: snapB_total,
          pssPerContextMiB: r2(snapB_total.pssMiB / N),
        },
        deltaMiB: r2(snapA_total.pssMiB - snapB_total.pssMiB),
        totalSavingsPctBvsA: savingsPct,
        controlAndRelaySavingsPctBvsA: controlSavingsPct,
      };
    }

    // ------------------------------------------------------------------
    // 4B. Candidate A vs B on ISOLATED CHROME PER SESSION (N = 1, 10, 30 Chromiums)
    // ------------------------------------------------------------------
    out.isolatedChromeCompare = {};
    for (const N of [1, 10, 30]) {
      const chromes: Array<{ pid: number; wsUrl: string; close: () => void }> = [];
      const pageSpecs: Array<{ id: string; wsUrl: string; sessionId: string }> = [];
      for (let i = 0; i < N; i++) {
        const ch = await launchChrome({ disableGpu: true, tmpRoot, tag: `iso-${N}-${i}` });
        chromes.push(ch);
        const cdp = await WsCdp.connect(ch.wsUrl);
        const { targetInfos } = await cdp.send<{ targetInfos: any[] }>("Target.getTargets");
        const pt = targetInfos.find((t) => t.type === "page");
        const att = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: pt.targetId,
          flatten: true,
        });
        await navAndSettle(cdp, att.sessionId, `${originUrl}/flow?iso=${N}-${i}`);
        cdp.close();
        const pageList = (await (await fetch(ch.wsUrl.replace("ws://", "http://").replace(/\/devtools\/browser\/.*/, "/json/list"))).json()) as any[];
        const fp = pageList.find((p) => String(p.url).includes("/flow?iso=")) ?? pageList[0];
        pageSpecs.push({ id: `s${i}`, wsUrl: fp.webSocketDebuggerUrl as string, sessionId: "" });
      }
      await sleep(400);

      // Candidate A: N Chromiums + N Go session-procs + N Go per-session relays
      const candAProcs: ChildProcess[] = [];
      const sessPids: number[] = [];
      const relayPids: number[] = [];
      for (let i = 0; i < N; i++) {
        const sp = pageSpecs[i]!;
        const s = await spawnJsonReady(HOST_PROCS_BIN, [
          "session-proc",
          "-id",
          sp.id,
          "-ws-url",
          sp.wsUrl,
          "-ctl-sock",
          join(tmpRoot, `iso-a-${N}-${i}.ctl`),
        ]);
        candAProcs.push(s.proc);
        sessPids.push(s.ready.pid);

        const r = await spawnJsonReady(HOST_PROCS_BIN, [
          "relay-proc",
          "-listeners",
          "1",
          "-origin",
          `127.0.0.1:${fixture.port}`,
        ]);
        candAProcs.push(r.proc);
        relayPids.push(r.ready.pid);
        await warmupProxyPort(r.ready.ports[0]!, 2);
      }
      await sleep(300);
      const allChromePidsA = chromes.flatMap((ch) => collectDescendants(ch.pid));
      const snapA_chrome = samplePids(allChromePidsA);
      const snapA_sess = samplePids(sessPids);
      const snapA_relay = samplePids(relayPids);
      const snapA_total = samplePids([...allChromePidsA, ...sessPids, ...relayPids]);

      for (const p of candAProcs) {
        try { process.kill(p.pid!, "SIGKILL"); } catch {}
      }
      await sleep(250);

      // Candidate B: Same N Chromiums + 1 shared Go host-proc + 1 shared Go relay-proc
      const targetsPath = join(tmpRoot, `iso-b-${N}.json`);
      writeFileSync(targetsPath, JSON.stringify(pageSpecs));
      const hostP = await spawnJsonReady(HOST_PROCS_BIN, [
        "host-proc",
        "-targets-file",
        targetsPath,
        "-ctl-sock",
        join(tmpRoot, `iso-b-${N}.ctl`),
      ]);
      const relayB = await spawnJsonReady(HOST_PROCS_BIN, [
        "relay-proc",
        "-listeners",
        String(N),
        "-origin",
        `127.0.0.1:${fixture.port}`,
      ]);
      for (const pt of relayB.ready.ports as number[]) await warmupProxyPort(pt, 2);
      await sleep(300);

      const allChromePidsB = chromes.flatMap((ch) => collectDescendants(ch.pid));
      const snapB_chrome = samplePids(allChromePidsB);
      const snapB_host = samplePids([hostP.ready.pid]);
      const snapB_relay = samplePids([relayB.ready.pid]);
      const snapB_total = samplePids([...allChromePidsB, hostP.ready.pid, relayB.ready.pid]);

      try { process.kill(hostP.proc.pid!, "SIGKILL"); } catch {}
      try { process.kill(relayB.proc.pid!, "SIGKILL"); } catch {}
      for (const ch of chromes) ch.close();
      await sleep(400);

      const savingsPct = snapA_total.pssMiB > 0 ? r2(((snapA_total.pssMiB - snapB_total.pssMiB) / snapA_total.pssMiB) * 100) : 0;
      out.isolatedChromeCompare[N] = {
        candidateA: {
          chromes: snapA_chrome,
          sessionProcs: snapA_sess,
          relayProcs: snapA_relay,
          total: snapA_total,
          pssPerSessionMiB: r2(snapA_total.pssMiB / N),
        },
        candidateB: {
          chromes: snapB_chrome,
          hostProc: snapB_host,
          relayProc: snapB_relay,
          total: snapB_total,
          pssPerSessionMiB: r2(snapB_total.pssMiB / N),
        },
        deltaMiB: r2(snapA_total.pssMiB - snapB_total.pssMiB),
        totalSavingsPctBvsA: savingsPct,
      };
    }

    out.host.loadEnd = loadavg();
    writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
    console.log(JSON.stringify({
      bareChrome: out.bareChrome,
      perBrowserContext: {
        flowDeltasMiB: out.perBrowserContext.flowDeltasMiB,
        blankDeltasMiB: out.perBrowserContext.blankDeltasMiB,
        meanRenderersAddedPerCtx: out.perBrowserContext.meanRenderersAddedPerCtx,
        pssAt1_10_30: [1, 10, 30].map((k) => out.perBrowserContext.checkpoints[k]?.pssMiB),
      },
      perTabSameContext: {
        flowDeltasMiB: out.perTabSameContext.flowDeltasMiB,
        blankDeltasMiB: out.perTabSameContext.blankDeltasMiB,
        meanRenderersAddedPerTab: out.perTabSameContext.meanRenderersAddedPerTab,
        pssAt1_10_30: [1, 10, 30].map((k) => out.perTabSameContext.checkpoints[k]?.pssMiB),
      },
      relaysSummary: {
        goPerSessionPss: [1, 10, 30].map((k) => out.relays.goPerSession[k]?.pssMiB),
        goSharedHostPss: [1, 10, 30].map((k) => out.relays.goSharedHost[k]?.pssMiB),
        bunPerSessionPss: [1, 10, 30].map((k) => out.relays.bunPerSession[k]?.pssMiB),
        bunSharedHostPss: [1, 10, 30].map((k) => out.relays.bunSharedHost[k]?.pssMiB),
      },
      sharedChromeSavingsPct: [1, 10, 30].map((k) => ({ N: k, A: out.sharedChromeCompare[k].candidateA.total.pssMiB, B: out.sharedChromeCompare[k].candidateB.total.pssMiB, savePct: out.sharedChromeCompare[k].totalSavingsPctBvsA })),
      isolatedChromeSavingsPct: [1, 10, 30].map((k) => ({ N: k, A: out.isolatedChromeCompare[k].candidateA.total.pssMiB, B: out.isolatedChromeCompare[k].candidateB.total.pssMiB, savePct: out.isolatedChromeCompare[k].totalSavingsPctBvsA })),
      host: out.host,
    }, null, 2));
  } finally {
    fixture.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
