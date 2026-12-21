// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { type FetchPageOptions, fetchPage } from "@belljar/runtime";

export interface BrowserFetchOptions extends FetchPageOptions {
  /** Allow public HTTP/HTTPS internet origins (maps to `allowedOrigins: ["*"]` locally). */
  readonly allowPublicInternet?: boolean;
  /** Remote encrypted profile id for `POST /v1/fetch` cookie injection. */
  readonly profileId?: string;
}

export function rotateSessionProxy(
  provider: Contracts.LeaseProvider,
  control: Contracts.BrowserControl,
  lease: Contracts.ReadyLease,
  req: Contracts.RotateProxyRequest,
): Promise<Contracts.RotateProxyReply> {
  const remote = control as {
    rotateProxy?: (r: Contracts.RotateProxyRequest) => Promise<Contracts.RotateProxyReply>;
  };
  if (typeof remote.rotateProxy === "function") return remote.rotateProxy(req);
  if (req.proxy !== undefined && req.poolNext)
    return Promise.reject(new Error("proxy and poolNext are mutually exclusive"));
  if (req.poolNext)
    return Promise.reject(new Error("poolNext requires a remote endpoint with a configured proxy pool"));
  if (req.proxy === undefined) return Promise.reject(new Error("rotateProxy requires proxy or poolNext"));
  const local = provider as {
    rotateLeaseProxy?: (
      id: string,
      gen: number,
      next: Contracts.UpstreamProxyConfig | null,
      opts?: { closeActiveConnections?: boolean },
    ) => Contracts.RotateProxyReply;
  };
  if (typeof local.rotateLeaseProxy !== "function")
    return Promise.reject(new Error("This lease provider does not support rotateProxy"));
  const opts =
    req.closeActiveConnections !== undefined ? { closeActiveConnections: req.closeActiveConnections } : {};
  return Promise.resolve(local.rotateLeaseProxy(lease.leaseId, lease.generation, req.proxy, opts));
}

const REMOTE_FETCH_KEYS = [
  "method",
  "headers",
  "body",
  "format",
  "allowedOrigins",
  "allowLoopbackOrigins",
  "allowPublicInternet",
  "blockedHosts",
  "blockedPatterns",
  "categories",
  "readOnly",
  "profileId",
  "maxBytes",
  "maxRedirects",
  "timeoutMs",
] as const;

export function executeBrowserFetch(
  url: string,
  defaults: { upstreamProxy?: Contracts.UpstreamProxyConfig; caBundlePem?: string | readonly string[] },
  remoteFetch:
    | ((
        req: Contracts.RemoteFetchRequest,
        opts?: { signal?: AbortSignal },
      ) => Promise<Contracts.RemoteFetchReply>)
    | null,
  options?: BrowserFetchOptions,
): Promise<Contracts.RemoteFetchReply> {
  if (remoteFetch) {
    if (options?.body instanceof Uint8Array)
      return Promise.reject(new Error("Remote fetch does not support binary Uint8Array body payloads"));
    if (options?.profile)
      return Promise.reject(new Error("Remote fetch accepts profileId instead of a local profile store"));
    if (options?.upstreamProxy || options?.caBundlePem !== undefined || options?.broker || options?.lookup)
      return Promise.reject(
        new Error("Remote fetch uses server-side proxy, CA bundle, broker, and DNS configuration"),
      );
    if (options?.policy !== undefined || options?.policyRegistry !== undefined)
      return Promise.reject(new Error("Remote fetch does not accept local NavigationPolicy objects"));
    const req: Record<string, unknown> = { url };
    if (options) {
      for (const k of REMOTE_FETCH_KEYS) if (options[k] !== undefined) req[k] = options[k];
    }
    return remoteFetch(
      req as unknown as Contracts.RemoteFetchRequest,
      options?.signal ? { signal: options.signal } : undefined,
    );
  }
  if (options?.profileId !== undefined && !options.profile)
    return Promise.reject(new Error("profileId requires a remote endpoint or local options.profile"));
  const { allowPublicInternet, profileId: _pid, ...rest } = options ?? {};
  const allowedOrigins = allowPublicInternet
    ? [...new Set([...(rest.allowedOrigins ?? []), "*"])]
    : rest.allowedOrigins;
  return fetchPage(url, {
    ...(defaults.upstreamProxy ? { upstreamProxy: defaults.upstreamProxy } : {}),
    ...(defaults.caBundlePem !== undefined ? { caBundlePem: defaults.caBundlePem } : {}),
    ...rest,
    ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
  });
}
