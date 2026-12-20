import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { percentile } from "@belljar/engine/internal";
import { captureGoldenRealChrome, startOracleServer } from "@belljar/oracle";
import {
  type BenchReport,
  formatBenchMarkdown,
  type LifecycleRunOutcome,
  runPostRuntimeOracleCheck,
  summarizeLatency,
  summarizeLifecycleRuns,
  summarizeThroughputSessions,
  type ThroughputSessionOutcome,
} from "../src/bench.ts";
import { benchmarkPassed } from "../src/bench-verdict.ts";
import {
  classifyLiveWebVisit,
  formatLiveWebMarkdown,
  isRetryableRateLimit,
  isRetryableTunnelError,
  LIVE_INTERACTIVE_FLOWS,
  LIVE_WEB_MATRIX,
  type LiveFlowSpec,
  type LiveWebDiagnosticReport,
  type LiveWebVisitResult,
  resolveLiveProxyPoolFromEnv,
  runLiveWebDiagnostic,
  sanitizeLiveError,
  summarizeLiveWebSavings,
} from "../src/live-web.ts";
import { EXPECTED_TIER1_SCENARIO_IDS, evaluateTier1SuiteManifest } from "../src/torture.ts";

describe("benchmark denominator honesty", () => {
  test("computes accurate p50/p95/min/max without mutating input samples", () => {
    const input = [90, 10, 50, 20, 80, 30, 70, 40, 60, 100];
    const snapshot = [...input];

    expect(percentile(input, 50)).toBe(50);
    expect(percentile(input, 95)).toBe(100);
    expect(input).toEqual(snapshot);

    const summary = summarizeLatency(input);
    expect(summary).toEqual({
      p50: 50,
      p95: 100,
      min: 10,
      max: 100,
      samples: snapshot,
    });

    expect(summarizeLatency([])).toEqual({ p50: 0, p95: 0, min: 0, max: 0, samples: [] });
  });

  test("lifecycle summary NEVER drops failed or timed-out runs from denominator or tail percentiles", () => {
    const runs: LifecycleRunOutcome[] = [
      { ok: true, createMs: 10, attachMs: 1, navigateMs: 40, releaseMs: 9, totalMs: 60 },
      { ok: true, createMs: 12, attachMs: 1, navigateMs: 42, releaseMs: 10, totalMs: 65 },
      { ok: true, createMs: 11, attachMs: 2, navigateMs: 44, releaseMs: 11, totalMs: 68 },
      { ok: true, createMs: 13, attachMs: 1, navigateMs: 45, releaseMs: 11, totalMs: 70 },
      { ok: true, createMs: 14, attachMs: 1, navigateMs: 46, releaseMs: 12, totalMs: 73 },
      { ok: true, createMs: 15, attachMs: 2, navigateMs: 48, releaseMs: 10, totalMs: 75 },
      { ok: true, createMs: 16, attachMs: 1, navigateMs: 50, releaseMs: 13, totalMs: 80 },
      { ok: true, createMs: 18, attachMs: 2, navigateMs: 52, releaseMs: 12, totalMs: 84 },
      { ok: false, createMs: 20, attachMs: 1, releaseMs: 15, totalMs: 2_500 },
      { ok: false, timedOut: true, createMs: 22, releaseMs: 30, totalMs: 15_000 },
    ];

    const report = summarizeLifecycleRuns(runs);
    expect(report.runsAttempted).toBe(10);
    expect(report.runsSucceeded).toBe(8);
    expect(report.runsFailed).toBe(2);
    expect(report.runsTimedOut).toBe(1);
    expect(report.successRatePct).toBe(80);

    expect(report.totalMs.samples).toHaveLength(10);
    expect(report.totalMs.p50).toBe(73);
    expect(report.totalMs.p95).toBe(15_000);
    expect(report.totalMs.max).toBe(15_000);
    expect(report.createMs.samples).toHaveLength(10);
  });

  test("lifecycle summary reports 0% successRatePct and retains failure timings when all runs fail", () => {
    const runs: LifecycleRunOutcome[] = [
      { ok: false, timedOut: true, totalMs: 10_000 },
      { ok: false, timedOut: true, totalMs: 12_000 },
      { ok: false, totalMs: 500 },
    ];

    const report = summarizeLifecycleRuns(runs);
    expect(report.runsAttempted).toBe(3);
    expect(report.runsSucceeded).toBe(0);
    expect(report.runsFailed).toBe(3);
    expect(report.runsTimedOut).toBe(2);
    expect(report.successRatePct).toBe(0);
    expect(report.totalMs.samples).toEqual([10_000, 12_000, 500]);
    expect(report.totalMs.p50).toBe(10_000);
    expect(report.totalMs.p95).toBe(12_000);
  });

  test("throughput summary NEVER drops failed, partial, or timed-out sessions from rates or taskMs", () => {
    const sessions: ThroughputSessionOutcome[] = [
      { ok: true, actionsAttempted: 10, actionsCompleted: 10, elapsedMs: 100, screenshotMs: 20 },
      { ok: true, actionsAttempted: 10, actionsCompleted: 10, elapsedMs: 100, screenshotMs: 22 },
      { ok: true, actionsAttempted: 10, actionsCompleted: 10, elapsedMs: 100, screenshotMs: 25 },
      { ok: false, actionsAttempted: 10, actionsCompleted: 3, elapsedMs: 3_000 },
      { ok: false, timedOut: true, actionsAttempted: 10, actionsCompleted: 0, elapsedMs: 10_000 },
    ];

    const report = summarizeThroughputSessions(sessions);
    expect(report.sessionsAttempted).toBe(5);
    expect(report.sessionsCompleted).toBe(3);
    expect(report.sessionsFailed).toBe(2);
    expect(report.successRatePct).toBe(60);
    expect(report.actionsAttempted).toBe(50);
    expect(report.actionsCompleted).toBe(33);

    expect(report.taskMs.samples).toHaveLength(5);
    expect(report.taskMs.p50).toBe(100);
    expect(report.taskMs.p95).toBe(10_000);
    expect(report.medianActionsPerSec).toBe(100);

    const mostlyFailing = summarizeThroughputSessions([
      { ok: true, actionsAttempted: 10, actionsCompleted: 10, elapsedMs: 100 },
      { ok: false, actionsAttempted: 10, actionsCompleted: 2, elapsedMs: 2_000 },
      { ok: false, timedOut: true, actionsAttempted: 10, actionsCompleted: 0, elapsedMs: 10_000 },
    ]);
    expect(mostlyFailing.sessionsAttempted).toBe(3);
    expect(mostlyFailing.sessionsCompleted).toBe(1);
    expect(mostlyFailing.sessionsFailed).toBe(2);
    expect(mostlyFailing.successRatePct).toBe(33.33);
    expect(mostlyFailing.medianActionsPerSec).toBe(1);
    expect(mostlyFailing.taskMs.p50).toBe(2_000);
    expect(mostlyFailing.taskMs.p95).toBe(10_000);
  });

  test("handles empty input sets cleanly without NaN or Infinity", () => {
    const emptyLifecycle = summarizeLifecycleRuns([]);
    expect(emptyLifecycle.runsAttempted).toBe(0);
    expect(emptyLifecycle.successRatePct).toBe(0);
    expect(emptyLifecycle.totalMs.p50).toBe(0);

    const emptyThroughput = summarizeThroughputSessions([]);
    expect(emptyThroughput.sessionsAttempted).toBe(0);
    expect(emptyThroughput.successRatePct).toBe(0);
    expect(emptyThroughput.medianActionsPerSec).toBe(0);
  });

  test("marks local-loopback-synthetic fixtureScope, retains raw attempts[], and avoids external benchmark names in markdown", () => {
    const lifecycle = summarizeLifecycleRuns([
      { ok: true, createMs: 12, attachMs: 1, navigateMs: 25, releaseMs: 8, totalMs: 46 },
      { ok: false, timedOut: true, error: "timeout", totalMs: 5_000 },
    ]);
    expect(lifecycle.fixtureScope).toBe("local-loopback-synthetic");
    expect(lifecycle.attempts).toHaveLength(2);
    expect(lifecycle.attempts[1]?.ok).toBe(false);
    expect(lifecycle.attempts[1]?.attempt).toBe(2);

    const throughput = summarizeThroughputSessions([
      { ok: true, actionsAttempted: 10, actionsCompleted: 10, elapsedMs: 120, screenshotMs: 15 },
    ]);
    expect(throughput.fixtureScope).toBe("local-loopback-synthetic");
    expect(throughput.attempts).toHaveLength(1);

    const sampleReport: BenchReport = {
      generatedAt: "2026-12-09T00:00:00.000Z",
      fixtureScope: "local-loopback-synthetic",
      hostPlatform: "darwin",
      hostOsRelease: "24.0.0",
      hostArch: "arm64",
      engineVersion: "159.0.8154.58",
      engineDigest: "sha256-test-digest",
      iterations: 3,
      warmReadyMs: summarizeLatency([10, 12, 14]),
      warmAcquireToFirstNavMs: summarizeLatency([40, 45, 50]),
      snapshotMs: summarizeLatency([5, 6, 7]),
      snapshotTokens: { median: 200, min: 180, max: 220 },
      clickMs: summarizeLatency([8, 9, 10]),
      fillMs: summarizeLatency([6, 7, 8]),
      typeMs: summarizeLatency([10, 11, 12]),
      batch5StepMs: summarizeLatency([30, 32, 35]),
      localLifecycleBench: lifecycle,
      localThroughputBench: throughput,
      injectedRttBatching: { actionCount: 10, tiers: [] },
      oraclePostRuntime: {
        profile: "belljar-runtime",
        totalChecked: 52,
        matches: 52,
        diffs: 0,
        bySeverity: { high: 0, medium: 0, low: 0, info: 0 },
        snapshotExecuted: true,
        batchRunExecuted: true,
        snapshotMs: 5,
        batchMs: 15,
        strictPassed: true,
      },
      tier1Eval: {
        passed: 16,
        total: 16,
        allPassed: true,
        totalDurationMs: 1000,
        scenarios: [],
      },
      attempts: [{ suite: "local_lifecycle", attempt: 1, ok: true, durationMs: 46 }],
      leakedPids: [],
      headToHead: {
        available: false,
        belljarBrowser: {
          browserVersion: "159.0.8154.58",
          warmReadyP50Ms: 12,
          warmAcquireToNavP50Ms: 45,
          oracleDiffsAfterRuntime: 0,
          oracleHighDiffsAfterRuntime: 0,
          serviceWorkerNative: true,
        },
      },
    };

    expect(benchmarkPassed(sampleReport)).toBe(false);
    const md = formatBenchMarkdown(sampleReport);
    expect(md).toContain("local-loopback-synthetic");
    expect(md).toContain("Local Lifecycle Bench");
    expect(md).toContain("Local 10-Action Throughput Bench");
    expect(md).not.toContain("BrowserArena");
    expect(md).not.toContain("ComputeSDK");

    // A green summary must never conceal dropped or failed attempts.
    const green: BenchReport = {
      ...sampleReport,
      attempts: (["warm_pool", "local_lifecycle", "local_throughput"] as const).flatMap((suite, i) =>
        Array.from({ length: [3, 15, 5][i]! }, (_, index) => ({
          suite,
          attempt: index + 1,
          ok: true,
          durationMs: 10,
        })),
      ),
      localLifecycleBench: summarizeLifecycleRuns(
        Array.from({ length: 15 }, () => ({ ok: true, totalMs: 10 })),
      ),
      localThroughputBench: summarizeThroughputSessions(
        Array.from({ length: 5 }, () => ({
          ok: true,
          actionsAttempted: 10,
          actionsCompleted: 10,
          elapsedMs: 10,
        })),
      ),
      tier1Eval: {
        ...sampleReport.tier1Eval,
        scenarios: Array.from({ length: 16 }, (_, i) => ({
          id: i + 1,
          name: "test",
          passed: true,
          durationMs: 1,
          detail: "done",
        })),
      },
    };
    expect(benchmarkPassed(green)).toBe(true);
    for (const mutate of [
      (r: BenchReport) => r.localLifecycleBench.attempts.pop(),
      (r: BenchReport) => {
        r.localLifecycleBench.attempts[0]!.timedOut = true;
      },
      (r: BenchReport) => {
        r.localThroughputBench.attempts[0]!.actionsCompleted = 9;
      },
      (r: BenchReport) => {
        r.localThroughputBench.attempts[1]!.attempt = 1;
      },
      (r: BenchReport) => {
        r.localThroughputBench.attempts = [];
      },
      (r: BenchReport) => r.tier1Eval.scenarios.pop(),
      (r: BenchReport) => r.leakedPids.push(1),
    ]) {
      const altered = structuredClone(green);
      mutate(altered);
      expect(benchmarkPassed(altered)).toBe(false);
    }
  });

  test("live-web runner resolves env proxies without leaking secrets, classifies visits honestly, and computes savings", () => {
    expect(LIVE_WEB_MATRIX).toHaveLength(30);
    expect(new Set(LIVE_WEB_MATRIX.map((s) => s.category)).size).toBe(5);
    expect(LIVE_INTERACTIVE_FLOWS).toHaveLength(5);

    // Direct cohort needs zero credentials
    const direct = resolveLiveProxyPoolFromEnv("direct", {});
    expect(direct.cohort).toBe("direct");
    expect(direct.egressLabel).toBe("direct");
    expect(direct.exitCount).toBe(0);
    expect(direct.pool).toBeNull();

    // ISP cohort resolves ACCESS_POOL_ISP_EXITS without leaking URL into label
    const secretIspUrl = "http://isp_user:isp_secret_99@isp.proxy.invalid:8000";
    const secretIspUrl2 = "http://isp_user2:isp_secret_77@isp2.proxy.invalid:8001";
    const secretIspUrl3 = "https://isp_user3:isp_secret_66@isp3.proxy.invalid:8443";
    const isp = resolveLiveProxyPoolFromEnv("isp", {
      ACCESS_POOL_ISP_EXITS: `${secretIspUrl},http://other:80`,
    });
    expect(isp.cohort).toBe("isp");
    expect(isp.egressLabel).toBe("isp-pool (2 exits)");
    expect(isp.egressLabel).not.toContain("isp_user");
    expect(isp.egressLabel).not.toContain("isp_secret_99");
    expect(isp.pool?.getExitByIndex(0)?.config.url).toBe(secretIspUrl);
    expect(isp.pool?.getExitByIndex(0)?.config.allowUpstreamHostnameResolution).toBe(true);

    // Multi-exit pool parses ALL exits from JSON array of strings or { url } objects and redacts labels
    const ispPoolJson = resolveLiveProxyPoolFromEnv("isp", {
      ACCESS_POOL_ISP_EXITS: JSON.stringify([secretIspUrl, { url: secretIspUrl2 }, secretIspUrl3]),
    });
    expect(ispPoolJson.exitCount).toBe(3);
    expect(ispPoolJson.exitLabels).toEqual(["isp-exit-0", "isp-exit-1", "isp-exit-2"]);
    expect(ispPoolJson.egressLabel).toBe("isp-pool (3 exits)");
    expect(JSON.stringify(ispPoolJson.exitLabels)).not.toContain("isp_secret");
    expect(JSON.stringify(ispPoolJson.pool?.getHealthSummary())).not.toContain("isp.proxy.invalid");

    // Multi-exit pool parses newline/comma-separated exits too
    const ispPoolCsv = resolveLiveProxyPoolFromEnv("isp", {
      ACCESS_POOL_ISP_EXITS: `${secretIspUrl}\n${secretIspUrl2},${secretIspUrl3}`,
    });
    expect(ispPoolCsv.exitCount).toBe(3);
    expect(ispPoolCsv.exitLabels).toEqual(["isp-exit-0", "isp-exit-1", "isp-exit-2"]);

    // Retryable helpers & IP/credential sanitization
    expect(isRetryableRateLimit(429)).toBe(true);
    expect(
      isRetryableRateLimit(200, { needed: true, kind: "rate_limited", url: "https://example.org" }),
    ).toBe(true);
    expect(isRetryableRateLimit(403)).toBe(false);
    expect(isRetryableTunnelError("ERR_TUNNEL_CONNECTION_FAILED")).toBe(true);
    expect(isRetryableTunnelError("upstream_proxy_timeout")).toBe(true);
    expect(
      isRetryableTunnelError("control_broken_after_dispatch: CDP Page.navigate timed out after 15000ms"),
    ).toBe(true);
    expect(isRetryableTunnelError("origin_not_allowed")).toBe(false);
    expect(sanitizeLiveError(new Error("connect 198.51.100.42:8000 http://u:p@host:80"))).not.toContain(
      "198.51.100.42",
    );

    // Residential cohort resolves ACCESS_POOL_RESIDENTIAL_URL
    const secretResUrl = "http://res_user:res_secret_88@res.proxy.invalid:9000";
    const res = resolveLiveProxyPoolFromEnv("residential", { ACCESS_POOL_RESIDENTIAL_URL: secretResUrl });
    expect(res.cohort).toBe("residential");
    expect(res.egressLabel).toBe("residential-exit-0");
    expect(res.pool?.getExitByIndex(0)?.config.tier).toBe("residential");
    expect(res.pool?.getExitByIndex(0)?.config.allowUpstreamHostnameResolution).toBe(true);

    // Missing proxy env throws sanitized error
    expect(() => resolveLiveProxyPoolFromEnv("residential", {})).toThrow(/Missing residential proxy/);

    // Honest classification (never bypassing challenges)
    expect(
      classifyLiveWebVisit({
        httpStatus: 200,
        title: "Just a moment...",
        bodyTextSample: "Checking your browser before accessing",
        visibleTextLength: 400,
        snapshotNodeCount: 20,
      }),
    ).toBe("challenge_gated");
    expect(
      classifyLiveWebVisit({
        httpStatus: 429,
        title: "Too Many Requests",
        bodyTextSample: "Please slow down",
        visibleTextLength: 100,
        snapshotNodeCount: 5,
      }),
    ).toBe("http_429_rate_limit");
    expect(
      classifyLiveWebVisit({
        httpStatus: 403,
        title: "Forbidden",
        bodyTextSample: "Forbidden",
        visibleTextLength: 200,
        snapshotNodeCount: 10,
      }),
    ).toBe("http_403_block");
    expect(
      classifyLiveWebVisit({
        httpStatus: 200,
        title: "",
        bodyTextSample: "Loading",
        visibleTextLength: 7,
        snapshotNodeCount: 2,
      }),
    ).toBe("empty_hydration");
    expect(
      classifyLiveWebVisit({
        httpStatus: 200,
        title: "Docs",
        bodyTextSample: "Full documentation page content ".repeat(10),
        visibleTextLength: 320,
        snapshotNodeCount: 45,
      }),
    ).toBe("usable_content");
    expect(
      classifyLiveWebVisit({
        navigationError: "timeout",
        visibleTextLength: 0,
        snapshotNodeCount: 0,
      }),
    ).toBe("error");

    // Savings math on paired unstripped vs stripped visits (2 MB -> 0.5 MB = 75% saved)
    const visits: LiveWebVisitResult[] = [
      {
        siteId: "s1",
        category: "docs",
        url: "https://example.org",
        assetStrip: false,
        classification: "usable_content",
        httpStatus: 200,
        timeToUsableMs: 400,
        billedBytes: 2_000_000,
        ingressBytes: 1_950_000,
        egressBytes: 50_000,
        strippedRequests: 0,
        snapshotTokens: 300,
        snapshotNodes: 40,
      },
      {
        siteId: "s1",
        category: "docs",
        url: "https://example.org",
        assetStrip: true,
        classification: "usable_content",
        httpStatus: 200,
        timeToUsableMs: 250,
        billedBytes: 500_000,
        ingressBytes: 470_000,
        egressBytes: 30_000,
        strippedRequests: 12,
        snapshotTokens: 300,
        snapshotNodes: 40,
      },
    ];
    const savings = summarizeLiveWebSavings(visits);
    expect(savings.pairedSites).toBe(1);
    expect(savings.observedUsableRate).toEqual({ unstripped: 1, stripped: 1 });
    expect(savings.byteSavingsPct).toBe(75);
    expect(savings.savedBytesPerTaskMean).toBe(1_500_000);
    expect(savings.medianBilledBytesUnstripped).toBe(2_000_000);
    expect(savings.medianBilledBytesStripped).toBe(500_000);

    // Observed usableRate = 0 reports 0% honestly in both summary and markdown (never synthetic USD!)
    const allFailed: LiveWebVisitResult[] = [
      { ...visits[0]!, classification: "error", error: "upstream_proxy_failed" },
      { ...visits[1]!, classification: "http_403_block", httpStatus: 403 },
    ];
    const zeroUsableSavings = summarizeLiveWebSavings(allFailed);
    expect(zeroUsableSavings.observedUsableRate).toEqual({ unstripped: 0, stripped: 0 });
    expect(zeroUsableSavings.usableUnstripped).toBe(0);
    expect(zeroUsableSavings.usableStripped).toBe(0);

    const zeroReport: LiveWebDiagnosticReport = {
      generatedAt: "2026-12-09T00:00:00.000Z",
      fixtureScope: "public-live-web",
      cohort: "isp",
      egressLabel: "isp-exit-0",
      hostPlatform: "darwin",
      hostOsRelease: "24.0.0",
      hostArch: "arm64",
      engineVersion: "159.0.0.0",
      engineDigest: "sha256:0",
      tlsReality: { ok: false },
      sitesTested: 1,
      classificationCounts: {
        unstripped: {
          usable_content: 0,
          challenge_gated: 0,
          http_429_rate_limit: 0,
          http_403_block: 0,
          http_error: 0,
          empty_hydration: 0,
          error: 1,
        },
        stripped: {
          usable_content: 0,
          challenge_gated: 0,
          http_429_rate_limit: 0,
          http_403_block: 1,
          http_error: 0,
          empty_hydration: 0,
          error: 0,
        },
      },
      assetStripSavings: zeroUsableSavings,
      attempts: allFailed,
      leakedPids: [],
    };
    const zeroMd = formatLiveWebMarkdown(zeroReport);
    expect(zeroMd).toContain("Task completion: not measured");
    expect(zeroMd).toContain("Page access only");
    expect(zeroMd).toContain("0.0% (unstripped) | 0.0% (stripped)");
    expect(zeroMd).toContain("Median billed bytes/task:");
    expect(zeroMd).not.toContain("Modeled tier savings");

    // Partial usableRate (50%) reflects actual observed usable rate honestly
    const halfUsable: LiveWebVisitResult[] = [
      visits[0]!,
      visits[1]!,
      { ...visits[0]!, siteId: "s2", classification: "http_403_block", httpStatus: 403 },
      { ...visits[1]!, siteId: "s2", classification: "http_403_block", httpStatus: 403 },
    ];
    const halfSavings = summarizeLiveWebSavings(halfUsable);
    expect(halfSavings.observedUsableRate).toEqual({ unstripped: 0.5, stripped: 0.5 });
    expect(halfSavings.pairedSites).toBe(2);
    expect(halfSavings.byteSavingsPct).toBe(75);
    const misleading = summarizeLiveWebSavings([
      ...visits,
      { ...visits[0]!, siteId: "blocked" },
      { ...visits[1]!, siteId: "blocked", httpStatus: 403, classification: "http_403_block", billedBytes: 1 },
    ]);
    expect(misleading.byteSavingsPct).toBe(75);
    expect(misleading.usablePairs).toBe(1);
    expect(misleading.observedUsableRate.stripped).toBe(0.5);
    expect(zeroUsableSavings.byteSavingsPct).toBeNull();
    expect(zeroMd).toContain("unmeasured");
    expect(() => summarizeLiveWebSavings([...visits, visits[1]!])).toThrow("Duplicate");
  });

  test("strict live-web classifier rejects 404/503 and loading shells, allows CAPTCHA help docs, preserves stripped-only successes, and reports negative savings honestly", () => {
    // 404 and 503 MUST classify as http_error, NEVER usable_content
    expect(
      classifyLiveWebVisit({
        httpStatus: 404,
        title: "Not Found",
        bodyTextSample: "The requested page could not be found. ".repeat(10),
        visibleTextLength: 400,
        snapshotNodeCount: 25,
      }),
    ).toBe("http_error");
    expect(
      classifyLiveWebVisit({
        httpStatus: 503,
        title: "Service Unavailable",
        bodyTextSample: "Service temporarily unavailable, please retry later. ".repeat(8),
        visibleTextLength: 400,
        snapshotNodeCount: 20,
      }),
    ).toBe("http_error");
    expect(
      classifyLiveWebVisit({
        httpStatus: undefined,
        title: "Unknown",
        bodyTextSample: "Some text ".repeat(20),
        visibleTextLength: 200,
        snapshotNodeCount: 15,
      }),
    ).toBe("error");
    expect(
      classifyLiveWebVisit({
        httpStatus: 200,
        probeError: "eval_failed",
        visibleTextLength: 0,
        snapshotNodeCount: 0,
      }),
    ).toBe("error");

    // 19-char loading shell with 9 snapshot nodes MUST classify as empty_hydration
    expect(
      classifyLiveWebVisit({
        httpStatus: 200,
        title: "App",
        bodyTextSample: "Loading dashboard...",
        visibleTextLength: 19,
        snapshotNodeCount: 9,
      }),
    ).toBe("empty_hydration");

    // Ordinary long help article mentioning CAPTCHA MUST classify as usable_content
    expect(
      classifyLiveWebVisit({
        httpStatus: 200,
        title: "Help Center: Login Troubleshooting",
        bodyTextSample:
          "If your browser blocks cookies you may see a CAPTCHA prompt when signing in from a new network. ".repeat(
            25,
          ),
        visibleTextLength: 2400,
        snapshotNodeCount: 45,
      }),
    ).toBe("usable_content");

    // Negative byte savings (doubling 100 -> 200) MUST report -100%, NEVER clamped to 0%
    const regressionVisits: LiveWebVisitResult[] = [
      {
        siteId: "reg",
        category: "docs",
        url: "https://example.org/reg",
        assetStrip: false,
        classification: "usable_content",
        httpStatus: 200,
        timeToUsableMs: 100,
        billedBytes: 100,
        ingressBytes: 90,
        egressBytes: 10,
        strippedRequests: 0,
        snapshotTokens: 100,
        snapshotNodes: 20,
        exitLabel: "isp-exit-0",
      },
      {
        siteId: "reg",
        category: "docs",
        url: "https://example.org/reg",
        assetStrip: true,
        classification: "usable_content",
        httpStatus: 200,
        timeToUsableMs: 120,
        billedBytes: 200,
        ingressBytes: 180,
        egressBytes: 20,
        strippedRequests: 1,
        snapshotTokens: 100,
        snapshotNodes: 20,
        exitLabel: "isp-exit-0",
      },
    ];
    const regSavings = summarizeLiveWebSavings(regressionVisits);
    expect(regSavings.savedBytesPerTaskMean).toBe(-100);
    expect(regSavings.byteSavingsPct).toBe(-100);

    // Stripped-only success AND unpaired-on-unstripped failure MUST count in usableStripped (kills Mutant #9!)
    const strippedOnly: LiveWebVisitResult[] = [
      {
        siteId: "strip-only",
        category: "docs",
        url: "https://example.org/s",
        assetStrip: true,
        classification: "usable_content",
        httpStatus: 200,
        timeToUsableMs: 150,
        billedBytes: 400_000,
        ingressBytes: 380_000,
        egressBytes: 20_000,
        strippedRequests: 5,
        snapshotTokens: 200,
        snapshotNodes: 30,
      },
    ];
    const stripOnlySav = summarizeLiveWebSavings(strippedOnly);
    expect(stripOnlySav.usableStripped).toBe(1);
    expect(stripOnlySav.observedUsableRate.stripped).toBe(1);
    expect(stripOnlySav.pairedSites).toBe(0);
    expect(stripOnlySav.unpairedSites).toBe(1);

    const unstrippedFailedStrippedPassed: LiveWebVisitResult[] = [
      {
        ...regressionVisits[0]!,
        siteId: "asym",
        classification: "http_403_block",
        httpStatus: 403,
        billedBytes: 1_000_000,
      },
      {
        ...regressionVisits[1]!,
        siteId: "asym",
        classification: "usable_content",
        httpStatus: 200,
        billedBytes: 400_000,
      },
    ];
    const asymSav = summarizeLiveWebSavings(unstrippedFailedStrippedPassed);
    expect(asymSav.usableUnstripped).toBe(0);
    expect(asymSav.usableStripped).toBe(1);
    expect(asymSav.observedUsableRate.stripped).toBe(1);

    // Mismatched proxy routes and 0-byte failures MUST NOT be paired into byte savings
    const mismatchedRoutes: LiveWebVisitResult[] = [
      { ...regressionVisits[0]!, siteId: "diff-exit", billedBytes: 1_000_000, exitLabel: "isp-exit-0" },
      { ...regressionVisits[1]!, siteId: "diff-exit", billedBytes: 200_000, exitLabel: "isp-exit-1" },
      { ...regressionVisits[0]!, siteId: "zero-fail", billedBytes: 1_000_000, exitLabel: "isp-exit-0" },
      {
        ...regressionVisits[1]!,
        siteId: "zero-fail",
        classification: "error",
        billedBytes: 0,
        exitLabel: "isp-exit-0",
      },
    ];
    const mismatchSav = summarizeLiveWebSavings(mismatchedRoutes);
    expect(mismatchSav.pairedSites).toBe(0);
    expect(mismatchSav.unpairedSites).toBe(2);

    // Explicit Tier-1 manifest catches missing or duplicated scenarios instead of shrinking denominator
    const full16 = EXPECTED_TIER1_SCENARIO_IDS.map((id) => ({
      id,
      name: `Scenario ${id}`,
      passed: true,
      durationMs: 10,
      detail: "ok",
    }));
    expect(evaluateTier1SuiteManifest(full16, []).allPassed).toBe(true);
    const missingOne = evaluateTier1SuiteManifest(full16.slice(0, 15), []);
    expect(missingOne.allPassed).toBe(false);
    expect(missingOne.total).toBe(16);
    expect(missingOne.missingScenarioIds).toEqual([16]);
    expect(evaluateTier1SuiteManifest([...full16, full16[0]!], []).passed).toBeLessThan(16);
    for (const invalid of [{ error: "failed" }, { durationMs: NaN }, { detail: " " }]) {
      expect(
        evaluateTier1SuiteManifest([{ ...full16[0]!, ...invalid }, ...full16.slice(1)], []).allPassed,
      ).toBe(false);
    }
  });

  test("local HTTP integration test drives runLiveWebDiagnostic end-to-end with setup failure handling", async () => {
    const largeImagePayload = Buffer.alloc(48 * 1024, 0x41);
    const srv = http.createServer((req, res) => {
      if (req.url === "/article") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Rich Article</title></head><body>
          <main>
            <h1>Rich Article Headline</h1>
            <p>${"Detailed deterministic technical documentation paragraph for live-web verification. ".repeat(8)}</p>
            <img src="/hero.png" width="200" height="200" alt="Hero" />
            <a id="next-article" href="/article-next">Read Next Article</a>
          </main>
        </body></html>`);
        return;
      }
      if (req.url === "/hero.png") {
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        res.end(largeImagePayload);
        return;
      }
      if (req.url === "/article-next") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Next Article</title></head><body>
          <h1 id="next-heading">Next Article Reached</h1>
          <p>${"Destination article content confirming interactive navigation succeeded cleanly. ".repeat(6)}</p>
        </body></html>`);
        return;
      }
      if (req.url === "/delayed-spa") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Delayed SPA</title></head><body>
          <div id="app"></div>
          <script>
            setTimeout(() => {
              document.getElementById("app").innerHTML =
                "<h1>Hydrated Content</h1><p>" +
                "Hydrated single page application catalog content loaded asynchronously. ".repeat(5) +
                "</p>";
            }, 350);
          </script>
        </body></html>`);
        return;
      }
      if (req.url === "/loading-shell") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Shell</title></head><body>
          <nav><a href="#1">1</a><a href="#2">2</a><a href="#3">3</a><a href="#4">4</a><a href="#5">5</a></nav>
          <main><button type="button">A</button><button type="button">B</button><div id="shell">Loading dashboard...</div></main>
        </body></html>`);
        return;
      }
      if (req.url === "/missing") {
        res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>404 Not Found</title></head><body>
          <h1>404 Page Not Found</h1>
          <p>${"The page you requested does not exist on this server. ".repeat(6)}</p>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const port = (srv.address() as net.AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    const localFlow: LiveFlowSpec = {
      flowId: "local-nav-flow",
      name: "Local Article -> Next Article",
      startUrl: `${origin}/article`,
      async run(session, _timeoutMs, steps) {
        const snap = await session.snapshot({ maxNodes: 100 });
        const link = Object.values(snap.nodes).find((n) => n.role === "link" && n.href === "/article-next");
        if (!link) throw new Error("Missing next article link");
        const click = await session.act({ op: "click", target: link.ref, snapshotId: snap.snapshotId });
        steps.push({ step: "click_next", ok: click.ok, durationMs: click.durationMs, url: click.url });
        if (!click.ok || !click.url.includes("/article-next")) {
          throw new Error("Did not navigate to /article-next");
        }
      },
    };

    try {
      const report = await runLiveWebDiagnostic({
        cohort: "direct",
        sites: [
          { id: "article", category: "docs", url: `${origin}/article` },
          { id: "delayed-spa", category: "docs", url: `${origin}/delayed-spa` },
          { id: "loading-shell", category: "docs", url: `${origin}/loading-shell` },
          { id: "missing-404", category: "docs", url: `${origin}/missing` },
        ],
        flows: [localFlow],
        compareAssetStrip: true,
        includeFlows: true,
        timeoutMs: 6_000,
        allowLoopbackOrigins: [origin],
        skipTlsProbe: true,
      });

      expect(report.leakedPids).toEqual([]);

      // Mutant #1: both full-asset and stripped rows MUST be recorded (4 sites x 2 modes = 8 rows)
      const fullRows = report.attempts.filter((a) => !a.assetStrip);
      const stripRows = report.attempts.filter((a) => a.assetStrip);
      expect(fullRows).toHaveLength(4);
      expect(stripRows).toHaveLength(4);

      // Mutant #2 & #10: real metered bytes > 0, stripped < unstripped on /article (48KB image stripped!), median > 0
      const articleFull = fullRows.find((a) => a.siteId === "article")!;
      const articleStrip = stripRows.find((a) => a.siteId === "article")!;
      expect(articleFull.classification).toBe("usable_content");
      expect(articleStrip.classification).toBe("usable_content");
      expect(articleFull.billedBytes).toBeGreaterThan(20_000);
      expect(articleStrip.billedBytes).toBeGreaterThan(0);
      expect(articleStrip.billedBytes).toBeLessThan(articleFull.billedBytes);
      expect(articleStrip.strippedRequests).toBeGreaterThanOrEqual(1);
      expect(report.assetStripSavings.medianBilledBytesUnstripped).toBeGreaterThan(0);
      expect(report.assetStripSavings.byteSavingsPct).toBeGreaterThan(0);
      expect(report.assetStripSavings.savedBytesPerTaskMean).toBeGreaterThan(0);

      // Mutants #3 & #4: delayed-spa MUST wait for hydration -> usable_content AND realistic elapsed timing >= 250ms!
      const spaFull = fullRows.find((a) => a.siteId === "delayed-spa")!;
      expect(spaFull.classification).toBe("usable_content");
      expect(spaFull.visibleTextLength ?? 0).toBeGreaterThanOrEqual(200);
      expect(spaFull.timeToUsableMs).toBeGreaterThanOrEqual(250);
      expect(spaFull.totalElapsedMs ?? 0).toBeGreaterThanOrEqual(250);
      expect(spaFull.allAttempts).toHaveLength(1);

      // Strict classifier on live runner: 19-char loading shell -> empty_hydration; HTTP 404 -> http_error
      expect(fullRows.find((a) => a.siteId === "loading-shell")?.classification).toBe("empty_hydration");
      expect(fullRows.find((a) => a.siteId === "missing-404")?.classification).toBe("http_error");

      // Mutant #7: flow passed counter MUST reconcile with passing flow rows
      expect(report.flows?.total).toBe(1);
      expect(report.flows?.passed).toBe(1);
      expect(report.flows?.flows[0]?.classification).toBe("passed");
      expect(report.flows?.flows[0]?.allAttempts).toHaveLength(1);

      // Mutant #1 (full-only mode): compareAssetStrip: false MUST retain full-asset row
      const fullOnlyReport = await runLiveWebDiagnostic({
        cohort: "direct",
        sites: [{ id: "article", category: "docs", url: `${origin}/article` }],
        compareAssetStrip: false,
        includeFlows: false,
        timeoutMs: 6_000,
        allowLoopbackOrigins: [origin],
        skipTlsProbe: true,
      });
      expect(fullOnlyReport.attempts).toHaveLength(1);
      expect(fullOnlyReport.attempts[0]?.assetStrip).toBe(false);
      expect(fullOnlyReport.leakedPids).toEqual([]);

      // Setup failure resilience: browser.open() rejection records an error row instead of crashing the matrix
      const setupFailReport = await runLiveWebDiagnostic({
        cohort: "direct",
        sites: [{ id: "article", category: "docs", url: `${origin}/article` }],
        compareAssetStrip: false,
        includeFlows: false,
        skipTlsProbe: true,
        browserFactory: () =>
          ({
            engineInfo: { version: "test", digest: "sha256:0" },
            liveTrackedPids: [],
            open: async () => {
              throw new Error("simulated_open_failure 198.51.100.10:8000");
            },
            close: async () => {},
          }) as unknown as ReturnType<typeof import("@belljar/sdk").createBrowser>,
      });
      expect(setupFailReport.attempts).toHaveLength(1);
      expect(setupFailReport.attempts[0]?.classification).toBe("error");
      expect(setupFailReport.attempts[0]?.error).toContain("simulated_open_failure");
      expect(setupFailReport.attempts[0]?.error).not.toContain("198.51.100.10");

      // Retry accounting: cumulative totalBilledBytes/totalElapsedMs across attempts & never copying Exit 0 TLS onto Exit 1
      let openCount = 0;
      const retryReport = await runLiveWebDiagnostic({
        cohort: "isp",
        env: {
          ACCESS_POOL_ISP_EXITS: "http://u1:p1@isp0.invalid:8000,http://u2:p2@isp1.invalid:8001",
        },
        sites: [{ id: "retry-site", category: "docs", url: "https://example.invalid/doc" }],
        compareAssetStrip: false,
        includeFlows: false,
        skipTlsProbe: false,
        browserFactory: () =>
          ({
            engineInfo: { version: "test", digest: "sha256:0" },
            liveTrackedPids: [],
            open: async (opts: { principalId?: string }) => {
              if (opts.principalId === "live-tls-probe") {
                return {
                  goto: async () => ({
                    finalUrl: "https://tls.peet.ws/api/all",
                    status: 200,
                    receipt: { outcome: "ok" },
                  }),
                  act: async () => ({
                    value: JSON.stringify({
                      http_version: "h2",
                      tls: { ja4: "t13d_exit0_probe", tls_version_negotiated: "772" },
                    }),
                  }),
                  close: async () => ({}),
                };
              }
              openCount += 1;
              if (openCount === 1) {
                return {
                  goto: async () => {
                    await new Promise((r) => setTimeout(r, 25));
                    return {
                      finalUrl: "https://example.invalid/doc",
                      status: undefined,
                      receipt: { outcome: "navigation_failed", detail: "upstream_proxy_timeout" },
                    };
                  },
                  egressMeteringStats: () => ({
                    totalBilledBytes: 15_000,
                    ingressBytes: 14_000,
                    egressBytes: 1_000,
                    strippedRequests: 0,
                  }),
                  close: async () => ({}),
                };
              }
              return {
                goto: async () => {
                  await new Promise((r) => setTimeout(r, 25));
                  return {
                    finalUrl: "https://example.invalid/doc",
                    status: 200,
                    receipt: { outcome: "ok" },
                  };
                },
                act: async () => ({
                  value: {
                    title: "Recovered Doc",
                    sample: "Recovered documentation content after tunnel failover. ".repeat(5),
                    len: 275,
                    url: "https://example.invalid/doc",
                  },
                }),
                detectHandoff: async () => ({ needed: false, url: "https://example.invalid/doc" }),
                snapshot: async () => ({ estimatedTokens: 120, nodeCount: 25 }),
                egressMeteringStats: () => ({
                  totalBilledBytes: 40_000,
                  ingressBytes: 38_000,
                  egressBytes: 2_000,
                  strippedRequests: 0,
                }),
                close: async () => ({}),
              };
            },
            close: async () => {},
          }) as unknown as ReturnType<typeof import("@belljar/sdk").createBrowser>,
      });

      expect(retryReport.tlsReality.ok).toBe(true);
      expect(retryReport.tlsReality.exitLabel).toBe("isp-exit-0");
      expect(retryReport.attempts).toHaveLength(1);
      const retried = retryReport.attempts[0]!;
      expect(retried.classification).toBe("usable_content");
      expect(retried.failoverRecovered).toBe(true);
      expect(retried.allAttempts).toHaveLength(2);
      expect(retryReport.assetStripSavings.firstAttempt.unstripped).toEqual({
        usable: 0,
        visits: 1,
        missing: 0,
        attempts: 2,
      });
      expect(retryReport.assetStripSavings.observedUsableRate.unstripped).toBe(1);
      expect(retried.allAttempts?.[0]?.billedBytes).toBe(15_000);
      expect(retried.allAttempts?.[0]?.error).toContain("upstream_proxy_timeout");
      expect(retried.allAttempts?.[1]?.billedBytes).toBe(40_000);
      expect(retried.totalBilledBytes).toBe(55_000);
      expect(retried.billedBytes).toBe(55_000);
      expect(retried.totalElapsedMs).toBe(
        (retried.allAttempts?.[0]?.elapsedMs ?? 0) + (retried.allAttempts?.[1]?.elapsedMs ?? 0),
      );
      expect(retried.exitLabel).toBe("isp-exit-1");
      expect(retried.tlsProbeMatchedExit).toBe(false);
      expect(retried.ja4).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 30_000);

  test("golden capture reports positive durationMs and post-runtime oracle verifies fresh run:2 capture + batchRunExecuted", async () => {
    const server = await startOracleServer();
    try {
      const golden = await captureGoldenRealChrome(server, { mode: "headless-new" });
      expect(golden.durationMs).toBeGreaterThan(0);

      const post = await runPostRuntimeOracleCheck(golden);
      expect(post.summary.snapshotExecuted).toBe(true);
      expect(post.summary.batchRunExecuted).toBe(true);
      expect(post.summary.strictPassed).toBe(true);
      expect(post.summary.totalChecked).toBeGreaterThan(0);
      expect(
        post.comparison.diffs.map(
          (d) =>
            `${d.severity}:${d.signal} ref=${JSON.stringify(d.reference)} got=${JSON.stringify(d.candidate)}`,
        ),
      ).toEqual([]);
      expect(post.summary.diffs).toBe(0);
      expect(post.leakedPids).toEqual([]);
    } finally {
      await server.close();
    }
  }, 30_000);

  test("residential cohort wires ISP fallback proxies without leaking secrets, and Akamai/Kasada handoffs classify as challenge_gated", () => {
    const resolved = resolveLiveProxyPoolFromEnv("residential", {
      ACCESS_POOL_RESIDENTIAL_URL: "http://res_u:res_secret@198.51.100.10:10000",
      ACCESS_POOL_ISP_EXITS:
        "http://isp_u:isp_secret@203.0.113.20:8080,http://isp_u2:isp_secret2@203.0.113.21:8080",
    });
    expect(resolved.cohort).toBe("residential");
    expect(resolved.exitCount).toBe(1);
    expect(resolved.fallbackExitLabels).toEqual(["isp-fallback-0", "isp-fallback-1"]);
    const first = resolved.pool?.getExitByIndex(0);
    expect(first?.config.fallbackProxies?.length).toBe(2);
    expect(first?.config.fallbackProxies?.map((p) => p.label)).toEqual(["isp-fallback-0", "isp-fallback-1"]);

    // Redacted labels and pool summary must NEVER expose secrets or IPs
    const summaryJson = JSON.stringify({
      egressLabel: resolved.egressLabel,
      exitLabels: resolved.exitLabels,
      fallbackExitLabels: resolved.fallbackExitLabels,
      health: resolved.pool?.getHealthSummary(),
    });
    expect(summaryJson).not.toContain("res_secret");
    expect(summaryJson).not.toContain("isp_secret");
    expect(summaryJson).not.toContain("198.51.100.10");
    expect(summaryJson).not.toContain("203.0.113.20");

    // Silent HTTP 200 Akamai sensor shell and Kasada 429 both classify as challenge_gated (never usable_content or plain rate limit!)
    expect(
      classifyLiveWebVisit({
        httpStatus: 200,
        visibleTextLength: 0,
        snapshotNodeCount: 0,
        handoff: {
          needed: true,
          kind: "challenge",
          reason: "interactive_challenge",
          outcome: "interactive_challenge",
          signal: "akamai_sensor_shell",
          url: "https://example.invalid/",
        },
      }),
    ).toBe("challenge_gated");

    expect(
      classifyLiveWebVisit({
        httpStatus: 429,
        visibleTextLength: 0,
        snapshotNodeCount: 0,
        handoff: {
          needed: true,
          kind: "challenge",
          reason: "interactive_challenge",
          outcome: "interactive_challenge",
          signal: "kasada_challenge",
          url: "https://example.invalid/",
        },
      }),
    ).toBe("challenge_gated");
  });

  test("residential cohort resolves multi-vendor ACCESS_POOL_RESIDENTIAL_URLS, preserves ACCESS_POOL_RESIDENTIAL_URL fallback, and rotates away from domain-blocked vendor", async () => {
    const multiVendor = resolveLiveProxyPoolFromEnv("residential", {
      ACCESS_POOL_RESIDENTIAL_URLS: [
        "vendor=decodo http://dec_u:dec_secret@gate.decodo.invalid:10001",
        "vendor=brightdata http://bd_u:bd_secret@brd.superproxy.invalid:22225",
      ].join(","),
      ACCESS_POOL_RESIDENTIAL_URL: "http://legacy_u:legacy_secret@legacy.invalid:9000",
    });
    expect(multiVendor.cohort).toBe("residential");
    expect(multiVendor.exitCount).toBe(2);
    expect(multiVendor.exitLabels).toEqual(["residential-exit-decodo-0", "residential-exit-brightdata-1"]);
    expect(multiVendor.pool?.vendors).toEqual(["decodo", "brightdata"]);
    const redactedDump = JSON.stringify({
      egressLabel: multiVendor.egressLabel,
      exitLabels: multiVendor.exitLabels,
      health: multiVendor.pool?.getHealthSummary(),
    });
    expect(redactedDump).not.toContain("dec_secret");
    expect(redactedDump).not.toContain("bd_secret");
    expect(redactedDump).not.toContain("gate.decodo.invalid");
    expect(redactedDump).not.toContain("brd.superproxy.invalid");

    // End-to-end rotation when Vendor A hits a silent challenge shell on kayak.com -> rotates to Vendor B!
    let attemptNum = 0;
    const report = await runLiveWebDiagnostic({
      cohort: "residential",
      env: {
        ACCESS_POOL_RESIDENTIAL_URLS: [
          "vendor=decodo http://dec_u:dec_secret@gate.decodo.invalid:10001",
          "vendor=brightdata http://bd_u:bd_secret@brd.superproxy.invalid:22225",
        ].join("\n"),
      },
      sites: [{ id: "kayak-home", category: "ecommerce", url: "https://www.kayak.com/" }],
      compareAssetStrip: false,
      includeFlows: false,
      skipTlsProbe: true,
      browserFactory: () =>
        ({
          engineInfo: { version: "test", digest: "sha256:0" },
          liveTrackedPids: [],
          open: async () => {
            attemptNum += 1;
            if (attemptNum === 1) {
              return {
                goto: async () => ({
                  finalUrl: "https://www.kayak.com/",
                  status: 200,
                  receipt: { outcome: "ok" },
                }),
                act: async () => ({
                  value: { title: "", sample: "", len: 0, url: "https://www.kayak.com/" },
                }),
                detectHandoff: async () => ({
                  needed: true,
                  kind: "challenge",
                  reason: "interactive_challenge",
                  outcome: "interactive_challenge",
                  signal: "akamai_sensor_shell",
                  url: "https://www.kayak.com/",
                }),
                snapshot: async () => ({ estimatedTokens: 0, nodeCount: 0 }),
                egressMeteringStats: () => ({
                  totalBilledBytes: 12_000,
                  ingressBytes: 11_000,
                  egressBytes: 1_000,
                  strippedRequests: 0,
                }),
                close: async () => ({}),
              };
            }
            return {
              goto: async () => ({
                finalUrl: "https://www.kayak.com/",
                status: 200,
                receipt: { outcome: "ok" },
              }),
              act: async () => ({
                value: {
                  title: "KAYAK Flights & Hotels",
                  sample: "Search hundreds of travel sites at once for cheap flights and hotels. ".repeat(4),
                  len: 280,
                  url: "https://www.kayak.com/",
                },
              }),
              detectHandoff: async () => ({ needed: false, url: "https://www.kayak.com/" }),
              snapshot: async () => ({ estimatedTokens: 150, nodeCount: 30 }),
              egressMeteringStats: () => ({
                totalBilledBytes: 35_000,
                ingressBytes: 33_000,
                egressBytes: 2_000,
                strippedRequests: 0,
              }),
              close: async () => ({}),
            };
          },
          close: async () => {},
        }) as unknown as ReturnType<typeof import("@belljar/sdk").createBrowser>,
    });

    expect(report.attempts).toHaveLength(1);
    const visit = report.attempts[0]!;
    expect(visit.classification).toBe("usable_content");
    expect(visit.failoverRecovered).toBe(true);
    expect(visit.exitsTried).toEqual(["residential-exit-decodo-0", "residential-exit-brightdata-1"]);
    expect(visit.exitLabel).toBe("residential-exit-brightdata-1");
    expect(report.exitPoolHealth?.[0]?.domainBlocks).toBe(1);
    expect(report.exitPoolHealth?.[0]?.activeDomainCooldowns?.[0]?.domain).toBe("kayak.com");
    expect(report.exitPoolHealth?.[1]?.successes).toBe(1);
  });
});
