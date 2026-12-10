import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { release as osRelease } from "node:os";
import { dirname } from "node:path";
import type { ActionStep, RenderProfile } from "@belljar/contracts";
import { isProcessAlive, LocalLeaseProvider, runWarmPoolBenchmark } from "@belljar/engine";
import { percentile } from "@belljar/engine/internal";
import {
  captureGoldenRealChrome,
  diffOracleCaptures,
  type InPageSignals,
  type OracleCapture,
  type OracleComparison,
  startOracleServer,
} from "@belljar/oracle";
import { createBrowser } from "@belljar/sdk";
import { startEvalFixtureCluster } from "./fixtures.ts";
import { runTier1TortureSuite, type TortureEvalReport } from "./torture.ts";

export interface LatencySummary {
  p50: number;
  p95: number;
  min: number;
  max: number;
  samples: number[];
}

export interface PostRuntimeOracleSummary {
  profile: string;
  totalChecked: number;
  matches: number;
  diffs: number;
  bySeverity: { high: number; medium: number; low: number; info: number };
  snapshotExecuted: boolean;
  batchRunExecuted: boolean;
  snapshotMs: number;
  batchMs: number;
  strictPassed: boolean;
}

export interface StockBaselineComparison {
  baselinePath?: string;
  available: boolean;
  belljarStock?: {
    profile: string;
    browserVersion: string;
    durationMs: number;
    oracleDiffs: number;
    oracleHighDiffs: number;
    serviceWorkerNative: boolean | null;
  };
  belljarCdpStock?: {
    profile: string;
    browserVersion: string;
    durationMs: number;
    oracleDiffs: number;
    oracleHighDiffs: number;
    serviceWorkerNative: boolean | null;
  };
  belljarBrowser: {
    browserVersion: string;
    warmReadyP50Ms: number;
    warmAcquireToNavP50Ms: number;
    oracleDiffsAfterRuntime: number;
    oracleHighDiffsAfterRuntime: number;
    serviceWorkerNative: boolean;
    speedupVsStockNavFactor?: number;
  };
}

export interface LifecycleRunOutcome {
  attempt?: number;
  ok: boolean;
  timedOut?: boolean;
  error?: string;
  createMs?: number;
  attachMs?: number;
  navigateMs?: number;
  releaseMs?: number;
  totalMs: number;
}

export interface LifecycleBenchReport {
  fixtureScope: "local-loopback-synthetic";
  runsAttempted: number;
  runsSucceeded: number;
  runsFailed: number;
  runsTimedOut: number;
  successRatePct: number;
  createMs: LatencySummary;
  attachMs: LatencySummary;
  navigateMs: LatencySummary;
  releaseMs: LatencySummary;
  totalMs: LatencySummary;
  attempts: LifecycleRunOutcome[];
}

export interface ThroughputSessionOutcome {
  attempt?: number;
  ok: boolean;
  timedOut?: boolean;
  error?: string;
  actionsAttempted: number;
  actionsCompleted: number;
  elapsedMs: number;
  screenshotMs?: number;
}

export interface Throughput10ActionBenchReport {
  fixtureScope: "local-loopback-synthetic";
  sessionsAttempted: number;
  sessionsCompleted: number;
  sessionsFailed: number;
  successRatePct: number;
  actionsAttempted: number;
  actionsCompleted: number;
  medianActionsPerSec: number;
  p95ActionsPerSec: number;
  taskMs: LatencySummary;
  screenshotMs: LatencySummary;
  attempts: ThroughputSessionOutcome[];
}

export interface BenchAttemptRow {
  suite: "warm_pool" | "local_lifecycle" | "local_throughput";
  attempt: number;
  ok: boolean;
  timedOut?: boolean;
  durationMs: number;
  error?: string;
  detail?: Record<string, number | string | boolean>;
}

export interface RttTierComparison {
  rttMs: number;
  actionCount: number;
  singleStepMs: number;
  batchedMs: number;
  savedMs: number;
  speedupFactor: number;
}

export interface InjectedRttBenchReport {
  actionCount: number;
  tiers: RttTierComparison[];
}

export interface BenchReport {
  generatedAt: string;
  fixtureScope: "local-loopback-synthetic";
  hostPlatform: string;
  hostOsRelease: string;
  hostArch: string;
  engineVersion: string;
  engineDigest: string;
  iterations: number;
  warmReadyMs: LatencySummary;
  warmAcquireToFirstNavMs: LatencySummary;
  snapshotMs: LatencySummary;
  snapshotTokens: { median: number; min: number; max: number };
  clickMs: LatencySummary;
  fillMs: LatencySummary;
  typeMs: LatencySummary;
  batch5StepMs: LatencySummary;
  localLifecycleBench: LifecycleBenchReport;
  localThroughputBench: Throughput10ActionBenchReport;
  injectedRttBatching: InjectedRttBenchReport;
  oraclePostRuntime: PostRuntimeOracleSummary;
  tier1Eval: {
    passed: number;
    total: number;
    allPassed: boolean;
    totalDurationMs: number;
    scenarios: TortureEvalReport["scenarios"];
  };
  attempts: BenchAttemptRow[];
  leakedPids: number[];
  headToHead: StockBaselineComparison;
}

export function summarizeLatency(values: readonly number[]): LatencySummary {
  if (values.length === 0) return { p50: 0, p95: 0, min: 0, max: 0, samples: [] };
  return {
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    min: Math.min(...values),
    max: Math.max(...values),
    samples: [...values],
  };
}

export function summarizeLifecycleRuns(runs: readonly LifecycleRunOutcome[]): LifecycleBenchReport {
  const runsAttempted = runs.length;
  let runsSucceeded = 0;
  let runsTimedOut = 0;
  const createSamples: number[] = [];
  const attachSamples: number[] = [];
  const navSamples: number[] = [];
  const releaseSamples: number[] = [];
  const totalSamples: number[] = [];

  for (const run of runs) {
    if (run.ok) runsSucceeded += 1;
    if (run.timedOut) runsTimedOut += 1;
    if (run.createMs !== undefined) createSamples.push(run.createMs);
    if (run.attachMs !== undefined) attachSamples.push(run.attachMs);
    if (run.navigateMs !== undefined) navSamples.push(run.navigateMs);
    if (run.releaseMs !== undefined) releaseSamples.push(run.releaseMs);
    totalSamples.push(run.totalMs);
  }

  const runsFailed = runsAttempted - runsSucceeded;
  const successRatePct = runsAttempted === 0 ? 0 : Number(((runsSucceeded / runsAttempted) * 100).toFixed(2));

  const attempts: LifecycleRunOutcome[] = runs.map((run, idx) => ({
    ...run,
    attempt: run.attempt ?? idx + 1,
  }));

  return {
    fixtureScope: "local-loopback-synthetic",
    runsAttempted,
    runsSucceeded,
    runsFailed,
    runsTimedOut,
    successRatePct,
    createMs: summarizeLatency(createSamples),
    attachMs: summarizeLatency(attachSamples),
    navigateMs: summarizeLatency(navSamples),
    releaseMs: summarizeLatency(releaseSamples),
    totalMs: summarizeLatency(totalSamples),
    attempts,
  };
}

export function summarizeThroughputSessions(
  sessions: readonly ThroughputSessionOutcome[],
): Throughput10ActionBenchReport {
  const sessionsAttempted = sessions.length;
  let sessionsCompleted = 0;
  let actionsAttempted = 0;
  let actionsCompleted = 0;
  const taskSamples: number[] = [];
  const actionsPerSecSamples: number[] = [];
  const screenshotSamples: number[] = [];

  for (const session of sessions) {
    actionsAttempted += session.actionsAttempted;
    actionsCompleted += session.actionsCompleted;
    const elapsedMs = Math.max(1, Math.round(session.elapsedMs));
    taskSamples.push(elapsedMs);
    if (session.screenshotMs !== undefined) {
      screenshotSamples.push(session.screenshotMs);
    }
    const fullyCompleted = session.ok && session.actionsCompleted === session.actionsAttempted;
    if (fullyCompleted) {
      sessionsCompleted += 1;
    }
    const rate =
      session.actionsCompleted > 0 ? Number(((session.actionsCompleted * 1000) / elapsedMs).toFixed(2)) : 0;
    actionsPerSecSamples.push(rate);
  }

  const sessionsFailed = sessionsAttempted - sessionsCompleted;
  const successRatePct =
    sessionsAttempted === 0 ? 0 : Number(((sessionsCompleted / sessionsAttempted) * 100).toFixed(2));

  const attempts: ThroughputSessionOutcome[] = sessions.map((session, idx) => ({
    ...session,
    attempt: session.attempt ?? idx + 1,
  }));

  return {
    fixtureScope: "local-loopback-synthetic",
    sessionsAttempted,
    sessionsCompleted,
    sessionsFailed,
    successRatePct,
    actionsAttempted,
    actionsCompleted,
    medianActionsPerSec: percentile(actionsPerSecSamples, 50),
    p95ActionsPerSec: percentile(actionsPerSecSamples, 95),
    taskMs: summarizeLatency(taskSamples),
    screenshotMs: summarizeLatency(screenshotSamples),
    attempts,
  };
}

export async function runPostRuntimeOracleCheck(referenceCapture?: OracleCapture): Promise<{
  comparison: OracleComparison;
  summary: PostRuntimeOracleSummary;
  leakedPids: number[];
}> {
  const server = await startOracleServer();
  const cluster = await startEvalFixtureCluster();
  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };
  const browser = createBrowser({
    warmPoolSize: 1,
    maxConcurrent: 2,
    defaultRenderProfile: renderProfile,
    defaultSpkiPins: [server.pin],
  });
  const seenPids = new Set<number>();

  let golden: OracleCapture;
  let candidate: OracleCapture;
  let snapshotMs = 0;
  let batchMs = 0;
  let snapshotExecuted = false;
  let batchRunExecuted = false;
  let freshPostActionCaptureVerified = false;

  try {
    if (referenceCapture && !referenceCapture.documentRequest?.tlsClientHello?.extensions.includes("0029")) {
      golden = referenceCapture;
    } else {
      golden = await captureGoldenRealChrome(server, { mode: "headless-new" });
      for (let attempt = 0; attempt < 4; attempt++) {
        if (!golden.documentRequest?.tlsClientHello?.extensions.includes("0029")) break;
        golden = await captureGoldenRealChrome(server, { mode: "headless-new" });
      }
    }

    await browser.warmup(1, renderProfile);
    server.reset();
    const started = performance.now();
    const session = await browser.open({
      principalId: "oracle-post-runtime",
      renderProfile,
      egressPolicy: {
        allowLoopbackOrigins: [server.origin, cluster.primaryOrigin],
        spkiPins: [server.pin],
      },
    });

    try {
      await session.goto(`${cluster.primaryOrigin}/bench`, { waitUntil: "load" });
      const preSnap = await session.snapshot();
      snapshotMs = preSnap.snapshotMs;
      const searchRef = Object.values(preSnap.nodes).find((n) => n.name === "Search")?.ref ?? "#search";
      const applyRef =
        Object.values(preSnap.nodes).find((n) => n.name === "Apply Filter")?.ref ?? "#apply-btn";
      const preBatch = await session.run([
        { op: "fill", target: searchRef, value: "oracle-check" },
        { op: "click", target: applyRef },
        { op: "extract", selector: "#bench-output" },
      ]);
      batchMs = preBatch.totalMs;
      const preExtracted = typeof preBatch.extracted?.step_2 === "string" ? preBatch.extracted.step_2 : "";
      const preBatchOk =
        preBatch.ok &&
        preBatch.outcome === "ok" &&
        preBatch.steps.length === 3 &&
        preBatch.steps.every((s) => s.ok && s.effect === "confirmed") &&
        preExtracted.includes("applied:1:oracle-check:");

      server.reset();
      await session.goto(`${server.origin}/`, { waitUntil: "load" });
      await server.waitForReport(10_000);

      const oracleSnap = await session.snapshot();
      snapshotExecuted = preSnap.nodeCount > 0 && oracleSnap.nodeCount > 0;
      const rerunRef =
        Object.values(oracleSnap.nodes).find((n) => n.name === "Re-run Oracle Probe")?.ref ?? "#oracle-rerun";

      // Reset report & /echo capture slots while keeping initial document TLS/headers so
      // post-action capture MUST come from a brand-new probe run on the same document.
      server.resetReport();
      const postBatch = await session.run([
        { op: "click", target: rerunRef },
        { op: "waitFor", text: "run:2", timeoutMs: 10_000 },
        { op: "extract", selector: "#oracle-run-seq" },
      ]);
      const postBatchOk =
        postBatch.ok &&
        postBatch.outcome === "ok" &&
        postBatch.steps.length === 3 &&
        postBatch.steps.every((s) => s.ok) &&
        postBatch.extracted?.step_2 === "run:2";

      const freshPostedReport = await server.waitForReport(10_000);
      const isolatedEval = await session.act({
        op: "eval",
        fn: '({ seq: document.querySelector("#oracle-run-seq")?.textContent ?? "", json: document.querySelector("#oracle-result")?.textContent ?? null })',
      });
      const isolatedPayload = isolatedEval.value as { seq?: string; json?: string | null } | undefined;
      const isolatedJson =
        isolatedPayload?.seq === "run:2" && typeof isolatedPayload.json === "string"
          ? isolatedPayload.json
          : null;
      const { documentRequest, fetchRequest } = server.captured();
      freshPostActionCaptureVerified = Boolean(isolatedJson && fetchRequest && freshPostedReport);
      batchRunExecuted = preBatchOk && postBatchOk && freshPostActionCaptureVerified;
      if (!isolatedJson) {
        throw new Error(
          `Post-action oracle isolated read did not observe fresh run:2 capture (seq=${String(isolatedPayload?.seq ?? "")})`,
        );
      }
      const parsedInPage = JSON.parse(isolatedJson) as InPageSignals;

      candidate = {
        profile: "belljar-runtime",
        engine: "belljar-quiet-cdp",
        executablePath: browser.engineInfo?.executablePath ?? "",
        browserVersion: session.readiness.engineVersion,
        durationMs: Math.round(performance.now() - started),
        documentRequest,
        fetchRequest,
        inPage: parsedInPage,
        metrics: {
          snapshotMs,
          oracleSnapshotMs: oracleSnap.snapshotMs,
          batchMs,
          postBatchMs: postBatch.totalMs,
          freshPostActionCaptureVerified,
        },
      };
    } finally {
      const ret = await session.close("completed");
      if (ret.reapedPid) seenPids.add(ret.reapedPid);
    }
  } finally {
    await browser.close();
    await cluster.close();
    await server.close();
  }

  await new Promise((resolve) => setTimeout(resolve, 100));
  const leakedPids = [...seenPids, ...browser.liveTrackedPids].filter((pid) => isProcessAlive(pid));
  const comparison = diffOracleCaptures(golden, candidate);

  const summary: PostRuntimeOracleSummary = {
    profile: candidate.profile,
    totalChecked: comparison.summary.totalChecked,
    matches: comparison.summary.matches,
    diffs: comparison.summary.diffs,
    bySeverity: comparison.summary.bySeverity,
    snapshotExecuted,
    batchRunExecuted,
    snapshotMs,
    batchMs,
    strictPassed:
      snapshotExecuted &&
      batchRunExecuted &&
      comparison.summary.totalChecked > 0 &&
      comparison.summary.validityFailures === 0 &&
      comparison.summary.bySeverity.high === 0 &&
      comparison.summary.bySeverity.medium === 0,
  };

  return { comparison, summary, leakedPids };
}

function loadStockBaseline(
  baselinePath: string | undefined,
  current: {
    browserVersion: string;
    warmReadyP50Ms: number;
    warmAcquireToNavP50Ms: number;
    oracleDiffsAfterRuntime: number;
    oracleHighDiffsAfterRuntime: number;
  },
): StockBaselineComparison {
  const base: StockBaselineComparison = {
    ...(baselinePath ? { baselinePath } : {}),
    available: false,
    belljarBrowser: {
      ...current,
      serviceWorkerNative: true,
    },
  };

  if (!baselinePath || !existsSync(baselinePath)) return base;

  try {
    const raw = JSON.parse(readFileSync(baselinePath, "utf8")) as {
      captures?: Array<{
        profile: string;
        browserVersion: string;
        durationMs: number;
        inPage?: { capabilities?: { serviceWorkerRegisterNative?: boolean | null } };
      }>;
      comparisons?: Array<{
        candidateProfile: string;
        summary: { diffs: number; bySeverity: { high: number } };
      }>;
    };

    const findProfile = (name: string) => {
      const cap = raw.captures?.find((c) => c.profile === name);
      const cmp = raw.comparisons?.find((c) => c.candidateProfile === name);
      if (!cap || !cmp) return undefined;
      return {
        profile: cap.profile,
        browserVersion: cap.browserVersion,
        durationMs: cap.durationMs,
        oracleDiffs: cmp.summary.diffs,
        oracleHighDiffs: cmp.summary.bySeverity.high,
        serviceWorkerNative: cap.inPage?.capabilities?.serviceWorkerRegisterNative ?? null,
      };
    };

    const belljarStock = findProfile("stock-belljar");
    const belljarCdpStock = findProfile("belljar-cdp-stock");
    base.available = Boolean(belljarStock || belljarCdpStock);
    if (belljarStock) {
      base.belljarStock = belljarStock;
      if (current.warmAcquireToNavP50Ms > 0) {
        base.belljarBrowser.speedupVsStockNavFactor = Number(
          (belljarStock.durationMs / current.warmAcquireToNavP50Ms).toFixed(2),
        );
      }
    }
    if (belljarCdpStock) {
      base.belljarCdpStock = belljarCdpStock;
    }
  } catch {
    // ignore malformed baseline file
  }

  return base;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runLocalLifecycleBench(
  runs = 15,
): Promise<{ report: LifecycleBenchReport; leakedPids: number[] }> {
  const cluster = await startEvalFixtureCluster();
  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };
  const provider = new LocalLeaseProvider({
    warmPoolSize: 3,
    maxConcurrent: 4,
    defaultRenderProfile: renderProfile,
  });

  const outcomes: LifecycleRunOutcome[] = [];
  const seenPids = new Set<number>();

  try {
    await provider.warmup(renderProfile, 3);

    for (let i = 0; i < runs; i++) {
      if (provider.warmCount === 0) {
        await provider.warmup(renderProfile, 1);
      }

      const deadlineMs = Date.now() + 15_000;
      const t0 = performance.now();
      let leaseId: string | null = null;
      let generation = 0;
      let createMs: number | undefined;
      let attachMs: number | undefined;
      let navigateMs: number | undefined;

      try {
        const acquired = await provider.acquire(
          {
            principalId: `lifecycle-${i}`,
            engineDigest: provider.engineInfo.digest,
            renderProfile,
            egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
            deadlineMs,
          },
          `lifecycle-req-${i}`,
          deadlineMs,
        );
        if (!acquired.ok) throw new Error(acquired.reason);

        const { lease, controlToken } = await provider.ready(acquired);
        leaseId = lease.leaseId;
        generation = lease.generation;
        const tCreate = performance.now();
        createMs = Math.max(1, Math.round(tCreate - t0));

        const control = await provider.openControl(lease, "interact", { token: controlToken.token });
        const tAttach = performance.now();
        attachMs = Math.max(0, Math.round(tAttach - tCreate));

        const nav = await control.navigate(`${cluster.primaryOrigin}/bench`, {
          waitUntil: "load",
          timeoutMs: 10_000,
        });
        if (nav.receipt.outcome !== "ok") {
          throw new Error(`nav failed: ${nav.receipt.outcome}`);
        }
        const tNav = performance.now();
        navigateMs = Math.max(1, Math.round(tNav - tAttach));

        const retired = await provider.end(lease.leaseId, lease.generation, "completed");
        const tRelease = performance.now();
        if (retired.reapedPid) seenPids.add(retired.reapedPid);

        outcomes.push({
          attempt: i + 1,
          ok: true,
          createMs,
          attachMs,
          navigateMs,
          releaseMs: Math.max(1, Math.round(tRelease - tNav)),
          totalMs: Math.max(1, Math.round(tRelease - t0)),
        });
      } catch (err) {
        const tFail = performance.now();
        let releaseMs: number | undefined;
        if (leaseId) {
          const ret = await provider.end(leaseId, generation, "engine_crash").catch(() => undefined);
          releaseMs = Math.max(1, Math.round(performance.now() - tFail));
          if (ret?.reapedPid) seenPids.add(ret.reapedPid);
        }
        const msg = err instanceof Error ? err.message : String(err);
        outcomes.push({
          attempt: i + 1,
          ok: false,
          timedOut: /timeout|expired/i.test(msg),
          error: msg,
          ...(createMs !== undefined ? { createMs } : {}),
          ...(attachMs !== undefined ? { attachMs } : {}),
          ...(navigateMs !== undefined ? { navigateMs } : {}),
          ...(releaseMs !== undefined ? { releaseMs } : {}),
          totalMs: Math.max(1, Math.round(performance.now() - t0)),
        });
      }
    }
  } finally {
    await provider.close();
    await cluster.close();
  }

  await sleepMs(100);
  const leakedPids = [...seenPids, ...provider.liveTrackedPids].filter((pid) => isProcessAlive(pid));

  return {
    report: summarizeLifecycleRuns(outcomes),
    leakedPids,
  };
}

async function runThroughputAndRttBench(sessions = 5): Promise<{
  throughput: Throughput10ActionBenchReport;
  rtt: InjectedRttBenchReport;
  leakedPids: number[];
}> {
  const cluster = await startEvalFixtureCluster();
  const browser = createBrowser({ warmPoolSize: 2, maxConcurrent: 4 });
  const seenPids = new Set<number>();

  const sessionOutcomes: ThroughputSessionOutcome[] = [];
  const rttTiers: RttTierComparison[] = [];

  try {
    await browser.warmup(2);

    for (let s = 0; s < sessions; s++) {
      const taskStart = performance.now();
      let completedInSession = 0;
      let screenshotMs: number | undefined;
      let session: Awaited<ReturnType<typeof browser.open>> | null = null;
      try {
        session = await browser.open({
          principalId: `throughput-${s}`,
          egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
        });
        const nav1 = await session.goto(`${cluster.primaryOrigin}/bench`, { waitUntil: "load" });
        if (nav1.receipt.outcome !== "ok") throw new Error("goto 1 failed");
        completedInSession += 1;

        const seqBatch = await session.run(
          [
            { op: "waitFor", selector: "#search", timeoutMs: 3_000 },
            { op: "fill", target: "#search", value: `bench-${s}` },
            { op: "type", target: "#note", text: `run-${s}` },
            { op: "select", target: "#category", value: "api" },
            { op: "click", target: "#apply-btn" },
            { op: "scroll", y: 120 },
          ],
          { settle: false },
        );
        completedInSession += seqBatch.steps.filter((st) => st.ok).length;

        const shotStart = performance.now();
        const png = await session.screenshot();
        const measuredShotMs = Math.max(1, Math.round(performance.now() - shotStart));
        if (png.byteLength > 0) {
          screenshotMs = measuredShotMs;
          completedInSession += 1;
        }

        const ext = await session.run([{ op: "extract", selector: "#bench-output" }], { settle: false });
        if (ext.steps[0]?.ok) completedInSession += 1;

        const nav2 = await session.goto(`${cluster.primaryOrigin}/bench-secondary`, { waitUntil: "load" });
        if (nav2.receipt.outcome === "ok") completedInSession += 1;

        sessionOutcomes.push({
          attempt: s + 1,
          ok: completedInSession === 10,
          actionsAttempted: 10,
          actionsCompleted: completedInSession,
          elapsedMs: Math.max(1, Math.round(performance.now() - taskStart)),
          ...(screenshotMs !== undefined ? { screenshotMs } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sessionOutcomes.push({
          attempt: s + 1,
          ok: false,
          timedOut: /timeout|expired/i.test(msg),
          error: msg,
          actionsAttempted: 10,
          actionsCompleted: completedInSession,
          elapsedMs: Math.max(1, Math.round(performance.now() - taskStart)),
          ...(screenshotMs !== undefined ? { screenshotMs } : {}),
        });
      } finally {
        if (session) {
          const ret = await session.close("completed").catch(() => undefined);
          if (ret?.reapedPid) seenPids.add(ret.reapedPid);
        }
      }
    }

    const rttSteps: ActionStep[] = [
      { op: "fill", target: "#search", value: "rtt-a" },
      { op: "fill", target: "#note", value: "note-a" },
      { op: "select", target: "#category", value: "api" },
      { op: "click", target: "#apply-btn" },
      { op: "extract", selector: "#bench-output" },
      { op: "fill", target: "#search", value: "rtt-b" },
      { op: "fill", target: "#note", value: "note-b" },
      { op: "select", target: "#category", value: "cli" },
      { op: "click", target: "#apply-btn" },
      { op: "extract", selector: "#bench-output" },
    ];

    const rttSession = await browser.open({
      principalId: "bench-rtt-compare",
      egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
    });
    try {
      await rttSession.goto(`${cluster.primaryOrigin}/bench`, { waitUntil: "load" });
      await rttSession.run([{ op: "extract", selector: "#bench-output" }], { settle: false });

      for (const rttMs of [0, 40, 80]) {
        const tSingle0 = performance.now();
        for (const step of rttSteps) {
          await sleepMs(rttMs);
          const res = await rttSession.run([step], { settle: false });
          if (!res.steps[0]?.ok) throw new Error(`RTT single-step failed at ${rttMs}ms`);
        }
        const singleStepMs = Math.max(1, Math.round(performance.now() - tSingle0));

        const tBatch0 = performance.now();
        await sleepMs(rttMs);
        const batchRes = await rttSession.run(rttSteps, { settle: false });
        if (!batchRes.steps.every((st) => st.ok)) throw new Error(`RTT batched run failed at ${rttMs}ms`);
        const batchedMs = Math.max(1, Math.round(performance.now() - tBatch0));

        rttTiers.push({
          rttMs,
          actionCount: rttSteps.length,
          singleStepMs,
          batchedMs,
          savedMs: singleStepMs - batchedMs,
          speedupFactor: Number((singleStepMs / batchedMs).toFixed(2)),
        });
      }
    } finally {
      const ret = await rttSession.close("completed");
      if (ret.reapedPid) seenPids.add(ret.reapedPid);
    }
  } finally {
    await browser.close();
    await cluster.close();
  }

  await sleepMs(100);
  const leakedPids = [...seenPids, ...browser.liveTrackedPids].filter((pid) => isProcessAlive(pid));

  return {
    throughput: summarizeThroughputSessions(sessionOutcomes),
    rtt: {
      actionCount: 10,
      tiers: rttTiers,
    },
    leakedPids,
  };
}

export async function runBenchmark(
  options: { iterations?: number; baselinePath?: string; outPath?: string } = {},
): Promise<BenchReport> {
  const iterations = Math.max(3, options.iterations ?? 5);
  const baselinePath = options.baselinePath?.trim() || process.env.BELLJAR_BASELINE_PATH?.trim() || undefined;

  const poolBench = await runWarmPoolBenchmark(iterations);

  const cluster = await startEvalFixtureCluster();
  const browser = createBrowser({ warmPoolSize: 1, maxConcurrent: 2 });
  const snapshotSamples: number[] = [];
  const tokenSamples: number[] = [];
  const clickSamples: number[] = [];
  const fillSamples: number[] = [];
  const typeSamples: number[] = [];
  const batch5Samples: number[] = [];
  const seenPids = new Set<number>();

  try {
    await browser.warmup(1);
    const session = await browser.open({
      principalId: "bench-runtime-ops",
      egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
    });

    try {
      await session.goto(`${cluster.primaryOrigin}/bench`, { waitUntil: "load" });
      const initialSnap = await session.snapshot();
      const searchRef = Object.values(initialSnap.nodes).find((n) => n.name === "Search")?.ref ?? "#search";
      const noteRef = Object.values(initialSnap.nodes).find((n) => n.name === "Note")?.ref ?? "#note";
      const catRef = Object.values(initialSnap.nodes).find((n) => n.role === "combobox")?.ref ?? "#category";
      const applyRef =
        Object.values(initialSnap.nodes).find((n) => n.name === "Apply Filter")?.ref ?? "#apply-btn";

      for (let i = 0; i < iterations; i++) {
        const snap = await session.snapshot();
        snapshotSamples.push(snap.snapshotMs);
        tokenSamples.push(snap.estimatedTokens);

        const fillRes = await session.run([{ op: "fill", target: searchRef, value: `query-${i}` }]);
        fillSamples.push(fillRes.steps[0]?.durationMs ?? fillRes.totalMs);

        const typeRes = await session.run([
          { op: "fill", target: noteRef, value: "" },
          { op: "type", target: noteRef, text: `note-${i}` },
        ]);
        typeSamples.push(typeRes.steps[1]?.durationMs ?? typeRes.totalMs);

        const clickRes = await session.run([{ op: "click", target: applyRef }]);
        clickSamples.push(clickRes.steps[0]?.durationMs ?? clickRes.totalMs);

        const batch5 = await session.run([
          { op: "fill", target: searchRef, value: `batch-${i}` },
          { op: "fill", target: noteRef, value: `fast-${i}` },
          { op: "select", target: catRef, value: "api" },
          { op: "click", target: applyRef },
          { op: "extract", selector: "#bench-output" },
        ]);
        batch5Samples.push(batch5.totalMs);
      }
    } finally {
      const ret = await session.close("completed");
      if (ret.reapedPid) seenPids.add(ret.reapedPid);
    }
  } finally {
    await browser.close();
    await cluster.close();
  }

  const lifecycleBench = await runLocalLifecycleBench(15);
  const throughputAndRtt = await runThroughputAndRttBench(5);
  const tier1 = await runTier1TortureSuite();
  const oraclePost = await runPostRuntimeOracleCheck();

  await new Promise((resolve) => setTimeout(resolve, 100));
  const localLeaks = [...seenPids, ...browser.liveTrackedPids].filter((pid) => isProcessAlive(pid));
  const leakedPids = [
    ...new Set([
      ...poolBench.leakedPids,
      ...localLeaks,
      ...lifecycleBench.leakedPids,
      ...throughputAndRtt.leakedPids,
      ...tier1.leakedPids,
      ...oraclePost.leakedPids,
    ]),
  ];

  const warmReadySummary = summarizeLatency(poolBench.samples.map((s) => s.readyMs));
  const warmNavSummary = summarizeLatency(poolBench.samples.map((s) => s.totalAcquireToFirstNavMs));
  const headToHead = loadStockBaseline(baselinePath, {
    browserVersion: poolBench.engineVersion,
    warmReadyP50Ms: warmReadySummary.p50,
    warmAcquireToNavP50Ms: warmNavSummary.p50,
    oracleDiffsAfterRuntime: oraclePost.summary.diffs,
    oracleHighDiffsAfterRuntime: oraclePost.summary.bySeverity.high,
  });

  const attempts: BenchAttemptRow[] = [
    ...poolBench.samples.map((s) => ({
      suite: "warm_pool" as const,
      attempt: s.iteration,
      ok: true,
      durationMs: s.totalAcquireToFirstNavMs,
      detail: {
        bootMode: s.bootMode,
        acquireMs: s.acquireMs,
        readyMs: s.readyMs,
        openControlMs: s.openControlMs,
        firstNavMs: s.firstNavMs,
      },
    })),
    ...lifecycleBench.report.attempts.map((a, idx) => ({
      suite: "local_lifecycle" as const,
      attempt: a.attempt ?? idx + 1,
      ok: a.ok,
      ...(a.timedOut ? { timedOut: true } : {}),
      durationMs: a.totalMs,
      ...(a.error ? { error: a.error } : {}),
      detail: {
        ...(a.createMs !== undefined ? { createMs: a.createMs } : {}),
        ...(a.attachMs !== undefined ? { attachMs: a.attachMs } : {}),
        ...(a.navigateMs !== undefined ? { navigateMs: a.navigateMs } : {}),
        ...(a.releaseMs !== undefined ? { releaseMs: a.releaseMs } : {}),
      },
    })),
    ...throughputAndRtt.throughput.attempts.map((a, idx) => ({
      suite: "local_throughput" as const,
      attempt: a.attempt ?? idx + 1,
      ok: a.ok,
      ...(a.timedOut ? { timedOut: true } : {}),
      durationMs: a.elapsedMs,
      ...(a.error ? { error: a.error } : {}),
      detail: {
        actionsAttempted: a.actionsAttempted,
        actionsCompleted: a.actionsCompleted,
        ...(a.screenshotMs !== undefined ? { screenshotMs: a.screenshotMs } : {}),
      },
    })),
  ];

  const report: BenchReport = {
    generatedAt: new Date().toISOString(),
    fixtureScope: "local-loopback-synthetic",
    hostPlatform: process.platform,
    hostOsRelease: osRelease(),
    hostArch: process.arch,
    engineVersion: poolBench.engineVersion,
    engineDigest: browser.engineInfo?.digest ?? "unknown",
    iterations,
    warmReadyMs: warmReadySummary,
    warmAcquireToFirstNavMs: warmNavSummary,
    snapshotMs: summarizeLatency(snapshotSamples),
    snapshotTokens: {
      median: percentile(tokenSamples, 50),
      min: tokenSamples.length ? Math.min(...tokenSamples) : 0,
      max: tokenSamples.length ? Math.max(...tokenSamples) : 0,
    },
    clickMs: summarizeLatency(clickSamples),
    fillMs: summarizeLatency(fillSamples),
    typeMs: summarizeLatency(typeSamples),
    batch5StepMs: summarizeLatency(batch5Samples),
    localLifecycleBench: lifecycleBench.report,
    localThroughputBench: throughputAndRtt.throughput,
    injectedRttBatching: throughputAndRtt.rtt,
    oraclePostRuntime: oraclePost.summary,
    tier1Eval: {
      passed: tier1.passed,
      total: tier1.total,
      allPassed: tier1.allPassed,
      totalDurationMs: tier1.totalDurationMs,
      scenarios: tier1.scenarios,
    },
    attempts,
    leakedPids,
    headToHead,
  };

  if (options.outPath) {
    mkdirSync(dirname(options.outPath), { recursive: true });
    writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`);
  }

  return report;
}

export function formatBenchMarkdown(report: BenchReport): string {
  const lc = report.localLifecycleBench;
  const tp = report.localThroughputBench;
  const lines: string[] = [
    `# Belljar Local Benchmark (${report.generatedAt})`,
    `Fixture Scope: ${report.fixtureScope} | Engine: Chrome ${report.engineVersion} (${report.engineDigest.slice(0, 19)}) | OS: ${report.hostPlatform} ${report.hostOsRelease} (${report.hostArch}) | Iterations: ${report.iterations} | Attempts: ${report.attempts.length} | Leaked PIDs: ${report.leakedPids.length}`,
    "",
    "| Metric | p50 | p95 | min | max |",
    "|---|---:|---:|---:|---:|",
    `| Warm acquire -> ready (ms) | ${report.warmReadyMs.p50} | ${report.warmReadyMs.p95} | ${report.warmReadyMs.min} | ${report.warmReadyMs.max} |`,
    `| Warm acquire -> first-nav (ms) | ${report.warmAcquireToFirstNavMs.p50} | ${report.warmAcquireToFirstNavMs.p95} | ${report.warmAcquireToFirstNavMs.min} | ${report.warmAcquireToFirstNavMs.max} |`,
    `| snapshot() (ms) | ${report.snapshotMs.p50} | ${report.snapshotMs.p95} | ${report.snapshotMs.min} | ${report.snapshotMs.max} |`,
    `| click() (ms) | ${report.clickMs.p50} | ${report.clickMs.p95} | ${report.clickMs.min} | ${report.clickMs.max} |`,
    `| fill() (ms) | ${report.fillMs.p50} | ${report.fillMs.p95} | ${report.fillMs.min} | ${report.fillMs.max} |`,
    `| type() (ms) | ${report.typeMs.p50} | ${report.typeMs.p95} | ${report.typeMs.min} | ${report.typeMs.max} |`,
    `| 5-step batch run() (ms) | ${report.batch5StepMs.p50} | ${report.batch5StepMs.p95} | ${report.batch5StepMs.min} | ${report.batch5StepMs.max} |`,
    "",
    `## Local Lifecycle Bench (${lc.fixtureScope} | ${lc.runsSucceeded}/${lc.runsAttempted} = ${lc.successRatePct}%)`,
    "| Phase | p50 (ms) | p95 (ms) | min | max |",
    "|---|---:|---:|---:|---:|",
    `| create (acquire+ready) | ${lc.createMs.p50} | ${lc.createMs.p95} | ${lc.createMs.min} | ${lc.createMs.max} |`,
    `| attach (scoped token) | ${lc.attachMs.p50} | ${lc.attachMs.p95} | ${lc.attachMs.min} | ${lc.attachMs.max} |`,
    `| navigate | ${lc.navigateMs.p50} | ${lc.navigateMs.p95} | ${lc.navigateMs.min} | ${lc.navigateMs.max} |`,
    `| release (end+reap) | ${lc.releaseMs.p50} | ${lc.releaseMs.p95} | ${lc.releaseMs.min} | ${lc.releaseMs.max} |`,
    `| **total lifecycle** | **${lc.totalMs.p50}** | **${lc.totalMs.p95}** | ${lc.totalMs.min} | ${lc.totalMs.max} |`,
    "",
    `## Local 10-Action Throughput Bench (${tp.fixtureScope} | ${tp.sessionsCompleted}/${tp.sessionsAttempted} sessions, ${tp.actionsCompleted}/${tp.actionsAttempted} actions)`,
    `- Median throughput: **${tp.medianActionsPerSec} actions/s** | Median task: **${tp.taskMs.p50}ms** (p95: ${tp.taskMs.p95}ms) | Median screenshot: **${tp.screenshotMs.p50}ms**`,
    "",
    `## Injected-RTT Batching Comparison (${report.injectedRttBatching.actionCount} actions)`,
    "| Injected RTT | Single-Step Remote (ms) | Batched run() (ms) | Saved (ms) | Speedup |",
    "|---:|---:|---:|---:|---:|",
    ...report.injectedRttBatching.tiers.map(
      (t) => `| ${t.rttMs}ms | ${t.singleStepMs} | ${t.batchedMs} | ${t.savedMs} | **${t.speedupFactor}x** |`,
    ),
    "",
    `- Snapshot compact tokens: median=${report.snapshotTokens.median} (min=${report.snapshotTokens.min}, max=${report.snapshotTokens.max})`,
    `- Post-runtime Oracle: ${report.oraclePostRuntime.matches}/${report.oraclePostRuntime.totalChecked} matched, ${report.oraclePostRuntime.diffs} diffs (high=${report.oraclePostRuntime.bySeverity.high}, med=${report.oraclePostRuntime.bySeverity.medium}, low=${report.oraclePostRuntime.bySeverity.low})`,
    `- Tier-1 Torture Suite: ${report.tier1Eval.passed}/${report.tier1Eval.total} passed (${report.tier1Eval.totalDurationMs}ms)`,
  ];

  if (report.headToHead.available && report.headToHead.belljarStock) {
    const stock = report.headToHead.belljarStock;
    const current = report.headToHead.belljarBrowser;
    lines.push(
      "",
      "## Head-to-Head vs Baseline",
      "| Profile | Chrome | Oracle Diffs (High) | Nav/Session (ms) | SW Native |",
      "|---|---|---:|---:|---|",
      `| ${stock.profile} | ${stock.browserVersion} | ${stock.oracleDiffs} (${stock.oracleHighDiffs}) | ${stock.durationMs} | ${String(stock.serviceWorkerNative)} |`,
      `| belljar | ${current.browserVersion} | ${current.oracleDiffsAfterRuntime} (${current.oracleHighDiffsAfterRuntime}) | ${current.warmAcquireToNavP50Ms} (p50) | ${String(current.serviceWorkerNative)} |`,
    );
  }

  return `${lines.join("\n")}\n`;
}
