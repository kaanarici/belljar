// SPDX-License-Identifier: Apache-2.0
import net from "node:net";
import { debuglog } from "node:util";
import type { EgressTier, ProxyRouteRule, UpstreamProxyConfig } from "@belljar/contracts";
import { normalizeProxyDomainPattern, PROXY_ROUTE_MAX_RULES } from "@belljar/contracts/proxy";
import { parseIpv6Bytes } from "./ip.ts";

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
    ...(pinnedAddress ? { pinnedAddress } : {}),
    ...(proxyAuthHeader ? { proxyAuthHeader } : {}),
    ...(socksAuth ? { socksAuth } : {}),
    tier: config.tier,
    costUsdPerGb,
    label: sanitizeEgressLabel(config.label, config.tier),
    allowUpstreamHostnameResolution:
      protocol === "socks5h:" || Boolean(config.allowUpstreamHostnameResolution),
    ...(fallbackProxies && fallbackProxies.length > 0 ? { fallbackProxies } : {}),
    ...(routes.length > 0 ? { routes } : {}),
  };
}

export interface ParseUpstreamProxyPoolOptions {
  labelPrefix?: string;
  allowUpstreamHostnameResolution?: boolean;
  costUsdPerGb?: number;
}

export interface ParsedUpstreamProxyEntry extends UpstreamProxyConfig {
  /** Redacted vendor group identifier (sanitized `vendor=<name>` tag or opaque host group like `vendor-0`). */
  readonly vendor?: string;
}

const VALID_VENDOR_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function sanitizeVendorName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "vendor") return undefined;
  if (trimmed.includes("://") || trimmed.includes("@")) return undefined;
  if (net.isIP(trimmed) !== 0 || parseIpv6Bytes(trimmed) !== null) return undefined;
  if (!VALID_VENDOR_NAME_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

export function normalizeDomainKey(rawDomain: string): string | null {
  const trimmed = rawDomain.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let host = trimmed;
  if (host.includes("://")) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    host = host.split(/[/?#]/)[0] ?? "";
    if (!host || host.includes("@")) return null;
    if (host.startsWith("[")) {
      const closeIdx = host.indexOf("]");
      if (closeIdx === -1) return null;
      host = host.slice(1, closeIdx);
    } else {
      const colonIdx = host.indexOf(":");
      if (colonIdx !== -1 && host.indexOf(":", colonIdx + 1) === -1) {
        host = host.slice(0, colonIdx);
      }
    }
  }
  host = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host.startsWith("www.") && host.length > 4) {
    host = host.slice(4);
  }
  if (!host || host.includes("@") || /\s/.test(host)) return null;
  return host;
}

export function sanitizeBlockReason(reason: string): string {
  const cleaned = reason
    .replace(/(?:https?|socks5h?):\/\/[^@\s]+@[^\s]+/gi, "[REDACTED_URL]")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [REDACTED]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[REDACTED_IP]")
    .trim()
    .slice(0, 80);
  return cleaned || "domain_blocked";
}

function parseProxyToken(rawToken: string): { url: string; vendor?: string } | null {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;

  const leadingVendor = /^vendor=([^\s|;:=]+)[\s|;:=]+((?:https?|socks5h?):\/\/.+)$/i.exec(trimmed);
  if (leadingVendor?.[1] && leadingVendor[2]) {
    const vendor = sanitizeVendorName(leadingVendor[1]);
    return { url: leadingVendor[2].trim(), ...(vendor ? { vendor } : {}) };
  }

  const shorthandVendor = /^([a-zA-Z0-9._-]+)=((?:https?|socks5h?):\/\/.+)$/.exec(trimmed);
  if (shorthandVendor?.[1] && shorthandVendor[2] && shorthandVendor[1].toLowerCase() !== "vendor") {
    const vendor = sanitizeVendorName(shorthandVendor[1]);
    return { url: shorthandVendor[2].trim(), ...(vendor ? { vendor } : {}) };
  }

  const trailingVendor = /^((?:https?|socks5h?):\/\/\S+?)[\s|;]+vendor=([^\s|;]+)$/i.exec(trimmed);
  if (trailingVendor?.[1] && trailingVendor[2]) {
    const vendor = sanitizeVendorName(trailingVendor[2]);
    return { url: trailingVendor[1].trim(), ...(vendor ? { vendor } : {}) };
  }

  const hashVendor = /^((?:https?|socks5h?):\/\/[^#\s]+)#vendor=([^\s#&]+)$/i.exec(trimmed);
  if (hashVendor?.[1] && hashVendor[2]) {
    const vendor = sanitizeVendorName(hashVendor[2]);
    return { url: hashVendor[1].trim(), ...(vendor ? { vendor } : {}) };
  }

  return { url: trimmed };
}

/**
 * Parses one or more HTTP/HTTPS/SOCKS5/SOCKS5h upstream proxy URLs from JSON array (strings or `{ url, vendor? }` objects)
 * or comma/newline-separated text with optional `vendor=<name>` tags.
 * Labels and vendor group IDs are strictly redacted so hostnames, IPs, and credentials never appear in diagnostics.
 */
export function parseUpstreamProxyPool(
  raw: string | undefined,
  tier: EgressTier,
  options: ParseUpstreamProxyPoolOptions = {},
): ParsedUpstreamProxyEntry[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const labelPrefix = sanitizeEgressLabel(options.labelPrefix ?? `${tier}-exit`, tier);
  const candidates: Array<{ url: string; vendor?: string }> = [];

  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === "string") {
            const parsedToken = parseProxyToken(item);
            if (parsedToken) candidates.push(parsedToken);
          } else if (
            item &&
            typeof item === "object" &&
            typeof (item as { url?: unknown }).url === "string"
          ) {
            const obj = item as { url: string; vendor?: unknown };
            const parsedToken = parseProxyToken(obj.url);
            if (parsedToken) {
              const objVendor = typeof obj.vendor === "string" ? sanitizeVendorName(obj.vendor) : undefined;
              candidates.push({
                url: parsedToken.url,
                ...((objVendor ?? parsedToken.vendor) ? { vendor: objVendor ?? parsedToken.vendor } : {}),
              });
            }
          }
        }
      }
    } catch {
      return [];
    }
  } else {
    for (const token of trimmed.split(/[\r\n,]+/)) {
      const parsedToken = parseProxyToken(token);
      if (parsedToken) candidates.push(parsedToken);
    }
  }

  const seen = new Set<string>();
  const hostGroupByHostname = new Map<string, string>();
  const configs: ParsedUpstreamProxyEntry[] = [];
  for (const candidate of candidates) {
    const clean = candidate.url.trim();
    if (!clean || seen.has(clean)) continue;
    try {
      const parsed = new URL(clean);
      if (!isProxyProtocol(parsed.protocol)) continue;
      const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      if (!hostname) continue;
      seen.add(clean);
      const idx = configs.length;
      const explicitVendor = sanitizeVendorName(candidate.vendor);
      let vendor = explicitVendor;
      if (!vendor) {
        vendor = hostGroupByHostname.get(hostname);
        if (!vendor) {
          vendor = `vendor-${hostGroupByHostname.size}`;
          hostGroupByHostname.set(hostname, vendor);
        }
      }
      const label = explicitVendor ? `${labelPrefix}-${explicitVendor}-${idx}` : `${labelPrefix}-${idx}`;
      configs.push({
        url: clean,
        tier,
        label,
        vendor,
        allowUpstreamHostnameResolution:
          parsed.protocol === "socks5h:" || (options.allowUpstreamHostnameResolution ?? false),
        ...(options.costUsdPerGb !== undefined ? { costUsdPerGb: options.costUsdPerGb } : {}),
      });
    } catch {
      // ignore invalid entries

      debuglog("belljar")("proxy-config: Cannot parse proxy label");
    }
  }
  return configs;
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
