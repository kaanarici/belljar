// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { release } from "node:os";
import type { ActionStep } from "@belljar/contracts";
import { messageOf } from "@belljar/contracts";
import { hasStrictFailures } from "@belljar/oracle";
import { type BelljarBrowser, createBrowser } from "@belljar/sdk";
import { startEvalSites } from "./fixtures.ts";
import { runOracle } from "./oracle.ts";
import { closeAndFindLeaks, runTorture } from "./torture.ts";

export interface Attempt {
  suite: string;
  attempt: number;
  ok: boolean;
  timedOut: boolean;
  durationMs: number;
  error?: string;
  /** Milliseconds spent in each phase that finished. */
  phases: Record<string, number>;
}

interface Latency {
  p50: number;
  p95: number;
  min: number;
  max: number;
}

export interface SuiteSummary {
  runsAttempted: number;
  runsSucceeded: number;
  runsTimedOut: number;
  successRatePct: number;
  /** Phases finished per second of wall time, failed runs included. */
  phasesPerSec: number;
  total: Latency;
  phases: Record<string, Latency>;
}

export interface BenchReport {
  generatedAt: string;
  fixtureScope: "local-loopback-synthetic";
  host: string;
  engineVersion: string;
  engineDigest: string;
  attempts: Attempt[];
  suites: Record<string, SuiteSummary>;
  oracle: { totalChecked: number; matches: number; strictPassed: boolean };
  torture: { passed: number; total: number; allPassed: boolean };
  leakedPids: number[];
  passed: boolean;
  /** p50 milliseconds per suite phase in the baseline report. */
  baseline?: Record<string, SuiteSummary>;
}

const round = (value: number) => Math.round(value * 100) / 100;

/** Nearest-rank percentiles. */
export function latency(samples: readonly number[]): Latency {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (p: number) => round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0);
  return { p50: rank(0.5), p95: rank(0.95), min: rank(0), max: rank(1) };
}

/** Runs one attempt after another. A failed or timed-out attempt is a result like any other. */
export async function measure(
  suite: string,
  count: number,
  run: (mark: (phase: string) => void, attempt: number) => Promise<void>,
): Promise<Attempt[]> {
  const attempts: Attempt[] = [];
  for (let attempt = 1; attempt <= count; attempt++) {
    const phases: Record<string, number> = {};
    const started = performance.now();
    let last = started;
    const mark = (phase: string) => {
      const now = performance.now();
      phases[phase] = round(now - last);
      last = now;
    };
    const error = await run(mark, attempt).then(() => undefined, messageOf);
    attempts.push({
      suite,
      attempt,
      ok: error === undefined,
      timedOut: /timed? ?out|expired/i.test(error ?? ""),
      durationMs: round(performance.now() - started),
      ...(error === undefined ? {} : { error }),
      phases,
    });
  }
  return attempts;
}

export function summarize(attempts: readonly Attempt[]): SuiteSummary {
  const runsSucceeded = attempts.filter((attempt) => attempt.ok).length;
  const names = [...new Set(attempts.flatMap((attempt) => Object.keys(attempt.phases)))];
  const samples = (name: string) => attempts.flatMap((attempt) => attempt.phases[name] ?? []);
  const elapsedSec = attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0) / 1_000;
  return {
    runsAttempted: attempts.length,
    runsSucceeded,
    runsTimedOut: attempts.filter((attempt) => attempt.timedOut).length,
    successRatePct: round((100 * runsSucceeded) / Math.max(1, attempts.length)),
    phasesPerSec: round(names.flatMap(samples).length / Math.max(0.001, elapsedSec)),
    total: latency(attempts.map((attempt) => attempt.durationMs)),
    phases: Object.fromEntries(names.map((name) => [name, latency(samples(name))])),
  };
}

const steps = (label: string): ActionStep[] => [
  { op: "fill", target: "#search", value: label },
  { op: "fill", target: "#note", value: `note-${label}` },
  { op: "select", target: "#category", value: "api" },
  { op: "click", target: "#apply-btn" },
  { op: "extract", selector: "#bench-output" },
];

async function measureBrowser(
  browser: BelljarBrowser,
  origin: string,
  iterations: number,
): Promise<Attempt[]> {
  await browser.warmup(3);
  const lifecycle = await measure("lifecycle", 15, async (mark) => {
    const session = await browser.open({ allow: [origin] });
    mark("ready");
    try {
      await session.goto(`${origin}/bench`);
      mark("first navigation");
    } finally {
      await session.close();
      mark("release");
    }
  });

  await using session = await browser.open({ allow: [origin] });
  await session.goto(`${origin}/bench`);
  const actions = await measure("actions", iterations, async (mark, attempt) => {
    const page = await session.snapshot({ diff: false });
    mark("snapshot()");
    const act = async (phase: string, step: ActionStep) => {
      const receipt = await session.act(step);
      assert(receipt.ok, receipt.error ?? receipt.effect);
      mark(phase);
    };
    const target = (name: string) => page.find({ name })?.ref ?? name;
    await act("click()", { op: "click", target: target("Reset") });
    await act("fill()", { op: "fill", target: target("Search"), value: `query-${attempt}` });
    await act("type()", { op: "type", target: target("Note"), text: `note-${attempt}` });
    await session.screenshot();
    mark("screenshot()");
    const batch = await session.run(steps(`batch-${attempt}`));
    assert.match(
      String(batch.steps.at(-1)?.value),
      new RegExp(`:batch-${attempt}:note-batch-${attempt}:api$`),
    );
    mark("5-step run()");
  });

  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const batching: Attempt[] = [];
  for (const rtt of [0, 40, 80]) {
    const suite = `${rtt} ms injected round trip`;
    batching.push(
      ...(await measure(suite, 1, async (mark) => {
        for (const step of steps("single")) {
          await delay(rtt);
          assert((await session.run([step], { settle: false })).ok);
        }
        mark("5 calls");
        await delay(rtt);
        assert((await session.run(steps("batched"), { settle: false })).ok);
        mark("1 batched call");
      })),
    );
  }
  return [...lifecycle, ...actions, ...batching];
}

export async function runBenchmark(
  options: { iterations?: number; baselinePath?: string } = {},
): Promise<BenchReport> {
  const baselinePath = options.baselinePath || process.env.BELLJAR_BASELINE_PATH;
  const sites = await startEvalSites();
  const browser = createBrowser({ endpoint: "", warmPoolSize: 3, maxConcurrent: 4 });
  const { version = "unknown", digest = "unknown" } = browser.engineInfo ?? {};
  const attempts = await measureBrowser(browser, sites.origin, Math.max(3, options.iterations ?? 5)).finally(
    () => sites.close(),
  );
  const leakedPids = await closeAndFindLeaks(browser, new Set());
  const torture = await runTorture();
  const oracle = await runOracle();
  leakedPids.push(...torture.leakedPids, ...oracle.leakedPids);
  const strictPassed = !hasStrictFailures(oracle);
  const summary = oracle.comparisons[0]?.summary;
  const suites = [...new Set(attempts.map((attempt) => attempt.suite))];
  return {
    generatedAt: new Date().toISOString(),
    fixtureScope: "local-loopback-synthetic",
    host: `${process.platform} ${release()} (${process.arch})`,
    engineVersion: version,
    engineDigest: digest,
    attempts,
    suites: Object.fromEntries(
      suites.map((suite) => [suite, summarize(attempts.filter((attempt) => attempt.suite === suite))]),
    ),
    oracle: { totalChecked: summary?.totalChecked ?? 0, matches: summary?.matches ?? 0, strictPassed },
    torture: { passed: torture.passed, total: torture.total, allPassed: torture.allPassed },
    leakedPids,
    passed:
      attempts.every((attempt) => attempt.ok) && strictPassed && torture.allPassed && leakedPids.length === 0,
    ...(baselinePath ? { baseline: JSON.parse(readFileSync(baselinePath, "utf8")).suites } : {}),
  };
}

export function formatBenchMarkdown(report: BenchReport): string {
  const lines = [
    `# Belljar Local Benchmark (${report.generatedAt})`,
    `Fixture scope: ${report.fixtureScope} | Chrome ${report.engineVersion} (${report.engineDigest}) | ${report.host} | Leaked PIDs: ${report.leakedPids.length}`,
    `Oracle after use: ${report.oracle.matches}/${report.oracle.totalChecked} signals match | Torture suite: ${report.torture.passed}/${report.torture.total} passed`,
  ];
  for (const [suite, summary] of Object.entries(report.suites)) {
    const row = (name: string, l: Latency, before?: Latency) =>
      `| ${name} | ${l.p50} | ${l.p95} | ${l.min} | ${l.max} |${report.baseline ? ` ${before?.p50 ?? "-"} |` : ""}`;
    const before = report.baseline?.[suite];
    lines.push(
      "",
      `## ${suite}: ${summary.runsSucceeded}/${summary.runsAttempted} runs (${summary.successRatePct}%), ${summary.runsTimedOut} timed out, ${summary.phasesPerSec} phases/s`,
      `| Phase (ms) | p50 | p95 | min | max |${report.baseline ? " baseline p50 |" : ""}`,
      `|---|---:|---:|---:|---:|${report.baseline ? "---:|" : ""}`,
      ...Object.entries(summary.phases).map(([name, l]) => row(name, l, before?.phases[name])),
      row("total", summary.total, before?.total),
    );
  }
  return `${lines.join("\n")}\n`;
}
