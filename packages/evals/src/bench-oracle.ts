// SPDX-License-Identifier: Apache-2.0
import { diffOracleCaptures, type OracleCapture } from "@belljar/oracle";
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

export function summarizeRuntimeCheck(
  golden: OracleCapture,
  candidate: OracleCapture,
  snapshotExecuted: boolean,
  batchRunExecuted: boolean,
  snapshotMs: number,
  batchMs: number,
  leakedPids: number[],
) {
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
