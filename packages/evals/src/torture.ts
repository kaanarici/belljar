// SPDX-License-Identifier: Apache-2.0
import { isProcessAlive } from "@belljar/contracts";

import { type BelljarBrowser, createBrowser } from "@belljar/sdk";
import { startEvalSites } from "./fixtures.ts";
import { SCENARIOS, type TortureContext } from "./scenarios.ts";

export interface TortureReport {
  generatedAt: string;
  engineVersion: string;
  passed: number;
  total: number;
  allPassed: boolean;
  totalDurationMs: number;
  leakedPids: number[];
  scenarios: Array<{
    id: number;
    name: string;
    passed: boolean;
    durationMs: number;
    detail: string;
  }>;
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Every browser process the run started that is still alive after `browser.close()`. */
export async function closeAndFindLeaks(
  browser: BelljarBrowser,
  pids: ReadonlySet<number>,
): Promise<number[]> {
  await browser.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  return [...new Set([...pids, ...browser.liveTrackedPids])].filter(isProcessAlive);
}

export async function runTorture(): Promise<TortureReport> {
  const started = performance.now();
  const sites = await startEvalSites();
  const browser = createBrowser({ warmPoolSize: 2, maxConcurrent: 4 });
  const pids = new Set<number>();
  const scenarios: TortureReport["scenarios"] = [];
  const visit: TortureContext["visit"] = async (path, use, options = {}) => {
    const session = await browser.open({ allow: [sites.origin], ...options });
    for (const pid of browser.liveTrackedPids) pids.add(pid);
    try {
      await session.goto(`${sites.origin}${path}`);
      return await use(session);
    } finally {
      await session.close();
    }
  };
  try {
    for (const [index, [name, run]] of SCENARIOS.entries()) {
      const began = performance.now();
      const result = await run({ browser, sites, visit }).then(
        (detail) => ({ passed: true, detail }),
        (error) => ({ passed: false, detail: message(error) }),
      );
      scenarios.push({ id: index + 1, name, durationMs: Math.round(performance.now() - began), ...result });
    }
  } finally {
    sites.close();
  }
  const leakedPids = await closeAndFindLeaks(browser, pids);
  const passed = scenarios.filter((scenario) => scenario.passed).length;
  return {
    generatedAt: new Date().toISOString(),
    engineVersion: browser.engineInfo?.version ?? "unknown",
    passed,
    total: scenarios.length,
    allPassed: passed === scenarios.length && leakedPids.length === 0,
    totalDurationMs: Math.round(performance.now() - started),
    leakedPids,
    scenarios,
  };
}

export function formatTortureMarkdown(report: TortureReport): string {
  return [
    `# Torture Suite (${report.generatedAt})`,
    `Engine: Chrome ${report.engineVersion} | Passed: ${report.passed}/${report.total} | Duration: ${report.totalDurationMs}ms | Leaked PIDs: ${report.leakedPids.length}`,
    "",
    "| # | Scenario | Status | ms | Detail |",
    "|---|---|---|---:|---|",
    ...report.scenarios.map(
      (s) => `| ${s.id} | ${s.name} | ${s.passed ? "PASS" : "FAIL"} | ${s.durationMs} | ${s.detail} |`,
    ),
    "",
  ].join("\n");
}
