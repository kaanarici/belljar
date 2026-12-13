import type { UpstreamProxyConfig } from "@belljar/contracts";
import * as ProxyConfig from "./proxy-config.ts";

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

  constructor(
    exits: readonly ProxyConfig.ParsedUpstreamProxyEntry[],
    options: UpstreamProxyPoolOptions = {},
  ) {
    this.rateLimitCooldownMs = Math.max(0, options.rateLimitCooldownMs ?? 60_000);
    this.tunnelErrorCooldownMs = Math.max(0, options.tunnelErrorCooldownMs ?? 30_000);
    this.domainBlockCooldownMs = Math.max(0, options.domainBlockCooldownMs ?? 300_000);
    this.now = options.now ?? (() => Date.now());
    const hostGroupByHostname = new Map<string, string>();
    this.#exits = exits.map((config, index) => {
      const safeLabel =
        ProxyConfig.sanitizeEgressLabel(config.label, config.tier) || `${config.tier}-exit-${index}`;
      let vendor = ProxyConfig.sanitizeVendorName(config.vendor);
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
    const domainKey = options.domain ? ProxyConfig.normalizeDomainKey(options.domain) : null;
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
      const domainKey = ProxyConfig.normalizeDomainKey(domain);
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
    const domainKey = ProxyConfig.normalizeDomainKey(domain);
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
      reason: ProxyConfig.sanitizeBlockReason(reason),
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
    const domainKey = ProxyConfig.normalizeDomainKey(domain);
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
    const domainKey = options.domain ? ProxyConfig.normalizeDomainKey(options.domain) : null;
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
