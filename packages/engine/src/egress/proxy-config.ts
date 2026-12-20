// SPDX-License-Identifier: Apache-2.0
import net from "node:net";
import { debuglog } from "node:util";
import type { EgressTier, UpstreamProxyConfig } from "@belljar/contracts";
import { parseIpv6Bytes } from "./ip.ts";

export interface ParsedUpstreamProxy {
  readonly protocol: "http:" | "https:";
  readonly hostname: string;
  readonly port: number;
  readonly proxyAuthHeader?: string;
  readonly tier: EgressTier;
  readonly costUsdPerGb: number;
  readonly label: string;
  readonly allowUpstreamHostnameResolution: boolean;
  readonly fallbackProxies?: readonly ParsedUpstreamProxy[];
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
): ParsedUpstreamProxy {
  let parsed: URL;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new Error("Invalid upstreamProxy URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Unsupported upstreamProxy protocol (expected http: or https:)");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new Error("Invalid upstreamProxy URL");
  }
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("Invalid upstreamProxy port");
  }

  let proxyAuthHeader: string | undefined;
  if (parsed.username || parsed.password) {
    const user = decodeURIComponent(parsed.username);
    const pass = decodeURIComponent(parsed.password);
    proxyAuthHeader = `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
  }

  const costUsdPerGb =
    config.costUsdPerGb !== undefined && Number.isFinite(config.costUsdPerGb) && config.costUsdPerGb >= 0
      ? config.costUsdPerGb
      : 0;

  const fallbackProxies =
    allowFallbacks && config.fallbackProxies && config.fallbackProxies.length > 0
      ? config.fallbackProxies.map((fb) => parseUpstreamProxyConfig(fb, false))
      : undefined;

  return {
    protocol: parsed.protocol,
    hostname,
    port,
    ...(proxyAuthHeader ? { proxyAuthHeader } : {}),
    tier: config.tier,
    costUsdPerGb,
    label: sanitizeEgressLabel(config.label, config.tier),
    allowUpstreamHostnameResolution: Boolean(config.allowUpstreamHostnameResolution),
    ...(fallbackProxies && fallbackProxies.length > 0 ? { fallbackProxies } : {}),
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
    .replace(/https?:\/\/[^@\s]+@[^\s]+/gi, "[REDACTED_URL]")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [REDACTED]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[REDACTED_IP]")
    .trim()
    .slice(0, 80);
  return cleaned || "domain_blocked";
}

function parseProxyToken(rawToken: string): { url: string; vendor?: string } | null {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;

  const leadingVendor = /^vendor=([^\s|;:=]+)[\s|;:=]+(https?:\/\/.+)$/i.exec(trimmed);
  if (leadingVendor?.[1] && leadingVendor[2]) {
    const vendor = sanitizeVendorName(leadingVendor[1]);
    return { url: leadingVendor[2].trim(), ...(vendor ? { vendor } : {}) };
  }

  const shorthandVendor = /^([a-zA-Z0-9._-]+)=(https?:\/\/.+)$/.exec(trimmed);
  if (shorthandVendor?.[1] && shorthandVendor[2] && shorthandVendor[1].toLowerCase() !== "vendor") {
    const vendor = sanitizeVendorName(shorthandVendor[1]);
    return { url: shorthandVendor[2].trim(), ...(vendor ? { vendor } : {}) };
  }

  const trailingVendor = /^(https?:\/\/\S+?)[\s|;]+vendor=([^\s|;]+)$/i.exec(trimmed);
  if (trailingVendor?.[1] && trailingVendor[2]) {
    const vendor = sanitizeVendorName(trailingVendor[2]);
    return { url: trailingVendor[1].trim(), ...(vendor ? { vendor } : {}) };
  }

  const hashVendor = /^(https?:\/\/[^#\s]+)#vendor=([^\s#&]+)$/i.exec(trimmed);
  if (hashVendor?.[1] && hashVendor[2]) {
    const vendor = sanitizeVendorName(hashVendor[2]);
    return { url: hashVendor[1].trim(), ...(vendor ? { vendor } : {}) };
  }

  return { url: trimmed };
}

/**
 * Parses one or more HTTP/HTTPS upstream proxy URLs from JSON array (strings or `{ url, vendor? }` objects)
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
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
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
        allowUpstreamHostnameResolution: options.allowUpstreamHostnameResolution ?? false,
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
