// SPDX-License-Identifier: Apache-2.0
// Single-node outage checks for slice 08a, against an installed binary and real Chrome:
//   burst   I05: 16 keyed creates race for 8 slots; replays and a changed-args reuse.
//   scope   I04: SIGKILL one session owner, then one Chrome; siblings keep their original sockets, the lost
//                lease stays lost (410) across an agent restart and is never adopted.
//   node    I14: SIGKILL the agent and keep it down; the original driver clicks at 11 s and 59 s.
//   submit  I10 path: SIGKILL the agent 0-80 ms into a keyed click, start a successor, replay the key.
// An independent origin process (bench/submit-once/origin.ts) keeps the effect ledger.
//
//   bun bench/restart/outage.ts <belljar-binary> <outDir> [burst,scope,node,submit] [outageSec=60] [submits=20]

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

const [binArg = "", outDir = "", which = "burst,scope,node,submit", outArg = "60", subArg = "20"] =
  process.argv.slice(2);
if (!binArg || !outDir) {
  console.error(
    "usage: bun bench/restart/outage.ts <belljar-binary> <outDir> [scenarios] [outageSec] [submits]",
  );
  process.exit(2);
}
const bin = resolve(binArg);
const scenarios = new Set(which.split(","));
const OUTAGE_S = Number(outArg);
const SUBMITS = Number(subArg);
mkdirSync(outDir, { recursive: true });

const root = mkdtempSync(join(tmpdir(), "bj-outage-"));
const runtimeDir = join(root, "run");
mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"),
  BELLJAR_RUNTIME_DIR: runtimeDir,
  BELLJAR_EFFECTS_DIR: join(root, "effects"),
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
};
for (const d of [env.HOME, env.TMPDIR]) mkdirSync(d as string, { recursive: true });

const ledger = join(root, "ledger.jsonl");
const origin = Bun.spawn([process.execPath, resolve(import.meta.dir, "../submit-once/origin.ts"), ledger], {
  stdout: "pipe",
  stderr: "inherit",
});
const originReader = origin.stdout.getReader();
const { value: firstLine } = await originReader.read();
const originBase = `http://127.0.0.1:${(JSON.parse(new TextDecoder().decode(firstLine)) as { port: number }).port}`;
const count = async (order: string) =>
  (
    (await (await fetch(`${originBase}/ctl/count?order=${encodeURIComponent(order)}`)).json()) as {
      count: number;
    }
  ).count;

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
const ownerSupport = execFileSync(bin, ["daemon", "--help"], { encoding: "utf8" }).includes("--owner-dir");
const keyPath = join(runtimeDir, "daemon.key");
writeFileSync(keyPath, `belljar_local_${crypto.randomUUID().replaceAll("-", "")}\n`, { mode: 0o600 });
const apiKey = readFileSync(keyPath, "utf8").trim();
const locatorPath = join(runtimeDir, "daemon.json");
const daemonArgs = [
  "daemon",
  "--host",
  "127.0.0.1",
  "--port",
  "0",
  "--backend",
  "local",
  "--allow-loopback-egress",
  "--warm-pool",
  "0",
  "--idle-shutdown-ms",
  "600000",
  "--max-concurrent",
  "8",
  "--api-key-file",
  keyPath,
  "--locator-file",
  locatorPath,
  "--journal-db",
  join(runtimeDir, "daemon-journal.sqlite"),
  ...(ownerSupport ? ["--owner-dir", join(runtimeDir, "o")] : []),
];
const locator = () => JSON.parse(readFileSync(locatorPath, "utf8")) as { url: string; pid: number };

/** Starts a daemon (successor when one runs) and waits until the locator names it and it answers. */
async function startDaemon(): Promise<number> {
  const child = Bun.spawn([bin, ...daemonArgs], { env, stdio: ["ignore", "ignore", "ignore"] });
  child.unref();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const loc = locator();
      if (loc.pid === child.pid && (await fetch(`${loc.url}/v1/health`)).ok) return child.pid;
    } catch {}
    await Bun.sleep(5);
  }
  throw new Error("daemon did not start");
}
async function killAgent(): Promise<number> {
  const { pid } = locator();
  process.kill(pid, "SIGKILL");
  while (alive(pid)) await Bun.sleep(2);
  return pid;
}

async function cli(args: string[], session: string) {
  const p = Bun.spawn([bin, "browse", ...args, "--session", session, "--json"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(out || err) as Record<string, unknown>;
  } catch {}
  return { code, json, err: err.slice(0, 200) };
}
function sessionOf(name: string) {
  const sdir = join(runtimeDir, "sessions");
  const cur = JSON.parse(readFileSync(join(sdir, `${name}.json`), "utf8")) as {
    endpoint: string;
    leaseId: string;
    generation: number;
  };
  return { ...cur, bearer: readFileSync(join(sdir, `${name}.bearer`), "utf8").trim() };
}
async function attach(name: string) {
  const s = sessionOf(name);
  const res = await fetch(`${s.endpoint}/v1/leases/${encodeURIComponent(s.leaseId)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${s.bearer}`,
      "if-match": `"g${s.generation}"`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "issue", scope: "cdp_owner", compatibility: "playwright" }),
  });
  const body = (await res.json()) as { grant: { token: string }; endpoint: { cdpBasePath: string } };
  const browser = await chromium.connectOverCDP(`${s.endpoint}${body.endpoint.cdpBasePath}`, {
    headers: { Authorization: `Bearer ${body.grant.token}` },
  });
  const page = await browser.contexts()[0].newPage();
  await page.goto(`${originBase}/shop?order=${name}`, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    (window as unknown as { __n: number }).__n = 0;
  });
  let dropped = false;
  browser.on("disconnected", () => {
    dropped = true;
  });
  const tick = async () => {
    try {
      const n = await Promise.race([
        page.evaluate(() => ++(window as unknown as { __n: number }).__n),
        Bun.sleep(5_000).then(() => -1),
      ]);
      return { ok: n > 0 && !dropped, n };
    } catch {
      return { ok: false, n: -1 };
    }
  };
  return { browser, page, tick, leaseId: s.leaseId };
}
const ownerOf = (leaseId: string): number | undefined => {
  const odir = join(runtimeDir, "o");
  if (!existsSync(odir)) return undefined;
  for (const f of readdirSync(odir)) {
    if (!/^[0-9a-f]{8}\.json$/.test(f)) continue;
    const rec = JSON.parse(readFileSync(join(odir, f), "utf8")) as { pid: number; leaseId?: string };
    if (rec.leaseId === leaseId) return rec.pid;
  }
  return undefined;
};
const leaseStatus = async (leaseId: string) =>
  (
    await fetch(`${locator().url}/v1/leases/${encodeURIComponent(leaseId)}`, {
      headers: { authorization: `Bearer ${apiKey}` },
    })
  ).status;

const results: Record<string, unknown> = { binary: bin, ownerSupport };
const note = (k: string, v: unknown) => {
  results[k] = v;
  console.log(JSON.stringify({ [k]: v }));
};

await startDaemon();

if (scenarios.has("burst")) {
  const create = (key: string, ttlMs = 60_000) =>
    fetch(`${locator().url}/v1/leases?waitMs=1000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "idempotency-key": key,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ttlMs }),
    }).then(async (r) => ({
      status: r.status,
      retryAfter: r.headers.get("retry-after"),
      body: (await r.json()) as {
        handle?: string;
        acquired?: { generation: number };
        error?: { code: string };
      },
    }));
  const replies = await Promise.all(Array.from({ length: 16 }, (_, i) => create(`burst-${i}`)));
  const admitted = replies.filter((r) => r.status === 201 || r.status === 202);
  const refused = replies.filter((r) => r.status === 429);
  const typed = refused.filter((r) => r.body.error?.code === "capacity_refused" && r.retryAfter);
  const key = `burst-${replies.findIndex((r) => r.status === 201 || r.status === 202)}`;
  const first = replies[Number(key.slice(6))];
  const replayA = await create(key);
  const replayB = await create(key);
  const changed = await create(key, 61_000);
  const ids = new Set(admitted.map((r) => r.body.handle));
  note("burst", {
    admitted: admitted.length,
    refused429: refused.length,
    typedWithRetryAfter: typed.length,
    distinctLeases: ids.size,
    replaySameLease: replayA.body.handle === first?.body.handle && replayB.body.handle === first?.body.handle,
    changedArgs: { status: changed.status, code: changed.body.error?.code },
    pass:
      admitted.length === 8 &&
      typed.length === 8 &&
      ids.size === 8 &&
      replayA.body.handle === first?.body.handle &&
      replayB.body.handle === first?.body.handle &&
      changed.status === 409,
  });
  // A ready lease has moved past its acquire generation, so release at the current one.
  let released = 0;
  for (const r of admitted) {
    const cur = (await (
      await fetch(`${locator().url}/v1/leases/${r.body.handle}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json()) as { generation?: number };
    const del = await fetch(`${locator().url}/v1/leases/${r.body.handle}?reason=client_ended&sync=1`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${apiKey}`, "if-match": `"g${cur.generation ?? 1}"` },
    });
    if (del.ok) released += 1;
  }
  console.log(JSON.stringify({ burstReleased: released }));
}

if (scenarios.has("scope")) {
  const names = ["c1", "c2", "c3"];
  for (const n of names) await cli(["open", `${originBase}/shop?order=${n}`, "--allow", originBase], n);
  const [a, b, c] = await Promise.all(names.map((n) => attach(n)));
  if (!a || !b || !c) throw new Error("attach failed");
  const victim = ownerSupport ? ownerOf(a.leaseId) : locator().pid;
  if (victim) process.kill(victim, "SIGKILL");
  await Bun.sleep(1_500);
  const afterOwnerKill = { c1: await a.tick(), c2: await b.tick(), c3: await c.tick() };
  const lostStatus = ownerSupport ? await leaseStatus(a.leaseId) : -1;
  if (ownerSupport) {
    await killAgent();
    await startDaemon();
  }
  const afterRestart = {
    c2: await b.tick(),
    c3: await c.tick(),
    c1Status: ownerSupport ? await leaseStatus(a.leaseId) : -1,
  };
  const ownerB = ownerSupport ? ownerOf(b.leaseId) : undefined;
  // The owner's only child is its Chrome.
  const chromeB = ownerB ? childPids(ownerB)[0] : undefined;
  if (chromeB) process.kill(chromeB, "SIGKILL");
  await Bun.sleep(1_500);
  const afterChromeKill = { c2: await b.tick(), c3: await c.tick() };
  note("scope", {
    killedOwnerPid: victim,
    afterOwnerKill,
    lostStatus,
    afterRestart,
    killedChromePid: chromeB,
    afterChromeKill,
    pass:
      !afterOwnerKill.c1.ok &&
      afterOwnerKill.c2.ok &&
      afterOwnerKill.c3.ok &&
      lostStatus === 410 &&
      afterRestart.c1Status === 410 &&
      afterRestart.c2.ok &&
      afterRestart.c3.ok &&
      !afterChromeKill.c2.ok &&
      afterChromeKill.c3.ok,
  });
  for (const x of [a, b, c]) await x.browser.close().catch(() => {});
  for (const n of names) await cli(["close"], n);
}

if (scenarios.has("node")) {
  await cli(["open", `${originBase}/shop?order=n1`, "--allow", originBase], "n1");
  const d = await attach("n1");
  const order = "n1";
  const t0 = Date.now();
  await killAgent();
  const clickAt = async (sec: number) => {
    await Bun.sleep(Math.max(0, t0 + sec * 1_000 - Date.now()));
    const before = await count(order);
    let clicked = false;
    try {
      await d.page.click("#buy", { timeout: 5_000 });
      await d.page.waitForFunction(
        () => document.getElementById("status")?.textContent?.startsWith("Order confirmed"),
        null,
        { timeout: 5_000 },
      );
      await d.page.evaluate(() => {
        const s = document.getElementById("status");
        if (s) s.textContent = "idle";
      });
      clicked = true;
    } catch {}
    return {
      atSec: Math.round((Date.now() - t0) / 100) / 10,
      clicked,
      effects: (await count(order)) - before,
    };
  };
  const at11 = await clickAt(11);
  const atLate = await clickAt(OUTAGE_S - 1);
  const agentDownMs = Date.now() - t0;
  await startDaemon();
  const after = await d.tick();
  const snap = await cli(["snapshot"], "n1");
  note("node", {
    agentDownMs,
    at11,
    atLate,
    totalEffects: await count(order),
    socketAfterRestart: after,
    cliAfterRestart: snap.code,
    pass:
      at11.clicked &&
      atLate.clicked &&
      at11.effects === 1 &&
      atLate.effects === 1 &&
      after.ok &&
      snap.code === 0,
  });
  await d.browser.close().catch(() => {});
  await cli(["close"], "n1");
}

if (scenarios.has("submit")) {
  const trials: Array<Record<string, unknown>> = [];
  for (let i = 0; i < SUBMITS; i++) {
    const order = `L${i}`;
    const sess = `l${i}`;
    const opened = await cli(["open", `${originBase}/shop?order=${order}`, "--allow", originBase], sess);
    if (opened.code !== 0) {
      const owners = existsSync(join(runtimeDir, "o"))
        ? readdirSync(join(runtimeDir, "o")).filter((f) => /^[0-9a-f]{8}\.json$/.test(f)).length
        : -1;
      trials.push({ order, openFailed: { code: opened.code, json: opened.json, err: opened.err, owners } });
      continue;
    }
    const args = [
      "click",
      "#buy",
      "--key",
      order,
      "--run",
      order,
      "--expect-text",
      `Order confirmed ${order}`,
    ];
    const first = cli(args, sess);
    await Bun.sleep(Math.floor(Math.random() * 80));
    await killAgent();
    await startDaemon();
    const r1 = await first;
    const r2 = await cli(args, sess);
    const effects = await count(order);
    trials.push({
      order,
      first: r1.code,
      replay: r2.code,
      replayIdempotent:
        (r2.json as { idempotentReplay?: boolean }).idempotentReplay === true ||
        JSON.stringify(r2.json).includes('idempotentReplay":true'),
      effects,
      ...(r1.code !== 0 ? { firstErr: JSON.stringify(r1.json).slice(0, 160) || r1.err } : {}),
    });
    const closed = await cli(["close"], sess);
    if (closed.code !== 0) (trials.at(-1) as Record<string, unknown>).closeFailed = closed.json;
  }
  const dup = trials.filter((t) => (t.effects as number) > 1).length;
  const falseSuccess = trials.filter((t) => (t.first === 0 || t.replay === 0) && t.effects !== 1).length;
  note("submit", {
    n: trials.length,
    duplicates: dup,
    falseSuccess,
    firstOk: trials.filter((t) => t.first === 0).length,
    replayOk: trials.filter((t) => t.replay === 0).length,
    exactlyOnce: trials.filter((t) => t.effects === 1).length,
    trials,
    // A cut before the agent routed the click may fail the first call; the keyed replay must then send once.
    pass: dup === 0 && falseSuccess === 0 && trials.every((t) => t.effects === 1 && t.replay === 0),
  });
}

writeFileSync(join(outDir, "outage.json"), `${JSON.stringify(results, null, 2)}\n`);
origin.kill();
await origin.exited;
Bun.spawnSync([bin, "daemon", "stop"], { env });
await Bun.sleep(1_000);
let left = "";
try {
  left = execFileSync("pgrep", ["-f", root], { encoding: "utf8" }).trim();
} catch {}
console.log(JSON.stringify({ leftovers: left ? left.split("\n").length : 0 }));
if (left) {
  try {
    execFileSync("pkill", ["-9", "-f", root]);
  } catch {}
}
if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
process.exit(0);
