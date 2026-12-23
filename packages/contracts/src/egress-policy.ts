import { isLoopbackHost } from "./ip.ts";

export type StrippableResourceType = "image" | "media" | "font";

export const RESOURCE_TYPES = [
  "document",
  "xhr",
  "fetch",
  "script",
  "stylesheet",
  "image",
  "font",
  "media",
  "tunnel",
  "other",
] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

export type EgressTier = "direct" | "isp" | "residential";

/** Per-domain upstream proxy routing rule (`domainPattern`: exact host, `*.example.com`, or `*`). */
export interface ProxyRouteRule {
  readonly domainPattern: string;
  /** Upstream proxy to use for matching destinations, or `"direct"` to bypass the default upstream proxy. */
  readonly proxy: UpstreamProxyConfig | "direct";
}

export interface UpstreamProxyConfig {
  url: string;
  tier: EgressTier;
  costUsdPerGb?: number;
  label?: string;
  /** Optional ISO country or region code of the proxy exit (e.g. "US", "US-NY", "DE", "GB", "JP") for automatic persona geo matching. */
  geo?: string;
  /** Optional IANA time zone override matching the proxy exit (e.g. "Europe/Berlin"). */
  timeZone?: string;
  /** Optional BCP-47 locale override matching the proxy exit (e.g. "de-DE"). */
  locale?: string;
  /**
   * Opt-in bounded exit geo probe through this upstream proxy when no explicit `geo`/`timeZone` or
   * username/label tag is present. Cached in memory with in-flight deduplication; fails open to `{}`.
   */
  probeGeo?: boolean;
  /** Timeout in milliseconds for `probeGeo` (default 3,000 ms, capped at 10,000 ms). */
  probeTimeoutMs?: number;
  allowUpstreamHostnameResolution?: boolean;
  /** Optional ordered fallback upstream proxies used automatically when the primary proxy refuses CONNECT (403/522/502). */
  fallbackProxies?: readonly UpstreamProxyConfig[];
  /** Optional ordered per-domain routing rules; first match wins, falling back to this proxy. */
  routes?: readonly ProxyRouteRule[];
}

export interface EgressMeteringStats {
  tier: EgressTier;
  egressLabel: string;
  costUsdPerGb: number;
  ingressBytes: number;
  egressBytes: number;
  totalBilledBytes: number;
  blockedRequests: number;
  strippedRequests: number;
  strippedBytesEstimate: number;
  estimatedTrafficCostUsd: number;
  estimatedSavedTrafficCostUsd: number;
  bytesByResourceType: Record<ResourceType, number>;
  /** Number of upstream proxy CONNECT failovers (e.g. residential CONNECT 403/522 -> ISP fallback). */
  proxyFailovers?: number;
  /** Redacted label of the fallback proxy exit used on failover (never a URL or IP). */
  failoverTargetLabel?: string;
  /** Sanitized triggering refusal reasons (e.g. `upstream_proxy_connect_403`, `upstream_proxy_connect_522`). */
  failoverReasons?: readonly string[];
  /** Number of oldest network receipts evicted after hitting the per-lease ring buffer cap. */
  droppedReceipts?: number;
  /** Number of mid-session upstream proxy rotations performed on this lease. */
  proxyRotations?: number;
}

export interface EgressPolicy {
  allowedOrigins?: readonly string[];
  allowedHosts?: string[];
  /**
   * Allow any public HTTP/HTTPS origin while STILL strictly blocking private, loopback,
   * link-local, and cloud metadata (`169.254.169.254`) IP ranges before and after DNS resolution.
   */
  allowPublicInternet?: boolean;
  allowLoopbackOrigins?: readonly string[];
  allowPrivateIps?: boolean;
  spkiPins?: readonly string[];
  stripResourceTypes?: StrippableResourceType[];
  maxBytes?: number;
  /**
   * A redirect to another origin is followed when the policy lets the session's own requests go there (the default).
   * `false` refuses every such redirect, except from a site's http address to its own https one.
   */
  followOffsiteRedirects?: boolean;
  /**
   * Refuse every request whose method is not GET, HEAD or OPTIONS, and every WebSocket upgrade.
   * Enforced by the egress broker and by the browser's request interception before any navigation.
   * Side-effecting GETs (`/logout`, `/unsubscribe?t=`) are NOT blocked.
   */
  readOnly?: boolean;
}

/** Request methods a `readOnly` egress policy lets through. */
export const READ_ONLY_EGRESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** Receipt/refusal reason recorded when a `readOnly` policy blocks a write or WebSocket. */
export const READ_ONLY_EGRESS_BLOCKED = "readonly_egress_blocked";

/** Returns `requested` with the parent's restrictions kept; throws if it would allow anything the parent refuses. */
export function narrowEgressPolicy(parent: EgressPolicy, requested?: EgressPolicy): EgressPolicy {
  if (!requested) return structuredClone(parent);
  const isWider = (field: "allowPublicInternet" | "allowPrivateIps") => requested[field] && !parent[field];
  const hasMore = (field: "allowedOrigins" | "allowedHosts" | "allowLoopbackOrigins" | "spkiPins") =>
    requested[field]?.some((one) => !parent[field]?.includes(one));
  const isOpen = parent.allowPublicInternet;
  const widened = Object.entries({
    allowPublicInternet: isWider("allowPublicInternet"),
    allowPrivateIps: isWider("allowPrivateIps"),
    followOffsiteRedirects: parent.followOffsiteRedirects === false && requested.followOffsiteRedirects,
    readOnly: parent.readOnly && requested.readOnly === false,
    allowedOrigins: !isOpen && hasMore("allowedOrigins"),
    allowedHosts: !isOpen && hasMore("allowedHosts"),
    allowLoopbackOrigins: hasMore("allowLoopbackOrigins"),
    // With a pin Chrome accepts any certificate that has its key, so another one means more trust.
    spkiPins: hasMore("spkiPins"),
  }).flatMap(([field, isWidened]) => (isWidened ? field : []));
  if (widened.length)
    throw new Error(`egressPolicy may only narrow the source policy (widens ${widened.join(", ")})`);
  const { maxBytes = Number.POSITIVE_INFINITY, stripResourceTypes = [] } = parent;
  const most = Math.min(maxBytes, requested.maxBytes ?? maxBytes);
  const stripped = [...new Set([...stripResourceTypes, ...(requested.stripResourceTypes ?? [])])];
  return structuredClone({
    ...requested,
    followOffsiteRedirects:
      parent.followOffsiteRedirects === false ? false : requested.followOffsiteRedirects,
    readOnly: parent.readOnly || requested.readOnly || undefined,
    maxBytes: Number.isFinite(most) ? most : undefined,
    stripResourceTypes: stripped.length ? stripped : undefined,
    spkiPins: requested.spkiPins?.length ? requested.spkiPins : parent.spkiPins,
  });
}

/** Whether a name led nowhere. Nobody refused anything then. */
export const isDnsFailure = (reason = ""): boolean => /^dns_/.test(reason);
/** DNS also says so on a machine without a network or with too much to do, so nobody is told that there is no such site. */
export function noSiteAt(url: string, reason: string): string {
  const host = URL.parse(url)?.hostname ?? url;
  return reason === "dns_unavailable"
    ? `no answer from DNS about ${host}, asked twice (${reason}). Try again`
    : `DNS found no address for ${host}, asked twice (${reason}). Check the spelling, and that the machine with the browser is online. If both are right, try again`;
}

/** What happened, in no client's language. What to do about it is `adviceFor`. */
export function formatEgressRefusedMessage(url: string, reason: string): string {
  const origin = URL.parse(url)?.origin ?? url;
  if (isDnsFailure(reason)) return `${url} did not load: ${noSiteAt(url, reason)}`;
  if (reason === "origin_not_allowed")
    return `${origin} is not in this session's allow list (origin_not_allowed)`;
  if (reason === "ssrf_private_ip_blocked" && isLoopbackHost(URL.parse(url)?.hostname ?? ""))
    return `${origin} is on this machine and not in this session's allow list (${reason})`;
  if (reason === "ssrf_private_ip_blocked" || reason === "ssrf_non_loopback_resolved")
    return `${url} was refused (${reason}): private, loopback, link-local, and cloud metadata addresses stay blocked, also when every site is allowed`;
  const why =
    reason === "redirect_origin_not_allowed"
      ? ": it redirects to an address that is not in this session's allow list"
      : "";
  return `${url} was refused by egress policy (${reason})${why}`;
}

export const createEmptyResourceByteMap = (): Record<ResourceType, number> =>
  Object.fromEntries(RESOURCE_TYPES.map((type) => [type, 0])) as Record<ResourceType, number>;
