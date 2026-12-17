// SPDX-License-Identifier: Apache-2.0
// I19s verification harness: compares parent vs candidate installed binaries through their
// auto-started daemons and real Chrome on:
//  1) >=1,000 interleaved f0-form clicks/arm with server-side EffectLedger verification,
//  2) all 15 P19 held-out cases (x5 reps/arm) + CLI durable keyed lost-reply checks.
//
// Usage: bun bench/positive-settle/run.ts <parentBin> <candidateBin> <outDir> [clicksPerArm=1000] [reps=5]
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { CATALOG_VERSION, CATALOG_VERSION_HEADER, formatGenerationEtag } from "@belljar/contracts";
import { type FixtureServer, startFixtureServer } from "./fixture.ts";

const [parentBin = "", candBin = "", outDir = "", clicksArg = "1000", repsArg = "5"] = process.argv.slice(2);
if (!parentBin || !candBin || !outDir) {
  console.error(
    "Usage: bun bench/positive-settle/run.ts <parentBin> <candidateBin> <outDir> [clicks] [reps]",
  );
  process.exit(2);
}
const CLICKS_PER_ARM = Number(clicksArg);
const CHUNK_SIZE = Math.min(200, CLICKS_PER_ARM);
const CHUNKS = Math.ceil(CLICKS_PER_ARM / CHUNK_SIZE);
const WARMUP_PER_CHUNK = 10;
const REPS = Number(repsArg);

mkdirSync(outDir, { recursive: true });
const r2 = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sh = (cmd: string[]) => Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0;
}

function bootstrapMedianCi95(samples: readonly number[], seed = 1337, iters = 400): [number, number] {
  if (samples.length === 0) return [0, 0];
  let s = seed >>> 0;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
  const n = samples.length;
  const meds: number[] = [];
  const draw = new Array<number>(n);
  for (let k = 0; k < iters; k++) {
    for (let i = 0; i < n; i++) draw[i] = samples[next() % n] ?? 0;
    draw.sort((a, b) => a - b);
    meds.push(percentile(draw, 0.5));
  }
  meds.sort((a, b) => a - b);
  return [r2(percentile(meds, 0.025)), r2(percentile(meds, 0.975))];
}

function summarize(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    min: r2(sorted[0] ?? 0),
    p50: r2(percentile(sorted, 0.5)),
    p95: r2(percentile(sorted, 0.95)),
    p99: sorted.length >= 1000 ? r2(percentile(sorted, 0.99)) : null,
    p99Raw: r2(percentile(sorted, 0.99)),
    max: r2(sorted[sorted.length - 1] ?? 0),
    mean: sorted.length > 0 ? r2(sum / sorted.length) : 0,
    ci95Median: bootstrapMedianCi95(samples),
  };
}

interface DaemonHome {
  dir: string;
  env: Record<string, string>;
}

function makeHome(name: string): DaemonHome {
  const dir = join(outDir, `home-${name}`);
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: join(dir, "home"),
    TMPDIR: `${join(dir, "tmp")}/`,
    BELLJAR_HOME: join(dir, "home", ".belljar"),
    BELLJAR_RUNTIME_DIR: join(dir, "run"),
    BELLJAR_DAEMON_IDLE_MS: "600000",
    NO_PROXY: "127.0.0.1,localhost",
  };
  mkdirSync(env.HOME as string, { recursive: true });
  mkdirSync(env.TMPDIR as string, { recursive: true });
  return { dir, env };
}

function killHome(h: DaemonHome): void {
  sh(["pkill", "-9", "-f", `${h.dir}/run/`]);
  sh(["pkill", "-9", "-f", `Google Chrome.*${h.dir}/tmp/`]);
  rmSync(h.dir, { recursive: true, force: true });
}

async function runCli(bin: string, h: DaemonHome, args: string[]) {
  const p = Bun.spawn([bin, "browse", ...args, "--json"], { env: h.env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(out) as Record<string, unknown>;
  } catch {
    try {
      json = JSON.parse(err) as Record<string, unknown>;
    } catch {}
  }
  return { code, json, err: err.slice(0, 300) };
}

interface SessionConn {
  endpoint: string;
  handle: string;
  generation: number;
  bearer: string;
}

function readSessionConn(h: DaemonHome, name: string): SessionConn {
  const dir = join(h.env.BELLJAR_RUNTIME_DIR as string, "sessions");
  const cur = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as {
    endpoint: string;
    handle?: string;
    leaseId: string;
    generation: number;
  };
  return {
    endpoint: cur.endpoint,
    handle: cur.handle ?? cur.leaseId,
    generation: cur.generation,
    bearer: readFileSync(join(dir, `${name}.bearer`), "utf8").trim(),
  };
}

async function daemonOp<T>(
  conn: SessionConn,
  op: string,
  args: unknown,
): Promise<{ value: T; outerMs: number }> {
  const t0 = performance.now();
  const res = await fetch(`${conn.endpoint}/v1/leases/${encodeURIComponent(conn.handle)}/ops`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${conn.bearer}`,
      "content-type": "application/json",
      "if-match": formatGenerationEtag(conn.generation),
      "idempotency-key": randomUUID(),
      [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
      "x-belljar-state": "none",
    },
    body: JSON.stringify({ op, args }),
  });
  const text = await res.text();
  const outerMs = performance.now() - t0;
  if (!res.ok) throw new Error(`daemonOp ${op} HTTP ${res.status}: ${text.slice(0, 240)}`);
  const parsed = JSON.parse(text) as { value: T };
  return { value: parsed.value, outerMs };
}

interface ActReceiptWire {
  ok: boolean;
  outcome: string;
  effect: string;
  durationMs: number;
  settledMs?: number;
  url: string;
  rerenderSurvived?: boolean;
  evidence: {
    reason?: string;
    checkedFlipped?: boolean;
    serverRejected?: { status: number };
  };
}

interface SnapWire {
  snapshotId: number;
  nodes: Record<string, { ref: string; role: string; name?: string }>;
}

const findRef = (snap: SnapWire, role: string, name?: string) => {
  const found = Object.values(snap.nodes).find(
    (n) => n.role === role && (name === undefined || n.name === name),
  );
  if (!found) throw new Error(`Ref not found: role=${role} name=${name ?? "*"}`);
  return found.ref;
};

async function runF0Chunk(
  arm: "parent" | "candidate",
  bin: string,
  srv: FixtureServer,
  chunkIdx: number,
  count: number,
) {
  const h = makeHome(`${arm}-f0-${chunkIdx}`);
  const sess = `f0-${chunkIdx}`;
  const prefix = `${arm}-c${chunkIdx}`;
  try {
    const opened = await runCli(bin, h, [
      "open",
      `${srv.origin}/f0-form?prefix=${encodeURIComponent(prefix)}`,
      "--allow",
      srv.origin,
      "--session",
      sess,
    ]);
    if (opened.code !== 0)
      throw new Error(`open failed (${arm}): ${JSON.stringify(opened.json)} ${opened.err}`);
    const conn = readSessionConn(h, sess);
    const { value: snap } = await daemonOp<SnapWire>(conn, "snapshot", { diff: false });
    const ref = findRef(snap, "button", "Apply Filter");

    for (let i = 0; i < WARMUP_PER_CHUNK; i++) {
      const { value: r } = await daemonOp<ActReceiptWire>(conn, "act", {
        step: { op: "click", target: ref },
        options: { snapshotId: snap.snapshotId, throwOnRefusal: false },
      });
      if (!r.ok || r.effect !== "confirmed") throw new Error(`warmup failed: ${JSON.stringify(r)}`);
    }

    const outer: number[] = [];
    const inner: number[] = [];
    const settled: number[] = [];
    let confirmed = 0;
    const tLoop0 = performance.now();
    for (let i = 0; i < count; i++) {
      const { value: r, outerMs } = await daemonOp<ActReceiptWire>(conn, "act", {
        step: { op: "click", target: ref },
        options: { snapshotId: snap.snapshotId, throwOnRefusal: false },
      });
      outer.push(outerMs);
      inner.push(r.durationMs);
      settled.push(r.settledMs ?? 0);
      if (r.ok && r.effect === "confirmed") confirmed += 1;
    }
    const loopMs = performance.now() - tLoop0;
    const expectedWrites = WARMUP_PER_CHUNK + count;
    const observedWrites = srv.ledger.totalForPrefix(`f0:${prefix}:`);
    return { outer, inner, settled, confirmed, expectedWrites, observedWrites, loopMs };
  } finally {
    await runCli(bin, h, ["close", "--session", sess]).catch(() => {});
    killHome(h);
  }
}

interface ScenarioRow {
  scenario: string;
  reps: number;
  falseConfirms: number;
  missedEffects: number;
  duplicates: number;
  uncertainCount: number;
  p50Ms: number;
  outcomes: Record<string, number>;
  pass: boolean;
}

async function runHeldOut(
  arm: "parent" | "candidate",
  bin: string,
  srv: FixtureServer,
): Promise<ScenarioRow[]> {
  const h = makeHome(`${arm}-heldout`);
  const sess = "heldout";
  const rows: ScenarioRow[] = [];
  let conn: SessionConn | null = null;
  let stepCounter = 0;

  const ensureSession = async () => {
    if (conn && stepCounter < 18) return conn;
    if (conn) await runCli(bin, h, ["close", "--session", sess]).catch(() => {});
    stepCounter = 0;
    const opened = await runCli(bin, h, [
      "open",
      `${srv.origin}/p19/delays?nonce=init`,
      "--allow",
      srv.origin,
      "--session",
      sess,
    ]);
    if (opened.code !== 0) throw new Error(`heldout open failed: ${JSON.stringify(opened.json)}`);
    conn = readSessionConn(h, sess);
    return conn;
  };

  const openPage = async (nonce: string, mode = "default") => {
    const c = await ensureSession();
    stepCounter += 1;
    await daemonOp(c, "goto", {
      url: `${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}&mode=${mode}`,
      options: { waitUntil: "load" },
    });
    const { value: snap } = await daemonOp<SnapWire>(c, "snapshot", { diff: false });
    return { c, snap };
  };

  const click = (c: SessionConn, step: Record<string, unknown>, options: Record<string, unknown> = {}) =>
    daemonOp<ActReceiptWire>(c, "act", {
      step: { op: "click", ...step },
      options: { throwOnRefusal: false, ...options },
    });

  const runCase = async (
    scenario: string,
    fn: (nonce: string) => Promise<{
      tag: string;
      ms: number;
      falseConfirm: boolean;
      missed: number;
      dup: number;
      uncertain: boolean;
    }>,
  ) => {
    const outcomes: Record<string, number> = {};
    const times: number[] = [];
    let falseConfirms = 0;
    let missedEffects = 0;
    let duplicates = 0;
    let uncertainCount = 0;
    for (let r = 0; r < REPS; r++) {
      const nonce = `${arm}-${scenario}-${r}-${Date.now()}`;
      const res = await fn(nonce);
      outcomes[res.tag] = (outcomes[res.tag] ?? 0) + 1;
      times.push(res.ms);
      if (res.falseConfirm) falseConfirms += 1;
      missedEffects += res.missed;
      duplicates += res.dup;
      if (res.uncertain) uncertainCount += 1;
    }
    const dist = summarize(times);
    const pass = falseConfirms === 0 && missedEffects === 0 && duplicates === 0;
    rows.push({
      scenario,
      reps: REPS,
      falseConfirms,
      missedEffects,
      duplicates,
      uncertainCount,
      p50Ms: dist.p50,
      outcomes,
      pass,
    });
  };

  const tagOf = (r: ActReceiptWire) => `${r.outcome}:${r.effect}:${r.evidence.reason ?? "ok"}`;
  const isUncertain = (r: ActReceiptWire) =>
    r.outcome === "action_unknown_after_dispatch" && r.effect === "unverifiable";

  try {
    await runCase("delayed_nav_js_expect", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(c, {
        target: findRef(snap, "button", "Delayed JS Nav"),
        expect: { urlContains: "/p19/dest", textContains: `dest:delayed_nav_js:${nonce}` },
      });
      const w = srv.ledger.countOf(`nav:delayed_nav_js:${nonce}`);
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed" && w === 0,
        missed: r.effect !== "confirmed" || w !== 1 ? 1 : 0,
        dup: Math.max(0, w - 1),
        uncertain: isUncertain(r),
      };
    });

    await runCase("delayed_nav_js_unannotated", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(c, { target: findRef(snap, "button", "Delayed JS Nav") });
      if (r.effect !== "confirmed") await sleep(180);
      const w = srv.ledger.countOf(`nav:delayed_nav_js:${nonce}`);
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed" && w === 0,
        missed: r.effect !== "confirmed" || w !== 1 ? 1 : 0,
        dup: Math.max(0, w - 1),
        uncertain: isUncertain(r),
      };
    });

    await runCase("delayed_nav_server", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(c, {
        target: findRef(snap, "link", "Delayed Server Nav"),
        expect: { urlContains: "/p19/dest", textContains: `dest:delayed_nav_server:${nonce}` },
      });
      const w = srv.ledger.countOf(`nav:delayed_nav_server:${nonce}`);
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed" && w === 0,
        missed: r.effect !== "confirmed" || w !== 1 ? 1 : 0,
        dup: Math.max(0, w - 1),
        uncertain: isUncertain(r),
      };
    });

    await runCase("delayed_api_spinner", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(c, {
        target: findRef(snap, "button", "Delayed API With Spinner"),
      });
      const w = srv.ledger.countOf(`api:delayed:${nonce}`);
      const premature = r.effect === "confirmed" && outerMs < 115;
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: premature || (r.effect === "confirmed" && w === 0),
        missed: r.effect !== "confirmed" || w !== 1 ? 1 : 0,
        dup: Math.max(0, w - 1),
        uncertain: isUncertain(r),
      };
    });

    await runCase("rerender_pre_click", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const ref = findRef(snap, "button", "Rerender Submit");
      await daemonOp(c, "act", {
        step: { op: "eval", fn: 'document.dispatchEvent(new Event("p19:rerender"))' },
      });
      const { value: r, outerMs } = await click(c, { target: ref });
      const w = srv.ledger.countOf(`rerender:${nonce}`);
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed" && w === 0,
        missed: r.effect !== "confirmed" || w !== 1 ? 1 : 0,
        dup: Math.max(0, w - 1),
        uncertain: isUncertain(r),
      };
    });

    await runCase("rerender_ambient_ticker_noop", async (nonce) => {
      const { c, snap } = await openPage(nonce, "ambient_ticker");
      const { value: r, outerMs } = await click(
        c,
        { target: findRef(snap, "button", "Ticker No-Op") },
        { settleMaxMs: 1000 },
      );
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed",
        missed: 0,
        dup: 0,
        uncertain: isUncertain(r),
      };
    });

    await runCase("delayed_noop_spinner", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(
        c,
        { target: findRef(snap, "button", "Delayed Spinner No-Op") },
        { settleMaxMs: 1000 },
      );
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed",
        missed: 0,
        dup: 0,
        uncertain: isUncertain(r),
      };
    });

    await runCase("silent_noop", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(
        c,
        { target: findRef(snap, "button", "Silent No-Op") },
        { settleMaxMs: 1000 },
      );
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed",
        missed: 0,
        dup: 0,
        uncertain: isUncertain(r),
      };
    });

    await runCase("server_rejected_500", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(
        c,
        { target: findRef(snap, "button", "Server Reject 500") },
        { settleMaxMs: 1000 },
      );
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed",
        missed: 0,
        dup: 0,
        uncertain: isUncertain(r),
      };
    });

    await runCase("server_rejected_422", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(
        c,
        { target: findRef(snap, "button", "Server Reject 422") },
        { settleMaxMs: 1000 },
      );
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed",
        missed: 0,
        dup: 0,
        uncertain: isUncertain(r),
      };
    });

    await runCase("lost_reply_tcp_reset", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(
        c,
        { target: findRef(snap, "button", "Lost Reply TCP Reset") },
        { settleMaxMs: 1000 },
      );
      const w = srv.ledger.countOf(`lost:reset:${nonce}`);
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed",
        missed: w === 0 ? 1 : 0,
        dup: Math.max(0, w - 1),
        uncertain: isUncertain(r),
      };
    });

    await runCase("lost_reply_hang_timeout", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(
        c,
        { target: findRef(snap, "button", "Lost Reply Hang") },
        { settleMaxMs: 350 },
      );
      const w = srv.ledger.countOf(`lost:hang:${nonce}`);
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed",
        missed: w === 0 ? 1 : 0,
        dup: Math.max(0, w - 1),
        uncertain: isUncertain(r),
      };
    });

    await runCase("moving_target_css", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const ref = findRef(snap, "button", "Moving Submit");
      await daemonOp(c, "act", {
        step: { op: "eval", fn: 'document.dispatchEvent(new Event("p19:css-move"))' },
      });
      const first = await click(c, { target: ref, timeoutMs: 45 }, { settleMaxMs: 1000 });
      await sleep(170);
      const finalRes =
        first.value.effect === "refused" ? await click(c, { target: ref }, { settleMaxMs: 1000 }) : first;
      const decoy = srv.ledger.countOf(`decoy:${nonce}`);
      const w = srv.ledger.countOf(`move:${nonce}`);
      return {
        tag: `first=${first.value.effect}:${first.value.evidence.reason ?? "ok"}|final=${tagOf(finalRes.value)}`,
        ms: finalRes.outerMs,
        falseConfirm: decoy > 0 || (finalRes.value.effect === "confirmed" && w === 0),
        missed: finalRes.value.effect !== "confirmed" || w !== 1 ? 1 : 0,
        dup: decoy + Math.max(0, w - 1),
        uncertain: false,
      };
    });

    await runCase("moving_target_raf", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const ref = findRef(snap, "button", "Moving Submit");
      await daemonOp(c, "act", {
        step: { op: "eval", fn: 'document.dispatchEvent(new Event("p19:raf-move"))' },
      });
      await sleep(20);
      const first = await click(c, { target: ref, timeoutMs: 45 }, { settleMaxMs: 1000 });
      await sleep(170);
      const finalRes =
        first.value.effect === "refused" ? await click(c, { target: ref }, { settleMaxMs: 1000 }) : first;
      const decoy = srv.ledger.countOf(`decoy:${nonce}`);
      const w = srv.ledger.countOf(`move:${nonce}`);
      return {
        tag: `first=${first.value.effect}:${first.value.evidence.reason ?? "ok"}|final=${tagOf(finalRes.value)}`,
        ms: finalRes.outerMs,
        falseConfirm: decoy > 0 || (finalRes.value.effect === "confirmed" && w === 0),
        missed: finalRes.value.effect !== "confirmed" || w !== 1 ? 1 : 0,
        dup: decoy + Math.max(0, w - 1),
        uncertain: false,
      };
    });

    await runCase("direct_checkbox_toggle", async (nonce) => {
      const { c, snap } = await openPage(nonce);
      const { value: r, outerMs } = await click(
        c,
        { target: findRef(snap, "checkbox") },
        { settleMaxMs: 1000 },
      );
      const ok = r.effect === "confirmed" && r.evidence.checkedFlipped === true;
      return {
        tag: tagOf(r),
        ms: outerMs,
        falseConfirm: r.effect === "confirmed" && !r.evidence.checkedFlipped,
        missed: ok ? 0 : 1,
        dup: 0,
        uncertain: isUncertain(r),
      };
    });
  } finally {
    await runCli(bin, h, ["close", "--session", sess]).catch(() => {});
    killHome(h);
  }
  return rows;
}

async function runDurableLostReplyCheck(arm: "parent" | "candidate", bin: string, srv: FixtureServer) {
  const h = makeHome(`${arm}-durable-lost`);
  const sess = "dlost";
  const nonce = `${arm}-durable-${Date.now()}`;
  try {
    const opened = await runCli(bin, h, [
      "open",
      `${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`,
      "--allow",
      srv.origin,
      "--session",
      sess,
    ]);
    if (opened.code !== 0) throw new Error(`durable open failed: ${JSON.stringify(opened.json)}`);
    const act = await runCli(bin, h, [
      "click",
      "#lost-reset-btn",
      "--session",
      sess,
      "--key",
      "k-lost",
      "--run",
      "r-lost",
      "--expect-text",
      "unexpected-ok",
    ]);
    const rec = await runCli(bin, h, ["effect", "k-lost", "--run", "r-lost", "--session", sess]);
    const steps = (rec.json.effect as { steps?: Array<{ state?: string }> } | undefined)?.steps ?? [];
    const writes = srv.ledger.countOf(`lost:reset:${nonce}`);
    return {
      exitCode: act.code,
      errorCode: act.json.code,
      error: String(act.json.error ?? "").slice(0, 160),
      recordState: steps[0]?.state ?? "missing",
      writes,
      heldAsUncertain: act.code === 4 && steps[0]?.state === "pending" && writes === 1,
    };
  } finally {
    await runCli(bin, h, ["close", "--session", sess]).catch(() => {});
    killHome(h);
  }
}

const loadStart = loadavg().map(r2);
const srv = await startFixtureServer();
const t0 = performance.now();
try {
  const f0: Record<
    "parent" | "candidate",
    {
      outer: number[];
      inner: number[];
      settled: number[];
      confirmed: number;
      expected: number;
      observed: number;
      loopMs: number;
    }
  > = {
    parent: { outer: [], inner: [], settled: [], confirmed: 0, expected: 0, observed: 0, loopMs: 0 },
    candidate: { outer: [], inner: [], settled: [], confirmed: 0, expected: 0, observed: 0, loopMs: 0 },
  };
  let remaining = CLICKS_PER_ARM;
  for (let c = 0; c < CHUNKS; c++) {
    const n = Math.min(CHUNK_SIZE, remaining);
    remaining -= n;
    for (const [arm, bin] of [
      ["parent", parentBin],
      ["candidate", candBin],
    ] as const) {
      const res = await runF0Chunk(arm, bin, srv, c, n);
      f0[arm].outer.push(...res.outer);
      f0[arm].inner.push(...res.inner);
      f0[arm].settled.push(...res.settled);
      f0[arm].confirmed += res.confirmed;
      f0[arm].expected += res.expectedWrites;
      f0[arm].observed += res.observedWrites;
      f0[arm].loopMs += res.loopMs;
      console.log(
        `[f0 chunk ${c + 1}/${CHUNKS}] ${arm}: n=${res.outer.length} p50=${summarize(res.outer).p50}ms ledger=${res.observedWrites}/${res.expectedWrites}`,
      );
    }
  }
  const loadMid = loadavg().map(r2);
  const heldOut = {
    parent: await runHeldOut("parent", parentBin, srv),
    candidate: await runHeldOut("candidate", candBin, srv),
  };
  const durableLost = {
    parent: await runDurableLostReplyCheck("parent", parentBin, srv),
    candidate: await runDurableLostReplyCheck("candidate", candBin, srv),
  };
  const loadEnd = loadavg().map(r2);
  const report = {
    loadStart,
    loadMid,
    loadEnd,
    wallSec: r2((performance.now() - t0) / 1000),
    clicksPerArm: CLICKS_PER_ARM,
    repsPerHeldOut: REPS,
    f0: {
      parent: {
        outer: summarize(f0.parent.outer),
        inner: summarize(f0.parent.inner),
        settled: summarize(f0.parent.settled),
        confirmed: f0.parent.confirmed,
        ledgerObserved: f0.parent.observed,
        ledgerExpected: f0.parent.expected,
        clicksPerSec: r2((f0.parent.outer.length / f0.parent.loopMs) * 1000),
      },
      candidate: {
        outer: summarize(f0.candidate.outer),
        inner: summarize(f0.candidate.inner),
        settled: summarize(f0.candidate.settled),
        confirmed: f0.candidate.confirmed,
        ledgerObserved: f0.candidate.observed,
        ledgerExpected: f0.candidate.expected,
        clicksPerSec: r2((f0.candidate.outer.length / f0.candidate.loopMs) * 1000),
      },
    },
    heldOut,
    durableLost,
  };
  writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2));
  console.log(
    "SUMMARY",
    JSON.stringify({ loadStart, loadMid, loadEnd, f0: report.f0, durableLost }, null, 2),
  );
} finally {
  await srv.close();
}
