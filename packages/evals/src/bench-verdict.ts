// SPDX-License-Identifier: Apache-2.0
import type { BenchReport } from "./bench-results.ts";
import { evaluateTier1SuiteManifest } from "./torture.ts";

function complete(row: { attempt?: number; ok: boolean; timedOut?: boolean; error?: string }, i: number) {
  return row.attempt === i + 1 && row.ok === true && !row.timedOut && row.error === undefined;
}

function measured(ms: number) {
  return Number.isFinite(ms) && ms > 0;
}

// The required workload is independent of the runner's loop bounds and rounded rates.
export function benchmarkPassed(report: BenchReport): boolean {
  const { localLifecycleBench: lc, localThroughputBench: tp, tier1Eval, oraclePostRuntime: oracle } = report;
  const warm = report.attempts.filter((row) => row.suite === "warm_pool");
  return (
    report.iterations >= 3 &&
    warm.length === report.iterations &&
    warm.every(complete) &&
    report.attempts.length === report.iterations + 20 &&
    report.attempts.every((row) => row.ok && !row.timedOut && row.error === undefined) &&
    report.attempts.filter((row) => row.suite === "local_lifecycle").length === 15 &&
    report.attempts.filter((row) => row.suite === "local_throughput").length === 5 &&
    lc.runsAttempted === 15 &&
    lc.runsSucceeded === 15 &&
    lc.runsTimedOut === 0 &&
    lc.runsFailed === 0 &&
    lc.attempts.length === 15 &&
    lc.attempts.every((row, i) => complete(row, i) && measured(row.totalMs)) &&
    tp.sessionsAttempted === 5 &&
    tp.sessionsCompleted === 5 &&
    tp.sessionsFailed === 0 &&
    tp.actionsAttempted === 50 &&
    tp.actionsCompleted === 50 &&
    tp.attempts.length === 5 &&
    tp.attempts.every(
      (row, i) =>
        complete(row, i) &&
        measured(row.elapsedMs) &&
        row.actionsAttempted === 10 &&
        row.actionsCompleted === 10,
    ) &&
    tier1Eval.passed === 16 &&
    tier1Eval.total === 16 &&
    tier1Eval.allPassed &&
    evaluateTier1SuiteManifest(tier1Eval.scenarios, report.leakedPids).allPassed &&
    oracle.totalChecked > 0 &&
    oracle.bySeverity.high === 0 &&
    oracle.bySeverity.medium === 0 &&
    oracle.strictPassed &&
    oracle.batchRunExecuted &&
    oracle.snapshotExecuted
  );
}
