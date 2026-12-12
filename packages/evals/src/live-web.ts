import { mkdirSync, writeFileSync } from "node:fs";
import { release as osRelease } from "node:os";
import { dirname } from "node:path";
import type {
  EgressTier,
  HandoffDetection,
  PageSnapshot,
  RenderProfile,
  SnapshotNode,
} from "@belljar/contracts";
import {
  isProcessAlive,
  type ParsedUpstreamProxyEntry,
  parseUpstreamProxyPool,
  redactUrl,
  type SelectedProxyExit,
  type UpstreamProxyExitHealth,
  UpstreamProxyPool,
} from "@belljar/engine";
import { percentile } from "@belljar/engine/internal";
import { type BrowserSession, createBrowser } from "@belljar/sdk";

export type LiveSiteCategory = "docs" | "pricing" | "directory" | "news" | "ecommerce";

export type LiveVisitClassification =
  | "usable_content"
  | "challenge_gated"
  | "http_429_rate_limit"
  | "http_403_block"
  | "http_error"
  | "empty_hydration"
  | "error";

export interface LiveWebSiteSpec {
  readonly id: string;
  readonly category: LiveSiteCategory;
  readonly url: string;
}

export const LIVE_WEB_MATRIX: readonly LiveWebSiteSpec[] = [
  // Original 15 sites first so `--sites 15` stays apples-to-apples (3 per category)
  // Docs (3)
  { id: "python-docs", category: "docs", url: "https://docs.python.org/3/" },
  { id: "mdn-http", category: "docs", url: "https://developer.mozilla.org/en-US/docs/Web/HTTP" },
  { id: "bun-docs", category: "docs", url: "https://bun.sh/docs" },
  // Pricing / SaaS (3)
  { id: "stripe-pricing", category: "pricing", url: "https://stripe.com/pricing" },
  { id: "vercel-pricing", category: "pricing", url: "https://vercel.com/pricing" },
  { id: "cloudflare-plans", category: "pricing", url: "https://www.cloudflare.com/plans/" },
  // Directories / Packages (3)
  { id: "hacker-news", category: "directory", url: "https://news.ycombinator.com/" },
  { id: "npm-typescript", category: "directory", url: "https://www.npmjs.com/package/typescript" },
  { id: "pypi-requests", category: "directory", url: "https://pypi.org/project/requests/" },
  // News / Media (3)
  { id: "wikipedia-http2", category: "news", url: "https://en.wikipedia.org/wiki/HTTP/2" },
  { id: "bbc-news", category: "news", url: "https://www.bbc.com/news" },
  { id: "techcrunch", category: "news", url: "https://techcrunch.com/" },
  // Ecommerce / Commerce (3)
  { id: "books-toscrape", category: "ecommerce", url: "https://books.toscrape.com/" },
  { id: "etsy-home", category: "ecommerce", url: "https://www.etsy.com/" },
  { id: "target-home", category: "ecommerce", url: "https://www.target.com/" },

  // Expanded 15 sites for full 30-site matrix (+3 per category = 6 per category)
  // Docs / Dev (+3)
  { id: "rust-book", category: "docs", url: "https://doc.rust-lang.org/book/" },
  { id: "go-docs", category: "docs", url: "https://go.dev/doc/" },
  { id: "github-firecracker", category: "docs", url: "https://github.com/firecracker-microvm/firecracker" },
  // SaaS / Pricing / SPAs (+3)
  { id: "linear-pricing", category: "pricing", url: "https://linear.app/pricing" },
  { id: "supabase-pricing", category: "pricing", url: "https://supabase.com/pricing" },
  { id: "datadog-pricing", category: "pricing", url: "https://www.datadoghq.com/pricing/" },
  // Directories / Packages (+3)
  { id: "crates-serde", category: "directory", url: "https://crates.io/crates/serde" },
  { id: "pkg-go-dev", category: "directory", url: "https://pkg.go.dev/net/http" },
  { id: "lobsters", category: "directory", url: "https://lobste.rs/" },
  // News / Media (+3)
  { id: "npr-news", category: "news", url: "https://www.npr.org/sections/news/" },
  { id: "theguardian-tech", category: "news", url: "https://www.theguardian.com/us/technology" },
  { id: "arstechnica", category: "news", url: "https://arstechnica.com/" },
  // Commerce / Travel (+3)
  { id: "bestbuy-home", category: "ecommerce", url: "https://www.bestbuy.com/" },
  { id: "ikea-us", category: "ecommerce", url: "https://www.ikea.com/us/en/" },
  { id: "airbnb-home", category: "ecommerce", url: "https://www.airbnb.com/" },
];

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
export function classifyLiveWebVisit(input: VisitClassificationInput): LiveVisitClassification {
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

export interface LiveHandoffSummary {
  needed: boolean;
  kind?: string;
  reason?: string;
  signal?: string;
}

export interface LiveWebAttemptRecord {
  attempt: number;
  exitIndex?: number;
  exitLabel?: string;
  classification: LiveVisitClassification;
  httpStatus?: number;
  elapsedMs: number;
  billedBytes: number;
  ingressBytes: number;
  egressBytes: number;
  strippedRequests: number;
  error?: string;
}

export interface LiveWebVisitResult {
  siteId: string;
  category: LiveSiteCategory;
  url: string;
  finalUrl?: string;
  title?: string;
  assetStrip: boolean;
  classification: LiveVisitClassification;
  httpStatus?: number;
  visibleTextLength?: number;
  timeToUsableMs: number;
  billedBytes: number;
  totalBilledBytes?: number;
  totalElapsedMs?: number;
  ingressBytes: number;
  egressBytes: number;
  strippedRequests: number;
  snapshotTokens: number;
  snapshotNodes: number;
  exitIndex?: number;
  exitLabel?: string;
  exitsTried?: string[];
  allAttempts?: LiveWebAttemptRecord[];
  failoverRecovered?: boolean;
  proxyFailovers?: number;
  failoverTargetLabel?: string;
  failoverReasons?: string[];
  handoff?: LiveHandoffSummary;
  tlsProbeMatchedExit?: boolean;
  ja4?: string;
  httpProtocol?: string;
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
  handoff?: LiveHandoffSummary;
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

export interface LiveWebAssetStripSavings {
  pairedSites: number;
  unpairedSites?: number;
  usableUnstripped: number;
  usableStripped: number;
  observedUsableRate: {
    unstripped: number;
    stripped: number;
  };
  medianBilledBytesUnstripped: number;
  medianBilledBytesStripped: number;
  meanBilledBytesUnstripped: number;
  meanBilledBytesStripped: number;
  savedBytesPerTaskMean: number;
  byteSavingsPct: number;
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
    unstripped: Record<LiveVisitClassification, number>;
    stripped: Record<LiveVisitClassification, number>;
  };
  assetStripSavings: LiveWebAssetStripSavings;
  attempts: LiveWebVisitResult[];
  flows?: LiveFlowsSummary;
  leakedPids: number[];
}

function emptyClassificationCounts(): Record<LiveVisitClassification, number> {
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

function summarizeHandoff(handoff?: HandoffDetection): LiveHandoffSummary | undefined {
  if (!handoff) return undefined;
  return {
    needed: handoff.needed,
    ...(handoff.kind ? { kind: handoff.kind } : {}),
    ...(handoff.reason ? { reason: handoff.reason } : {}),
    ...(handoff.signal ? { signal: handoff.signal } : {}),
  };
}

export function summarizeLiveWebSavings(attempts: readonly LiveWebVisitResult[]): LiveWebAssetStripSavings {
  const unstrippedBySite = new Map<string, LiveWebVisitResult>();
  const strippedBySite = new Map<string, LiveWebVisitResult>();
  for (const row of attempts) {
    if (row.assetStrip) strippedBySite.set(row.siteId, row);
    else unstrippedBySite.set(row.siteId, row);
  }

  const allSiteIds = new Set<string>([...unstrippedBySite.keys(), ...strippedBySite.keys()]);
  const unstrippedBytes: number[] = [];
  const strippedBytes: number[] = [];
  let usableUnstripped = 0;
  let usableStripped = 0;
  let pairedSites = 0;
  let unpairedSites = 0;

  for (const u of unstrippedBySite.values()) {
    if (u.classification === "usable_content") usableUnstripped += 1;
  }
  for (const s of strippedBySite.values()) {
    if (s.classification === "usable_content") usableStripped += 1;
  }

  for (const siteId of allSiteIds) {
    const u = unstrippedBySite.get(siteId);
    const s = strippedBySite.get(siteId);
    if (!u || !s) {
      unpairedSites += 1;
      continue;
    }
    const uBytes = u.totalBilledBytes ?? u.billedBytes;
    const sBytes = s.totalBilledBytes ?? s.billedBytes;
    const sameRoute = (u.exitLabel ?? "direct") === (s.exitLabel ?? "direct");
    if (sameRoute && uBytes > 0 && sBytes > 0) {
      pairedSites += 1;
      unstrippedBytes.push(uBytes);
      strippedBytes.push(sBytes);
    } else {
      unpairedSites += 1;
    }
  }

  const mean = (arr: readonly number[]) =>
    arr.length === 0 ? 0 : Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);

  const meanUnstripped = mean(unstrippedBytes);
  const meanStripped = mean(strippedBytes);
  const savedBytesMean = meanUnstripped - meanStripped;
  const byteSavingsPct =
    meanUnstripped > 0 ? Number(((savedBytesMean / meanUnstripped) * 100).toFixed(2)) : 0;

  const totalUnstripped = unstrippedBySite.size;
  const totalStripped = strippedBySite.size;
  const usableRateUnstripped =
    totalUnstripped > 0 ? Number((usableUnstripped / totalUnstripped).toFixed(4)) : 0;
  const usableRateStripped = totalStripped > 0 ? Number((usableStripped / totalStripped).toFixed(4)) : 0;

  return {
    pairedSites,
    unpairedSites,
    usableUnstripped,
    usableStripped,
    observedUsableRate: {
      unstripped: usableRateUnstripped,
      stripped: usableRateStripped,
    },
    medianBilledBytesUnstripped: percentile(unstrippedBytes, 50),
    medianBilledBytesStripped: percentile(strippedBytes, 50),
    meanBilledBytesUnstripped: meanUnstripped,
    meanBilledBytesStripped: meanStripped,
    savedBytesPerTaskMean: savedBytesMean,
    byteSavingsPct,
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

async function runTlsRealityProbes(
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
      const ret = await session.close("completed").catch(() => undefined);
      if (ret?.reapedPid) seenPids.add(ret.reapedPid);
    }
  }

  return result;
}

async function readPageTextProbe(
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

type ExitAttemptDisposition =
  | { readonly kind: "success"; readonly domain?: string }
  | { readonly kind: "rate_limit" }
  | { readonly kind: "tunnel_error" }
  | { readonly kind: "domain_block"; readonly reason: string };

async function withExitFailover<TResult, TRecord>(
  pool: UpstreamProxyPool | null,
  target: { readonly url: string; readonly preferredExit?: SelectedProxyExit | null },
  attemptFn: (ctx: {
    attemptIdx: number;
    activeExit: SelectedProxyExit | null;
    exitsTried: readonly string[];
    attemptRecords: TRecord[];
  }) => Promise<{ result: TResult; disposition: ExitAttemptDisposition }>,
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

async function executeSiteVisitWithFailover(params: {
  browser: ReturnType<typeof createBrowser>;
  site: LiveWebSiteSpec;
  assetStrip: boolean;
  renderProfile: RenderProfile;
  timeoutMs: number;
  pool: UpstreamProxyPool | null;
  preferredExit: SelectedProxyExit | null;
  tlsReality: TlsRealityProbe;
  seenPids: Set<number>;
  allowLoopbackOrigins?: readonly string[];
}): Promise<LiveWebVisitResult> {
  const {
    browser,
    site,
    assetStrip,
    renderProfile,
    timeoutMs,
    pool,
    preferredExit,
    tlsReality,
    seenPids,
    allowLoopbackOrigins,
  } = params;

  return withExitFailover<LiveWebVisitResult, LiveWebAttemptRecord>(
    pool,
    { url: site.url, preferredExit },
    async ({ attemptIdx, activeExit, exitsTried, attemptRecords }) => {
      const attemptStarted = performance.now();
      let session: BrowserSession | null = null;

      try {
        let navError: string | undefined;
        let probeError: string | undefined;
        let httpStatus: number | undefined;
        let finalUrl: string | undefined;
        let title = "";
        let bodyTextSample = "";
        let visibleTextLength = 0;
        let snapshotTokens = 0;
        let snapshotNodes = 0;
        let handoff: HandoffDetection | undefined;

        try {
          session = await browser.open({
            principalId: `live-${site.id}-${assetStrip ? "strip" : "full"}-${attemptIdx}`,
            renderProfile,
            ttlMs: timeoutMs + 12_000,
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
          navError = sanitizeLiveError(err);
        }

        if (session && !navError) {
          try {
            const nav = await session.goto(site.url, {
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
            navError = sanitizeLiveError(err);
          }
        }

        if (session && !navError) {
          const observationDeadline = performance.now() + Math.max(1_000, timeoutMs);
          let probe = await readPageTextProbe(session);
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
              probe = await readPageTextProbe(session);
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
              probeError = `snapshot_failed: ${sanitizeLiveError(err)}`;
            }
          }
        }

        const metering = session?.egressMeteringStats();
        const attemptBilledBytes = metering?.totalBilledBytes ?? 0;
        const attemptIngressBytes = metering?.ingressBytes ?? 0;
        const attemptEgressBytes = metering?.egressBytes ?? 0;
        const attemptStrippedRequests = metering?.strippedRequests ?? 0;
        const attemptProxyFailovers = metering?.proxyFailovers ?? 0;
        const attemptFailoverTargetLabel = metering?.failoverTargetLabel;
        const attemptFailoverReasons = metering?.failoverReasons ? [...metering.failoverReasons] : [];
        const attemptElapsedMs = Math.max(1, Math.round(performance.now() - attemptStarted));

        const classification = classifyLiveWebVisit({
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

        const rateLimited = isRetryableRateLimit(httpStatus, handoff);
        const tunnelError = isRetryableTunnelError(attemptError);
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
          ...(handoff ? { handoff: summarizeHandoff(handoff) } : {}),
          ...(tlsReality.ok ? { tlsProbeMatchedExit } : {}),
          ...(tlsProbeMatchedExit && tlsReality.ja4 ? { ja4: tlsReality.ja4 } : {}),
          ...(tlsProbeMatchedExit && tlsReality.httpProtocol
            ? { httpProtocol: tlsReality.httpProtocol }
            : {}),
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
          const ret = await session.close("completed").catch(() => undefined);
          if (ret?.reapedPid) seenPids.add(ret.reapedPid);
        }
      }
    },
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

export interface LiveFlowSpec {
  readonly flowId: string;
  readonly name: string;
  readonly startUrl: string;
  run: (session: BrowserSession, timeoutMs: number, steps: LiveFlowStepResult[]) => Promise<void>;
}

function findFirstMatchingNode(
  snap: PageSnapshot,
  predicate: (node: SnapshotNode) => boolean,
): SnapshotNode | undefined {
  for (const node of Object.values(snap.nodes)) {
    if (predicate(node)) return node;
  }
  return undefined;
}

export const LIVE_INTERACTIVE_FLOWS: readonly LiveFlowSpec[] = [
  {
    flowId: "hacker-news-navigate",
    name: "Hacker News: front page -> comments/next",
    startUrl: "https://news.ycombinator.com/",
    async run(session, timeoutMs, steps) {
      const tSnap = performance.now();
      const snap = await session.snapshot({ maxNodes: 300 });
      const target =
        findFirstMatchingNode(
          snap,
          (n) =>
            n.role === "link" &&
            typeof n.href === "string" &&
            /^item\?id=\d+/.test(n.href) &&
            /comment|discuss/i.test(n.name ?? ""),
        ) ??
        findFirstMatchingNode(
          snap,
          (n) => n.role === "link" && (n.name === "More" || (n.href ?? "").includes("?p=2")),
        );
      steps.push({
        step: "snapshot_find_link",
        ok: Boolean(target),
        durationMs: Math.max(1, Math.round(performance.now() - tSnap)),
        url: redactUrl(snap.url),
        detail: target ? `${target.ref} "${target.name ?? ""}" (${target.href ?? ""})` : "no HN link found",
      });
      if (!target) {
        throw new Error("Could not find Hacker News comments or More link in snapshot");
      }

      const tClick = performance.now();
      const clickReceipt = await session.act(
        {
          op: "click",
          target: target.ref,
          snapshotId: snap.snapshotId,
          timeoutMs: Math.min(timeoutMs, 10_000),
        },
        { settle: true },
      );
      steps.push({
        step: "click_link",
        ok: clickReceipt.ok,
        durationMs: Math.max(1, Math.round(performance.now() - tClick)),
        url: redactUrl(clickReceipt.url),
        effect: clickReceipt.effect,
        ...(clickReceipt.error ? { error: clickReceipt.error } : {}),
      });
      if (!clickReceipt.ok) {
        throw new Error(clickReceipt.error ?? `Click failed (${clickReceipt.effect})`);
      }

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const afterSnap = await session.snapshot({ maxNodes: 150 });
      const navigated =
        /item\?id=\d+|\?p=2/.test(probe.url || afterSnap.url) && probe.len >= 120 && afterSnap.nodeCount >= 8;
      steps.push({
        step: "verify_destination",
        ok: navigated,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url || afterSnap.url),
        detail: `textLen=${probe.len} nodes=${afterSnap.nodeCount}`,
        ...(!navigated ? { error: `Expected HN item or page 2, got ${redactUrl(probe.url)}` } : {}),
      });
      if (!navigated) {
        throw new Error(`HN navigation verification failed (url=${redactUrl(probe.url)}, len=${probe.len})`);
      }
    },
  },
  {
    flowId: "mdn-api-nav",
    name: "MDN Web Docs: /Web/API -> API reference page",
    startUrl: "https://developer.mozilla.org/en-US/docs/Web/API",
    async run(session, timeoutMs, steps) {
      const tSnap = performance.now();
      const snap = await session.snapshot({ maxNodes: 350 });
      const apiLink = findFirstMatchingNode(
        snap,
        (n) =>
          n.role === "link" &&
          typeof n.href === "string" &&
          /^\/en-US\/docs\/Web\/API\/[A-Za-z0-9_]+$/.test(n.href) &&
          (n.rect?.width ?? 0) > 0 &&
          (n.rect?.height ?? 0) > 0,
      );
      steps.push({
        step: "snapshot_find_api_link",
        ok: Boolean(apiLink),
        durationMs: Math.max(1, Math.round(performance.now() - tSnap)),
        url: redactUrl(snap.url),
        detail: apiLink
          ? `${apiLink.ref} "${apiLink.name ?? ""}" (${apiLink.href ?? ""})`
          : "no API link found",
      });
      if (!apiLink) {
        throw new Error("Could not find a visible MDN Web API link in snapshot");
      }

      const tClick = performance.now();
      const clickReceipt = await session.act(
        {
          op: "click",
          target: apiLink.ref,
          snapshotId: snap.snapshotId,
          timeoutMs: Math.min(timeoutMs, 10_000),
        },
        { settle: true },
      );
      steps.push({
        step: "click_api_link",
        ok: clickReceipt.ok,
        durationMs: Math.max(1, Math.round(performance.now() - tClick)),
        url: redactUrl(clickReceipt.url),
        effect: clickReceipt.effect,
        ...(clickReceipt.error ? { error: clickReceipt.error } : {}),
      });
      if (!clickReceipt.ok) {
        throw new Error(clickReceipt.error ?? `MDN click failed (${clickReceipt.effect})`);
      }

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const navigated =
        /\/docs\/Web\/API\/.+/.test(probe.url) &&
        probe.url !== "https://developer.mozilla.org/en-US/docs/Web/API" &&
        probe.len >= 200;
      steps.push({
        step: "verify_api_page",
        ok: navigated,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url),
        detail: `title="${probe.title.slice(0, 60)}" textLen=${probe.len}`,
        ...(!navigated ? { error: `Expected MDN API page, got ${redactUrl(probe.url)}` } : {}),
      });
      if (!navigated) {
        throw new Error(
          `MDN destination verification failed (url=${redactUrl(probe.url)}, len=${probe.len})`,
        );
      }
    },
  },
  {
    flowId: "pypi-release-history",
    name: "PyPI: requests -> release history",
    startUrl: "https://pypi.org/project/requests/",
    async run(session, timeoutMs, steps) {
      const tSnap = performance.now();
      const snap = await session.snapshot({ maxNodes: 250 });
      const historyLink =
        findFirstMatchingNode(
          snap,
          (n) =>
            (n.role === "link" || n.role === "tab") &&
            (/release history/i.test(n.name ?? "") || (n.href ?? "").includes("#history")) &&
            (n.rect?.width ?? 0) > 0 &&
            (n.rect?.height ?? 0) > 0,
        ) ??
        findFirstMatchingNode(
          snap,
          (n) =>
            (n.role === "link" || n.role === "tab") &&
            (/download files|release files/i.test(n.name ?? "") || (n.href ?? "").includes("#files")) &&
            (n.rect?.width ?? 0) > 0,
        );
      steps.push({
        step: "snapshot_find_history_link",
        ok: Boolean(historyLink),
        durationMs: Math.max(1, Math.round(performance.now() - tSnap)),
        url: redactUrl(snap.url),
        detail: historyLink
          ? `${historyLink.ref} "${historyLink.name ?? ""}" (${historyLink.href ?? ""})`
          : "no Release history link found",
      });
      if (!historyLink) {
        throw new Error("Could not find PyPI Release history link in snapshot");
      }

      const tClick = performance.now();
      const clickReceipt = await session.act(
        {
          op: "click",
          target: historyLink.ref,
          snapshotId: snap.snapshotId,
          timeoutMs: Math.min(timeoutMs, 10_000),
        },
        { settle: true },
      );
      steps.push({
        step: "click_release_history",
        ok: clickReceipt.ok,
        durationMs: Math.max(1, Math.round(performance.now() - tClick)),
        url: redactUrl(clickReceipt.url),
        effect: clickReceipt.effect,
        ...(clickReceipt.error ? { error: clickReceipt.error } : {}),
      });
      if (!clickReceipt.ok) {
        throw new Error(clickReceipt.error ?? `PyPI click failed (${clickReceipt.effect})`);
      }

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const hasHistory =
        (probe.url.includes("#history") ||
          probe.url.includes("#files") ||
          /release history/i.test(probe.sample)) &&
        probe.len >= 200;
      steps.push({
        step: "verify_release_history",
        ok: hasHistory,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url),
        detail: `textLen=${probe.len}`,
        ...(!hasHistory ? { error: "Release history section not verified" } : {}),
      });
      if (!hasHistory) {
        throw new Error(`PyPI release history verification failed (url=${redactUrl(probe.url)})`);
      }
    },
  },
  {
    flowId: "wikipedia-search",
    name: "Wikipedia: Main Page -> Vector 2022 search -> article",
    startUrl: "https://en.wikipedia.org/wiki/Main_Page",
    async run(session, timeoutMs, steps) {
      const tSnap = performance.now();
      const snap = await session.snapshot({ maxNodes: 250 });
      const searchBox =
        findFirstMatchingNode(
          snap,
          (n) =>
            n.tag === "input" &&
            (n.role === "searchbox" || n.role === "combobox" || n.role === "textbox") &&
            /search/i.test(`${n.name ?? ""} ${n.placeholder ?? ""}`) &&
            (n.rect?.width ?? 0) > 0 &&
            (n.rect?.height ?? 0) > 0,
        ) ??
        findFirstMatchingNode(
          snap,
          (n) => n.tag === "input" && (n.role === "searchbox" || n.role === "combobox"),
        );
      steps.push({
        step: "snapshot_find_search",
        ok: Boolean(searchBox),
        durationMs: Math.max(1, Math.round(performance.now() - tSnap)),
        url: redactUrl(snap.url),
        detail: searchBox
          ? `${searchBox.ref} role=${searchBox.role} "${searchBox.name ?? searchBox.placeholder ?? ""}"`
          : "no Wikipedia search input found",
      });
      if (!searchBox) {
        throw new Error("Could not find Wikipedia search input in snapshot");
      }

      const tSubmit = performance.now();
      const batch = await session.run(
        [
          { op: "fill", target: searchBox.ref, value: "HTTP/2", timeoutMs: Math.min(timeoutMs, 10_000) },
          { op: "press", key: "Enter", target: searchBox.ref, timeoutMs: Math.min(timeoutMs, 10_000) },
        ],
        { snapshotId: snap.snapshotId, settle: true, settleMaxMs: 4_000 },
      );
      steps.push({
        step: "fill_and_submit_search",
        ok: batch.ok,
        durationMs: Math.max(1, Math.round(performance.now() - tSubmit)),
        url: redactUrl(batch.url),
        effect: batch.effect,
        detail: batch.steps.map((s) => `${s.op}:${s.effect ?? (s.ok ? "ok" : "fail")}`).join(", "),
        ...(!batch.ok ? { error: batch.steps.find((s) => !s.ok)?.error ?? "search batch failed" } : {}),
      });
      if (!batch.ok) {
        throw new Error(batch.steps.find((s) => !s.ok)?.error ?? "Wikipedia fill+Enter batch failed");
      }

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const articleEval = await session
        .act({
          op: "eval",
          fn: `(() => {
            const heading = (document.querySelector("#firstHeading")?.textContent || "").trim();
            const contentRoot = document.querySelector("#mw-content-text .mw-parser-output") || document.querySelector("#mw-content-text");
            const articleTextLen = ((contentRoot?.innerText || "").replace(/\\s+/g, " ").trim()).length;
            const isSearchResults = Boolean(document.querySelector(".searchresults, .mw-search-results")) || /Special:Search/i.test(location.href);
            return { heading, articleTextLen, isSearchResults };
          })()`,
        })
        .catch(() => ({ value: undefined }));
      const articleInfo = articleEval.value as
        | { heading?: string; articleTextLen?: number; isSearchResults?: boolean }
        | undefined;
      const heading = articleInfo?.heading ?? "";
      const articleTextLen = articleInfo?.articleTextLen ?? 0;
      const isSearchResults = Boolean(articleInfo?.isSearchResults);
      const loadedArticle =
        Boolean(probe.url) &&
        !probe.url.endsWith("/wiki/Main_Page") &&
        !isSearchResults &&
        /http\/2/i.test(heading) &&
        articleTextLen >= 300;
      steps.push({
        step: "verify_article_loaded",
        ok: loadedArticle,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url),
        detail: `heading="${heading.slice(0, 60)}" articleLen=${articleTextLen} isSearch=${isSearchResults}`,
        ...(!loadedArticle
          ? {
              error: `Did not load HTTP/2 article (url=${redactUrl(probe.url)}, heading="${heading}", articleLen=${articleTextLen}, isSearch=${isSearchResults})`,
            }
          : {}),
      });
      if (!loadedArticle) {
        throw new Error(
          `Wikipedia search did not load HTTP/2 article (url=${redactUrl(probe.url)}, heading="${heading}", isSearch=${isSearchResults})`,
        );
      }
    },
  },
  {
    flowId: "github-issues",
    name: "GitHub: firecracker -> /issues -> open issue",
    startUrl: "https://github.com/firecracker-microvm/firecracker",
    async run(session, timeoutMs, steps) {
      const tSnap1 = performance.now();
      const repoSnap = await session.snapshot({ maxNodes: 300 });
      const issuesTab = findFirstMatchingNode(
        repoSnap,
        (n) =>
          n.role === "link" &&
          typeof n.href === "string" &&
          /\/firecracker-microvm\/firecracker\/issues\/?$/.test(n.href) &&
          (n.rect?.width ?? 0) > 0 &&
          (n.rect?.height ?? 0) > 0,
      );
      steps.push({
        step: "snapshot_find_issues_tab",
        ok: Boolean(issuesTab),
        durationMs: Math.max(1, Math.round(performance.now() - tSnap1)),
        url: redactUrl(repoSnap.url),
        detail: issuesTab
          ? `${issuesTab.ref} "${issuesTab.name ?? ""}" (${issuesTab.href ?? ""})`
          : "no Issues tab found",
      });
      if (!issuesTab) {
        throw new Error("Could not find GitHub Issues link in snapshot");
      }

      const tClickIssues = performance.now();
      const issuesClick = await session.act(
        {
          op: "click",
          target: issuesTab.ref,
          snapshotId: repoSnap.snapshotId,
          timeoutMs: Math.min(timeoutMs, 10_000),
        },
        { settle: true, settleMaxMs: 4_000 },
      );
      steps.push({
        step: "click_issues_tab",
        ok: issuesClick.ok,
        durationMs: Math.max(1, Math.round(performance.now() - tClickIssues)),
        url: redactUrl(issuesClick.url),
        effect: issuesClick.effect,
        ...(issuesClick.error ? { error: issuesClick.error } : {}),
      });
      if (!issuesClick.ok) {
        throw new Error(issuesClick.error ?? `GitHub Issues click failed (${issuesClick.effect})`);
      }

      // Wait briefly for GitHub's SPA issues list to render links if needed
      await session
        .act({
          op: "waitFor",
          selector: 'a[href*="/firecracker-microvm/firecracker/issues/"]',
          timeoutMs: Math.min(timeoutMs, 6_000),
        })
        .catch(() => undefined);

      const tSnap2 = performance.now();
      const issuesSnap = await session.snapshot({ maxNodes: 350 });
      const issueLink = findFirstMatchingNode(
        issuesSnap,
        (n) =>
          n.role === "link" &&
          typeof n.href === "string" &&
          /\/firecracker-microvm\/firecracker\/issues\/\d+$/.test(n.href) &&
          (n.rect?.width ?? 0) > 0 &&
          (n.rect?.height ?? 0) > 0,
      );
      steps.push({
        step: "snapshot_find_issue_item",
        ok: Boolean(issueLink),
        durationMs: Math.max(1, Math.round(performance.now() - tSnap2)),
        url: redactUrl(issuesSnap.url),
        detail: issueLink
          ? `${issueLink.ref} "${(issueLink.name ?? "").slice(0, 60)}" (${issueLink.href ?? ""})`
          : "no issue item link found",
      });
      if (!issueLink) {
        throw new Error("Could not find an individual GitHub issue link in /issues snapshot");
      }

      const tClickIssue = performance.now();
      const issueClick = await session.act(
        {
          op: "click",
          target: issueLink.ref,
          snapshotId: issuesSnap.snapshotId,
          timeoutMs: Math.min(timeoutMs, 10_000),
        },
        { settle: true, settleMaxMs: 4_000 },
      );
      steps.push({
        step: "click_issue_item",
        ok: issueClick.ok,
        durationMs: Math.max(1, Math.round(performance.now() - tClickIssue)),
        url: redactUrl(issueClick.url),
        effect: issueClick.effect,
        ...(issueClick.error ? { error: issueClick.error } : {}),
      });
      if (!issueClick.ok) {
        throw new Error(issueClick.error ?? `GitHub issue click failed (${issueClick.effect})`);
      }

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const onIssueDetail =
        /\/firecracker-microvm\/firecracker\/issues\/\d+/.test(probe.url) && probe.len >= 200;
      steps.push({
        step: "verify_issue_detail",
        ok: onIssueDetail,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url),
        detail: `title="${probe.title.slice(0, 60)}" textLen=${probe.len}`,
        ...(!onIssueDetail ? { error: `Expected issue detail page, got ${redactUrl(probe.url)}` } : {}),
      });
      if (!onIssueDetail) {
        throw new Error(`GitHub issue detail verification failed (url=${redactUrl(probe.url)})`);
      }
    },
  },
];

async function executeInteractiveFlowWithFailover(params: {
  browser: ReturnType<typeof createBrowser>;
  flow: LiveFlowSpec;
  renderProfile: RenderProfile;
  timeoutMs: number;
  pool: UpstreamProxyPool | null;
  seenPids: Set<number>;
  allowLoopbackOrigins?: readonly string[];
}): Promise<LiveFlowResult> {
  const { browser, flow, renderProfile, timeoutMs, pool, seenPids, allowLoopbackOrigins } = params;

  return withExitFailover<LiveFlowResult, LiveFlowAttemptRecord>(
    pool,
    { url: flow.startUrl },
    async ({ attemptIdx, activeExit, exitsTried, attemptRecords }) => {
      const started = performance.now();
      const steps: LiveFlowStepResult[] = [];
      let session: BrowserSession | null = null;

      try {
        let navError: string | undefined;
        let httpStatus: number | undefined;
        let finalUrl: string | undefined;
        let handoff: HandoffDetection | undefined;

        try {
          session = await browser.open({
            principalId: `live-flow-${flow.flowId}-${attemptIdx}`,
            renderProfile,
            ttlMs: Math.max(45_000, timeoutMs * 3),
            ...(activeExit ? { upstreamProxy: activeExit.config } : {}),
            egressPolicy: {
              allowPublicInternet: true,
              ...(allowLoopbackOrigins && allowLoopbackOrigins.length > 0
                ? { allowLoopbackOrigins: [...allowLoopbackOrigins] }
                : {}),
              followOffsiteRedirects: true,
            },
          });
        } catch (err) {
          navError = sanitizeLiveError(err);
        }

        const tGoto = performance.now();
        if (session && !navError) {
          try {
            const nav = await session.goto(flow.startUrl, {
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
            navError = sanitizeLiveError(err);
          }
        }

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

        const rateLimited = isRetryableRateLimit(httpStatus, handoff);
        const tunnelError = isRetryableTunnelError(navError);
        const challengeGated = Boolean(handoff?.needed && handoff.reason === "interactive_challenge");

        let flowError: string | undefined = navError;
        let classification: LiveFlowClassification = "failed";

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
            flowError = sanitizeLiveError(err);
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
          const probe = await readPageTextProbe(session);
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

        const result: LiveFlowResult = {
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
          ...(handoff ? { handoff: summarizeHandoff(handoff) } : {}),
          steps,
          ...(flowError ? { error: flowError } : {}),
        };

        const disposition: ExitAttemptDisposition =
          classification === "http_429_rate_limit"
            ? { kind: "rate_limit" }
            : tunnelError || isRetryableTunnelError(flowError)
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
  flows?: readonly LiveFlowSpec[];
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
): Promise<LiveWebDiagnosticReport> {
  const cohort: EgressTier = options.cohort ?? "direct";
  const resolvedPool = resolveLiveProxyPoolFromEnv(cohort, options.env ?? process.env);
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
  const attempts: LiveWebVisitResult[] = [];
  let tlsReality: TlsRealityProbe = { ok: false };
  let flowsSummary: LiveFlowsSummary | undefined;

  try {
    if (!options.skipTlsProbe) {
      tlsReality = await runTlsRealityProbes(browser, renderProfile, timeoutMs, seenPids, defaultExit);
    }

    const modes = compareAssetStrip ? [false, true] : [false];
    for (const site of selectedSites) {
      // Round-robin exit assignment per site so unstripped/stripped compare apples-to-apples
      // while load distributes evenly across all configured static ISP exits.
      let siteExit = resolvedPool.pool ? resolvedPool.pool.select({ domain: site.url }) : null;
      for (const assetStrip of modes) {
        const result = await executeSiteVisitWithFailover({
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
      const flowResults: LiveFlowResult[] = [];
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

  const unstrippedCounts = emptyClassificationCounts();
  const strippedCounts = emptyClassificationCounts();
  for (const row of attempts) {
    if (row.assetStrip) strippedCounts[row.classification] += 1;
    else unstrippedCounts[row.classification] += 1;
  }

  const report: LiveWebDiagnosticReport = {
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
    assetStripSavings: summarizeLiveWebSavings(attempts),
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

export function formatLiveWebMarkdown(report: LiveWebDiagnosticReport): string {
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
    `## Asset Stripping Savings (${sav.pairedSites} paired sites)`,
    `- Observed usable rate: ${(sav.observedUsableRate.unstripped * 100).toFixed(1)}% (unstripped) | ${(sav.observedUsableRate.stripped * 100).toFixed(1)}% (stripped)`,
    `- Mean billed bytes/task: **${sav.meanBilledBytesUnstripped}** (unstripped) -> **${sav.meanBilledBytesStripped}** (stripped) | **${sav.byteSavingsPct}% saved** (${sav.savedBytesPerTaskMean} B/task)`,
    `- Median billed bytes/task: **${sav.medianBilledBytesUnstripped}** (unstripped) -> **${sav.medianBilledBytesStripped}** (stripped)`,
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
