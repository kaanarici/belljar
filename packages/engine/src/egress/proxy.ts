// SPDX-License-Identifier: Apache-2.0
// The proxies a lease leaves through, checked once so that a request never parses a proxy URL again.
import type { EgressTier, UpstreamProxyConfig } from "@belljar/contracts";
import { decodeUpstreamProxyConfig, isIpLiteral } from "@belljar/contracts";

export interface PinnedProxyAddress {
  readonly ip: string;
  readonly family: 4 | 6;
}
/** Addresses checked when the proxy was accepted, so that a later DNS answer cannot move it. */
export type PinnedProxyHostMap = ReadonlyMap<string, PinnedProxyAddress>;

export interface UpstreamProxy {
  readonly hostname: string;
  readonly port: number;
  readonly pinned?: PinnedProxyAddress;
  readonly isSocks: boolean;
  readonly isTls: boolean;
  readonly auth?: { readonly username: string; readonly password: string };
  readonly tier: EgressTier;
  readonly costUsdPerGb: number;
  readonly label: string;
  /** It gets the site's name to look up, not the address that was checked. */
  readonly resolvesNames: boolean;
  readonly fallbacks: readonly UpstreamProxy[];
  readonly routes: readonly { readonly domainPattern: string; readonly proxy: UpstreamProxy | "direct" }[];
}

const DEFAULT_PORTS: Readonly<Record<string, number>> = { "http:": 80, "https:": 443 };
const SOCKS_PORT = 1080;

export function parseProxy(config: UpstreamProxyConfig, pinned?: PinnedProxyHostMap): UpstreamProxy {
  const checked = decodeUpstreamProxyConfig(config);
  if (!checked.ok) throw new Error(`Invalid upstreamProxy: ${checked.reason}`);
  return toProxy(checked.value, pinned);
}

function toProxy(config: UpstreamProxyConfig, pinned?: PinnedProxyHostMap): UpstreamProxy {
  const { protocol, hostname: host, port, username, password } = new URL(config.url);
  const { tier, costUsdPerGb = 0, fallbackProxies = [], routes = [] } = config;
  const hostname = host.replace(/^\[|\]$/g, "");
  const label = config.label?.trim();
  return {
    hostname,
    port: Number(port) || (DEFAULT_PORTS[protocol] ?? SOCKS_PORT),
    pinned: pinned?.get(hostname.toLowerCase()),
    isSocks: protocol.startsWith("socks"),
    isTls: protocol === "https:",
    auth:
      username || password
        ? { username: decodeURIComponent(username), password: decodeURIComponent(password) }
        : undefined,
    tier,
    costUsdPerGb,
    // Labels are shown; one that looks like a proxy URL may hold its password.
    label: label && !/:\/\/|@/.test(label) ? label : tier,
    resolvesNames: protocol === "socks5h:" || config.allowUpstreamHostnameResolution === true,
    fallbacks: fallbackProxies.map((fallback) => toProxy(fallback, pinned)),
    routes: routes.map(({ domainPattern, proxy }) => ({
      domainPattern,
      proxy: proxy === "direct" ? proxy : toProxy(proxy, pinned),
    })),
  };
}

/** An exact host, `*.example.com` (that domain and everything under it, never an address), or `*`. */
export function matchesProxyDomainPattern(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!pattern.startsWith("*.")) return pattern === "*" || host === pattern;
  return !isIpLiteral(host) && `.${host}`.endsWith(pattern.slice(1));
}

/** The proxies to try for a host, in order; `undefined` is a direct connection. */
export function proxiesFor(
  hostname: string,
  proxy: UpstreamProxy | undefined,
  defaultFallbacks: readonly UpstreamProxy[],
): readonly [UpstreamProxy | undefined, ...UpstreamProxy[]] {
  const route = proxy?.routes.find(({ domainPattern }) => matchesProxyDomainPattern(hostname, domainPattern));
  if (route) return [route.proxy === "direct" ? undefined : route.proxy];
  if (!proxy) return [undefined];
  return [proxy, ...(proxy.fallbacks.length ? proxy.fallbacks : defaultFallbacks)];
}
