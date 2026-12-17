// SPDX-License-Identifier: Apache-2.0
// Submit-once harness (slice 04). Drives the installed binary and its auto-started daemon against real Chrome and
// an independent origin ledger, cutting at each boundary, then retries the same agent call on a fresh daemon.
// usage: bun run.ts <binary> <durable|nokey> <outDir> '<plan json: {"after_send:immediate": 100, ...}>'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EffectStore } from "../../packages/daemon/src/effect-store.ts";

type Cut =
  | "none"
  | "before_send"
  | "after_send"
  | "before_ack"
  | "chrome_kill"
  | "noop"
  | "changed"
  | "barrier"
  | "disk_prepare"
  | "disk_confirm";
const [bin = "", arm = "durable", outDir = "", planArg = "{}"] = process.argv.slice(2);
const durable = arm === "durable";
const plan = JSON.parse(planArg) as Record<string, number>;
mkdirSync(outDir, { recursive: true });
const env0: Record<string, string> = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  HOME: join(outDir, "home"),
  TMPDIR: `${join(outDir, "tmp")}/`,
  BELLJAR_HOME: join(outDir, "home", ".belljar"),
  BELLJAR_RUNTIME_DIR: join(outDir, "run"),
  BELLJAR_EFFECT_TRACE: join(outDir, "trace.jsonl"),
  BELLJAR_DAEMON_IDLE_MS: "300000",
};
for (const d of [env0.HOME, env0.TMPDIR] as string[]) mkdirSync(d, { recursive: true });
const trialsPath = join(outDir, "trials.jsonl");

const origin = Bun.spawn(["bun", join(import.meta.dir, "origin.ts"), "ledger.jsonl"], {
  cwd: outDir,
  stdout: "pipe",
});
const reader = origin.stdout.getReader();
const { value } = await reader.read();
const port = (JSON.parse(new TextDecoder().decode(value).split("\n")[0] ?? "{}") as { port: number }).port;
const base = `http://127.0.0.1:${port}`;
const ctl = async (path: string) =>
  (await fetch(`${base}${path}`, { method: "POST" })).json() as Promise<{ count?: number }>;
const count = async (order: string) =>
  (await ctl(`/ctl/count?order=${encodeURIComponent(order)}`)).count ?? 0;

let session = "s0";
async function cli(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn([bin, "browse", ...args, "--session", session, "--json"], {
    env: { ...env0, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(out) as Record<string, unknown>;
  } catch {}
  return { code, json };
}

const sh = (cmd: string[]) => Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
const pids = (pattern: string) =>
  sh(["pgrep", "-f", pattern]).stdout.toString().split("\n").filter(Boolean).map(Number);
async function killMatching(pattern: string) {
  sh(["pkill", "-9", "-f", pattern]);
  for (let i = 0; i < 200 && pids(pattern).length > 0; i++) await Bun.sleep(10);
  return pids(pattern).length;
}
/** Kills the daemon and every Chrome it started (both carry this arm's directory in their argv). */
const killDaemon = async () => (await killMatching(`${outDir}/run/`)) + (await killChrome());
const killChrome = () => killMatching(`Google Chrome.*${outDir}/tmp/`);

async function waitCount(order: string, n: number) {
  for (let i = 0; i < 1000; i++) {
    if ((await count(order)) >= n) return true;
    await Bun.sleep(10);
  }
  return false;
}

const click = (order: string, expectText: string, env: Record<string, string> = {}, target = "#buy") =>
  cli(
    durable
      ? ["click", target, "--key", order, "--run", order, "--expect-text", expectText]
      : ["click", target],
    env,
  );
let opens = 0;
/** Each open is a new named session, so a dead daemon's cursor never has to be retired first. */
const open = (order: string, flow: string, env: Record<string, string> = {}) => {
  session = `s${++opens}`;
  return cli(["open", `${base}/shop?order=${encodeURIComponent(order)}&mode=${flow}`, "--allow", base], env);
};

// Disk-full: a 4 MiB HFS+ image mounted without Finder; effects live on it for disk trials only.
const dmg = join(outDir, "full.dmg");
const mnt = join(outDir, "mnt");
function mountSmall() {
  sh(["hdiutil", "create", "-size", "4m", "-fs", "HFS+", "-volname", "bj04", "-ov", dmg]);
  mkdirSync(mnt, { recursive: true });
  const r = sh(["hdiutil", "attach", "-nobrowse", "-mountpoint", mnt, dmg]);
  if (r.exitCode !== 0) throw new Error(`attach failed: ${r.stderr}`);
}
function fill() {
  const path = join(mnt, "filler");
  let chunk = 65536;
  while (chunk >= 1) {
    try {
      appendFileSync(path, Buffer.alloc(chunk));
    } catch {
      chunk = Math.floor(chunk / 2);
    }
  }
}
const unfill = () => sh(["rm", "-f", join(mnt, "filler")]);

const summary: Record<
  string,
  {
    n: number;
    dup: number;
    falseSuccess: number;
    held: number;
    replay: number;
    effects: number;
    outcomes: Record<string, number>;
  }
> = {};

type Flow = "immediate" | "delayed" | "noop" | "reject";
async function trial(cut: Cut, flow: Flow, i: number) {
  const order = `${arm}-${cut}-${flow}-${i}`;
  const expectText = `Order confirmed ${order}`;
  const fp: Record<string, string> =
    cut === "before_send"
      ? { BELLJAR_TEST_FAILPOINTS: "after_prepare" }
      : cut === "before_ack"
        ? { BELLJAR_TEST_FAILPOINTS: "before_reply" }
        : cut === "barrier"
          ? { BELLJAR_TEST_FAILPOINTS: "barrier_error" }
          : {};
  const diskEnv: Record<string, string> = cut.startsWith("disk")
    ? { BELLJAR_EFFECTS_DIR: join(mnt, "effects") }
    : {};
  await killDaemon();
  const o1 = await open(order, flow, { ...fp, ...diskEnv });
  if (o1.code !== 0) throw new Error(`open failed ${JSON.stringify(o1.json)}`);
  const hold = cut === "after_send" || cut === "chrome_kill" || cut === "disk_confirm";
  if (hold) await ctl(`/ctl/hold?order=${encodeURIComponent(order)}`);
  if (cut === "disk_prepare") fill();
  const first = click(order, expectText, { ...fp, ...diskEnv });
  let cutOk = true;
  if (hold) {
    cutOk = await waitCount(order, 1);
    if (cut === "after_send") cutOk &&= (await killDaemon()) === 0;
    if (cut === "chrome_kill") cutOk &&= (await killChrome()) === 0;
    if (cut === "disk_confirm") fill();
    await ctl(`/ctl/release?order=${encodeURIComponent(order)}&status=${cut === "disk_confirm" ? 200 : 503}`);
  }
  const r1 = await first;
  if (cut.startsWith("disk")) unfill();
  const afterFirst = await count(order);
  // Recovery: a fresh daemon and browser, the agent repeats the same call.
  if (cut !== "changed" && !cut.startsWith("disk")) await killDaemon();
  const o2 = await open(order, flow, diskEnv);
  const r2 =
    cut === "changed"
      ? await click(order, `${expectText} (edited)`, diskEnv)
      : await click(order, expectText, diskEnv);
  if (flow === "delayed" || cut === "none") await Bun.sleep(flow === "delayed" ? 900 : 0);
  const effects = await count(order);
  const receiptOf = (r: { json: Record<string, unknown> }) =>
    r.json.receipt as { effect?: string; idempotentReplay?: boolean } | undefined;
  const successes = [r1, r2].filter((r) => r.code === 0);
  const falseSuccess = successes.filter(() => effects !== 1).length;
  const row = {
    arm,
    cut,
    flow,
    i,
    order,
    cutOk,
    open2: o2.code,
    r1: {
      code: r1.code,
      err: r1.json.code,
      msg: String(r1.json.error ?? "").slice(0, 120),
      effect: receiptOf(r1)?.effect,
    },
    afterFirst,
    r2: {
      code: r2.code,
      err: r2.json.code,
      msg: String(r2.json.error ?? "").slice(0, 120),
      effect: receiptOf(r2)?.effect,
      replay: receiptOf(r2)?.idempotentReplay,
    },
    effects,
    dup: Math.max(0, effects - 1),
    falseSuccess,
  };
  appendFileSync(trialsPath, `${JSON.stringify(row)}\n`);
  const key = `${cut}:${flow}`;
  summary[key] ??= {
    n: 0,
    dup: 0,
    falseSuccess: 0,
    held: 0,
    replay: 0,
    effects: 0,
    outcomes: {},
  };
  const s = summary[key];
  s.n += 1;
  s.dup += row.dup;
  s.falseSuccess += falseSuccess;
  s.effects += effects;
  if (r2.code === 4) s.held += 1;
  if (row.r2.replay) s.replay += 1;
  const tag = `r1=${r1.code}/${r1.json.code ?? "ok"} r2=${r2.code}/${r2.json.code ?? "ok"} fx=${effects}`;
  s.outcomes[tag] = (s.outcomes[tag] ?? 0) + 1;
}

/**
 * lost_prepare oracle over independent traces: for every effect the origin observed, the daemon's barrier trace
 * must show a successful F_FULLFSYNC of a record file in that run's stream and of the stream directory before the
 * effect's first byte, and the prepare record must be readable from disk without SQL. `flushRemoved` replays the
 * same oracle as if no barrier had run (unflushed records dropped), which must fail.
 */
function lostPrepare(flushRemoved: boolean) {
  const trace = readFileSync(join(outDir, "trace.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { op: string; path: string; ok: boolean; atMs: number });
  const firsts = new Map<string, number>();
  for (const line of readFileSync(join(outDir, "ledger.jsonl"), "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(line) as { order: string; n: number; atMs: number };
    if (e.n === 1) firsts.set(e.order, e.atMs);
  }
  let checked = 0;
  let missing = 0;
  let minGapMs = Number.POSITIVE_INFINITY;
  for (const [order, atMs] of firsts) {
    if (order.includes("-disk_")) continue;
    checked += 1;
    const dir = new EffectStore({ root: join(env0.BELLJAR_HOME as string, "effects") }).stream(
      "local-user",
      order,
    ).dir;
    const synced = flushRemoved ? [] : trace.filter((t) => t.ok && t.atMs < atMs && t.path.startsWith(dir));
    const fileSync = synced.find((t) => t.path.startsWith(`${dir}/.tmp-`));
    const dirSync = synced.filter((t) => t.path === dir).at(-1);
    let prepared = false;
    try {
      prepared =
        (JSON.parse(readFileSync(join(dir, "000000000001"), "utf8")) as { kind: string }).kind === "prepare";
    } catch {}
    if (!fileSync || !dirSync || !prepared) missing += 1;
    else minGapMs = Math.min(minGapMs, atMs - dirSync.atMs);
  }
  return {
    checked,
    missing,
    minGapMs: Number.isFinite(minGapMs) ? Math.round(minGapMs * 1000) / 1000 : null,
    failedBarriers: trace.filter((t) => !t.ok).length,
  };
}

const startedAt = Date.now();
const load = () => sh(["sysctl", "-n", "vm.loadavg"]).stdout.toString().trim();
const loadBefore = load();
try {
  if (Object.keys(plan).some((k) => k.startsWith("disk"))) mountSmall();
  for (const [key, n] of Object.entries(plan)) {
    const [cut, flow = "immediate"] = key.split(":") as [Cut, Flow];
    for (let i = 0; i < n; i++) await trial(cut, flow, i);
    console.log(`${key} ${JSON.stringify(summary[`${cut}:${flow}`])}`);
  }
} finally {
  await killDaemon();
  origin.kill();
  sh(["hdiutil", "detach", "-force", mnt]);
}
const lost = durable ? { withFlush: lostPrepare(false), flushRemoved: lostPrepare(true) } : null;
writeFileSync(
  join(outDir, "summary.json"),
  JSON.stringify(
    {
      bin,
      arm,
      plan,
      loadBefore,
      loadAfter: load(),
      wallMs: Date.now() - startedAt,
      summary,
      lostPrepare: lost,
    },
    null,
    2,
  ),
);
console.log(readFileSync(join(outDir, "summary.json"), "utf8"));
