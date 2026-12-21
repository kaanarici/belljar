// SPDX-License-Identifier: Apache-2.0
// `POST /v1/leases/:id/proxy`: swap a live lease's upstream exit without restarting Chrome.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  LeaseExpiredError,
  type RotateProxyReply,
  StaleGenerationError,
  type UpstreamProxyConfig,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { decodeRotateProxyRequest } from "@belljar/contracts/proxy";
import { isLoopbackIp, isPrivateOrReservedIp } from "@belljar/engine";
import { extractBearerToken } from "./auth.ts";
import { badRequest, makeJsonResponse, readBoundedJson, requireIfMatchGeneration } from "./http-request.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

export type ProxyHostLookup = (host: string) => Promise<readonly { address: string }[]>;

const systemLookup: ProxyHostLookup = (host) => lookup(host, { all: true, verbatim: true });
const forbidden = () => new DaemonHttpError(403, "forbidden", "proxy_host_forbidden");

/** Every proxy host a config can dial: the primary, each fallback, and each routed proxy. */
function proxyHosts(config: UpstreamProxyConfig): string[] {
  const configs = [
    config,
    ...(config.fallbackProxies ?? []),
    ...(config.routes ?? []).flatMap((r) => (r.proxy === "direct" ? [] : [r.proxy])),
  ];
  return configs.map((c) => {
    const parsed = URL.parse(c.url);
    if (!parsed?.hostname) throw badRequest("invalid_proxy_url");
    return parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  });
}

/**
 * Refuses private, link-local and metadata proxy hosts always, and loopback ones unless the operator
 * opted in. Names resolve first; a failed lookup fails closed. The broker dials the proxy later, so a
 * name that rebinds after this check is outside what it can see.
 */
export async function assertPublicProxyHosts(
  config: UpstreamProxyConfig,
  allowLoopback: boolean,
  resolve: ProxyHostLookup = systemLookup,
): Promise<void> {
  for (const host of new Set(proxyHosts(config))) {
    let addresses: readonly { address: string }[];
    if (isIP(host) !== 0) addresses = [{ address: host }];
    else if (host === "localhost" || host.endsWith(".localhost")) addresses = [{ address: "127.0.0.1" }];
    else {
      try {
        addresses = await resolve(host);
      } catch {
        throw badRequest("proxy_resolution_failed");
      }
    }
    if (addresses.length === 0) throw badRequest("proxy_resolution_failed");
    for (const { address } of addresses) {
      if (isLoopbackIp(address) ? !allowLoopback : isPrivateOrReservedIp(address)) throw forbidden();
    }
  }
}

/** Picks the next exit: an explicit config (checked), `null` for direct, or the pool's next healthy exit. */
async function nextProxy(
  manager: DaemonLeaseManager,
  request: ReturnType<typeof decodeRotateProxyRequest> & { ok: true },
  resolve: ProxyHostLookup | undefined,
): Promise<UpstreamProxyConfig | null> {
  const { value } = request;
  if (value.poolNext) {
    const pool = manager.proxyPool;
    if (!pool) throw badRequest("proxy_pool_unavailable");
    const exit = pool.select({
      ...(value.domain ? { domain: value.domain } : {}),
      allowCooledFallback: false,
    });
    if (!exit) throw new DaemonHttpError(503, "service_unavailable", "no_healthy_proxy_exit");
    return exit.config;
  }
  const proxy = value.proxy ?? null;
  if (proxy) await assertPublicProxyHosts(proxy, manager.allowLoopbackProxy, resolve);
  return proxy;
}

/** Full session grant plus If-Match on the live generation; never logs the proxy URL, host or credentials. */
export async function handleLeaseProxyRotate(
  req: Request,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
  resolve?: ProxyHostLookup,
): Promise<Response> {
  const { managed } = manager.access.authorizeLeaseFiles(leaseId, extractBearerToken(req), "full");
  const generation = requireIfMatchGeneration(req);
  if (generation !== manager.generationOf(managed)) {
    throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  const decoded = decodeRotateProxyRequest(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
  if (!decoded.ok) throw badRequest(decoded.reason);
  const next = await nextProxy(manager, decoded, resolve);
  const { backend } = manager;
  if (!backend.rotateLeaseProxy) {
    throw new DaemonHttpError(501, "bad_request", "proxy_rotation_unsupported");
  }
  let reply: RotateProxyReply;
  try {
    const { closeActiveConnections } = decoded.value;
    reply = backend.rotateLeaseProxy(leaseId, generation, next, {
      ...(closeActiveConnections !== undefined ? { closeActiveConnections } : {}),
    });
  } catch (error) {
    if (error instanceof StaleGenerationError) {
      throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
    }
    if (error instanceof LeaseExpiredError) throw new DaemonHttpError(410, "lease_expired", "lease_expired");
    throw error;
  }
  manager.audit?.record({
    event: "lease.proxy_rotated",
    principalId: managed.principalId,
    credentialId: managed.credentialId,
    leaseId,
    outcome: "ok",
    meta: { tier: reply.tier, egressLabel: reply.egressLabel, rotationCount: reply.rotationCount },
  });
  return makeJsonResponse(200, reply, requestId);
}
