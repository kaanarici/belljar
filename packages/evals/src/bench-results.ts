import { percentile } from "@belljar/engine/internal";
import type { PostRuntimeOracleSummary } from "./bench-oracle.ts";
import type { TortureEvalReport } from "./torture.ts";

export interface LatencySummary {
  p50: number;
  p95: number;
  min: number;
  max: number;
  samples: number[];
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
