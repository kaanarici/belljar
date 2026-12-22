// SPDX-License-Identifier: Apache-2.0
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  badRequest,
  isLoopbackIp,
  isPrivateOrReservedIp,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import { forbidden } from "./auth.ts";

const everyProxy = (config: UpstreamProxyConfig): UpstreamProxyConfig[] => [
  config,
  ...(config.fallbackProxies ?? []),
  ...(config.routes ?? []).flatMap(({ proxy }) => (proxy === "direct" ? [] : [proxy])),
];

/**
 * The address of every proxy a caller names. Private and metadata addresses are refused, and the address
 * that was checked is the one that is dialed, whatever the name resolves to by then.
 */
export async function checkedProxyHosts(
  config: UpstreamProxyConfig,
  allow: { readonly loopback?: boolean; readonly remoteDns?: boolean },
): Promise<Map<string, { ip: string; family: 4 | 6 }>> {
  const pins = new Map<string, { ip: string; family: 4 | 6 }>();
  for (const { url } of everyProxy(config)) {
    const target = URL.parse(url);
    if (!target?.hostname) throw badRequest("invalid_proxy_url");
    const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (pins.has(host)) continue;
    const isLocal = host === "localhost" || host.endsWith(".localhost");
    const addresses = isIP(host)
      ? [host]
      : isLocal
        ? ["127.0.0.1"]
        : await lookup(host, { all: true, verbatim: true }).then(
            (found) => found.map(({ address }) => address),
            () => [],
          );
    const [ip] = addresses;
    if (!ip) throw badRequest("proxy_resolution_failed");
    if (
      addresses.some((address) => (isLoopbackIp(address) ? !allow.loopback : isPrivateOrReservedIp(address)))
    )
      throw forbidden("proxy_host_forbidden");
    pins.set(host, { ip, family: isIP(ip) === 6 ? 6 : 4 });
  }
  const leaves = everyProxy(config).some(
    ({ url, allowUpstreamHostnameResolution }) =>
      url.startsWith("socks5h:") || allowUpstreamHostnameResolution === true,
  );
  if (leaves && !allow.remoteDns) throw forbidden("remote_proxy_dns_forbidden");
  return pins;
}
