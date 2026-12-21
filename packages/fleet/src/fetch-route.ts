// SPDX-License-Identifier: Apache-2.0
// `POST /v1/fetch` at the router: stateless, so any healthy daemon serves it; dead or failing nodes fail over.
import { debuglog } from "node:util";
import { HTTP_V1_ROUTES } from "@belljar/contracts";
import type { GraduatedReadTarget } from "./graduated-reads.ts";
import type { AuthenticatedPrincipal } from "./node-client.ts";
import { extractBearer, isAllowedRouterOrigin, makeRouterError, readBodyCapped } from "./proxy.ts";

const log = debuglog("belljar");
const FAILOVER_STATUSES = new Set([500, 502, 503, 504]);
/** Covers the daemon's 120 s fetch ceiling plus broker setup. */
const NODE_BUDGET_MS = 125_000;
/** Cap buffered failover error replies so a misbehaving node cannot exhaust router memory. */
const MAX_FAILOVER_ERROR_BYTES = 64 * 1024;

export interface FleetFetchRouter {
  graduatedReadTargets?(): readonly GraduatedReadTarget[];
  buildDaemonAuthHeaders(actor: AuthenticatedPrincipal, rawClientBearer?: string): Record<string, string>;
  readonly pool: {
    recordTransportFailure?(nodeId: string): void;
    recordTransportSuccess?(nodeId: string): void;
  };
}

export interface FleetFetchOptions {
  readonly auth: (token: string | undefined) => AuthenticatedPrincipal | null;
  readonly maxBodyBytes: number;
  readonly fetch: typeof globalThis.fetch;
}

const discard = (body: ReadableStream | null, why: string) =>
  body?.cancel(why).catch((e: unknown) => log("router: fetch body cancel failed: %s", String(e)));

/** Streams a daemon reply directly to the caller without unbounded buffering. */
function passThroughHeaders(res: Response): Headers {
  const headers = new Headers({ "content-type": res.headers.get("content-type") ?? "application/json" });
  headers.set("cache-control", "no-store");
  const requestId = res.headers.get("x-request-id");
  if (requestId) headers.set("x-request-id", requestId);
  return headers;
}

function streamPassThrough(res: Response): Response {
  return new Response(res.body, { status: res.status, headers: passThroughHeaders(res) });
}

async function boundedErrorSnapshot(res: Response, requestId: string): Promise<Response> {
  const reader = res.body?.getReader();
  if (!reader) return new Response(null, { status: res.status, headers: passThroughHeaders(res) });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FAILOVER_ERROR_BYTES) {
        await reader.cancel("too_large").catch((e: unknown) => log("router: cancel error: %s", String(e)));
        return makeRouterError(502, "service_unavailable", requestId, { reason: "upstream_error_too_large" });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(merged, { status: res.status, headers: passThroughHeaders(res) });
}

/** GET and HEAD (the default) are safe to send again; anything unparseable is not. */
function isReadOnlyFetch(bytes: Uint8Array): boolean {
  try {
    const { method } = JSON.parse(new TextDecoder().decode(bytes)) as { method?: unknown };
    return method === undefined || (typeof method === "string" && /^(get|head)$/i.test(method));
  } catch (error) {
    log("router: fetch body is not JSON: %s", error instanceof Error ? error.name : "error");
    return false;
  }
}

/** Binds the `/v1/fetch` handler to one router; the round-robin cursor lives in the closure. */
export function createFleetFetchRoute(
  router: FleetFetchRouter,
  auth: FleetFetchOptions["auth"],
  maxBodyBytes: number,
  fetch: typeof globalThis.fetch,
) {
  const options: FleetFetchOptions = { auth, maxBodyBytes, fetch };
  const cursor = { next: 0 };
  return (req: Request, requestId: string, publicOrigin?: URL) =>
    serveFleetFetch(req, router, options, cursor, requestId, publicOrigin);
}

async function serveFleetFetch(
  req: Request,
  router: FleetFetchRouter,
  options: FleetFetchOptions,
  cursor: { next: number },
  requestId: string,
  publicOrigin?: URL,
): Promise<Response> {
  if (req.method !== "POST") {
    await discard(req.body, "not_found");
    return makeRouterError(404, "not_found", requestId, { reason: "route_not_found" });
  }
  if (publicOrigin && !isAllowedRouterOrigin(req, publicOrigin)) {
    await discard(req.body, "forbidden");
    return makeRouterError(403, "forbidden", requestId, { reason: "origin_not_allowed" });
  }
  const bearer = extractBearer(req);
  const actor = options.auth(bearer);
  if (!bearer || !actor) {
    await discard(req.body, "unauthorized");
    return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_api_key" });
  }
  if (!(req.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
    await discard(req.body, "unsupported_media_type");
    return makeRouterError(415, "unsupported_media_type", requestId, { reason: "expected_application_json" });
  }
  const read = await readBodyCapped(req, options.maxBodyBytes);
  if (!read.ok) return makeRouterError(413, "payload_too_large", requestId, { reason: read.reason });
  const targets = router.graduatedReadTargets?.() ?? [];
  if (targets.length === 0)
    return makeRouterError(503, "service_unavailable", requestId, { reason: "no_healthy_node" });
  const start = cursor.next++ % targets.length;
  const headers = { ...router.buildDaemonAuthHeaders(actor, bearer), "content-type": "application/json" };
  const replayable = isReadOnlyFetch(read.bytes);
  let lastFailure: Response | undefined;
  let timedOut = false;
  for (let i = 0; i < targets.length; i++) {
    if (req.signal.aborted) break;
    const target = targets[(start + i) % targets.length];
    if (!target) continue;
    const timeout = AbortSignal.timeout(NODE_BUDGET_MS);
    let res: Response;
    try {
      res = await options.fetch(new URL(HTTP_V1_ROUTES.fetch, target.origin), {
        method: "POST",
        headers,
        body: read.bytes,
        redirect: "error",
        signal: AbortSignal.any([req.signal, timeout]),
      });
    } catch (error) {
      // Client aborts and slow targets are not node faults; only a refused connection is.
      if (req.signal.aborted) break;
      if (timeout.aborted) {
        timedOut = true;
        break;
      }
      log(
        "router: fetch node %s unreachable: %s",
        target.nodeId,
        error instanceof Error ? error.name : "error",
      );
      router.pool.recordTransportFailure?.(target.nodeId);
      continue;
    }
    router.pool.recordTransportSuccess?.(target.nodeId);
    // A failed write may already have reached its target, so only reads retry on another node.
    if (!FAILOVER_STATUSES.has(res.status) || !replayable) return streamPassThrough(res);
    lastFailure = await boundedErrorSnapshot(res, requestId);
  }
  if (timedOut) {
    return makeRouterError(504, "service_unavailable", requestId, { reason: "fetch_node_timeout" });
  }
  // Every node failed: the last daemon answer (e.g. 502 `fetch_failed`) says more than a generic 503.
  return (
    lastFailure ??
    makeRouterError(503, "service_unavailable", requestId, { reason: "no_fetch_node_available" })
  );
}
