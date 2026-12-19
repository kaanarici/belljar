// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, writeFileSync } from "node:fs";
import { release as osRelease } from "node:os";
import { dirname } from "node:path";
import type { ActionStep, BootMode, RenderProfile } from "@belljar/contracts";
import { isProcessAlive, LocalLeaseProvider } from "@belljar/engine";
import { percentile, runWarmPoolBenchmark } from "@belljar/engine/internal";
import { createBrowser } from "@belljar/sdk";
import { loadStockBaseline, runPostRuntimeOracleCheck } from "./bench-baseline.ts";
import { measureRuntimeOps } from "./bench-ops.ts";
import * as BenchResults from "./bench-results.ts";
import { startEvalFixtureCluster } from "./fixtures.ts";
import { runTier1TortureSuite } from "./torture.ts";

export { runPostRuntimeOracleCheck } from "./bench-baseline.ts";
export type { PostRuntimeOracleSummary } from "./bench-oracle.ts";
export {
  type BenchReport,
  formatBenchMarkdown,
  type LifecycleRunOutcome,
  summarizeLatency,
  summarizeLifecycleRuns,
  summarizeThroughputSessions,
  type ThroughputSessionOutcome,
} from "./bench-results.ts";

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runLocalLifecycleBench(
  runs = 15,
): Promise<{ report: BenchResults.LifecycleBenchReport; leakedPids: number[] }> {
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

  const outcomes: BenchResults.LifecycleRunOutcome[] = [];
  const seenPids = new Set<number>();

  try {
    await provider.warmup(renderProfile, 3);

    for (let i = 0; i < runs; i++) {
      if (provider.warmCount === 0) {
        await provider.warmup(renderProfile, 1);
        const refillDeadline = Date.now() + 10_000;
        while (
          provider.warmCount === 0 &&
          provider.getAdmissionSnapshot().slots.inFlight > 0 &&
          Date.now() < refillDeadline
        ) {
          await sleepMs(25);
        }
      }

      const deadlineMs = Date.now() + 15_000;
      const t0 = performance.now();
      let leaseId: string | null = null;
      let generation = 0;
      let bootMode: BootMode | undefined;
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

        const { lease, receipt, controlToken } = await provider.ready(acquired);
        leaseId = lease.leaseId;
        generation = lease.generation;
        bootMode = receipt.bootMode;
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
          bootMode,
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
          ...(bootMode !== undefined ? { bootMode } : {}),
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
    report: BenchResults.summarizeLifecycleRuns(outcomes),
    leakedPids,
  };
}

async function runThroughputAndRttBench(sessions = 5): Promise<{
  throughput: BenchResults.Throughput10ActionBenchReport;
  rtt: BenchResults.InjectedRttBenchReport;
  leakedPids: number[];
}> {
  const cluster = await startEvalFixtureCluster();
  const browser = createBrowser({ warmPoolSize: 2, maxConcurrent: 4 });
  const seenPids = new Set<number>();
  const sessionOutcomes: BenchResults.ThroughputSessionOutcome[] = [];
  const rttTiers: BenchResults.RttTierComparison[] = [];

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
        const output = ext.steps[0];
        if (output?.ok && output.value === `applied:1:bench-${s}:run-${s}:api`) completedInSession++;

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
    throughput: BenchResults.summarizeThroughputSessions(sessionOutcomes),
    rtt: {
      actionCount: 10,
      tiers: rttTiers,
    },
    leakedPids,
  };
}

function buildAttemptRows(
  poolSamples: Awaited<ReturnType<typeof runWarmPoolBenchmark>>["samples"],
  lifecycleAttempts: readonly BenchResults.LifecycleRunOutcome[],
  throughputAttempts: readonly BenchResults.ThroughputSessionOutcome[],
): BenchResults.BenchAttemptRow[] {
  return [
    ...poolSamples.map((s) => ({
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
    ...lifecycleAttempts.map((a, idx) => ({
      suite: "local_lifecycle" as const,
      attempt: a.attempt ?? idx + 1,
      ok: a.ok,
      ...(a.timedOut ? { timedOut: true } : {}),
      durationMs: a.totalMs,
      ...(a.error ? { error: a.error } : {}),
      detail: {
        ...(a.bootMode !== undefined ? { bootMode: a.bootMode } : {}),
        ...(a.createMs !== undefined ? { createMs: a.createMs } : {}),
        ...(a.attachMs !== undefined ? { attachMs: a.attachMs } : {}),
        ...(a.navigateMs !== undefined ? { navigateMs: a.navigateMs } : {}),
        ...(a.releaseMs !== undefined ? { releaseMs: a.releaseMs } : {}),
      },
    })),
    ...throughputAttempts.map((a, idx) => ({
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
}

export async function runBenchmark(
  options: { iterations?: number; baselinePath?: string; outPath?: string } = {},
): Promise<BenchResults.BenchReport> {
  const iterations = Math.max(3, options.iterations ?? 5);
  const baselinePath = options.baselinePath?.trim() || process.env.BELLJAR_BASELINE_PATH?.trim() || undefined;

  const poolBench = await runWarmPoolBenchmark(iterations);

  const cluster = await startEvalFixtureCluster();
  const browser = createBrowser({ warmPoolSize: 1, maxConcurrent: 2 });
  let measurements: Awaited<ReturnType<typeof measureRuntimeOps>>;
  const seenPids = new Set<number>();

  try {
    await browser.warmup(1);
    const session = await browser.open({
      principalId: "bench-runtime-ops",
      egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
    });

    try {
      measurements = await measureRuntimeOps(session, cluster.primaryOrigin, iterations);
    } finally {
      const ret = await session.close("completed");
      if (ret.reapedPid) seenPids.add(ret.reapedPid);
    }
  } finally {
    await browser.close();
    await cluster.close();
  }

  const { snapshotSamples, tokenSamples, clickSamples, fillSamples, typeSamples, batch5Samples } =
    measurements;
  const lifecycleBench = await runLocalLifecycleBench();
  const throughputAndRtt = await runThroughputAndRttBench();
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

  const warmReadySummary = BenchResults.summarizeLatency(poolBench.samples.map((s) => s.readyMs));
  const warmNavSummary = BenchResults.summarizeLatency(
    poolBench.samples.map((s) => s.totalAcquireToFirstNavMs),
  );
  const headToHead = loadStockBaseline(baselinePath, {
    browserVersion: poolBench.engineVersion,
    warmReadyP50Ms: warmReadySummary.p50,
    warmAcquireToNavP50Ms: warmNavSummary.p50,
    oracleDiffsAfterRuntime: oraclePost.summary.diffs,
    oracleHighDiffsAfterRuntime: oraclePost.summary.bySeverity.high,
  });

  const attempts = buildAttemptRows(
    poolBench.samples,
    lifecycleBench.report.attempts,
    throughputAndRtt.throughput.attempts,
  );
  const warmPoolHitRatePct =
    poolBench.samples.length === 0
      ? 0
      : Number(
          (
            (poolBench.samples.filter((s) => s.bootMode === "warm_pool").length / poolBench.samples.length) *
            100
          ).toFixed(2),
        );

  const report: BenchResults.BenchReport = {
    generatedAt: new Date().toISOString(),
    fixtureScope: "local-loopback-synthetic",
    hostPlatform: process.platform,
    hostOsRelease: osRelease(),
    hostArch: process.arch,
    engineVersion: poolBench.engineVersion,
    engineDigest: browser.engineInfo?.digest ?? "unknown",
    iterations,
    warmPoolHitRatePct,
    warmReadyMs: warmReadySummary,
    warmAcquireToFirstNavMs: warmNavSummary,
    snapshotMs: BenchResults.summarizeLatency(snapshotSamples),
    snapshotTokens: {
      median: percentile(tokenSamples, 50),
      min: tokenSamples.length ? Math.min(...tokenSamples) : 0,
      max: tokenSamples.length ? Math.max(...tokenSamples) : 0,
    },
    clickMs: BenchResults.summarizeLatency(clickSamples),
    fillMs: BenchResults.summarizeLatency(fillSamples),
    typeMs: BenchResults.summarizeLatency(typeSamples),
    batch5StepMs: BenchResults.summarizeLatency(batch5Samples),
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
