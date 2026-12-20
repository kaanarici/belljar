// SPDX-License-Identifier: Apache-2.0
// I03 adopt_50 (slice 08a): restart the auto-started local daemon while real Playwright clients hold CDP sockets.
//
//   bun bench/restart/run.ts <belljar-binary | src> <outDir> [sessions=10] [socketsPerSession=5] [planned=50] [killed=50]
//
// Each restart replaces the daemon process: `planned` starts a successor with the same argv (the old daemon
// retires; a parent without owner support gets SIGTERM first), `killed` SIGKILLs it and then starts the successor.
// After every restart each original socket must answer through its original page (a heap counter that never
// resets), every session must keep its original Chrome PIDs, and one fresh client must attach. A prober opens a
// new connection to /v1/health every 20 ms and records refusals and the longest wait.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const P10_DIR = resolve(import.meta.dir, "../../probes/P10");
const { chromium } = await import(Bun.resolveSync("playwright-core", P10_DIR));

const [binArg = "", outDir = "", sArg = "10", kArg = "5", pArg = "50", xArg = "50"] = process.argv.slice(2);
if (!binArg || !outDir) {
  console.error(
    "usage: bun bench/restart/run.ts <belljar-binary|src> <outDir> [sessions] [perSession] [planned] [killed]",
  );
  process.exit(2);
}
const SESSIONS = Number(sArg);
const PER = Number(kArg);
const PLANNED = Number(pArg);
const KILLED = Number(xArg);
// `src` runs this checkout's CLI from source; `src:<repo>` runs another checkout's (for a parent commit).
const cliCmd = binArg.startsWith("src")
  ? [
      process.execPath,
      resolve(binArg.slice(4) || resolve(import.meta.dir, "../.."), "packages/cli/src/cli.ts"),
    ]
  : [resolve(binArg)];
mkdirSync(outDir, { recursive: true });

const root = mkdtempSync(join(tmpdir(), "bj-restart-"));
const runtimeDir = join(root, "run");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"),
  BELLJAR_RUNTIME_DIR: runtimeDir,
  BELLJAR_DAEMON_IDLE_MS: "600000",
  BELLJAR_DAEMON_MAX_CONCURRENT: String(SESSIONS + 2),
  BELLJAR_SESSION_OWNERS: "1",
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
};
mkdirSync(env.HOME as string, { recursive: true });
mkdirSync(env.TMPDIR as string, { recursive: true });

const fixture = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () =>
    new Response("<!doctype html><title>adopt</title><body>adopt<script>window.__n=0</script></body>", {
      headers: { "content-type": "text/html" },
    }),
});
const fixtureUrl = `http://127.0.0.1:${fixture.port}/`;

async function cli(args: string[]) {
  const p = Bun.spawn([...cliCmd, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, out, err };
}

type Locator = { url: string; pid: number };
const locatorPath = join(runtimeDir, "daemon.json");
const readLocator = (): Locator => JSON.parse(readFileSync(locatorPath, "utf8")) as Locator;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const childPids = (pid: number): number[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
};
const commandOf = (pid: number) =>
  execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();

function readSession(name: string) {
  const sdir = join(runtimeDir, "sessions");
  const cur = JSON.parse(readFileSync(join(sdir, `${name}.json`), "utf8")) as {
    endpoint: string;
    leaseId: string;
    generation: number;
  };
  return { ...cur, bearer: readFileSync(join(sdir, `${name}.bearer`), "utf8").trim() };
}

async function issueCdp(name: string) {
  const s = readSession(name);
  const res = await fetch(`${s.endpoint}/v1/leases/${encodeURIComponent(s.leaseId)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${s.bearer}`,
      "if-match": `"g${s.generation}"`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "issue", scope: "cdp_owner", compatibility: "playwright" }),
  });
  const body = (await res.json()) as { grant?: { token: string }; endpoint?: { cdpBasePath?: string } };
  if (!body.grant) throw new Error(`issue failed ${res.status} ${JSON.stringify(body)}`);
  return { base: `${s.endpoint}${body.endpoint?.cdpBasePath ?? ""}`, token: body.grant.token };
}

/** Owner PID -> Chrome PIDs per lease (owner mode); for an in-process daemon the daemon's own children. */
function chromeByLease(daemonPid: number): Map<string, string> {
  const out = new Map<string, string>();
  const odir = join(runtimeDir, "o");
  if (existsSync(odir)) {
    for (const f of readdirSync(odir).filter((n) => n.endsWith(".json") && n !== "agent.json")) {
      try {
        const rec = JSON.parse(readFileSync(join(odir, f), "utf8")) as { pid: number; leaseId?: string };
        if (rec.leaseId) out.set(rec.leaseId, `${rec.pid}:${childPids(rec.pid).sort().join(",")}`);
      } catch {}
    }
  }
  if (out.size === 0) out.set("*", `${daemonPid}:${childPids(daemonPid).sort().join(",")}`);
  return out;
}

const log: string[] = [];
const note = (row: Record<string, unknown>) => {
  log.push(JSON.stringify(row));
  console.log(JSON.stringify(row));
};

// 1. Sessions through the CLI (auto-starts the daemon), then the original Playwright sockets.
for (let i = 0; i < SESSIONS; i++) {
  const r = await cli(["browse", "open", fixtureUrl, "--session", `s${i}`, "--json"]);
  if (r.code !== 0) throw new Error(`open s${i} failed: ${r.out.slice(0, 300)} ${r.err.slice(0, 300)}`);
}
const daemonArgv = commandOf(readLocator().pid);
const argv = daemonArgv.split(" ");
note({ event: "daemon", pid: readLocator().pid, argv: daemonArgv });

interface Client {
  id: string;
  browser: { isConnected(): boolean; close(): Promise<void>; on(e: string, f: () => void): void };
  page: { evaluate<T>(f: () => T): Promise<T> };
  expect: number;
  dropped: boolean;
}
const clients: Client[] = [];
const grants: Array<{ base: string; token: string }> = [];
for (let i = 0; i < SESSIONS; i++) {
  // Sockets of one grant share one driver interval; a second grant would be refused while the first writes.
  const { base, token } = await issueCdp(`s${i}`);
  grants.push({ base, token });
  for (let k = 0; k < PER; k++) {
    const browser = await chromium.connectOverCDP(base, { headers: { Authorization: `Bearer ${token}` } });
    // Each client drives its own tab, so each socket has its own page heap and counter.
    const page = await browser.contexts()[0].newPage();
    await page.goto(fixtureUrl, { waitUntil: "domcontentloaded" });
    const c: Client = { id: `s${i}.${k}`, browser, page, expect: 0, dropped: false };
    browser.on("disconnected", () => {
      c.dropped = true;
    });
    clients.push(c);
  }
}
const pageCount = new Map<string, number>();
async function checkAll(): Promise<{ ok: number; bad: string[] }> {
  const bad: string[] = [];
  let ok = 0;
  for (const c of clients) {
    const sess = c.id;
    const want = (pageCount.get(sess) ?? 0) + 1;
    try {
      const got = await Promise.race([
        c.page.evaluate(() => {
          const w = window as unknown as { __n: number };
          w.__n += 1;
          return w.__n;
        }),
        Bun.sleep(5_000).then(() => -1),
      ]);
      pageCount.set(sess, got > 0 ? got : want);
      if (got === want && c.browser.isConnected() && !c.dropped) ok += 1;
      else bad.push(`${c.id}:got=${got}:want=${want}:connected=${c.browser.isConnected()}`);
    } catch (e) {
      bad.push(`${c.id}:${String(e).slice(0, 80)}`);
    }
  }
  return { ok, bad };
}

const base0 = await checkAll();
const chrome0 = chromeByLease(readLocator().pid);
note({
  event: "baseline",
  sockets: clients.length,
  ok: base0.ok,
  bad: base0.bad,
  chrome: Object.fromEntries(chrome0),
});

// 2. Prober in its own process: a fresh connection every 20 ms.
const origin = readLocator().url;
const probeOut = join(root, "probe.json");
const prober = Bun.spawn([process.execPath, join(import.meta.dir, "probe.ts"), origin, probeOut], {
  env,
  stdio: ["ignore", "inherit", "inherit"],
});
let restartNo = 0;

async function waitSuccessor(child: Bun.Subprocess, oldPid: number, t0: number): Promise<number> {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    try {
      const loc = readLocator();
      if (loc.pid === child.pid) {
        const res = await fetch(`${loc.url}/v1/health`);
        if (res.ok) return performance.now() - t0;
      }
    } catch {}
    await Bun.sleep(2);
  }
  throw new Error(`successor ${child.pid} never became ready (old ${oldPid} alive=${alive(oldPid)})`);
}

// 3. Restarts.
const rows: Array<Record<string, unknown>> = [];
const plan = [...Array(PLANNED).fill("planned"), ...Array(KILLED).fill("killed")] as Array<
  "planned" | "killed"
>;
let fresh = 0;
for (const kind of plan) {
  restartNo += 1;
  const old = readLocator().pid;
  const t0 = performance.now();
  if (kind === "killed") process.kill(old, "SIGKILL");
  else if (!daemonArgv.includes("--owner-dir")) {
    // No owner support: a planned restart is SIGTERM, and the successor starts once the old daemon is gone.
    process.kill(old, "SIGTERM");
    const gone = Date.now() + 60_000;
    while (alive(old) && Date.now() < gone) await Bun.sleep(10);
  }
  const child = Bun.spawn(argv, { env, stdio: ["ignore", "ignore", "ignore"], detached: true } as never);
  (child as Bun.Subprocess).unref();
  let adoptMs = -1;
  let err = "";
  try {
    adoptMs = await waitSuccessor(child as Bun.Subprocess, old, t0);
  } catch (e) {
    err = String(e);
  }
  const deadline = Date.now() + 10_000;
  while (alive(old) && Date.now() < deadline) await Bun.sleep(10);
  const check = await checkAll();
  const chrome = chromeByLease(readLocator().pid);
  const chromeSame = [...chrome0].every(([lease, pids]) => chrome.get(lease) === pids);
  let freshOk = false;
  let freshErr = "";
  const freshAtMs = Date.now();
  try {
    const { base, token } = grants[restartNo % SESSIONS] as { base: string; token: string };
    const b = await chromium.connectOverCDP(base, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 5_000,
    });
    freshOk = b.contexts()[0]?.pages().length > 0;
    await b.close();
    if (freshOk) fresh += 1;
  } catch (e) {
    freshErr = String(e).split("\n").slice(0, 3).join(" | ").slice(0, 300);
    // Keep the agent and owner logs from the moment of failure.
    execFileSync("cp", ["-R", join(runtimeDir, "o"), join(outDir, `fail-${restartNo}`)]);
  }
  const row = {
    restart: restartNo,
    kind,
    adoptMs: Number(adoptMs.toFixed(1)),
    oldExited: !alive(old),
    ok: check.ok,
    bad: check.bad.slice(0, 5),
    chromeSame,
    freshOk,
    ...(freshErr ? { freshErr, freshAtMs } : {}),
    err,
  };
  rows.push(row);
  note(row);
  if (err && !existsSync(locatorPath)) break;
}
prober.kill("SIGTERM");
await prober.exited;
// A prober killed before it installed its handler writes nothing (only on runs with no restarts).
const probe = (
  existsSync(probeOut) ? JSON.parse(readFileSync(probeOut, "utf8")) : { n: 0, refused: 0, maxMs: 0 }
) as {
  n: number;
  refused: number;
  maxMs: number;
};

const okRows = rows.filter((r) => r.ok === clients.length && r.chromeSame && r.freshOk);
const adopt = rows.map((r) => r.adoptMs as number).filter((n) => n >= 0);
const summary = {
  binary: binArg,
  sessions: SESSIONS,
  sockets: clients.length,
  restarts: rows.length,
  planned: rows.filter((r) => r.kind === "planned").length,
  killed: rows.filter((r) => r.kind === "killed").length,
  restartsAllOriginal: okRows.length,
  drops: clients.filter((c) => c.dropped).length,
  freshAttach: `${fresh}/${rows.length}`,
  adoptMsMax: adopt.length ? Math.max(...adopt) : null,
  adoptMsP50: adopt.length ? adopt.sort((a, b) => a - b)[Math.floor(adopt.length / 2)] : null,
  probe,
  pass:
    rows.length === plan.length &&
    okRows.length === rows.length &&
    clients.every((c) => !c.dropped) &&
    adopt.length === rows.length &&
    Math.max(...adopt) <= 1_000 &&
    probe.refused === 0 &&
    probe.maxMs <= 1_000,
};
note({ event: "summary", ...summary });
writeFileSync(join(outDir, "rows.jsonl"), `${log.join("\n")}\n`);
writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);

// 4. Cleanup: clients, sessions, daemon; then count leftovers.
for (const c of clients) await c.browser.close().catch(() => {});
for (let i = 0; i < SESSIONS; i++) await cli(["browse", "close", "--session", `s${i}`, "--json"]);
await cli(["daemon", "stop"]);
await Bun.sleep(1_000);
const odirLeft = existsSync(join(runtimeDir, "o"))
  ? readdirSync(join(runtimeDir, "o")).filter((n) => /^[0-9a-f]{8}\.json$/.test(n))
  : [];
const leftovers = [...chrome0.values()]
  .flatMap((v) => {
    const [owner, kids] = v.split(":");
    return [Number(owner), ...(kids ? kids.split(",").map(Number) : [])];
  })
  .filter((pid) => pid > 0 && alive(pid));
note({ event: "cleanup", leftovers, ownerRecords: odirLeft });
for (const pid of leftovers) process.kill(pid, "SIGKILL");
fixture.stop(true);
if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
else console.log(JSON.stringify({ event: "kept", root }));
process.exit(summary.pass ? 0 : 1);
