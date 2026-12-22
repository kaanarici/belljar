import { debuglog } from "node:util";
import { BelljarError } from "./errors.ts";

export type StrippableResourceType = "image" | "media" | "font";

export type ResourceType =
  | "document"
  | "xhr"
  | "fetch"
  | "script"
  | "stylesheet"
  | "image"
  | "font"
  | "media"
  | "tunnel"
  | "other";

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
  allowedOrigins?: string[];
  allowedHosts?: string[];
  /**
   * Allow any public HTTP/HTTPS origin while STILL strictly blocking private, loopback,
   * link-local, and cloud metadata (`169.254.169.254`) IP ranges before and after DNS resolution.
   */
  allowPublicInternet?: boolean;
  allowLoopbackOrigins?: string[];
  allowPrivateIps?: boolean;
  spkiPins?: string[];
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
  const within = (child: readonly string[] | undefined, base: readonly string[] | undefined) =>
    (child ?? []).every((v) => base?.includes(v));
  const widened = (
    [
      ["allowPublicInternet", !requested.allowPublicInternet || Boolean(parent.allowPublicInternet)],
      ["allowPrivateIps", !requested.allowPrivateIps || Boolean(parent.allowPrivateIps)],
      [
        "followOffsiteRedirects",
        parent.followOffsiteRedirects !== false || requested.followOffsiteRedirects !== true,
      ],
      ["readOnly", !parent.readOnly || requested.readOnly !== false],
      [
        "allowedOrigins",
        Boolean(parent.allowPublicInternet) || within(requested.allowedOrigins, parent.allowedOrigins),
      ],
      [
        "allowedHosts",
        Boolean(parent.allowPublicInternet) || within(requested.allowedHosts, parent.allowedHosts),
      ],
      ["allowLoopbackOrigins", within(requested.allowLoopbackOrigins, parent.allowLoopbackOrigins)],
      // Each pin makes Chrome skip certificate errors for that key, so a pin the parent lacks widens trust.
      ["spkiPins", within(requested.spkiPins, parent.spkiPins)],
    ] as const
  ).filter(([, ok]) => !ok);
  if (widened.length > 0) {
    throw new Error(
      `egressPolicy may only narrow the source policy (widens ${widened.map(([k]) => k).join(", ")})`,
    );
  }
  const maxBytes =
    parent.maxBytes === undefined
      ? requested.maxBytes
      : Math.min(parent.maxBytes, requested.maxBytes ?? parent.maxBytes);
  const strip = new Set([...(parent.stripResourceTypes ?? []), ...(requested.stripResourceTypes ?? [])]);
  const spkiPins = requested.spkiPins?.length ? requested.spkiPins : parent.spkiPins;
  return structuredClone({
    ...requested,
    ...(parent.followOffsiteRedirects === false ? { followOffsiteRedirects: false } : {}),
    ...(parent.readOnly || requested.readOnly ? { readOnly: true } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(strip.size > 0 ? { stripResourceTypes: [...strip] } : {}),
    ...(spkiPins?.length ? { spkiPins } : {}),
  });
}

export function formatEgressRefusedMessage(url: string, reason: string): string {
  let origin = url;
  try {
    origin = new URL(url).origin;
  } catch {
    // keep raw url when unparseable

    debuglog("belljar")("egress-policy: Could not parse refused origin");
  }
  if (reason === "origin_not_allowed") {
    return `${origin} is not in this session's allow list (origin_not_allowed); pass open({ allow: ["${origin}"] }) or open({ allow: ["*"] }) for public internet`;
  }
  if (reason === "ssrf_private_ip_blocked" || reason === "ssrf_non_loopback_resolved") {
    return `${url} was refused (${reason}): private, loopback, link-local, and cloud metadata IPs are blocked even with allow: ["*"]`;
  }
  if (reason === "redirect_origin_not_allowed") {
    return `${url} was refused by egress policy (${reason}): it redirects to an address that is not in this session's allow list`;
  }
  return `${url} was refused by egress policy (${reason})`;
}

export class EgressRefusedError extends BelljarError {
  readonly code = "EGRESS_REFUSED";
  readonly outcome = "egress_refused" as const;
  readonly url: string;
  readonly reason: string;

  constructor(url: string, reason: string, detail?: string) {
    super(detail ?? formatEgressRefusedMessage(url, reason));
    this.name = "EgressRefusedError";
    this.url = url;
    this.reason = reason;
  }
}

export function createEmptyResourceByteMap(): Record<ResourceType, number> {
  return {
    document: 0,
    xhr: 0,
    fetch: 0,
    script: 0,
    stylesheet: 0,
    image: 0,
    font: 0,
    media: 0,
    tunnel: 0,
    other: 0,
  };
}
