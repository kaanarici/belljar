import { debuglog } from "node:util";
import type { HandoffDetection, RenderProfile } from "@belljar/contracts";
import { redactUrl, type SelectedProxyExit, type UpstreamProxyPool } from "@belljar/engine";
import type { BrowserSession, createBrowser } from "@belljar/sdk";
import * as Diagnostics from "./live-diagnostics.ts";
import type { LiveWebAttemptRecord, LiveWebVisitResult } from "./live-savings.ts";
import type { LiveWebSiteSpec } from "./live-sites.ts";

export type ExitAttemptDisposition =
  | { readonly kind: "success"; readonly domain?: string }
  | { readonly kind: "rate_limit" }
  | { readonly kind: "tunnel_error" }
  | { readonly kind: "domain_block"; readonly reason: string };

interface ExitAttempt<TRecord> {
  attemptIdx: number;
  activeExit: SelectedProxyExit | null;
  exitsTried: readonly string[];
  attemptRecords: TRecord[];
}
export async function withExitFailover<TResult, TRecord>(
  pool: UpstreamProxyPool | null,
  target: { readonly url: string; readonly preferredExit?: SelectedProxyExit | null },
  attemptFn: (ctx: ExitAttempt<TRecord>) => Promise<{ result: TResult; disposition: ExitAttemptDisposition }>,
  onNoExit: (exitsTried: readonly string[], attemptRecords: readonly TRecord[]) => TResult,
): Promise<TResult> {
  const triedIndices = new Set<number>();
  const exitsTried: string[] = [];
  const attemptRecords: TRecord[] = [];
  const maxAttempts = pool ? Math.max(1, pool.size) : 1;
  let lastResult: TResult | null = null;

  for (let attemptIdx = 0; attemptIdx < maxAttempts; attemptIdx++) {
    let activeExit: SelectedProxyExit | null = null;
    if (pool) {
      const preferred = target.preferredExit;
      if (attemptIdx === 0 && preferred && !triedIndices.has(preferred.index)) {
        const health = pool.getHealthSummary()[preferred.index];
        const preferredHealthy =
          Boolean(health && !health.inCooldown) && !pool.isDomainBlocked(preferred.index, target.url);
        activeExit = preferredHealthy
          ? preferred
          : pool.select({ domain: target.url, excludeIndices: triedIndices });
      } else {
        activeExit = pool.select({ domain: target.url, excludeIndices: triedIndices });
      }
      if (!activeExit) break;
      triedIndices.add(activeExit.index);
      exitsTried.push(activeExit.label);
    }

    const { result, disposition } = await attemptFn({
      attemptIdx,
      activeExit,
      exitsTried,
      attemptRecords,
    });
    lastResult = result;

    if (pool && activeExit) {
      switch (disposition.kind) {
        case "rate_limit":
          pool.recordFailure(activeExit.index, "rate_limit");
          return result;
        case "tunnel_error":
          pool.recordFailure(activeExit.index, "tunnel_error");
          if (attemptIdx + 1 < maxAttempts) continue;
          break;
        case "domain_block":
          pool.recordDomainBlock(activeExit.index, target.url, disposition.reason);
          if (
            pool.vendorCount > 1 &&
            attemptIdx + 1 < maxAttempts &&
            pool.hasHealthyExit({ domain: target.url, excludeIndices: triedIndices })
          ) {
            continue;
          }
          break;
        case "success":
          pool.recordSuccess(activeExit.index, disposition.domain);
          break;
      }
    }

    return result;
  }

  return lastResult ?? onNoExit(exitsTried, attemptRecords);
}

interface VisitOptions {
  browser: ReturnType<typeof createBrowser>;
  renderProfile: RenderProfile;
  timeoutMs: number;
  pool: UpstreamProxyPool | null;
  seenPids: Set<number>;
  allowLoopbackOrigins?: readonly string[];
}
interface SiteOptions extends VisitOptions {
  site: LiveWebSiteSpec;
  assetStrip: boolean;
  preferredExit: SelectedProxyExit | null;
  tlsReality: Diagnostics.TlsRealityProbe;
}
export interface FlowOptions extends VisitOptions {
  flow: Diagnostics.LiveFlowSpec;
}
export async function openVisit(
  { browser, renderProfile, allowLoopbackOrigins }: VisitOptions,
  activeExit: SelectedProxyExit | null,
  principalId: string,
  ttlMs: number,
  assetStrip = false,
) {
  let session: BrowserSession | null = null;
  let navError: string | undefined;
  try {
    session = await browser.open({
      principalId,
      renderProfile,
      ttlMs,
      ...(activeExit ? { upstreamProxy: activeExit.config } : {}),
      egressPolicy: {
        allowPublicInternet: true,
        ...(allowLoopbackOrigins && allowLoopbackOrigins.length > 0
          ? { allowLoopbackOrigins: [...allowLoopbackOrigins] }
          : {}),
        followOffsiteRedirects: true,
        ...(assetStrip ? { stripResourceTypes: ["image", "font", "media"] } : {}),
      },
    });
  } catch (err) {
    navError = Diagnostics.sanitizeLiveError(err);
  }
  return { session, navError };
}
export async function navigateVisit(session: BrowserSession, url: string, timeoutMs: number) {
  let httpStatus: number | undefined;
  let finalUrl: string | undefined;
  let navError: string | undefined;
  try {
    const nav = await session.goto(url, {
      waitUntil: "domcontentloaded",
      timeoutMs,
      throwOnRefusal: false,
    });
    httpStatus = nav.status;
    finalUrl = redactUrl(nav.finalUrl);
    if (nav.receipt.outcome !== "ok" && nav.receipt.outcome !== "source_blocked") {
      navError = nav.receipt.detail ?? nav.receipt.outcome;
    }
  } catch (err) {
    navError = Diagnostics.sanitizeLiveError(err);
  }
  return { httpStatus, finalUrl, navError };
}
async function observeVisit(
  session: BrowserSession | null,
  timeoutMs: number,
  httpStatus: number | undefined,
  finalUrl: string | undefined,
) {
  let probeError: string | undefined;
  let title = "";
  let bodyTextSample = "";
  let visibleTextLength = 0;
  let snapshotTokens = 0;
  let snapshotNodes = 0;
  let handoff: HandoffDetection | undefined;

  if (session) {
    const observationDeadline = performance.now() + Math.max(1_000, timeoutMs);
    let probe = await Diagnostics.readPageTextProbe(session);
    if (!probe.ok) {
      probeError = probe.error ?? "probe_failed";
    } else {
      title = probe.title;
      bodyTextSample = probe.sample;
      visibleTextLength = probe.len;
      if (!finalUrl && probe.url) {
        finalUrl = redactUrl(probe.url);
      }
    }

    try {
      handoff = await session.detectHandoff();
    } catch {
      // ignore handoff read failure

      debuglog("belljar")("live-visit: Handoff probe unavailable");
    }

    // Modern SPAs (e.g. Ember/React shells like crates.io) emit an empty shell at
    // domcontentloaded and hydrate ~300-2000ms later. Wait up to a bounded monotonic
    // window ONLY when HTTP 2xx and non-challenge, counting real wait time honestly.
    const isHttp2xx = httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300;
    if (!probeError && isHttp2xx && visibleTextLength < 120 && !handoff?.needed) {
      const hydrateDeadline = Math.min(
        observationDeadline,
        performance.now() + Math.min(3_500, Math.max(500, timeoutMs - 500)),
      );
      while (performance.now() < hydrateDeadline && visibleTextLength < 120) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        probe = await Diagnostics.readPageTextProbe(session);
        if (!probe.ok) {
          probeError = probe.error ?? "probe_failed";
          break;
        }
        title = probe.title;
        bodyTextSample = probe.sample;
        visibleTextLength = probe.len;
        if (probe.url) finalUrl = redactUrl(probe.url);
        try {
          handoff = await session.detectHandoff();
        } catch {
          // ignore

          debuglog("belljar")("live-visit: Handoff probe unavailable");
        }
        if (handoff?.needed) break;
      }
    }

    if (!probeError) {
      try {
        const snap = await session.snapshot({ maxNodes: 150 });
        snapshotTokens = snap.estimatedTokens;
        snapshotNodes = snap.nodeCount;
      } catch (err) {
        probeError = `snapshot_failed: ${Diagnostics.sanitizeLiveError(err)}`;
      }
    }
  }
  return {
    title,
    bodyTextSample,
    visibleTextLength,
    snapshotTokens,
    snapshotNodes,
    probeError,
    handoff,
    finalUrl,
  };
}

async function visitSite(
  params: SiteOptions,
  { attemptIdx, activeExit, exitsTried, attemptRecords }: ExitAttempt<LiveWebAttemptRecord>,
) {
  const { site, assetStrip, tlsReality, timeoutMs, seenPids } = params;
  const attemptStarted = performance.now();
  const { session, navError: openError } = await openVisit(
    params,
    activeExit,
    `live-${site.id}-${assetStrip ? "strip" : "full"}-${attemptIdx}`,
    timeoutMs + 12000,
    assetStrip,
  );
  try {
    const nav = session
      ? await navigateVisit(session, site.url, timeoutMs)
      : { navError: openError, httpStatus: undefined, finalUrl: undefined };
    const { httpStatus, navError } = nav;
    const {
      title,
      bodyTextSample,
      visibleTextLength,
      snapshotTokens,
      snapshotNodes,
      probeError,
      handoff,
      finalUrl,
    } = await observeVisit(navError ? null : session, timeoutMs, httpStatus, nav.finalUrl);
    const metering = session?.egressMeteringStats();
    const attemptBilledBytes = metering?.totalBilledBytes ?? 0;
    const attemptIngressBytes = metering?.ingressBytes ?? 0;
    const attemptEgressBytes = metering?.egressBytes ?? 0;
    const attemptStrippedRequests = metering?.strippedRequests ?? 0;
    const attemptProxyFailovers = metering?.proxyFailovers ?? 0;
    const attemptFailoverTargetLabel = metering?.failoverTargetLabel;
    const attemptFailoverReasons = metering?.failoverReasons ? [...metering.failoverReasons] : [];
    const attemptElapsedMs = Math.max(1, Math.round(performance.now() - attemptStarted));

    const classification = Diagnostics.classifyLiveWebVisit({
      ...(navError ? { navigationError: navError } : {}),
      ...(probeError ? { probeError } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      title,
      bodyTextSample,
      visibleTextLength,
      snapshotNodeCount: snapshotNodes,
      ...(handoff ? { handoff } : {}),
    });

    const attemptError = navError ?? probeError;
    attemptRecords.push({
      attempt: attemptIdx + 1,
      ...(activeExit ? { exitIndex: activeExit.index, exitLabel: activeExit.label } : {}),
      classification,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      elapsedMs: attemptElapsedMs,
      billedBytes: attemptBilledBytes,
      ingressBytes: attemptIngressBytes,
      egressBytes: attemptEgressBytes,
      strippedRequests: attemptStrippedRequests,
      ...(attemptError ? { error: attemptError } : {}),
    });

    const totalBilledBytes = attemptRecords.reduce((sum, a) => sum + a.billedBytes, 0);
    const totalIngressBytes = attemptRecords.reduce((sum, a) => sum + a.ingressBytes, 0);
    const totalEgressBytes = attemptRecords.reduce((sum, a) => sum + a.egressBytes, 0);
    const totalStrippedRequests = attemptRecords.reduce((sum, a) => sum + a.strippedRequests, 0);
    const totalElapsedMs = attemptRecords.reduce((sum, a) => sum + a.elapsedMs, 0);

    const rateLimited = Diagnostics.isRetryableRateLimit(httpStatus, handoff);
    const tunnelError = Diagnostics.isRetryableTunnelError(attemptError);
    const tlsProbeMatchedExit = tlsReality.ok
      ? (!activeExit && !tlsReality.exitLabel) ||
        (activeExit !== null && activeExit.label === tlsReality.exitLabel)
      : false;

    const result: LiveWebVisitResult = {
      siteId: site.id,
      category: site.category,
      url: site.url,
      ...(finalUrl ? { finalUrl } : {}),
      ...(title ? { title: title.slice(0, 120) } : {}),
      assetStrip,
      classification,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      visibleTextLength,
      timeToUsableMs: totalElapsedMs,
      billedBytes: totalBilledBytes,
      totalBilledBytes,
      totalElapsedMs,
      ingressBytes: totalIngressBytes,
      egressBytes: totalEgressBytes,
      strippedRequests: totalStrippedRequests,
      snapshotTokens,
      snapshotNodes,
      ...(activeExit ? { exitIndex: activeExit.index, exitLabel: activeExit.label } : {}),
      ...(exitsTried.length > 0 ? { exitsTried: [...exitsTried] } : {}),
      allAttempts: [...attemptRecords],
      ...((exitsTried.length > 1 || attemptProxyFailovers > 0) && classification === "usable_content"
        ? { failoverRecovered: true }
        : {}),
      ...(attemptProxyFailovers > 0 ? { proxyFailovers: attemptProxyFailovers } : {}),
      ...(attemptFailoverTargetLabel ? { failoverTargetLabel: attemptFailoverTargetLabel } : {}),
      ...(attemptFailoverReasons.length > 0 ? { failoverReasons: attemptFailoverReasons } : {}),
      ...(handoff ? { handoff: Diagnostics.summarizeHandoff(handoff) } : {}),
      ...(tlsReality.ok ? { tlsProbeMatchedExit } : {}),
      ...(tlsProbeMatchedExit && tlsReality.ja4 ? { ja4: tlsReality.ja4 } : {}),
      ...(tlsProbeMatchedExit && tlsReality.httpProtocol ? { httpProtocol: tlsReality.httpProtocol } : {}),
      ...(attemptError ? { error: attemptError } : {}),
    };

    const disposition: ExitAttemptDisposition = rateLimited
      ? { kind: "rate_limit" }
      : tunnelError
        ? { kind: "tunnel_error" }
        : classification === "http_403_block" || classification === "challenge_gated"
          ? { kind: "domain_block", reason: handoff?.signal ?? classification }
          : { kind: "success", domain: site.url };

    return { result, disposition };
  } finally {
    if (session) {
      const ret = await session
        .close("completed")
        .catch(() => debuglog("belljar")("live-visit: Session cleanup failed"));
      if (ret?.reapedPid) seenPids.add(ret.reapedPid);
    }
  }
}
export async function executeSiteVisitWithFailover(params: SiteOptions): Promise<LiveWebVisitResult> {
  const { site, assetStrip, pool, preferredExit } = params;

  return withExitFailover<LiveWebVisitResult, LiveWebAttemptRecord>(
    pool,
    { url: site.url, preferredExit },
    (attempt) => visitSite(params, attempt),
    (exitsTried, attemptRecords) => {
      const totalBilledBytes = attemptRecords.reduce((sum, a) => sum + a.billedBytes, 0);
      const totalElapsedMs = Math.max(
        1,
        attemptRecords.reduce((sum, a) => sum + a.elapsedMs, 0),
      );
      return {
        siteId: site.id,
        category: site.category,
        url: site.url,
        assetStrip,
        classification: "error",
        timeToUsableMs: totalElapsedMs,
        billedBytes: totalBilledBytes,
        totalBilledBytes,
        totalElapsedMs,
        ingressBytes: 0,
        egressBytes: 0,
        strippedRequests: 0,
        snapshotTokens: 0,
        snapshotNodes: 0,
        ...(exitsTried.length > 0 ? { exitsTried: [...exitsTried] } : {}),
        allAttempts: [...attemptRecords],
        error: "no_available_proxy_exit",
      };
    },
  );
}
