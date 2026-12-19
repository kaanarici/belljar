// SPDX-License-Identifier: Apache-2.0
import { isProcessAlive } from "@belljar/engine";
import { createBrowser } from "@belljar/sdk";
import { startEvalFixtureCluster } from "./fixtures.ts";
import type { TortureContext } from "./torture/context.ts";
import { TIER1_SCENARIOS } from "./torture/scenarios/index.ts";

export const EXPECTED_TIER1_SCENARIO_IDS: readonly number[] = Object.freeze([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]);

export interface ScenarioResult {
  id: number;
  name: string;
  passed: boolean;
  durationMs: number;
  detail: string;
  error?: string;
}

export interface TortureEvalReport {
  generatedAt: string;
  engineVersion: string;
  passed: number;
  total: number;
  expectedScenarioIds: readonly number[];
  missingScenarioIds: number[];
  allPassed: boolean;
  totalDurationMs: number;
  leakedPids: number[];
  scenarios: ScenarioResult[];
}

function validResult(s: ScenarioResult) {
  return (
    s.passed === true &&
    s.error === undefined &&
    Number.isFinite(s.durationMs) &&
    s.durationMs > 0 &&
    s.name.trim() !== "" &&
    s.detail.trim() !== ""
  );
}

export function evaluateTier1SuiteManifest(
  scenarios: readonly ScenarioResult[],
  leakedPids: readonly number[],
): {
  passed: number;
  total: number;
  expectedScenarioIds: readonly number[];
  missingScenarioIds: number[];
  duplicateScenarioIds: number[];
  unexpectedScenarioIds: number[];
  allPassed: boolean;
} {
  const expectedScenarioIds = EXPECTED_TIER1_SCENARIO_IDS;
  const expectedSet = new Set<number>(expectedScenarioIds);
  const seen = new Set<number>();
  const duplicateScenarioIds: number[] = [];
  const unexpectedScenarioIds: number[] = [];

  for (const s of scenarios) {
    if (seen.has(s.id)) duplicateScenarioIds.push(s.id);
    seen.add(s.id);
    if (!expectedSet.has(s.id)) unexpectedScenarioIds.push(s.id);
  }

  const missingScenarioIds = expectedScenarioIds.filter((id) => !seen.has(id));
  const passed = scenarios.filter(
    (s) => expectedSet.has(s.id) && !duplicateScenarioIds.includes(s.id) && validResult(s),
  ).length;
  const total = Math.max(expectedScenarioIds.length, scenarios.length);
  const allPassed =
    missingScenarioIds.length === 0 &&
    duplicateScenarioIds.length === 0 &&
    unexpectedScenarioIds.length === 0 &&
    scenarios.length === expectedScenarioIds.length &&
    passed === expectedScenarioIds.length &&
    leakedPids.length === 0;

  return {
    passed,
    total,
    expectedScenarioIds: [...expectedScenarioIds],
    missingScenarioIds,
    duplicateScenarioIds,
    unexpectedScenarioIds,
    allPassed,
  };
}

export async function runTier1TortureSuite(): Promise<TortureEvalReport> {
  const suiteStart = performance.now();
  const cluster = await startEvalFixtureCluster();
  const browser = createBrowser({ warmPoolSize: 2, maxConcurrent: 4 });
  const engineVersion = browser.engineInfo?.version ?? "unknown";
  const reapedPids = new Set<number>();
  const scenarios: ScenarioResult[] = [];

  const trackReapedPid = (pid?: number): void => {
    if (pid) reapedPids.add(pid);
  };

  const ctx: TortureContext = {
    browser,
    cluster,
    trackReapedPid,
    async withSession(options, fn) {
      const session = await browser.open(options);
      try {
        return await fn(session);
      } finally {
        const ret = await session.close();
        trackReapedPid(ret.reapedPid);
      }
    },
  };

  try {
    await browser.warmup(2);

    for (const scenario of TIER1_SCENARIOS) {
      const t0 = performance.now();
      try {
        const detail = await scenario.run(ctx);
        scenarios.push({
          id: scenario.id,
          name: scenario.name,
          passed: true,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          detail,
        });
      } catch (error) {
        scenarios.push({
          id: scenario.id,
          name: scenario.name,
          passed: false,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          detail: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } finally {
    await browser.close();
    await cluster.close();
  }

  await new Promise((resolve) => setTimeout(resolve, 100));
  const leakedPids = [...reapedPids, ...browser.liveTrackedPids].filter((pid) => isProcessAlive(pid));
  const evaluated = evaluateTier1SuiteManifest(scenarios, leakedPids);

  return {
    generatedAt: new Date().toISOString(),
    engineVersion,
    passed: evaluated.passed,
    total: evaluated.total,
    expectedScenarioIds: evaluated.expectedScenarioIds,
    missingScenarioIds: evaluated.missingScenarioIds,
    allPassed: evaluated.allPassed,
    totalDurationMs: Math.max(1, Math.round(performance.now() - suiteStart)),
    leakedPids,
    scenarios,
  };
}

export function formatTortureMarkdown(report: TortureEvalReport): string {
  const lines: string[] = [
    `# Tier-1 Torture Eval Suite (${report.generatedAt})`,
    `Engine: Chrome ${report.engineVersion} | Passed: ${report.passed}/${report.total} | Duration: ${report.totalDurationMs}ms | Leaked PIDs: ${report.leakedPids.length}`,
    ...(report.missingScenarioIds.length
      ? [`Missing scenarios: ${report.missingScenarioIds.join(", ")}`]
      : []),
    "",
    "| # | Scenario | Status | ms | Detail |",
    "|---|---|---|---:|---|",
  ];
  for (const s of report.scenarios) {
    lines.push(
      `| ${s.id} | ${s.name} | ${validResult(s) ? "PASS" : "FAIL"} | ${s.durationMs} | ${validResult(s) ? s.detail : (s.error ?? "failed")} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}
