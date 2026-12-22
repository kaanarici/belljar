// SPDX-License-Identifier: Apache-2.0
import type { EgressTier, ProxyRouteRule, UpstreamProxyConfig } from "@belljar/contracts";
import { normalizeProxyDomainPattern, PROXY_ROUTE_MAX_RULES } from "@belljar/contracts/proxy";

export type UpstreamProxyProtocol = "http:" | "https:" | "socks5:" | "socks5h:";

export interface PinnedProxyAddress {
  readonly ip: string;
  readonly family: 4 | 6;
}

export type PinnedProxyHostMap = ReadonlyMap<string, PinnedProxyAddress>;

export interface ParsedProxyRouteRule {
  readonly domainPattern: string;
  readonly proxy: ParsedUpstreamProxy | "direct";
}

export interface ParsedUpstreamProxy {
  readonly protocol: UpstreamProxyProtocol;
  readonly hostname: string;
  readonly port: number;
  /** Validated IP address pinned at admission/rotation time to prevent DNS-rebinding TOCTOU. */
  readonly pinnedAddress?: PinnedProxyAddress;
  /** HTTP(S) proxies only: `Basic` credentials for `Proxy-Authorization`. */
  readonly proxyAuthHeader?: string;
  /** SOCKS5 proxies only: RFC 1929 username/password. */
  readonly socksAuth?: { readonly username: string; readonly password: string };
  readonly tier: EgressTier;
  readonly costUsdPerGb: number;
  readonly label: string;
  readonly allowUpstreamHostnameResolution: boolean;
  readonly fallbackProxies?: readonly ParsedUpstreamProxy[];
  readonly routes?: readonly ParsedProxyRouteRule[];
}

const PROXY_PROTOCOLS = new Set<string>(["http:", "https:", "socks5:", "socks5h:"]);
const DEFAULT_PROXY_PORTS: Record<UpstreamProxyProtocol, number> = {
  "http:": 80,
  "https:": 443,
  "socks5:": 1080,
  "socks5h:": 1080,
};

function isProxyProtocol(protocol: string): protocol is UpstreamProxyProtocol {
  return PROXY_PROTOCOLS.has(protocol);
}

/** Parses route rules once so request handling never re-parses proxy URLs. Throws on an invalid pattern. */
export function parseProxyRoutes(
  routes: readonly ProxyRouteRule[] | undefined,
  pinnedProxyHosts?: PinnedProxyHostMap,
): ParsedProxyRouteRule[] {
  if (!routes || routes.length === 0) return [];
  if (routes.length > PROXY_ROUTE_MAX_RULES) {
    throw new RangeError(`proxy routes exceed maximum of ${PROXY_ROUTE_MAX_RULES} rules`);
  }
  return routes.map((rule) => {
    const domainPattern = normalizeProxyDomainPattern(rule.domainPattern);
    if (!domainPattern) throw new Error("Invalid proxy route domainPattern");
    return {
      domainPattern,
      proxy:
        rule.proxy === "direct" ? "direct" : parseUpstreamProxyConfig(rule.proxy, true, pinnedProxyHosts),
    };
  });
}

export const FAILOVER_CONNECT_STATUSES = new Set<number>([403, 502, 522]);

export function sanitizeEgressLabel(label: string | undefined, fallback: EgressTier): string {
  const trimmed = label?.trim();
  if (!trimmed) return fallback;
  if (trimmed.includes("://") || trimmed.includes("@")) return fallback;
  return trimmed;
}

export function parseUpstreamProxyConfig(
  config: UpstreamProxyConfig,
  allowFallbacks = true,
  pinnedProxyHosts?: PinnedProxyHostMap,
): ParsedUpstreamProxy {
  let parsed: URL;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new Error("Invalid upstreamProxy URL");
  }
  const protocol = parsed.protocol;
  if (!isProxyProtocol(protocol)) {
    throw new Error("Unsupported upstreamProxy protocol (expected http:, https:, socks5: or socks5h:)");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new Error("Invalid upstreamProxy URL");
  }
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : DEFAULT_PROXY_PORTS[protocol];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("Invalid upstreamProxy port");
  }

  const isSocks = protocol === "socks5:" || protocol === "socks5h:";
  let proxyAuthHeader: string | undefined;
  let socksAuth: { username: string; password: string } | undefined;
  if (parsed.username || parsed.password) {
    const user = decodeURIComponent(parsed.username);
    const pass = decodeURIComponent(parsed.password);
    if (isSocks) {
      if (Buffer.byteLength(user, "utf8") > 255 || Buffer.byteLength(pass, "utf8") > 255 || !user) {
        throw new Error(
          "Invalid upstreamProxy SOCKS5 credentials (1-255 byte username, <= 255 byte password)",
        );
      }
      socksAuth = { username: user, password: pass };
    } else {
      proxyAuthHeader = `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
    }
  }

  const costUsdPerGb =
    config.costUsdPerGb !== undefined && Number.isFinite(config.costUsdPerGb) && config.costUsdPerGb >= 0
      ? config.costUsdPerGb
      : 0;

  const fallbackProxies =
    allowFallbacks && config.fallbackProxies && config.fallbackProxies.length > 0
      ? config.fallbackProxies.map((fb) => parseUpstreamProxyConfig(fb, false, pinnedProxyHosts))
      : undefined;

  const routes = allowFallbacks ? parseProxyRoutes(config.routes, pinnedProxyHosts) : [];
  const pinnedAddress = pinnedProxyHosts?.get(hostname.toLowerCase());

  return {
    protocol,
    hostname,
    port,
    pinnedAddress,
    proxyAuthHeader,
    socksAuth,
    tier: config.tier,
    costUsdPerGb,
    label: sanitizeEgressLabel(config.label, config.tier),
    allowUpstreamHostnameResolution:
      protocol === "socks5h:" || Boolean(config.allowUpstreamHostnameResolution),
    ...(fallbackProxies && fallbackProxies.length > 0 ? { fallbackProxies } : {}),
    ...(routes.length > 0 ? { routes } : {}),
  };
}

export function sanitizeUpstreamErrorReason(err: Error, viaUpstreamProxy: boolean): string {
  if (!viaUpstreamProxy) return err.message;
  const msg = err.message.toLowerCase();
  if (msg.includes("timeout") || msg.includes("etimedout")) {
    return "upstream_proxy_timeout";
  }
  if (
    msg.includes("tls") ||
    msg.includes("ssl") ||
    msg.includes("cert") ||
    msg.includes("unable_to_verify") ||
    msg.includes("self_signed") ||
    msg.includes("eproto")
  ) {
    return "upstream_proxy_tls_error";
  }
  if (
    msg.includes("econnrefused") ||
    msg.includes("enotfound") ||
    msg.includes("ehostunreach") ||
    msg.includes("econnreset") ||
    msg.includes("socket hang up")
  ) {
    return "upstream_proxy_unreachable";
  }
  return "upstream_proxy_error";
}
