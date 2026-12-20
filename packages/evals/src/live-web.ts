// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, writeFileSync } from "node:fs";
import { release as osRelease } from "node:os";
import { dirname } from "node:path";
import type { EgressTier, HandoffDetection, RenderProfile } from "@belljar/contracts";
import { isProcessAlive, redactUrl } from "@belljar/engine";
import { createBrowser } from "@belljar/sdk";
import * as Diagnostics from "./live-diagnostics.ts";
import { LIVE_INTERACTIVE_FLOWS } from "./live-flows.ts";
import * as LiveSavings from "./live-savings.ts";
import { LIVE_WEB_MATRIX, type LiveWebSiteSpec } from "./live-sites.ts";
import * as LiveVisit from "./live-visit.ts";

export {
  classifyLiveWebVisit,
  isRetryableRateLimit,
  isRetryableTunnelError,
  type LiveFlowSpec,
  type LiveWebDiagnosticReport,
  resolveLiveProxyPoolFromEnv,
  sanitizeLiveError,
} from "./live-diagnostics.ts";
export { LIVE_INTERACTIVE_FLOWS } from "./live-flows.ts";
export {
  type LiveHandoffSummary,
  type LiveSiteCategory,
  type LiveVisitClassification,
  type LiveWebAssetStripSavings,
  type LiveWebAttemptRecord,
  type LiveWebVisitResult,
  summarizeLiveWebSavings,
} from "./live-savings.ts";
export { LIVE_WEB_MATRIX, type LiveWebSiteSpec } from "./live-sites.ts";

async function executeInteractiveFlowWithFailover(
  params: LiveVisit.FlowOptions,
): Promise<Diagnostics.LiveFlowResult> {
  const { flow, pool, timeoutMs, seenPids } = params;
  return LiveVisit.withExitFailover<Diagnostics.LiveFlowResult, Diagnostics.LiveFlowAttemptRecord>(
    pool,
    { url: flow.startUrl },
    async ({ attemptIdx, activeExit, exitsTried, attemptRecords }) => {
      const started = performance.now();
      const steps: Diagnostics.LiveFlowStepResult[] = [];
      const { session, navError: openError } = await LiveVisit.openVisit(
        params,
        activeExit,
        `live-flow-${flow.flowId}-${attemptIdx}`,
        Math.max(45000, timeoutMs * 3),
      );
      try {
        let handoff: HandoffDetection | undefined;
        const tGoto = performance.now();
        let { httpStatus, finalUrl, navError } = session
          ? await LiveVisit.navigateVisit(session, flow.startUrl, timeoutMs)
          : { navError: openError, httpStatus: undefined, finalUrl: undefined };

        steps.push({
          step: "goto_start",
          ok: !navError && httpStatus !== 403 && httpStatus !== 429,
          durationMs: Math.max(1, Math.round(performance.now() - tGoto)),
          ...(finalUrl ? { url: finalUrl } : {}),
          ...(httpStatus !== undefined ? { detail: `http=${httpStatus}` } : {}),
          ...(navError ? { error: navError } : {}),
        });

        if (session && !navError) {
          handoff = await session.detectHandoff().catch(() => undefined);
        }

        const rateLimited = Diagnostics.isRetryableRateLimit(httpStatus, handoff);
        const tunnelError = Diagnostics.isRetryableTunnelError(navError);
        const challengeGated = Boolean(handoff?.needed && handoff.reason === "interactive_challenge");

        let flowError: string | undefined = navError;
        let classification: Diagnostics.LiveFlowClassification = "failed";

        if (challengeGated) {
          classification = "challenge_gated";
          flowError = `challenge_gated (${handoff?.signal ?? handoff?.kind ?? "interstitial"})`;
        } else if (rateLimited) {
          classification = "http_429_rate_limit";
          flowError = `http_429_rate_limit (http=${httpStatus ?? 429})`;
        } else if (httpStatus === 403 || httpStatus === 451) {
          classification = "http_403_block";
          flowError = `http_403_block (http=${httpStatus})`;
        } else if (session && !navError) {
          try {
            await flow.run(session, timeoutMs, steps);
            classification = "passed";
            flowError = undefined;
          } catch (err) {
            flowError = Diagnostics.sanitizeLiveError(err);
            const postHandoff = await session.detectHandoff().catch(() => undefined);
            if (postHandoff) handoff = postHandoff;
            if (postHandoff?.needed && postHandoff.reason === "interactive_challenge") {
              classification = "challenge_gated";
            } else if (postHandoff?.kind === "rate_limited") {
              classification = "http_429_rate_limit";
            } else {
              classification = "failed";
            }
          }
        }

        if (session) {
          const probe = await Diagnostics.readPageTextProbe(session);
          if (probe.ok && probe.url) finalUrl = redactUrl(probe.url);
        }
        const metering = session?.egressMeteringStats();
        const attemptDurationMs = Math.max(1, Math.round(performance.now() - started));
        const attemptBilledBytes = metering?.totalBilledBytes ?? 0;

        attemptRecords.push({
          attempt: attemptIdx + 1,
          ...(activeExit ? { exitIndex: activeExit.index, exitLabel: activeExit.label } : {}),
          classification,
          durationMs: attemptDurationMs,
          billedBytes: attemptBilledBytes,
          ...(flowError ? { error: flowError } : {}),
        });

        const totalBilledBytes = attemptRecords.reduce((sum, a) => sum + a.billedBytes, 0);
        const totalDurationMs = attemptRecords.reduce((sum, a) => sum + a.durationMs, 0);

        const result: Diagnostics.LiveFlowResult = {
          flowId: flow.flowId,
          name: flow.name,
          startUrl: flow.startUrl,
          ...(finalUrl ? { finalUrl } : {}),
          ok: classification === "passed",
          classification,
          durationMs: totalDurationMs,
          billedBytes: totalBilledBytes,
          totalBilledBytes,
          totalDurationMs,
          ...(activeExit ? { exitIndex: activeExit.index, exitLabel: activeExit.label } : {}),
          ...(exitsTried.length > 0 ? { exitsTried: [...exitsTried] } : {}),
          allAttempts: [...attemptRecords],
          ...(exitsTried.length > 1 && classification === "passed" ? { failoverRecovered: true } : {}),
          ...(handoff ? { handoff: Diagnostics.summarizeHandoff(handoff) } : {}),
          steps,
          ...(flowError ? { error: flowError } : {}),
        };

        const disposition: LiveVisit.ExitAttemptDisposition =
          classification === "http_429_rate_limit"
            ? { kind: "rate_limit" }
            : tunnelError || Diagnostics.isRetryableTunnelError(flowError)
              ? { kind: "tunnel_error" }
              : { kind: "success" };

        return { result, disposition };
      } finally {
        if (session) {
          const ret = await session.close("completed").catch(() => undefined);
          if (ret?.reapedPid) seenPids.add(ret.reapedPid);
        }
      }
    },
    (exitsTried, attemptRecords) => ({
      flowId: flow.flowId,
      name: flow.name,
      startUrl: flow.startUrl,
      ok: false,
      classification: "failed",
      durationMs: 1,
      billedBytes: 0,
      totalBilledBytes: 0,
      totalDurationMs: 1,
      ...(exitsTried.length > 0 ? { exitsTried: [...exitsTried] } : {}),
      allAttempts: [...attemptRecords],
      steps: [],
      error: "no_available_proxy_exit",
    }),
  );
}

export interface RunLiveWebDiagnosticOptions {
  cohort?: EgressTier;
  sites?: readonly LiveWebSiteSpec[];
  flows?: readonly Diagnostics.LiveFlowSpec[];
  maxSites?: number;
  compareAssetStrip?: boolean;
  includeFlows?: boolean;
  timeoutMs?: number;
  outPath?: string;
  env?: Record<string, string | undefined>;
  allowLoopbackOrigins?: readonly string[];
  skipTlsProbe?: boolean;
  browserFactory?: typeof createBrowser;
}

export async function runLiveWebDiagnostic(
  options: RunLiveWebDiagnosticOptions = {},
): Promise<Diagnostics.LiveWebDiagnosticReport> {
  const cohort: EgressTier = options.cohort ?? "direct";
  const resolvedPool = Diagnostics.resolveLiveProxyPoolFromEnv(cohort, options.env ?? process.env);
  const timeoutMs = Math.max(3_000, options.timeoutMs ?? 15_000);
  const compareAssetStrip = options.compareAssetStrip ?? true;
  const includeFlows = Boolean(options.includeFlows);
  const fullMatrix = options.sites ?? LIVE_WEB_MATRIX;
  const selectedFlows = options.flows ?? LIVE_INTERACTIVE_FLOWS;
  const selectedSites =
    options.maxSites !== undefined && options.maxSites > 0
      ? fullMatrix.slice(0, options.maxSites)
      : [...fullMatrix];

  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };

  const defaultExit = resolvedPool.pool?.getExitByIndex(0) ?? null;
  const makeBrowser = options.browserFactory ?? createBrowser;
  const browser = makeBrowser({
    warmPoolSize: 1,
    maxConcurrent: 2,
    defaultRenderProfile: renderProfile,
    ...(defaultExit ? { upstreamProxy: defaultExit.config } : {}),
  });

  const seenPids = new Set<number>();
  const attempts: LiveSavings.LiveWebVisitResult[] = [];
  let tlsReality: Diagnostics.TlsRealityProbe = { ok: false };
  let flowsSummary: Diagnostics.LiveFlowsSummary | undefined;

  try {
    if (!options.skipTlsProbe) {
      tlsReality = await Diagnostics.runTlsRealityProbes(
        browser,
        renderProfile,
        timeoutMs,
        seenPids,
        defaultExit,
      );
    }

    const modes = compareAssetStrip ? [false, true] : [false];
    for (const site of selectedSites) {
      // Round-robin exit assignment per site so unstripped/stripped compare apples-to-apples
      // while load distributes evenly across all configured static ISP exits.
      let siteExit = resolvedPool.pool ? resolvedPool.pool.select({ domain: site.url }) : null;
      for (const assetStrip of modes) {
        const result = await LiveVisit.executeSiteVisitWithFailover({
          browser,
          site,
          assetStrip,
          renderProfile,
          timeoutMs,
          pool: resolvedPool.pool,
          preferredExit: siteExit,
          tlsReality,
          seenPids,
          ...(options.allowLoopbackOrigins ? { allowLoopbackOrigins: options.allowLoopbackOrigins } : {}),
        });
        attempts.push(result);
        if (
          resolvedPool.pool &&
          result.exitIndex !== undefined &&
          result.classification === "usable_content"
        ) {
          siteExit = resolvedPool.pool.getExitByIndex(result.exitIndex);
        }
      }
    }

    if (includeFlows) {
      const flowResults: Diagnostics.LiveFlowResult[] = [];
      for (const flow of selectedFlows) {
        const result = await executeInteractiveFlowWithFailover({
          browser,
          flow,
          renderProfile,
          timeoutMs,
          pool: resolvedPool.pool,
          seenPids,
          ...(options.allowLoopbackOrigins ? { allowLoopbackOrigins: options.allowLoopbackOrigins } : {}),
        });
        flowResults.push(result);
      }
      flowsSummary = {
        total: flowResults.length,
        passed: flowResults.filter((f) => f.classification === "passed").length,
        challengeGated: flowResults.filter((f) => f.classification === "challenge_gated").length,
        rateLimited: flowResults.filter((f) => f.classification === "http_429_rate_limit").length,
        httpBlocked: flowResults.filter((f) => f.classification === "http_403_block").length,
        failed: flowResults.filter((f) => f.classification === "failed").length,
        flows: flowResults,
      };
    }
  } finally {
    await browser.close();
  }

  await new Promise((resolve) => setTimeout(resolve, 100));
  const leakedPids = [...seenPids, ...browser.liveTrackedPids].filter((pid) => isProcessAlive(pid));

  const unstrippedCounts = Diagnostics.emptyClassificationCounts();
  const strippedCounts = Diagnostics.emptyClassificationCounts();
  for (const row of attempts) {
    if (row.assetStrip) strippedCounts[row.classification] += 1;
    else unstrippedCounts[row.classification] += 1;
  }

  const report: Diagnostics.LiveWebDiagnosticReport = {
    generatedAt: new Date().toISOString(),
    fixtureScope: "public-live-web",
    cohort: resolvedPool.cohort,
    egressLabel: resolvedPool.egressLabel,
    ...(resolvedPool.exitCount > 0 ? { exitCount: resolvedPool.exitCount } : {}),
    ...(resolvedPool.exitLabels.length > 0 ? { exitLabels: [...resolvedPool.exitLabels] } : {}),
    ...(resolvedPool.pool ? { exitPoolHealth: resolvedPool.pool.getHealthSummary() } : {}),
    hostPlatform: process.platform,
    hostOsRelease: osRelease(),
    hostArch: process.arch,
    engineVersion: browser.engineInfo?.version ?? "unknown",
    engineDigest: browser.engineInfo?.digest ?? "unknown",
    tlsReality,
    sitesTested: selectedSites.length,
    classificationCounts: {
      unstripped: unstrippedCounts,
      stripped: strippedCounts,
    },
    assetStripSavings: LiveSavings.summarizeLiveWebSavings(attempts),
    attempts,
    ...(flowsSummary ? { flows: flowsSummary } : {}),
    leakedPids,
  };

  if (options.outPath) {
    mkdirSync(dirname(options.outPath), { recursive: true });
    writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`);
  }

  return report;
}

export function formatLiveWebMarkdown(report: Diagnostics.LiveWebDiagnosticReport): string {
  const sav = report.assetStripSavings;
  const lines: string[] = [
    `# Belljar Live-Web Diagnostic (${report.generatedAt})`,
    "Page access only: usable_content checks page shape, not whether the requested information is present.",
    report.flows?.total
      ? `Task completion: ${report.flows.passed}/${report.flows.total} scripted flows passed`
      : "Task completion: not measured",
    "Result correctness: not independently measured",
    "",
    `Cohort: ${report.cohort} (${report.egressLabel}) | Engine: Chrome ${report.engineVersion} | OS: ${report.hostPlatform} ${report.hostOsRelease} (${report.hostArch}) | Leaked PIDs: ${report.leakedPids.length}`,
    `TLS/Transport Probe: ok=${report.tlsReality.ok} | ja4=${report.tlsReality.ja4 ?? "n/a"} | http=${report.tlsReality.httpProtocol ?? "n/a"} | tls=${report.tlsReality.tlsVersion ?? report.tlsReality.cloudflareTrace?.tls ?? "n/a"} | colo=${report.tlsReality.cloudflareTrace?.colo ?? "n/a"}`,
    "",
    ...LiveSavings.formatSavings(sav),
    "",
  ];

  if (report.exitPoolHealth && report.exitPoolHealth.length > 0) {
    lines.push("## Exit Pool Health");
    lines.push("| Exit | Successes | 429 Rate Limits | Tunnel Errors | In Cooldown |");
    lines.push("|---|---:|---:|---:|---|");
    for (const h of report.exitPoolHealth) {
      lines.push(
        `| ${h.label} | ${h.successes} | ${h.rateLimits} | ${h.tunnelErrors} | ${h.inCooldown ? "yes" : "no"} |`,
      );
    }
    lines.push("");
  }

  lines.push(
    "| Site | Category | Strip | Exit | Status | HTTP | Time (ms) | Billed Bytes | Tokens |",
    "|---|---|---|---|---:|---:|---:|---:|---:|",
    ...report.attempts.map(
      (a) =>
        `| ${a.siteId} | ${a.category} | ${a.assetStrip ? "on" : "off"} | ${a.exitLabel ?? "direct"} | ${a.classification} | ${a.httpStatus ?? "-"} | ${a.timeToUsableMs} | ${a.billedBytes} | ${a.snapshotTokens} |`,
    ),
  );

  if (report.flows) {
    lines.push(
      "",
      `## Interactive Real-Web Flows (${report.flows.passed}/${report.flows.total} passed)`,
      "| Flow | Exit | Result | Time (ms) | Steps | Detail |",
      "|---|---|---|---:|---|---|",
      ...report.flows.flows.map(
        (f) =>
          `| ${f.flowId} | ${f.exitLabel ?? "direct"} | ${f.classification} | ${f.durationMs} | ${f.steps.filter((s) => s.ok).length}/${f.steps.length} | ${f.error ?? f.finalUrl ?? "ok"} |`,
      ),
    );
  }

  return `${lines.join("\n")}\n`;
}
