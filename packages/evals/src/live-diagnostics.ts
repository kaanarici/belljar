import { debuglog } from "node:util";
import type { EgressTier, HandoffDetection, RenderProfile } from "@belljar/contracts";
import {
  type ParsedUpstreamProxyEntry,
  parseUpstreamProxyPool,
  type SelectedProxyExit,
  type UpstreamProxyExitHealth,
  UpstreamProxyPool,
} from "@belljar/engine";
import type { BrowserSession, createBrowser } from "@belljar/sdk";
import type * as LiveSavings from "./live-savings.ts";

export interface ResolvedLiveProxyPool {
  readonly cohort: EgressTier;
  readonly egressLabel: string;
  readonly exitCount: number;
  readonly exitLabels: readonly string[];
  readonly pool: UpstreamProxyPool | null;
  readonly fallbackExitLabels?: readonly string[];
  readonly fallbackPool?: UpstreamProxyPool | null;
}

/**
 * Resolves ALL upstream proxy exits strictly from process environment without ever exposing
 * proxy URLs, hostnames, IPs, or credentials in return labels or error messages.
 */
export function resolveLiveProxyPoolFromEnv(
  cohort: EgressTier = "direct",
  env: Record<string, string | undefined> = process.env,
): ResolvedLiveProxyPool {
  if (cohort === "direct") {
    return {
      cohort: "direct",
      egressLabel: "direct",
      exitCount: 0,
      exitLabels: [],
      pool: null,
    };
  }

  if (cohort === "isp") {
    const explicit = parseUpstreamProxyPool(env.BELLJAR_LIVE_PROXY_URL, "isp", {
      labelPrefix: "isp-exit",
      allowUpstreamHostnameResolution: true,
    });
    const configured =
      explicit.length > 0
        ? explicit
        : parseUpstreamProxyPool(env.ACCESS_POOL_ISP_EXITS, "isp", {
            labelPrefix: "isp-exit",
            allowUpstreamHostnameResolution: true,
          });
    if (configured.length === 0) {
      throw new Error(
        "Missing ISP proxy environment configuration (set BELLJAR_LIVE_PROXY_URL or ACCESS_POOL_ISP_EXITS)",
      );
    }
    const pool = new UpstreamProxyPool(configured);
    return {
      cohort: "isp",
      egressLabel:
        configured.length === 1 ? (pool.labels[0] ?? "isp-exit-1") : `isp-pool (${configured.length} exits)`,
      exitCount: configured.length,
      exitLabels: pool.labels,
      pool,
    };
  }

  const explicit = parseUpstreamProxyPool(env.BELLJAR_LIVE_PROXY_URL, "residential", {
    labelPrefix: "residential-exit",
    allowUpstreamHostnameResolution: true,
  });
  const fromUrls =
    explicit.length > 0
      ? explicit
      : parseUpstreamProxyPool(env.ACCESS_POOL_RESIDENTIAL_URLS, "residential", {
          labelPrefix: "residential-exit",
          allowUpstreamHostnameResolution: true,
        });
  const fromExits =
    fromUrls.length > 0
      ? fromUrls
      : parseUpstreamProxyPool(env.ACCESS_POOL_RESIDENTIAL_EXITS, "residential", {
          labelPrefix: "residential-exit",
          allowUpstreamHostnameResolution: true,
        });
  const configured =
    fromExits.length > 0
      ? fromExits
      : parseUpstreamProxyPool(env.ACCESS_POOL_RESIDENTIAL_URL, "residential", {
          labelPrefix: "residential-exit",
          allowUpstreamHostnameResolution: true,
        });
  if (configured.length === 0) {
    throw new Error(
      "Missing residential proxy environment configuration (set BELLJAR_LIVE_PROXY_URL, ACCESS_POOL_RESIDENTIAL_URLS, or ACCESS_POOL_RESIDENTIAL_URL)",
    );
  }
  // When residential cohort ALSO has ISP fallback exits configured (`ACCESS_POOL_ISP_EXITS`),
  // attach them for automatic failover on upstream proxy CONNECT 403/522/502 refusals!
  const ispFallbacks = parseUpstreamProxyPool(env.ACCESS_POOL_ISP_EXITS, "isp", {
    labelPrefix: "isp-fallback",
    allowUpstreamHostnameResolution: true,
  });
  const enrichedResidential: ParsedUpstreamProxyEntry[] =
    ispFallbacks.length > 0
      ? configured.map((cfg) => ({ ...cfg, fallbackProxies: ispFallbacks }))
      : configured;
  const pool = new UpstreamProxyPool(enrichedResidential);
  const fallbackPool = ispFallbacks.length > 0 ? new UpstreamProxyPool(ispFallbacks) : null;
  return {
    cohort: "residential",
    egressLabel:
      configured.length === 1
        ? (pool.labels[0] ?? "residential-exit-1")
        : `residential-pool (${configured.length} exits)`,
    exitCount: configured.length,
    exitLabels: pool.labels,
    pool,
    ...(fallbackPool ? { fallbackExitLabels: fallbackPool.labels, fallbackPool } : {}),
  };
}

export interface VisitClassificationInput {
  navigationError?: string;
  probeError?: string;
  httpStatus?: number;
  title?: string;
  bodyTextSample?: string;
  visibleTextLength: number;
  snapshotNodeCount: number;
  handoff?: HandoffDetection;
}

const STRONG_CHALLENGE_PATTERN =
  /\b(?:just a moment|checking your browser|attention required|cf-turnstile|challenges\.cloudflare\.com|px-captcha|access to this page has been denied|enable javascript and cookies to continue)\b/i;

const CONTEXTUAL_CHALLENGE_PATTERN = /\b(?:verify you are human|captcha|datadome)\b/i;

const LOADING_SHELL_PATTERN =
  /^(?:loading|please wait|initializing|redirecting|fetching|spinner|skeleton|just a sec)(?:[\s.!…-]*)$/i;

const TRANSIENT_TUNNEL_ERROR_PATTERN =
  /upstream_proxy_|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_TIMED_OUT|ERR_EMPTY_RESPONSE|ERR_SOCKET_NOT_CONNECTED|socket hang up|ECONNRESET|ETIMEDOUT|time[\s-]?out|timed\s+out/i;

export function isRetryableRateLimit(httpStatus?: number, handoff?: HandoffDetection): boolean {
  return httpStatus === 429 || handoff?.kind === "rate_limited";
}

export function isRetryableTunnelError(navError?: string): boolean {
  return Boolean(navError && TRANSIENT_TUNNEL_ERROR_PATTERN.test(navError));
}

/**
 * Pure honest visit classifier. Never attempts to solve, click through, or bypass any gate.
 * Requires HTTP 2xx AND real non-shell visible content for `usable_content`.
 */
export function classifyLiveWebVisit(input: VisitClassificationInput): LiveSavings.LiveVisitClassification {
  if (input.navigationError || input.probeError) {
    return "error";
  }
  if (input.handoff?.needed && input.handoff.reason === "interactive_challenge") {
    return "challenge_gated";
  }
  if (input.httpStatus === 429 || input.handoff?.kind === "rate_limited") {
    return "http_429_rate_limit";
  }
  if (input.httpStatus === 403 || input.httpStatus === 451 || input.handoff?.reason === "security_block") {
    return "http_403_block";
  }
  if (input.httpStatus !== undefined && (input.httpStatus < 200 || input.httpStatus >= 300)) {
    return "http_error";
  }
  if (input.httpStatus === undefined) {
    return "error";
  }

  const title = (input.title ?? "").trim();
  const sample = (input.bodyTextSample ?? "").trim();
  if (
    STRONG_CHALLENGE_PATTERN.test(title) ||
    (input.visibleTextLength < 1_500 && STRONG_CHALLENGE_PATTERN.test(sample)) ||
    CONTEXTUAL_CHALLENGE_PATTERN.test(title) ||
    (input.visibleTextLength < 1_200 && CONTEXTUAL_CHALLENGE_PATTERN.test(sample))
  ) {
    return "challenge_gated";
  }

  if (
    input.visibleTextLength < 80 ||
    LOADING_SHELL_PATTERN.test(sample) ||
    (input.visibleTextLength < 120 && input.snapshotNodeCount < 8)
  ) {
    return "empty_hydration";
  }
  return "usable_content";
}

export interface TlsRealityProbe {
  ok: boolean;
  ja4?: string;
  ja4r?: string;
  httpProtocol?: string;
  tlsVersion?: string;
  exitLabel?: string;
  cloudflareTrace?: {
    httpProtocol?: string;
    tls?: string;
    colo?: string;
    sni?: string;
    warp?: string;
  };
  error?: string;
}

export interface LiveFlowStepResult {
  step: string;
  ok: boolean;
  durationMs: number;
  url?: string;
  effect?: string;
  error?: string;
  detail?: string;
}

export type LiveFlowClassification =
  | "passed"
  | "challenge_gated"
  | "http_429_rate_limit"
  | "http_403_block"
  | "failed";

export interface LiveFlowAttemptRecord {
  attempt: number;
  exitIndex?: number;
  exitLabel?: string;
  classification: LiveFlowClassification;
  durationMs: number;
  billedBytes: number;
  error?: string;
}

export interface LiveFlowResult {
  flowId: string;
  name: string;
  startUrl: string;
  finalUrl?: string;
  ok: boolean;
  classification: LiveFlowClassification;
  durationMs: number;
  billedBytes: number;
  totalBilledBytes?: number;
  totalDurationMs?: number;
  exitIndex?: number;
  exitLabel?: string;
  exitsTried?: string[];
  allAttempts?: LiveFlowAttemptRecord[];
  failoverRecovered?: boolean;
  handoff?: LiveSavings.LiveHandoffSummary;
  steps: LiveFlowStepResult[];
  error?: string;
}

export interface LiveFlowsSummary {
  total: number;
  passed: number;
  challengeGated: number;
  rateLimited: number;
  httpBlocked: number;
  failed: number;
  flows: LiveFlowResult[];
}

export interface LiveWebDiagnosticReport {
  generatedAt: string;
  fixtureScope: "public-live-web";
  cohort: EgressTier;
  egressLabel: string;
  exitCount?: number;
  exitLabels?: string[];
  exitPoolHealth?: UpstreamProxyExitHealth[];
  hostPlatform: string;
  hostOsRelease: string;
  hostArch: string;
  engineVersion: string;
  engineDigest: string;
  tlsReality: TlsRealityProbe;
  sitesTested: number;
  classificationCounts: {
    unstripped: Record<LiveSavings.LiveVisitClassification, number>;
    stripped: Record<LiveSavings.LiveVisitClassification, number>;
  };
  assetStripSavings: LiveSavings.LiveWebAssetStripSavings;
  attempts: LiveSavings.LiveWebVisitResult[];
  flows?: LiveFlowsSummary;
  leakedPids: number[];
}

export function emptyClassificationCounts(): Record<LiveSavings.LiveVisitClassification, number> {
  return {
    usable_content: 0,
    challenge_gated: 0,
    http_429_rate_limit: 0,
    http_403_block: 0,
    http_error: 0,
    empty_hydration: 0,
    error: 0,
  };
}

export function summarizeHandoff(handoff?: HandoffDetection): LiveSavings.LiveHandoffSummary | undefined {
  if (!handoff) return undefined;
  return {
    needed: handoff.needed,
    ...(handoff.kind ? { kind: handoff.kind } : {}),
    ...(handoff.reason ? { reason: handoff.reason } : {}),
    ...(handoff.signal ? { signal: handoff.signal } : {}),
  };
}

export function sanitizeLiveError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg
    .replace(/https?:\/\/[^@\s]+@[^\s]+/gi, "[REDACTED_PROXY_URL]")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [REDACTED]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[REDACTED_IP]")
    .slice(0, 240);
}

export async function runTlsRealityProbes(
  browser: ReturnType<typeof createBrowser>,
  renderProfile: RenderProfile,
  timeoutMs: number,
  seenPids: Set<number>,
  exit?: SelectedProxyExit | null,
): Promise<TlsRealityProbe> {
  const result: TlsRealityProbe = { ok: false, ...(exit ? { exitLabel: exit.label } : {}) };
  let session: BrowserSession | null = null;

  try {
    session = await browser.open({
      principalId: "live-tls-probe",
      renderProfile,
      ttlMs: Math.max(25_000, timeoutMs * 2),
      ...(exit ? { upstreamProxy: exit.config } : {}),
      egressPolicy: {
        allowedHosts: ["tls.peet.ws", "cloudflare.com", "*.cloudflare.com"],
        followOffsiteRedirects: true,
      },
    });
    try {
      const navPeet = await session.goto("https://tls.peet.ws/api/all", {
        waitUntil: "load",
        timeoutMs,
        throwOnRefusal: false,
      });
      if (navPeet.receipt.outcome === "ok") {
        const rawEval = await session.act({
          op: "eval",
          fn: "document.body?.innerText ?? document.documentElement?.textContent ?? ''",
        });
        const rawText = typeof rawEval.value === "string" ? rawEval.value : "";
        const parsed = JSON.parse(rawText) as {
          http_version?: string;
          tls?: { ja4?: string; ja4_r?: string; tls_version_negotiated?: string };
        };
        if (parsed.tls?.ja4) result.ja4 = parsed.tls.ja4;
        if (parsed.tls?.ja4_r) result.ja4r = parsed.tls.ja4_r;
        if (parsed.http_version) result.httpProtocol = parsed.http_version;
        if (parsed.tls?.tls_version_negotiated) result.tlsVersion = parsed.tls.tls_version_negotiated;
        result.ok = Boolean(result.ja4 || result.httpProtocol);
      }
    } catch (err) {
      result.error = sanitizeLiveError(err);
    }

    try {
      const navCf = await session.goto("https://cloudflare.com/cdn-cgi/trace", {
        waitUntil: "load",
        timeoutMs,
        throwOnRefusal: false,
      });
      if (navCf.receipt.outcome === "ok") {
        const traceEval = await session.act({
          op: "eval",
          fn: "document.body?.innerText ?? document.documentElement?.textContent ?? ''",
        });
        const rawTrace = typeof traceEval.value === "string" ? traceEval.value : "";
        const kv: Record<string, string> = {};
        for (const line of rawTrace.split(/\r?\n/)) {
          const idx = line.indexOf("=");
          if (idx <= 0) continue;
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          // Explicitly drop IP address so neither local nor proxy exit IPs appear in reports!
          if (k === "ip") continue;
          kv[k] = v;
        }
        result.cloudflareTrace = {
          ...(kv.http ? { httpProtocol: kv.http } : {}),
          ...(kv.tls ? { tls: kv.tls } : {}),
          ...(kv.colo ? { colo: kv.colo } : {}),
          ...(kv.sni ? { sni: kv.sni } : {}),
          ...(kv.warp ? { warp: kv.warp } : {}),
        };
        if (!result.httpProtocol && kv.http) {
          result.httpProtocol = kv.http;
        }
        if (kv.http || kv.tls) {
          result.ok = true;
        }
      }
    } catch (err) {
      if (!result.ok) {
        result.error = sanitizeLiveError(err);
      }
    }
  } catch (err) {
    result.error = sanitizeLiveError(err);
  } finally {
    if (session) {
      const ret = await session
        .close("completed")
        .catch(() => debuglog("belljar")("live-diagnostics: Session cleanup failed"));
      if (ret?.reapedPid) seenPids.add(ret.reapedPid);
    }
  }

  return result;
}

export async function readPageTextProbe(
  session: BrowserSession,
): Promise<{ ok: boolean; title: string; sample: string; len: number; url: string; error?: string }> {
  try {
    const probeRes = await session.act({
      op: "eval",
      fn: `(() => {
        const txt = (document.body?.innerText || "").replace(/\\s+/g, " ").trim();
        return {
          title: (document.title || "").trim(),
          sample: txt.slice(0, 600),
          len: txt.length,
          url: location.href,
        };
      })()`,
    });
    const probe = probeRes.value as { title: string; sample: string; len: number; url: string } | undefined;
    if (probe && typeof probe.len === "number") {
      return { ok: true, ...probe };
    }
    return { ok: false, title: "", sample: "", len: 0, url: "", error: "probe_returned_empty" };
  } catch (err) {
    return { ok: false, title: "", sample: "", len: 0, url: "", error: sanitizeLiveError(err) };
  }
}

export interface LiveFlowSpec {
  readonly flowId: string;
  readonly name: string;
  readonly startUrl: string;
  run: (session: BrowserSession, timeoutMs: number, steps: LiveFlowStepResult[]) => Promise<void>;
}
