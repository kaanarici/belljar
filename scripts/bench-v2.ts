#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDaemon } from "@belljar/daemon";
import { inspectChromeBinary, QuietCdpClient } from "@belljar/engine";
import * as R from "@belljar/evals/ruler";
import { createFleetRouterServer } from "@belljar/fleet";
import * as Sdk from "@belljar/sdk";

type S = Sdk.BrowserSession;
type B = Sdk.BelljarBrowser;
type Spec = { id: "f0-form" | "f1-spa5k"; path: string; target: string; q: Sdk.SnapshotNodeQuery };
type Ctx = { srv: R.RulerFixtureServer; m: R.WireMeter; rows: unknown[]; d: string[]; pids: Set<number> };
type Ref = { ref: string; snapId: number };
type Sample = { out: number; inn: number; una: number; ok: boolean };
type FleetEnv = { srv: R.RulerFixtureServer; all: unknown[]; d: string[] };

const MIB = 1024 * 1024;
const bq = (name: string): Sdk.SnapshotNodeQuery => ({ role: "button", name, exact: true });
const F0: Spec = { id: "f0-form", path: "/f0-form", target: "f0:submit", q: bq("Apply Filter") };
const F1: Spec = { id: "f1-spa5k", path: "/f1-spa5k", target: "f1:commit", q: bq("Commit Action") };
const F2_Q: Sdk.SnapshotNodeQuery = { role: "link", name: "Navigate to Next Document", exact: true };
const FK1 = ["createMs", "gotoMs", "snapshotMs", "actOuterMs"] as const;
const FK2 = ["actInnerDurationMs", "actUnattributedMs", "deleteMs", "totalCycleMs"] as const;
const FK = [...FK1, ...FK2] as const;
const PK = ["openMs", "gotoMs", "snapshotMs", "firstActMs", "closeMs"] as const;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pushErr = (d: string[], k: string) => (e: unknown) => void d.push(`${k}: ${errMsg(e)}`);
const r2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (s: R.Stat) => (typeof s === "number" ? `${s.toFixed(1)}ms` : s);
const sum = (xs: number[]) => R.summarizeDistribution(xs, { seed: 1 });
const diff = (a: number | null, b: number | null) => (a !== null && b !== null ? a - b : null);
const toMiB = (b: number | null) => (b !== null ? r2(b / MIB) : null);
const click = (s: S, r: Ref) => s.act({ op: "click", target: r.ref, snapshotId: r.snapId });
const defer = (f: () => Promise<unknown>) => ({ [Symbol.asyncDispose]: async () => void (await f()) });
const closeS = (s: S, d: string[], k: string) => s.close("completed").catch(pushErr(d, k));
const track = (p: Set<number>, xs: readonly number[]) => xs.reduce((s, x) => s.add(x), p);
async function withS<T>(b: B, p: Set<number>, o: string, fn: (s: S) => Promise<T>): Promise<T> {
  await using s = await b.open({ allow: [o] });
  track(p, b.liveTrackedPids);
  return await fn(s);
}
async function seq<X, T>(xs: readonly X[], fn: (x: X) => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  for (const x of xs) out.push(await fn(x));
  return out;
}
function tryOr<T>(d: string[], k: string, fn: () => T, fb: T): T {
  try {
    return fn();
  } catch (e) {
    d.push(`${k}: ${errMsg(e)}`);
    return fb;
  }
}
const readOpt = (p: string, d: string[]) =>
  fs.existsSync(p) ? tryOr(d, p, () => fs.readFileSync(p, "utf8"), "") : "";
function settleReason(e: Sdk.ActionEvidence): string {
  if (e.reason) return e.reason;
  const f = [e.domMutated && "domMutated", e.urlChanged && "urlChanged", e.focusChanged && "focusChanged"];
  if (e.requestMatched) f.push(`req:${e.requestMatched.status}`);
  if (e.serverRejected) f.push(`rej:${e.serverRejected.status}`);
  return f.filter(Boolean).join("+") || "confirmed_no_flags";
}
function readMem(d: string[]) {
  const mi = readOpt("/proc/meminfo", d);
  const memAvail = mi ? tryOr(d, "meminfo", () => R.parseMeminfo(mi).MemAvailable ?? null, null) : null;
  const cg = /^0::(.*)$/m.exec(readOpt("/proc/self/cgroup", d))?.[1]?.trim() ?? "";
  const raw = readOpt(join("/sys/fs/cgroup", cg, "memory.current"), d).trim();
  return { memAvail, cgroup: raw && Number.isFinite(Number(raw)) ? Number(raw) : null };
}
function procPss(roots: readonly number[], d: string[]) {
  const seen = new Set(roots);
  if (!fs.existsSync("/proc") || !roots.length) return { pids: [...seen], pssBytes: null as number | null };
  const kids = new Map<number, number[]>();
  for (const e of tryOr(d, "/proc", () => fs.readdirSync("/proc"), []).filter((x) => /^\d+$/.test(x))) {
    const pp = Number(/^PPid:\s+(\d+)$/m.exec(readOpt(`/proc/${e}/status`, d))?.[1] ?? -1);
    if (pp > 0) kids.set(pp, [...(kids.get(pp) ?? []), Number(e)]);
  }
  for (const q = [...roots]; q.length; )
    for (const c of kids.get(q.shift() ?? -1) ?? []) if (!seen.has(c)) seen.add(c) && q.push(c);
  let pssBytes: number | null = null;
  for (const pid of seen) {
    const raw = readOpt(`/proc/${pid}/smaps_rollup`, d);
    const v = raw ? tryOr(d, `pss:${pid}`, () => R.parseSmapsRollup(raw).Pss ?? null, null) : null;
    if (v !== null) pssBytes = (pssBytes ?? 0) + v;
  }
  return { pids: [...seen].sort((a, b) => a - b), pssBytes };
}
function saveNdjson(dir: string | undefined, name: string, rows: readonly unknown[]) {
  const content = rows.length ? `${rows.map((x) => JSON.stringify(x)).join("\n")}\n` : "";
  if (!dir) return { content };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, name), content);
  return { path: join(dir, name), content };
}
async function loadRef(s: S, url: string, q: Sdk.SnapshotNodeQuery, lbl: string) {
  const tG = performance.now();
  await s.goto(url, { waitUntil: "load" });
  const [gotoMs, tS] = [performance.now() - tG, performance.now()];
  const snap = await s.snapshot({ diff: false });
  const node = snap.find(q);
  if (!node?.ref?.startsWith("@")) throw new Error(`Missing ref for ${lbl} (${snap.url})`);
  return { ref: node.ref, snapId: snap.snapshotId, gotoMs, snapMs: performance.now() - tS };
}
function clk(s: S, c: Ctx, j: { lr: Ref; sid: string; w: number; tgt: string }) {
  const action = () => click(s, j.lr).then((v) => ({ value: v, innerPhasesMs: { actMs: v.durationMs } }));
  const { ledger } = c.srv;
  const o = { sampleId: j.sid, expectedWrites: j.w, expectedTarget: j.tgt, ledger, wireMeter: c.m, action };
  return R.measureSampleWithOuterClock(o);
}
async function clickSeries(s: S, ctx: Ctx, sp: Spec, sid: string, n: number, tag: string) {
  const lr = await loadRef(s, `${ctx.srv.origin}${sp.path}?sampleId=${sid}`, sp.q, sp.id);
  const samples: Sample[] = [];
  for (let k = 1; k <= n; k++) {
    const r = await clk(s, ctx, { lr, sid, w: k, tgt: sp.target });
    const [out, inn, una] = [r.outerMs, r.value.durationMs, r.unattributedMs];
    const ok = r.value.effect === "confirmed" && r.ok;
    samples.push({ out, inn, una, ok });
    ctx.rows.push({ tag, sid, k, outMs: r2(out), innMs: r2(inn), unattrMs: r2(una), ok });
  }
  return samples;
}
function pack(xs: Sample[], wire: R.WireMeterMetrics) {
  const [outer, inner] = [sum(xs.map((x) => x.out)), sum(xs.map((x) => x.inn))];
  const [unattributed, unverified] = [sum(xs.map((x) => x.una)), xs.filter((x) => !x.ok).length];
  return { outer, inner, unattributed, unverified, wire };
}
function withCdpMeter(meter: R.WireMeter) {
  const orig = QuietCdpClient.prototype.send;
  QuietCdpClient.prototype.send = function <T extends Record<string, unknown> = Record<string, unknown>>(
    this: QuietCdpClient,
    ...args: Parameters<typeof orig>
  ): Promise<T> {
    return orig.apply(this, args).then((res) => {
      meter.recordCdp(args[0], args[1], res);
      return res as T;
    });
  };
  return defer(async () => Object.assign(QuietCdpClient.prototype, { send: orig }));
}

async function runCalibrate(runId: string, ndDir: string | undefined, d: string[]) {
  const chrome = inspectChromeBinary();
  const host = R.captureHostFingerprint({ chromeDigest: chrome.digest });
  const srv = await R.startRulerFixtureServer({ runId });
  await using _srv = defer(() => srv.close());
  const slice = R.createCgroupSliceSampler({ runId: `${runId}-cal` });
  await using _sl = defer(async () => void (slice.available && slice.destroy()));
  await using br = Sdk.createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });
  const ctx: Ctx = { srv, m: new R.WireMeter(), rows: [], d, pids: new Set() };
  const cgRows: unknown[] = [{ sliceAvailable: slice.available }];
  const [aS, bS, base, delayed]: [number[], number[], number[], number[]] = [[], [], [], []];
  let unv = 0;
  await withS(br, ctx.pids, srv.origin, async (s) => {
    unv += (await clickSeries(s, ctx, F0, "aa-warm", 1, "aa_warm")).filter((x) => !x.ok).length;
    for (let p = 0; p < 6; p++)
      for (const arm of p % 2 === 0 ? (["a", "b"] as const) : (["b", "a"] as const)) {
        const res = await clickSeries(s, ctx, F0, `aa-p${p}-${arm}`, 10, `aa_${arm}`);
        unv += res.filter((x) => !x.ok).length;
        (arm === "a" ? aS : bS).push(R.median(res.map((x) => x.out)));
      }
  });
  await withS(br, ctx.pids, srv.origin, async (s) => {
    const lr = await loadRef(s, `${srv.origin}/f1-spa5k?sampleId=cal-delay`, F1.q, F1.id);
    let w = 0;
    const one = async (ms: number, pair: number) => {
      srv.setExtraServerDelayMs(ms);
      const r = await clk(s, ctx, { lr, sid: "cal-delay", w: ++w, tgt: F1.target });
      if (r.value.effect !== "confirmed" || !r.ok) unv += 1;
      ctx.rows.push({ tag: "delay", pair, ms, outMs: r2(r.outerMs), ok: r.ok });
      return r.outerMs;
    };
    await using _d = defer(async () => srv.setExtraServerDelayMs(0));
    await one(80, -1);
    for (let p = 0; p < 12; p++)
      for (const ms of p % 2 ? [100, 80] : [80, 100]) (ms === 80 ? base : delayed).push(await one(ms, p));
  });
  const alloc = await withS(br, ctx.pids, srv.origin, async (s) => {
    const initId = (await s.tabs()).find((t) => t.active)?.targetId;
    if (!initId) throw new Error("Missing active tab for allocSentinel");
    const tabIds = [initId];
    await using _t = defer(() => seq(tabIds.slice(1), (id) => s.closeTab(id).catch(pushErr(d, "tab"))));
    for (let t = 0; t < 3; t++) tabIds.push((await s.newTab()).targetId);
    for (const id of tabIds) {
      await s.switchTab(id);
      await s.goto(`${srv.origin}/manifest`, { waitUntil: "load" });
    }
    await Bun.sleep(150);
    const b = readMem(d);
    cgRows.push({ phase: "alloc_before", tsMs: Date.now(), ...b });
    for (const id of tabIds) {
      await s.switchTab(id);
      await s.goto(`${srv.origin}/f4-alloc?mb=256`, { waitUntil: "load" });
      await s.act({ op: "waitFor", text: "allocated:256MiB", timeoutMs: 15_000 });
    }
    await Bun.sleep(150);
    const a = readMem(d);
    cgRows.push({ phase: "alloc_after", tsMs: Date.now(), ...a });
    const [md, cd] = [diff(b.memAvail, a.memAvail), diff(a.cgroup, b.cgroup)];
    const [memAvailableDropMiB, cgroupDeltaMiB] = [toMiB(md), toMiB(cd)];
    return { expectedMiB: 1024, memAvailableDropMiB, cgroupDeltaMiB, delta: cd ?? md ?? Number.NaN };
  });
  const csrv = await R.startRulerFixtureServer({ runId: `${runId}-corrupt`, corruptMode: true });
  await using _cs = defer(() => csrv.close());
  const cv = await withS(br, ctx.pids, csrv.origin, async (s) => {
    await click(s, await loadRef(s, `${csrv.origin}/f0-form?sampleId=cal-corrupt`, F0.q, F0.id));
    return csrv.ledger.verifySample("cal-corrupt", 1, F0.target);
  });
  await br.close();
  const io = { stdout: "ignore", stderr: "ignore" } as const;
  const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], io);
  const qPid = (b: number) => R.auditQuiescence({ pids: [child.pid], budgetMs: b, tempDirs: [], shmDir: "" });
  let od: R.ReaperAuditResult;
  try {
    od = await qPid(300);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  const [oa, reaper] = [await qPid(1_000), await R.auditQuiescence({ pids: [...ctx.pids], budgetMs: 5_000 })];
  const [baselineMedianMs, delayedMedianMs] = [R.median(base), R.median(delayed)];
  const delay = { baselineMedianMs, delayedMedianMs, observedDeltaMs: delayedMedianMs - baselineMedianMs };
  const [aa, oDet] = [R.comparePairedMedians(aS, bS, 2026), oa.clean ? "reaped" : "alive"];
  const calibration = R.verifyCalibrationSentinels({
    aaNull: { medianCiHalfWidthPct: aa.ciHalfWidthPct, pairs: aS.length },
    delaySentinel: { expectedDelayMs: 20, ...delay },
    allocSentinel: { expectedAllocBytes: 1024 * MIB, observedDeltaBytes: alloc.delta },
    orphanSentinel: { clean: od.clean, residueCount: od.leftoverPids.length, detail: oDet },
    corruptionSentinel: { corruptMode: csrv.ledger.isCorruptMode(), verification: cv },
  });
  const rawNdjson = saveNdjson(ndDir, "calibrate-raw.ndjson", ctx.rows);
  const cgroupSamples = saveNdjson(ndDir, "calibrate-cgroup.ndjson", cgRows);
  const [dMs, aaPct] = [r2(delay.observedDeltaMs), r2(aa.ciHalfWidthPct)];
  const allocObs = alloc.cgroupDeltaMiB ?? alloc.memAvailableDropMiB;
  const reaperClean = reaper.clean && oa.clean;
  const campaignChecks = { generatorSaturated: false, reaperClean, unverifiedSamples: unv };
  const kpiSummary = { aaCiHalfWidthPct: aaPct, delayObservedMs: dMs, allocObservedMiB: allocObs };
  const meta = { runId, sutCommit: host.commitSha, chromeDigest: chrome.digest, cacheState: "warm" as const };
  const flds = { hostFingerprint: { ...host, cpuCount: host.cpuCores }, fixtureHashes: srv.fixtureHashes };
  const files = { rawNdjson, cgroupSamples, ledger: srv.ledger, calibration, campaignChecks, kpiSummary };
  const receipt = R.buildRulerReceipt({ ...meta, ...flds, ...files });
  const m1 = `[calibrate] verdict=${receipt.verdict} aaCI=${aa.ciHalfWidthPct.toFixed(2)}% delay=${dMs}ms`;
  console.log(`${m1} alloc=${allocObs ?? "n/a"}MiB orphan=${od.clean}->${oa.clean} corruptOk=${cv.ok}`);
  return { host, calibration, receipt, aa, sentinels: { delay, alloc, od, oa, cv }, reaper };
}

async function runOpenLoop(ctx: Ctx, br: B, ndDir: string | undefined) {
  const openW = async (i: number) => {
    const s = await br.open({ allow: [ctx.srv.origin] });
    track(ctx.pids, br.liveTrackedPids);
    const sid = `kpi1-ol-w${i}`;
    const lr = await loadRef(s, `${ctx.srv.origin}/f0-form?sampleId=${sid}`, F0.q, F0.id);
    return { s, lr, sid, w: 0, tail: Promise.resolve() };
  };
  const pool = await Promise.all([0, 1, 2, 3].map(openW));
  await using _p = defer(() => Promise.all(pool.map((wk, i) => closeS(wk.s, ctx.d, `ol:${i}`))));
  if (ndDir) fs.mkdirSync(ndDir, { recursive: true });
  return await seq([4, 10], (ratePerSec) => {
    const ndjsonPath = ndDir ? join(ndDir, `openloop-r${ratePerSec}.ndjson`) : undefined;
    const execute = ({ seq: n }: R.LoadRequestContext): Promise<R.LoadRequestResult> => {
      const wk = pool[n % pool.length];
      if (!wk) return Promise.reject(new Error("Empty worker pool"));
      const t0 = performance.now();
      const task = wk.tail.then(async (): Promise<R.LoadRequestResult> => {
        const tA = performance.now();
        const rec = await click(wk.s, wk.lr);
        const actMs = performance.now() - tA;
        const w = ++wk.w;
        const ok = rec.effect === "confirmed" && ctx.srv.ledger.verifySample(wk.sid, w, F0.target).ok;
        const unattrMs = Math.max(0, actMs - rec.durationMs);
        const metadata = { effect: rec.effect, innerMs: rec.durationMs, unattrMs };
        return { outcome: "ok", verified: ok, breakdown: { queueMs: tA - t0, actOuterMs: actMs }, metadata };
      });
      wk.tail = task.then(() => undefined, pushErr(ctx.d, "ol"));
      return task;
    };
    const base = { ratePerSec, totalRequests: 20, timeoutMs: 10_000, seed: ratePerSec };
    return R.runOpenLoopLoad({ ...base, ndjsonPath, execute });
  });
}

async function runKpi2And3(ctx: Ctx) {
  await using b2 = Sdk.createBrowser({ warmPoolSize: 3, maxConcurrent: 4 });
  await b2.warmup(3);
  track(ctx.pids, b2.liveTrackedPids);
  const runs = await seq([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], async (i) => {
    const [sid, t0] = [`kpi2-${i}`, performance.now()];
    await using s = await b2.open({ allow: [ctx.srv.origin] });
    const openMs = r2(performance.now() - t0);
    track(ctx.pids, b2.liveTrackedPids);
    const lr = await loadRef(s, `${ctx.srv.origin}/f1-spa5k?sampleId=${sid}`, F1.q, F1.id);
    const tA = performance.now();
    const rec = await click(s, lr);
    const tAct = performance.now();
    const ledgerVerified = ctx.srv.ledger.verifySample(sid, 1, F1.target).ok;
    const tC = performance.now();
    await s.close("completed");
    const a = { openMs, gotoMs: r2(lr.gotoMs), snapshotMs: r2(lr.snapMs), firstActMs: r2(tAct - tA) };
    const b = { closeMs: r2(performance.now() - tC), ttfiaMs: r2(tAct - t0) };
    return { index: i, bootMode: s.readiness.bootMode, ...a, ...b, effect: rec.effect, ledgerVerified };
  });
  await b2.close();
  await using b3 = Sdk.createBrowser({ warmPoolSize: 0, maxConcurrent: 6 });
  const held: Array<{ s: S; lr: Ref; sid: string; w: number }> = [];
  await using _h = defer(() => Promise.all(held.map((h, i) => closeS(h.s, ctx.d, `kpi3:${i}`))));
  await Bun.sleep(150);
  const base = readMem(ctx.d);
  const rungs = await seq([1, 2, 4], async (n) => {
    while (held.length < n) {
      const sid = `kpi3-s${held.length}`;
      const s = await b3.open({ allow: [ctx.srv.origin] });
      const lr = await loadRef(s, `${ctx.srv.origin}/f1-spa5k?sampleId=${sid}`, F1.q, F1.id);
      held.push({ s, lr, sid, w: 0 });
    }
    for (const h of held) {
      const rec = await click(h.s, h.lr);
      const w = ++h.w;
      if (rec.effect !== "confirmed" || !ctx.srv.ledger.verifySample(h.sid, w, F1.target).ok)
        ctx.d.push(`kpi3:${n}:${h.sid}`);
    }
    await Bun.sleep(200);
    const [tree, now] = [procPss(b3.liveTrackedPids, ctx.d), readMem(ctx.d)];
    track(ctx.pids, [...b3.liveTrackedPids, ...tree.pids]);
    const [md, cd] = [toMiB(diff(base.memAvail, now.memAvail)), toMiB(diff(now.cgroup, base.cgroup))];
    const c = { n, rootPids: b3.liveTrackedPids.length, totalChromePids: tree.pids.length };
    return { ...c, memAvailableDropMiB: md, pssMiB: toMiB(tree.pssBytes), cgroupDeltaMiB: cd };
  });
  const ns = rungs.map((x) => x.n);
  const fit = (vs: (number | null)[]) => (vs.every((v) => v !== null) ? R.fitLinearSlope(ns, vs) : null);
  const phases = Object.fromEntries(PK.map((k) => [k, sum(runs.map((x) => x[k]))]));
  const warmPoolHitRatePct = r2((runs.filter((x) => x.bootMode === "warm_pool").length / runs.length) * 100);
  const kpi2 = { warmPoolHitRatePct, ttfia: sum(runs.map((x) => x.ttfiaMs)), phases, sessions: runs };
  const [mMem, mPss] = [fit(rungs.map((x) => x.memAvailableDropMiB)), fit(rungs.map((x) => x.pssMiB))];
  return { kpi2, kpi3: { rungs, marginalMemAvailableMiBPerSession: mMem, marginalPssMiBPerSession: mPss } };
}

async function runBaseline(runId: string, ndDir: string | undefined, d: string[]) {
  const srv = await R.startRulerFixtureServer({ runId: `${runId}-base` });
  await using _srv = defer(() => srv.close());
  const ctx: Ctx = { srv, m: new R.WireMeter(), rows: [], d, pids: new Set() };
  await using _cdp = withCdpMeter(ctx.m);
  await using b1 = Sdk.createBrowser({ warmPoolSize: 0, maxConcurrent: 6 });
  const runFix = (sp: Spec, pfx: string) =>
    withS(b1, ctx.pids, srv.origin, async (s) => {
      await clickSeries(s, ctx, sp, `${pfx}-w`, 1, "kpi1_warm");
      const w0 = ctx.m.snapshot();
      return pack(await clickSeries(s, ctx, sp, pfx, 20, "kpi1"), ctx.m.diff(w0));
    });
  const [f0S, f1S] = [await runFix(F0, "kpi1-f0"), await runFix(F1, "kpi1-f1")];
  const f2S = await withS(b1, ctx.pids, srv.origin, async (s) => {
    const [samples, w0] = [[] as Sample[], ctx.m.snapshot()];
    for (let k = 1; k <= 10; k++) {
      const lr = await loadRef(s, `${srv.origin}/f2-mpa`, F2_Q, "f2-mpa");
      const prev = srv.getRequestCounts()["GET /f2-next"] ?? 0;
      const t0 = performance.now();
      const rec = await click(s, lr);
      const [out, got] = [performance.now() - t0, srv.getRequestCounts()["GET /f2-next"] ?? 0];
      const [inn, una] = [rec.durationMs, Math.max(0, out - rec.durationMs)];
      const ok = rec.effect === "confirmed" && rec.url.includes("/f2-next") && got === prev + 1;
      samples.push({ out, inn, una, ok });
      ctx.rows.push({ tag: "kpi1:f2", k, outMs: r2(out), innMs: r2(inn), unattrMs: r2(una), ok });
    }
    return pack(samples, ctx.m.diff(w0));
  });
  const openLoop = await runOpenLoop(ctx, b1, ndDir);
  await b1.close();
  const fixtures = { "f0-form": f0S, "f1-spa5k": f1S, "f2-mpa": f2S };
  const kpi1 = { fixtures, openLoop, wire: ctx.m.snapshot() };
  const { kpi2, kpi3 } = await runKpi2And3(ctx);
  const reaper = await R.auditQuiescence({ pids: [...ctx.pids], budgetMs: 5_000 });
  saveNdjson(ndDir, "baseline-kpi1.ndjson", ctx.rows);
  const fLine = [f0S, f1S, f2S].map((x) => `${fmt(x.outer.p50)}/${fmt(x.outer.p95)}`).join(" ");
  const slp = (x: { slope: number } | null) => (x ? x.slope.toFixed(1) : "n/a");
  const m2 = `TTFIA=${fmt(kpi2.ttfia.p50)} warm=${kpi2.warmPoolHitRatePct}%`;
  const m3 = `PSS=${slp(kpi3.marginalPssMiBPerSession)} Mem=${slp(kpi3.marginalMemAvailableMiBPerSession)}`;
  console.log(`[baseline] ${fLine} | ${m2} | ${m3} | reaper=${reaper.clean}`);
  return { kpi1, kpi2, kpi3, reaper };
}

async function runFleetCell(br: B, path: string, sp: Spec, conc: number, env: FleetEnv) {
  const { srv, all, d } = env;
  let next = 0;
  const runOne = async (i: number) => {
    const [sid, t0] = [`fd-${path}-${sp.id}-c${conc}-${i}`, performance.now()];
    let [s, bootMode]: [S | null, Sdk.BootMode | "error"] = [null, "error"];
    const a = { createMs: 0, gotoMs: 0, snapshotMs: 0, actOuterMs: 0 };
    const b = { actInnerDurationMs: 0, actUnattributedMs: 0, deleteMs: 0, totalCycleMs: 0 };
    let [effect, reason, ledgerVerified, error] = ["error", "error", false, ""];
    try {
      s = await br.open({ allow: [srv.origin] });
      [a.createMs, bootMode] = [r2(performance.now() - t0), s.readiness.bootMode];
      const lr = await loadRef(s, `${srv.origin}${sp.path}?sampleId=${sid}`, sp.q, sp.id);
      [a.gotoMs, a.snapshotMs] = [r2(lr.gotoMs), r2(lr.snapMs)];
      const tA = performance.now();
      const rec = await click(s, lr);
      const out = performance.now() - tA;
      [a.actOuterMs, b.actInnerDurationMs] = [r2(out), r2(rec.durationMs)];
      b.actUnattributedMs = r2(Math.max(0, out - rec.durationMs));
      [effect, reason] = [rec.effect, settleReason(rec.evidence)];
      ledgerVerified = srv.ledger.verifySample(sid, 1, sp.target).ok;
    } catch (e) {
      error = errMsg(e);
      d.push(`${sid}: ${error}`);
    } finally {
      const tD = performance.now();
      if (s) await closeS(s, d, sid);
      [b.deleteMs, b.totalCycleMs] = [r2(performance.now() - tD), r2(performance.now() - t0)];
    }
    const tail = { effect, settleReason: reason, ledgerVerified, ...(error ? { error } : {}) };
    return { path, fixture: sp.id, concurrency: conc, index: i, bootMode, ...a, ...b, ...tail };
  };
  const rows = new Array<Awaited<ReturnType<typeof runOne>>>(12);
  const worker = async () => {
    for (let i = next++; i < 12; i = next++) rows[i] = await runOne(i);
  };
  await Promise.all(Array.from({ length: conc }, worker));
  all.push(...rows);
  const ok = rows.filter((x) => !x.error);
  const med = (k: (typeof FK)[number]) => (ok.length ? r2(R.median(ok.map((x) => x[k]))) : -1);
  const p50 = Object.fromEntries(FK.map((k) => [k, med(k)])) as Record<(typeof FK)[number], number>;
  const confirmed = rows.filter((x) => x.effect === "confirmed").length;
  const ledgerVerified = rows.filter((x) => x.ledgerVerified).length;
  const c = { confirmed, ledgerVerified, errors: rows.length - ok.length };
  return { path, fixture: sp.id, concurrency: conc, ...c, p50 };
}

async function runFleetDiag(runId: string, ndDir: string | undefined, d: string[]) {
  const srv = await R.startRulerFixtureServer({ runId: `${runId}-fleet` });
  await using _srv = defer(() => srv.close());
  const workDir = fs.mkdtempSync(join(tmpdir(), "belljar-bench-v2-"));
  await using _wd = defer(async () => fs.rmSync(workDir, { recursive: true, force: true }));
  const [apiKey, capKey] = ["belljar_sk_bench_v2_0001", "belljar_cap_bench_v2_0001"];
  const lp = { warmPoolSize: 2, maxConcurrent: 6 };
  const apiKeys = [{ key: apiKey, principalId: "bench-v2", allowAnyLoopback: true }];
  const dOpts = { nodeId: "bench-node-1", localProviderOptions: lp, apiKeys, capacityReaderKeys: [capKey] };
  const daemon = startDaemon({ ...dOpts, journalDbPath: join(workDir, "d.sqlite") });
  await using _dm = defer(() => daemon.close());
  const nodes = [{ nodeId: daemon.nodeId, origin: daemon.origin, capacityKey: capKey }];
  const authTokens = [{ key: apiKey, tenantId: "bench-v2", keyId: "bench-k1" }];
  const rOpts = { nodes, authTokens, routeSecret: "bench-v2-fleet-route-secret-32by", pollIntervalMs: 500 };
  const router = createFleetRouterServer({ ...rOpts, intentsDbPath: join(workDir, "i.sqlite") });
  await using _rt = defer(() => router.close());
  const [mB, mC, gf] = [new R.WireMeter(), new R.WireMeter(), globalThis.fetch];
  const mkRem = (endpoint: string, m: R.WireMeter) => {
    const fetch = Object.assign(m.wrapFetch(gf.bind(globalThis)), { preconnect: gf.preconnect });
    return Sdk.createBrowser({ provider: new Sdk.RemoteLeaseProvider({ endpoint, apiKey, fetch }) });
  };
  await using bA = Sdk.createBrowser(lp);
  await using bB = mkRem(daemon.origin, mB);
  await using bC = mkRem(router.origin, mC);
  await Promise.all([router.router.pool.pollAllNow(), bA.warmup(2)]);
  const env: FleetEnv = { srv, all: [], d };
  const cells: Array<Awaited<ReturnType<typeof runFleetCell>>> = [];
  for (const [path, br] of Object.entries({ "A:local": bA, "B:daemon": bB, "C:fleet": bC }))
    for (const sp of [F0, F1])
      for (const conc of [1, 4]) cells.push(await runFleetCell(br, path, sp, conc, env));
  saveNdjson(ndDir, "fleet-diag-cycles.ndjson", env.all);
  const hdr = "Path | Fix | c | create | goto | snap | actOut | actIn | unattr | del | total | ok/led";
  console.log(`\n[fleet-diag] p50 ms: ${hdr}`);
  for (const c of cells) {
    const cols = FK.map((k) => String(c.p50[k]).padStart(6)).join(" | ");
    const id = `  ${c.path.padEnd(8)} | ${c.fixture.padEnd(8)} | ${c.concurrency}`;
    console.log(`${id} | ${cols} | ${c.confirmed}/${c.ledgerVerified}`);
  }
  return { cells, cycles: env.all, wire: { daemon: mB.snapshot(), fleet: mC.snapshot() } };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help"))
    return void console.log("bench-v2 --mode=<calibrate|baseline|fleet-diag|all> [--out p] [--ndjson-dir d]");
  const flag = (k: string) => {
    const i = argv.findIndex((a) => a === k || a.startsWith(`${k}=`));
    return i < 0 ? undefined : argv[i]?.includes("=") ? argv[i]?.slice(k.length + 1) : argv[i + 1];
  };
  const mode = flag("--mode") ?? "all";
  if (!/^(calibrate|baseline|fleet-diag|all)$/.test(mode)) throw new Error(`Invalid --mode ${mode}`);
  const [outPath, ndDir] = [flag("--out"), flag("--ndjson-dir")];
  const [runId, diags] = [`bench-v2-${Date.now()}`, [] as string[]];
  const report: Record<string, unknown> = { runId, mode, startedAtIso: new Date().toISOString() };
  if (mode === "calibrate" || mode === "all") report.calibrate = await runCalibrate(runId, ndDir, diags);
  if (mode === "baseline" || mode === "all") report.baseline = await runBaseline(runId, ndDir, diags);
  if (mode === "fleet-diag" || mode === "all") report.fleetDiag = await runFleetDiag(runId, ndDir, diags);
  Object.assign(report, { finishedAtIso: new Date().toISOString(), diagnostics: diags });
  if (outPath) {
    fs.mkdirSync(dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`[bench-v2] wrote report to ${outPath}`);
  }
}

main().catch((e: unknown) => {
  console.error(`[bench-v2] fatal: ${errMsg(e)}`);
  process.exitCode = 1;
});
