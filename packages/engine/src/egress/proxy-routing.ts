import { isIpLiteral, normalizeProxyDomainPattern } from "@belljar/contracts";
import type { ParsedProxyRouteRule, ParsedUpstreamProxy } from "./proxy-config.ts";

export type ProxyCandidates = readonly (ParsedUpstreamProxy | null)[];

function normalizeHost(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

/**
 * Exact host, `*.example.com` (matches `example.com` and any subdomain on a dot boundary), or `*`.
 * Wildcard suffixes never match IP literals, so `*.0.0.1` cannot capture `127.0.0.1`.
 */
export function matchesProxyDomainPattern(hostname: string, pattern: string): boolean {
  const host = normalizeHost(hostname);
  const norm = normalizeProxyDomainPattern(pattern);
  if (!host || !norm) return false;
  if (norm === "*") return true;
  if (norm.startsWith("*.")) {
    if (isIpLiteral(host)) return false;
    const suffix = norm.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === norm;
}

/** Ordered dial candidates for `hostname`; `null` means a direct connection. */
export function resolveProxyChainForHost(
  hostname: string,
  defaultProxy: ParsedUpstreamProxy | null,
  routes: readonly ParsedProxyRouteRule[] | undefined,
  defaultFallbacks: readonly ParsedUpstreamProxy[],
): ProxyCandidates {
  for (const rule of routes ?? []) {
    if (!matchesProxyDomainPattern(hostname, rule.domainPattern)) continue;
    if (rule.proxy === "direct") return [null];
    return [rule.proxy, ...(rule.proxy.fallbackProxies ?? [])];
  }
  return defaultProxy ? [defaultProxy, ...defaultFallbacks] : [null];
}
