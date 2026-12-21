// SPDX-License-Identifier: Apache-2.0
// `POST /v1/fetch` at the router: stateless, so any healthy daemon serves it; dead or failing nodes fail over.
import { debuglog } from "node:util";
import { HTTP_V1_ROUTES } from "@belljar/contracts";
import type { GraduatedReadTarget } from "./graduated-reads.ts";
import type { AuthenticatedPrincipal } from "./node-client.ts";
import { extractBearer, makeRouterError, readBodyCapped } from "./proxy.ts";

const log = debuglog("belljar");
const FAILOVER_STATUSES = new Set([500, 502, 503, 504]);
/** Covers the daemon's 120 s fetch ceiling plus broker setup. */
const NODE_BUDGET_MS = 125_000;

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

/** Copies a daemon reply (200 or 4xx) to the caller unchanged except for hop headers. */
async function passThrough(res: Response): Promise<Response> {
  const headers = new Headers({ "content-type": res.headers.get("content-type") ?? "application/json" });
  headers.set("cache-control", "no-store");
  const requestId = res.headers.get("x-request-id");
  if (requestId) headers.set("x-request-id", requestId);
  return new Response(await res.arrayBuffer(), { status: res.status, headers });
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
  return (req: Request, requestId: string) => serveFleetFetch(req, router, options, cursor, requestId);
}

async function serveFleetFetch(
  req: Request,
  router: FleetFetchRouter,
  options: FleetFetchOptions,
  cursor: { next: number },
  requestId: string,
): Promise<Response> {
  if (req.method !== "POST") {
    await discard(req.body, "not_found");
    return makeRouterError(404, "not_found", requestId, { reason: "route_not_found" });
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
      if (req.signal.aborted || timeout.aborted) break;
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
    if (!FAILOVER_STATUSES.has(res.status) || !replayable) return passThrough(res);
    lastFailure = await passThrough(res);
  }
  // Every node failed: the last daemon answer (e.g. 502 `fetch_failed`) says more than a generic 503.
  return (
    lastFailure ??
    makeRouterError(503, "service_unavailable", requestId, { reason: "no_fetch_node_available" })
  );
}
