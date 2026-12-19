// P01 harness: real Playwright connectOverCDP sockets through agent restarts.
// node socket.ts fd|term|ephemeral   (env N=50 R=100)
import { chromium, type Browser, type Page } from "playwright-core";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import readline from "node:readline";

const arm = process.argv[2] as "fd" | "term" | "ephemeral";
const N = Number(process.env.N ?? 50);
const R = Number(process.env.R ?? 100);
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const BIN = new URL("./bin/", import.meta.url).pathname;
const dir = mkdtempSync("/tmp/p01-");
mkdirSync(`${dir}/home`);
const env = { ...process.env, HOME: `${dir}/home` };
const port = 20000 + Math.floor(Math.random() * 20000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2) : null; };

type Hello = { id: string; pid: number; chromePid: number };
type Agent = { proc: ChildProcess; adopted: any; listeningAt?: number };
const pids = new Set<number>();
const pgids = new Set<number>();

function startAgent(ver: string, epoch: number, spawnN: number, extra: string[] = []): Promise<Agent> {
  const mode = arm === "term" ? "term" : "fd";
  const proc = spawn(`${BIN}owner-${ver}`, ["agent", "-dir", dir, "-mode", mode, "-port", String(port),
    "-spawn", String(spawnN), "-chrome", CHROME, "-epoch", String(epoch), ...extra],
    { env, detached: true, stdio: ["ignore", "pipe", "inherit"] });
  pids.add(proc.pid!);
  return new Promise((resolve, reject) => {
    const a: Agent = { proc, adopted: null };
    readline.createInterface({ input: proc.stdout! }).on("line", (l) => {
      const e = JSON.parse(l);
      if (e.event === "adopted") {
        a.adopted = e;
        for (const s of e.sessions as Hello[]) { pids.add(s.pid); pgids.add(s.chromePid); }
        if (mode === "term") resolve(a);
      }
      if (e.event === "listening") { a.listeningAt = now(); resolve(a); }
    });
    proc.on("exit", (c) => { if (!a.adopted) reject(new Error(`agent exit ${c}`)); });
  });
}

function health(): Promise<boolean> {
  return new Promise((res) => {
    const s = net.connect(port, "127.0.0.1");
    let buf = "";
    s.setTimeout(500, () => { s.destroy(); res(false); });
    s.on("connect", () => s.write("GET /health HTTP/1.1\r\nHost: x\r\n\r\n"));
    s.on("data", (d) => { buf += d; if (buf.endsWith("ok")) { res(true); s.destroy(); } });
    s.on("close", () => res(false));
    s.on("error", () => res(false));
  });
}

// Fresh connection routed through whoever owns the listener right now.
function newConnect(id: string): Promise<number> {
  const t = now();
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/s/${id}`);
    const to = setTimeout(() => { ws.close(); rej(new Error("newConnect timeout")); }, 5000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    ws.onmessage = (m) => { if (JSON.parse(String(m.data)).id === 1) ws.close(); };
    ws.onclose = () => { clearTimeout(to); res(now() - t); };
    ws.onerror = () => { clearTimeout(to); rej(new Error("newConnect error")); };
  });
}

type Client = { id: string; browser: Browser; page: Page; n: number; dropped: boolean; replaced: number; errors: number; lastErr?: string };
const samples: [number, number][] = [];
let running = true;

async function probeLoop(c: Client) {
  while (running && !c.dropped) {
    const t = now();
    try {
      const v = await c.page.evaluate(() => ++(globalThis as any).__n);
      samples.push([t, now() - t]);
      if (v !== c.n + 1) c.replaced++; // JS heap reset => different browser/page
      c.n = v;
    } catch (e) {
      c.errors++;
      c.lastErr = String(e).slice(0, 200);
    }
    await sleep(100);
  }
}

function cleanup() {
  for (const g of pgids) { try { process.kill(-g, "SIGKILL"); } catch {} }
  for (const p of pids) { try { process.kill(p, "SIGKILL"); } catch {} }
}
process.on("exit", cleanup);

const result: any = { arm, N, R, dir, host: { cpus: os.cpus().length, memGiB: os.totalmem() / 2 ** 30, loadStart: os.loadavg() } };

async function ephemeral() {
  const a = await startAgent("v1", 0, N, ["-ephemeral"]);
  const sessions = a.adopted.sessions as Hello[];
  await sleep(1500); // let every Chrome finish booting
  const tKill = now();
  process.kill(a.proc.pid!, "SIGKILL");
  const survivorsAt = async (ms: number) => {
    await sleep(Math.max(0, ms - (now() - tKill)));
    return { ms, sessions: sessions.filter((s) => alive(s.pid)).length, chromeGroups: sessions.filter((s) => alive(-s.chromePid)).length };
  };
  result.ephemeral = { started: sessions.length, at: [await survivorsAt(500), await survivorsAt(2000)] };
}

async function restarts() {
  let term: ChildProcess | undefined;
  if (arm === "term") {
    term = spawn(`${BIN}owner-v1`, ["term", "-dir", dir, "-port", String(port)], { env, detached: true, stdio: "ignore" });
    pids.add(term.pid!);
  }
  let agent = await startAgent("v1", 0, N + 1);
  const orig = new Map((agent.adopted.sessions as Hello[]).map((s) => [s.id, s]));
  const ids = [...orig.keys()].sort().slice(0, N);
  const spare = [...orig.keys()].sort()[N];
  if (arm === "term") while (!(await health())) await sleep(20);

  const tc = now();
  const clients: Client[] = await Promise.all(ids.map(async (id) => {
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}/s/${id}`, { timeout: 60000 });
    const ctx = browser.contexts()[0];
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.evaluate(() => ((globalThis as any).__n = 0));
    const c: Client = { id, browser, page, n: 0, dropped: false, replaced: 0, errors: 0 };
    browser.on("disconnected", () => { c.dropped = true; });
    return c;
  }));
  result.connectMs = +(now() - tc).toFixed(1);
  const loops = clients.map(probeLoop);
  await sleep(1000);

  const rs: any[] = [];
  for (let r = 1; r <= R; r++) {
    const tKill = now();
    const exited = new Promise((res) => agent.proc.once("exit", res));
    process.kill(agent.proc.pid!, "SIGKILL");
    await exited;
    // Every original socket must answer while no agent process exists.
    const down = await Promise.all(clients.map((c) => c.page.evaluate(() => 1).then(() => true, () => false)));
    const downOk = down.filter(Boolean).length;
    let gapMs: number | null = null;
    const gap = (async () => { while (!(await health())) await sleep(5); gapMs = now() - tKill; })();
    agent = await startAgent(r % 2 ? "v2" : "v1", r, 0);
    const adoptMs = now() - tKill;
    await gap;
    const got = agent.adopted.sessions as Hello[];
    const mismatched = got.filter((s) => { const o = orig.get(s.id); return !o || o.pid !== s.pid || o.chromePid !== s.chromePid; }).length
      + (orig.size - got.length);
    let newConnMs: number | null = null, newConnErr: string | null = null;
    try { newConnMs = await newConnect(spare); } catch (e) { newConnErr = String(e); }
    const inWindow = samples.filter(([t]) => t >= tKill && t <= tKill + adoptMs).length;
    rs.push({ r, version: agent.adopted.version, adoptMs: +adoptMs.toFixed(2), agentSelfMs: agent.adopted.ms, gapMs: gapMs && +(gapMs as number).toFixed(2),
      mismatched, lost: (agent.adopted.lost ?? []).length, newConnMs: newConnMs && +newConnMs.toFixed(2), newConnErr, probesDuringRestart: inWindow, downOk,
      dropsSoFar: clients.filter((c) => c.dropped).length });
    await sleep(400);
  }
  const steadyEnd = now();
  result.restarts = {
    n: rs.length,
    drops: clients.filter((c) => c.dropped).length,
    jsHeapResets: clients.reduce((a, c) => a + c.replaced, 0),
    pidOrChromeMismatches: rs.reduce((a, x) => a + x.mismatched, 0),
    probeErrors: clients.reduce((a, c) => a + c.errors, 0),
    firstErr: clients.find((c) => c.lastErr)?.lastErr,
    adoptMs: { p50: pct(rs.map((x) => x.adoptMs), 0.5), p99: pct(rs.map((x) => x.adoptMs), 0.99), max: Math.max(...rs.map((x) => x.adoptMs)) },
    agentSelfAdoptMs: { p50: pct(rs.map((x) => x.agentSelfMs), 0.5), max: Math.max(...rs.map((x) => x.agentSelfMs)) },
    listenerGapMs: { p50: pct(rs.map((x) => x.gapMs), 0.5), max: Math.max(...rs.map((x) => x.gapMs)) },
    newConn: { ok: rs.filter((x) => x.newConnMs != null).length, p50: pct(rs.filter((x) => x.newConnMs != null).map((x) => x.newConnMs), 0.5), firstErr: rs.find((x) => x.newConnErr)?.newConnErr },
    answeredWhileAgentDown: { min: Math.min(...rs.map((x) => x.downOk)), of: clients.length },
    probesDuringRestart: { min: Math.min(...rs.map((x) => x.probesDuringRestart)), total: rs.reduce((a, x) => a + x.probesDuringRestart, 0) },
    versions: [...new Set(rs.map((x) => x.version))],
  };
  const lat = samples.map(([, d]) => d);
  result.probeLatencyMs = { n: lat.length, p50: pct(lat, 0.5), p99: pct(lat, 0.99), max: pct(lat, 1) };

  // Runtime kill: one session process dies; only its client may drop.
  const victim = orig.get(ids[0])!;
  const before = clients.filter((c) => c.dropped).length;
  process.kill(victim.pid, "SIGKILL");
  await sleep(2000);
  const siblingsOk = await Promise.all(clients.slice(1).map((c) => c.page.evaluate(() => (globalThis as any).__n).then(() => true, () => false)));
  result.runtimeKill = {
    victimDropped: clients[0].dropped,
    sessionsLost: clients.filter((c) => c.dropped).length - before,
    siblingsAnswering: siblingsOk.filter(Boolean).length, siblings: siblingsOk.length,
    victimChromeAliveAt2s: alive(-victim.chromePid),
  };

  if (term) { // the terminator is the shared failure domain
    const b = clients.filter((c) => c.dropped).length;
    process.kill(term.pid!, "SIGKILL");
    await sleep(1500);
    result.terminatorKill = { sessionsLost: clients.filter((c) => c.dropped).length - b, of: clients.length - b };
  }
  running = false;
  await Promise.all(loops);
  result.perRestart = rs;
  result.steadyWindowMs = +(steadyEnd - tc).toFixed(0);
}

try {
  if (arm === "ephemeral") await ephemeral(); else await restarts();
} catch (e) {
  result.error = String((e as Error)?.stack ?? e);
} finally {
  result.host.loadEnd = os.loadavg();
  cleanup();
  await sleep(1000);
  result.leftover = { pids: [...pids].filter(alive).length, chromeGroups: [...pgids].filter((g) => alive(-g)).length };
  const out = JSON.stringify(result, null, 2);
  writeFileSync(new URL(`./results/${arm}-N${N}-R${R}${process.env.RUN ?? ""}.json`, import.meta.url), out);
  console.log(out);
  process.exit(0);
}
