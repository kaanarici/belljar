// SPDX-License-Identifier: Apache-2.0
import net from "node:net";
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

function sanitizeVendorName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "vendor") return undefined;
  if (trimmed.includes("://") || trimmed.includes("@")) return undefined;
  if (net.isIP(trimmed) !== 0 || parseIpv6Bytes(trimmed) !== null) return undefined;
  if (!VALID_VENDOR_NAME_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeDomainKey(rawDomain: string): string | null {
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

function sanitizeBlockReason(reason: string): string {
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
    }
  }
  return configs;
}

export interface DomainBlockSummary {
  readonly domain: string;
  readonly reason: string;
  readonly cooldownRemainingMs: number;
}

export interface UpstreamProxyExitHealth {
  readonly exitIndex: number;
  readonly label: string;
  readonly vendor: string;
  readonly successes: number;
  readonly rateLimits: number;
  readonly tunnelErrors: number;
  readonly domainBlocks: number;
  readonly consecutiveFailures: number;
  readonly inCooldown: boolean;
  readonly activeDomainCooldowns?: readonly DomainBlockSummary[];
}

export interface SelectedProxyExit {
  readonly index: number;
  readonly label: string;
  readonly vendor: string;
  readonly config: UpstreamProxyConfig;
}

export interface SelectProxyExitOptions {
  domain?: string;
  excludeIndices?: ReadonlySet<number>;
  excludeVendors?: ReadonlySet<string>;
  /** When false, returns null instead of falling back to cooled/domain-blocked exits. Default: true. */
  allowCooledFallback?: boolean;
}

export interface RecordDomainBlockOptions {
  cooldownMs?: number;
  /** `"vendor"` (default) cools down all exits belonging to the same vendor for this domain; `"exit"` cools down only this exit. */
  scope?: "vendor" | "exit";
}

export interface UpstreamProxyPoolOptions {
  rateLimitCooldownMs?: number;
  tunnelErrorCooldownMs?: number;
  domainBlockCooldownMs?: number;
  now?: () => number;
}

interface DomainCooldownEntry {
  readonly reason: string;
  readonly cooldownUntilMs: number;
}

interface InternalExitState {
  readonly index: number;
  readonly label: string;
  readonly vendor: string;
  readonly config: UpstreamProxyConfig;
  successes: number;
  rateLimits: number;
  tunnelErrors: number;
  domainBlocks: number;
  consecutiveFailures: number;
  cooldownUntilMs: number;
}

const MAX_DOMAIN_COOLDOWNS_PER_BUCKET = 512;

/**
 * Health-aware round-robin upstream proxy pool with multi-vendor per-domain ASN/challenge cooldowns.
 * Keeps proxy URLs private inside `#exits` and exposes only redacted exit indices/labels/vendor IDs.
 */
export class UpstreamProxyPool {
  readonly #exits: InternalExitState[];
  private readonly rateLimitCooldownMs: number;
  private readonly tunnelErrorCooldownMs: number;
  private readonly domainBlockCooldownMs: number;
  private readonly now: () => number;
  private readonly vendorDomainCooldowns = new Map<string, Map<string, DomainCooldownEntry>>();
  private readonly exitDomainCooldowns = new Map<number, Map<string, DomainCooldownEntry>>();
  private nextCursor = 0;

  constructor(exits: readonly ParsedUpstreamProxyEntry[], options: UpstreamProxyPoolOptions = {}) {
    this.rateLimitCooldownMs = Math.max(0, options.rateLimitCooldownMs ?? 60_000);
    this.tunnelErrorCooldownMs = Math.max(0, options.tunnelErrorCooldownMs ?? 30_000);
    this.domainBlockCooldownMs = Math.max(0, options.domainBlockCooldownMs ?? 300_000);
    this.now = options.now ?? (() => Date.now());
    const hostGroupByHostname = new Map<string, string>();
    this.#exits = exits.map((config, index) => {
      const safeLabel = sanitizeEgressLabel(config.label, config.tier) || `${config.tier}-exit-${index}`;
      let vendor = sanitizeVendorName(config.vendor);
      if (!vendor) {
        try {
          const host = new URL(config.url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
          if (host) {
            let group = hostGroupByHostname.get(host);
            if (!group) {
              group = `vendor-${hostGroupByHostname.size}`;
              hostGroupByHostname.set(host, group);
            }
            vendor = group;
          }
        } catch {
          // fall back to index-based vendor ID below
        }
      }
      const resolvedVendor = vendor ?? `vendor-${index}`;
      return {
        index,
        label: safeLabel,
        vendor: resolvedVendor,
        config: { ...config, label: safeLabel },
        successes: 0,
        rateLimits: 0,
        tunnelErrors: 0,
        domainBlocks: 0,
        consecutiveFailures: 0,
        cooldownUntilMs: 0,
      };
    });
  }

  get size(): number {
    return this.#exits.length;
  }

  get labels(): string[] {
    return this.#exits.map((e) => e.label);
  }

  get vendors(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const e of this.#exits) {
      if (!seen.has(e.vendor)) {
        seen.add(e.vendor);
        out.push(e.vendor);
      }
    }
    return out;
  }

  get vendorCount(): number {
    return this.vendors.length;
  }

  getExitByIndex(index: number): SelectedProxyExit | null {
    const entry = this.#exits[index];
    if (!entry) return null;
    return { index: entry.index, label: entry.label, vendor: entry.vendor, config: entry.config };
  }

  private getDomainCooldownUntil(entry: InternalExitState, domainKey: string | null, nowMs: number): number {
    if (!domainKey) return 0;
    let until = 0;

    const vendorMap = this.vendorDomainCooldowns.get(entry.vendor);
    const vendorEntry = vendorMap?.get(domainKey);
    if (vendorEntry) {
      if (vendorEntry.cooldownUntilMs > nowMs) {
        until = Math.max(until, vendorEntry.cooldownUntilMs);
      } else {
        vendorMap?.delete(domainKey);
      }
    }

    const exitMap = this.exitDomainCooldowns.get(entry.index);
    const exitEntry = exitMap?.get(domainKey);
    if (exitEntry) {
      if (exitEntry.cooldownUntilMs > nowMs) {
        until = Math.max(until, exitEntry.cooldownUntilMs);
      } else {
        exitMap?.delete(domainKey);
      }
    }

    return until;
  }

  private setBoundedDomainCooldown<K>(
    store: Map<K, Map<string, DomainCooldownEntry>>,
    bucketKey: K,
    domainKey: string,
    entry: DomainCooldownEntry,
    nowMs: number,
  ): void {
    let bucket = store.get(bucketKey);
    if (!bucket) {
      bucket = new Map();
      store.set(bucketKey, bucket);
    }
    const existing = bucket.get(domainKey);
    const effectiveUntil = existing
      ? Math.max(existing.cooldownUntilMs, entry.cooldownUntilMs)
      : entry.cooldownUntilMs;
    bucket.delete(domainKey);
    bucket.set(domainKey, { reason: entry.reason, cooldownUntilMs: effectiveUntil });

    if (bucket.size > MAX_DOMAIN_COOLDOWNS_PER_BUCKET) {
      for (const [k, v] of bucket.entries()) {
        if (v.cooldownUntilMs <= nowMs) {
          bucket.delete(k);
        }
      }
      while (bucket.size > MAX_DOMAIN_COOLDOWNS_PER_BUCKET) {
        const oldestKey = bucket.keys().next().value;
        if (oldestKey === undefined) break;
        bucket.delete(oldestKey);
      }
    }
  }

  select(options: SelectProxyExitOptions = {}): SelectedProxyExit | null {
    const count = this.#exits.length;
    if (count === 0) return null;
    const nowMs = this.now();
    const domainKey = options.domain ? normalizeDomainKey(options.domain) : null;
    const excludeIndices = options.excludeIndices;
    const excludeVendors = options.excludeVendors;
    const allowCooledFallback = options.allowCooledFallback ?? true;

    for (let offset = 0; offset < count; offset++) {
      const idx = (this.nextCursor + offset) % count;
      if (excludeIndices?.has(idx)) continue;
      const entry = this.#exits[idx];
      if (!entry) continue;
      if (excludeVendors?.has(entry.vendor)) continue;
      const domainCooldownUntil = this.getDomainCooldownUntil(entry, domainKey, nowMs);
      if (entry.cooldownUntilMs <= nowMs && domainCooldownUntil <= nowMs) {
        this.nextCursor = (idx + 1) % count;
        return { index: entry.index, label: entry.label, vendor: entry.vendor, config: entry.config };
      }
    }

    if (!allowCooledFallback) {
      return null;
    }

    let best: InternalExitState | null = null;
    let bestEffectiveUntil = Number.POSITIVE_INFINITY;
    for (let offset = 0; offset < count; offset++) {
      const idx = (this.nextCursor + offset) % count;
      if (excludeIndices?.has(idx)) continue;
      const entry = this.#exits[idx];
      if (!entry) continue;
      if (excludeVendors?.has(entry.vendor)) continue;
      const effectiveUntil = Math.max(
        entry.cooldownUntilMs,
        this.getDomainCooldownUntil(entry, domainKey, nowMs),
      );
      if (!best || effectiveUntil < bestEffectiveUntil) {
        best = entry;
        bestEffectiveUntil = effectiveUntil;
      }
    }
    if (!best) return null;
    this.nextCursor = (best.index + 1) % count;
    return { index: best.index, label: best.label, vendor: best.vendor, config: best.config };
  }

  pickNext(excludeIndices?: ReadonlySet<number>): SelectedProxyExit | null {
    return this.select(excludeIndices ? { excludeIndices } : {});
  }

  recordSuccess(index: number, domain?: string): void {
    const entry = this.#exits[index];
    if (!entry) return;
    entry.successes += 1;
    entry.consecutiveFailures = 0;
    entry.cooldownUntilMs = 0;
    if (domain) {
      const domainKey = normalizeDomainKey(domain);
      if (domainKey) {
        this.exitDomainCooldowns.get(entry.index)?.delete(domainKey);
        this.vendorDomainCooldowns.get(entry.vendor)?.delete(domainKey);
      }
    }
  }

  recordFailure(index: number, kind: "rate_limit" | "tunnel_error"): void {
    const entry = this.#exits[index];
    if (!entry) return;
    if (kind === "rate_limit") {
      entry.rateLimits += 1;
    } else {
      entry.tunnelErrors += 1;
    }
    entry.consecutiveFailures += 1;
    const cooldown = kind === "rate_limit" ? this.rateLimitCooldownMs : this.tunnelErrorCooldownMs;
    entry.cooldownUntilMs = this.now() + cooldown;
  }

  /**
   * Records a per-domain ASN block or challenge shell against an exit (or its entire vendor group by default)
   * so `select({ domain })` deprioritizes/skips that vendor for `domain` until the cooldown expires.
   */
  recordDomainBlock(
    exitId: number | string,
    domain: string,
    reason: string,
    options: RecordDomainBlockOptions = {},
  ): void {
    const domainKey = normalizeDomainKey(domain);
    if (!domainKey) return;

    const scope = options.scope ?? "vendor";
    let entry: InternalExitState | undefined;
    if (typeof exitId === "number") {
      entry = this.#exits[exitId];
    } else {
      const normalizedId = exitId.trim();
      entry =
        this.#exits.find((e) => e.label === normalizedId) ??
        (scope === "vendor" ? this.#exits.find((e) => e.vendor === normalizedId.toLowerCase()) : undefined);
    }
    if (!entry) return;

    const nowMs = this.now();
    const cooldownMs = Math.max(0, options.cooldownMs ?? this.domainBlockCooldownMs);
    const cooldownEntry: DomainCooldownEntry = {
      reason: sanitizeBlockReason(reason),
      cooldownUntilMs: nowMs + cooldownMs,
    };

    entry.domainBlocks += 1;
    if (scope === "vendor") {
      this.setBoundedDomainCooldown(
        this.vendorDomainCooldowns,
        entry.vendor,
        domainKey,
        cooldownEntry,
        nowMs,
      );
    } else {
      this.setBoundedDomainCooldown(this.exitDomainCooldowns, entry.index, domainKey, cooldownEntry, nowMs);
    }
  }

  isDomainBlocked(exitId: number | string, domain: string): boolean {
    const domainKey = normalizeDomainKey(domain);
    if (!domainKey) return false;
    const entry =
      typeof exitId === "number"
        ? this.#exits[exitId]
        : this.#exits.find((e) => e.label === exitId.trim() || e.vendor === exitId.trim().toLowerCase());
    if (!entry) return false;
    const nowMs = this.now();
    return this.getDomainCooldownUntil(entry, domainKey, nowMs) > nowMs;
  }

  hasHealthyExit(options: Omit<SelectProxyExitOptions, "allowCooledFallback"> = {}): boolean {
    const count = this.#exits.length;
    if (count === 0) return false;
    const nowMs = this.now();
    const domainKey = options.domain ? normalizeDomainKey(options.domain) : null;
    for (const [idx, entry] of this.#exits.entries()) {
      if (options.excludeIndices?.has(idx)) continue;
      if (options.excludeVendors?.has(entry.vendor)) continue;
      if (entry.cooldownUntilMs <= nowMs && this.getDomainCooldownUntil(entry, domainKey, nowMs) <= nowMs) {
        return true;
      }
    }
    return false;
  }

  getHealthSummary(): UpstreamProxyExitHealth[] {
    const nowMs = this.now();
    return this.#exits.map((e) => {
      const activeByDomain = new Map<string, DomainCooldownEntry>();
      const vendorBucket = this.vendorDomainCooldowns.get(e.vendor);
      if (vendorBucket) {
        for (const [domain, item] of vendorBucket.entries()) {
          if (item.cooldownUntilMs > nowMs) {
            activeByDomain.set(domain, item);
          } else {
            vendorBucket.delete(domain);
          }
        }
      }
      const exitBucket = this.exitDomainCooldowns.get(e.index);
      if (exitBucket) {
        for (const [domain, item] of exitBucket.entries()) {
          if (item.cooldownUntilMs > nowMs) {
            const prev = activeByDomain.get(domain);
            if (!prev || item.cooldownUntilMs > prev.cooldownUntilMs) {
              activeByDomain.set(domain, item);
            }
          } else {
            exitBucket.delete(domain);
          }
        }
      }
      const activeDomainCooldowns: DomainBlockSummary[] = [...activeByDomain.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([domain, item]) => ({
          domain,
          reason: item.reason,
          cooldownRemainingMs: Math.max(0, item.cooldownUntilMs - nowMs),
        }));

      return {
        exitIndex: e.index,
        label: e.label,
        vendor: e.vendor,
        successes: e.successes,
        rateLimits: e.rateLimits,
        tunnelErrors: e.tunnelErrors,
        domainBlocks: e.domainBlocks,
        consecutiveFailures: e.consecutiveFailures,
        inCooldown: e.cooldownUntilMs > nowMs,
        ...(activeDomainCooldowns.length > 0 ? { activeDomainCooldowns } : {}),
      };
    });
  }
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
