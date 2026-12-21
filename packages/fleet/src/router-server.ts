// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import {
  type AccessAuditLog,
  CATALOG_MIN_CLIENT_VERSION,
  CATALOG_VERSION,
  type CreateLease,
  decodeCreateLease,
  type HealthReply,
  HTTP_V1_ROUTES,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { AuditService } from "@belljar/contracts/audit";
import type { ControlStore } from "@belljar/contracts/control-store";
import type { Server } from "bun";
import * as Artifacts from "./artifact-routes.ts";
import * as Audit from "./audit-routes.ts";
import { createFleetFetchRoute } from "./fetch-route.ts";
import { FleetGraduatedReadService } from "./graduated-reads.ts";
import { createAdminAuthenticator, type IngressAuthOptions } from "./ingress-auth.ts";
import { type DirectoryRouter, listDirectory } from "./lease-directory.ts";
import type { AuthenticatedPrincipal, PlaceResult } from "./node-client.ts";
import {
  cdpUpgradeData,
  createWsProxy,
  extractBearer,
  forwardLeaseRequest,
  isAllowedRouterOrigin,
  isCatalogUnavailableError,
  jsonResponse,
  logRouterUnexpectedError,
  makeRouterError,
  makeUnavailableError,
  type RouterWsData,
  readBodyCapped,
  resolveCdpWsAuth,
  type WsProxyStats,
} from "./proxy.ts";
import type { FleetWebhooks } from "./webhook-route.ts";

export const DEFAULT_WS_MAX_PREOPEN_FRAMES = 16;
export const DEFAULT_WS_MAX_PREOPEN_BYTES = 256 * 1024;
export const DEFAULT_WS_MAX_BUFFERED_BYTES = WIRE_LIMITS.MAX_ROUTER_WS_BUFFERED_BYTES;
export const DEFAULT_WS_CONNECT_TIMEOUT_MS = 10_000;

export interface FleetRouterMetricsSnapshot {
  readonly draining: boolean;
  readonly createsAccepted: number;
  readonly createsReplayed: number;
  readonly createsRefused: number;
  readonly createsErrored: number;
  readonly admissionRefusalsByReason: Readonly<Record<string, number>>;
}

/** The slice of `FleetRouter` the HTTP/WS front end drives. */
export interface RouterCore extends DirectoryRouter {
  readonly routerId?: string;
  readonly auditService?: AuditService;
  readonly controlStore?: ControlStore;
  readonly webhooks?: FleetWebhooks;
  isDraining(): boolean;
  setDraining(draining: boolean): void;
  isHealthy(): Promise<boolean>;
  getMetricsSnapshot(): FleetRouterMetricsSnapshot;
  readonly intentStore: { count(): Promise<number> };
  readonly pool: {
    getNodeCapacity(nodeId: string): { readonly bootId: string } | undefined;
    recordEndedLease?(nodeId: string): void;
    recordTransportFailure?(nodeId: string): void;
    recordTransportSuccess?(nodeId: string): void;
  };
  owner(handle: string): { nodeId: string; bootId: string; leaseId: string; origin: URL } | null;
  place(
    actor: AuthenticatedPrincipal,
    idempotencyKey: string,
    spec: CreateLease,
    options: { bearerToken: string; waitMs?: number },
  ): Promise<PlaceResult>;
  close(): Promise<void>;
}

export interface RouterServeOptions
  extends IngressAuthOptions,
    Artifacts.ArtifactRouteOptions,
    Audit.RouterAuditOptions {
  hostname?: string;
  port?: number;
  publicOrigin?: string;
  /** Dedicated admin tokens authorizing POST /v1/admin/drain and /v1/audit/export (fail-closed when omitted). */
  adminTokens?: readonly string[];
  maxBodyBytes?: number;
  maxPreOpenFrames?: number;
  maxPreOpenBytes?: number;
  maxWsMessageBytes?: number;
  maxWsBufferedBytes?: number;
  wsConnectTimeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  /** Lets graduated-read plans name loopback origins. Default false (403 `loopback_origin_forbidden`). */
  allowLoopbackGraduatedReads?: boolean;
  /** Durable store for webhooks, DLQ and graduated-read plans. */
  controlStore?: ControlStore;
}

export interface ServedRouter {
  readonly auditService: AuditService;
  readonly auditLog: AccessAuditLog;
  readonly hostname: string;
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

const cancelBody = (req: Request, why: string) =>
  req.body
    ?.cancel(why)
    .catch((e: unknown) => debuglog("belljar")(`router: body cancel failed: ${String(e)}`));

async function formatPrometheusMetrics(
  router: RouterCore,
  ws: WsProxyStats,
  reads: FleetGraduatedReadService,
): Promise<string> {
  const snap = router.getMetricsSnapshot();
  const ready = await router.isHealthy();
  const intentCount = await router.intentStore.count().catch((e: unknown) => {
    debuglog("belljar")(`router: intent count failed: ${String(e)}`);
    return 0;
  });
  const lines: string[] = [
    "# HELP belljar_router_ready Whether the router is ready to accept new leases (1 = ready).",
    "# TYPE belljar_router_ready gauge",
    `belljar_router_ready ${ready ? 1 : 0}`,
    "# HELP belljar_router_draining Whether the router is draining (1 = draining).",
    "# TYPE belljar_router_draining gauge",
    `belljar_router_draining ${snap.draining ? 1 : 0}`,
    "# HELP belljar_router_intents_total Number of rows currently in the create-intent store.",
    "# TYPE belljar_router_intents_total gauge",
    `belljar_router_intents_total ${intentCount}`,
    "# HELP belljar_router_lease_creates_total Lease create requests handled by outcome.",
    "# TYPE belljar_router_lease_creates_total counter",
    `belljar_router_lease_creates_total{outcome="accepted"} ${snap.createsAccepted}`,
    `belljar_router_lease_creates_total{outcome="replayed"} ${snap.createsReplayed}`,
    `belljar_router_lease_creates_total{outcome="refused"} ${snap.createsRefused}`,
    `belljar_router_lease_creates_total{outcome="error"} ${snap.createsErrored}`,
    "# HELP belljar_router_admission_refusals_total Lease admission refusals by reason.",
    "# TYPE belljar_router_admission_refusals_total counter",
  ];
  for (const [reason, count] of Object.entries(snap.admissionRefusalsByReason)) {
    const safeReason = reason.replace(/["\\\n]/g, "_");
    lines.push(`belljar_router_admission_refusals_total{reason="${safeReason}"} ${count}`);
  }
  lines.push(
    "# HELP belljar_router_ws_connections_active Active proxied CDP WebSocket connections.",
    "# TYPE belljar_router_ws_connections_active gauge",
    `belljar_router_ws_connections_active ${ws.active}`,
    "# HELP belljar_router_ws_connections_total Total proxied CDP WebSocket connections opened.",
    "# TYPE belljar_router_ws_connections_total counter",
    `belljar_router_ws_connections_total ${ws.total}`,
    "# HELP belljar_router_ws_closes_total Total proxied CDP WebSocket closes by code.",
    "# TYPE belljar_router_ws_closes_total counter",
  );
  for (const [code, count] of ws.closesByCode) {
    lines.push(`belljar_router_ws_closes_total{code="${code}"} ${count}`);
  }
  lines.push(...reads.formatPrometheusMetrics());
  return `${lines.join("\n")}\n`;
}

/**
 * Parses POST /v1/leases after ingress auth: idempotency key, JSON media type, capped body, and the
 * optional encrypted-profile extension. Returns a ready-to-send error Response on any rejection.
 */
async function parseCreateRequest(
  req: Request,
  url: URL,
  requestId: string,
  maxBodyBytes: number,
): Promise<Response | { idempotencyKey: string; spec: CreateLease; waitMs: number }> {
  const idempotencyKey = req.headers.get("idempotency-key")?.trim();
  if (!idempotencyKey || idempotencyKey.length > 256) {
    await cancelBody(req, "bad_request");
    return makeRouterError(400, "bad_request", requestId, { reason: "missing_idempotency_key" });
  }
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) {
    await cancelBody(req, "unsupported_media_type");
    return makeRouterError(415, "unsupported_media_type", requestId, { reason: "expected_application_json" });
  }
  const bodyRead = await readBodyCapped(req, maxBodyBytes);
  if (!bodyRead.ok) return makeRouterError(413, "payload_too_large", requestId, { reason: bodyRead.reason });
  let rawBody: unknown;
  try {
    rawBody = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bodyRead.bytes));
  } catch {
    return makeRouterError(400, "bad_request", requestId, { reason: "invalid_json" });
  }
  // Optional encrypted-profile extension rides through to the owning daemon, which validates it
  // strictly and binds it to the authenticated principal; it stays part of the idempotency hash.
  let profileExt: Record<string, unknown> = {};
  if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)) {
    const { profileId, profileAllowedOrigins, ...rest } = rawBody as Record<string, unknown>;
    if (profileId !== undefined || profileAllowedOrigins !== undefined) {
      if (
        typeof profileId !== "string" ||
        (profileAllowedOrigins !== undefined &&
          (!Array.isArray(profileAllowedOrigins) ||
            !profileAllowedOrigins.every((o) => typeof o === "string")))
      ) {
        return makeRouterError(400, "bad_request", requestId, { reason: "invalid_profileId" });
      }
      profileExt = { profileId, ...(profileAllowedOrigins !== undefined ? { profileAllowedOrigins } : {}) };
      rawBody = rest;
    }
  }
  const decoded = decodeCreateLease(rawBody);
  if (!decoded.ok) return makeRouterError(400, "bad_request", requestId, { reason: decoded.reason });
  const waitRaw = url.searchParams.get("waitMs");
  const waitMs =
    waitRaw !== null && waitRaw !== "" && Number.isFinite(Number.parseInt(waitRaw, 10))
      ? Number.parseInt(waitRaw, 10)
      : WIRE_LIMITS.DEFAULT_CREATE_WAIT_MS;
  return { idempotencyKey, spec: { ...decoded.value, ...profileExt }, waitMs };
}

/** Serves the fleet router's public HTTP + CDP WebSocket surface on Bun.serve. */
function leaseRoute(
  router: RouterCore,
  options: RouterServeOptions,
  auth: (token: string | undefined) => AuthenticatedPrincipal | null,
  hostname: string,
  maxBodyBytes: number,
  fetchFn: typeof globalThis.fetch,
  audit: Audit.ResolvedRouterAudit,
) {
  return async (req: Request, srv: Server<RouterWsData>, url: URL, requestId: string) => {
    const path = url.pathname;
    const pubOrigin = () =>
      new URL(options.publicOrigin ?? (URL.canParse(req.url) ? req.url : `http://${hostname}:${srv.port}`));
    if (!isAllowedRouterOrigin(req, pubOrigin())) {
      audit.denyAnon("origin_not_allowed", "forbidden");
      return makeRouterError(403, "forbidden", requestId, { reason: "origin_not_allowed", retryable: false });
    }
    if (Audit.isAuditRoute(path)) return audit.serveRoute(req, url, auth, requestId);
    if (router.webhooks && /^\/v1\/webhooks(?:\/|$)/.test(path))
      return router.webhooks.route(req, requestId, auth);
    if (req.method === "GET" && path === HTTP_V1_ROUTES.leases)
      return listDirectory(router, req, url, requestId, auth, fetchFn);
    if (path.startsWith(`${HTTP_V1_ROUTES.workspaces}/`))
      return Artifacts.serveFleetWorkspaceRoute(req, path, options, auth, requestId, audit.service);
    const match = path.match(/^\/v1\/leases\/([^/]+)(\/.*)?$/);
    if (!match?.[1]) return makeRouterError(404, "not_found", requestId, { reason: "route_not_found" });
    let handle: string;
    try {
      handle = decodeURIComponent(match[1]);
    } catch {
      audit.denyAnon("invalid_handle", "not_found");
      return makeRouterError(404, "not_found", requestId, { reason: "invalid_handle" });
    }
    const subPath = match[2] ?? "";
    if (subPath === "/script")
      return makeRouterError(404, "not_found", requestId, { reason: "route_not_found" });

    const routed = router.owner(handle);
    if (!routed) {
      audit.denyAnon("invalid_or_expired_handle", "not_found");
      return makeRouterError(404, "not_found", requestId, { reason: "invalid_or_expired_handle" });
    }

    let authenticatedActor: AuthenticatedPrincipal | null = null;
    let rawClientBearer: string | undefined;
    if (subPath === "" && req.method === "DELETE") {
      rawClientBearer = extractBearer(req);
      authenticatedActor = auth(rawClientBearer);
      if (!authenticatedActor) {
        audit.denyAnon("invalid_api_key", "unauthorized");
        return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_api_key" });
      }
    } else if (req.method === "GET" && /^(\/downloads(\/[^/]+)?|\/uploads)?$/.test(subPath)) {
      rawClientBearer = extractBearer(req);
      if (!rawClientBearer) {
        audit.denyAnon("missing_credentials", "unauthorized");
        return makeRouterError(401, "unauthorized", requestId, { reason: "missing_credentials" });
      }
      if (!rawClientBearer.startsWith("belljar_g1_")) {
        authenticatedActor = auth(rawClientBearer);
        if (!authenticatedActor) {
          audit.denyAnon("invalid_api_key", "unauthorized");
          return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_api_key" });
        }
      }
    }

    const knownCap = router.pool.getNodeCapacity(routed.nodeId);
    const bootEpochChanged = Boolean(knownCap && knownCap.bootId !== routed.bootId);

    if (req.method === "GET" && subPath === "/cdp/ws") {
      const wsAuth = resolveCdpWsAuth(extractBearer(req), url, hostname);
      if (!wsAuth.ok) {
        audit.denyAnon(wsAuth.reason, "unauthorized");
        return makeRouterError(401, "unauthorized", requestId, { reason: wsAuth.reason });
      }
      if (bootEpochChanged)
        return makeRouterError(410, "lease_lost", requestId, { reason: "owner_boot_lost" });
      if (srv.upgrade(req, { data: cdpUpgradeData(routed, wsAuth.auth) })) return undefined;
      return makeRouterError(400, "bad_request", requestId, { reason: "websocket_upgrade_required" });
    }

    const response = await forwardLeaseRequest({
      req,
      url,
      requestId,
      handle,
      subPath,
      owner: routed,
      daemonAuth: authenticatedActor
        ? router.buildDaemonAuthHeaders(authenticatedActor, rawClientBearer)
        : null,
      bootEpochChanged,
      maxBodyBytes,
      fetch:
        router.webhooks &&
        (subPath === "/ops" || (subPath === "/live/recording/stop" && req.method === "POST"))
          ? router.webhooks.observeOps(handle, subPath, fetchFn)
          : fetchFn,
      publicOrigin: pubOrigin,
    });
    if (authenticatedActor && Artifacts.isLeaseDownloadRead(req.method, subPath))
      return Artifacts.archivedFallback(response, options, authenticatedActor, routed, subPath, requestId);
    const deleted = req.method === "DELETE" && subPath === "";
    router.webhooks?.observed(handle, response, deleted, authenticatedActor, bootEpochChanged);
    if (deleted && response.ok) router.pool.recordEndedLease?.(routed.nodeId);
    return response;
  };
}
function handleIngressError(req: Request, path: string, requestId: string, error: unknown): Response {
  const isCatalog =
    req.method === "GET" && (path === HTTP_V1_ROUTES.readyz || path === HTTP_V1_ROUTES.health);
  if (isCatalog && isCatalogUnavailableError(error)) {
    debuglog("belljar")(`router: catalog unavailable on ${req.method} ${path}: ${String(error)}`);
    return makeUnavailableError(requestId, {
      reason: "intent_store_unavailable",
      ...(path === HTTP_V1_ROUTES.readyz ? { extra: { ok: false, state: "not_ready" } } : {}),
    });
  }
  logRouterUnexpectedError(req, requestId, error);
  return makeRouterError(500, "internal_error", requestId, { reason: "unexpected_error", retryable: false });
}
function createLeaseHandler(
  router: RouterCore,
  authenticateApiKey: (rawToken: string | undefined) => AuthenticatedPrincipal | null,
  maxBodyBytes: number,
  audit: Audit.ResolvedRouterAudit,
) {
  return async (req: Request, url: URL, requestId: string): Promise<Response> => {
    const bearer = extractBearer(req);
    const actor = authenticateApiKey(bearer);
    if (!bearer || !actor) {
      await cancelBody(req, "unauthorized");
      audit.denyAnon(bearer ? "invalid_api_key" : "missing_credentials", "unauthorized");
      return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_api_key" });
    }
    const parsed = await parseCreateRequest(req, url, requestId, maxBodyBytes);
    if (parsed instanceof Response) return parsed;
    const result = await router.place(actor, parsed.idempotencyKey, parsed.spec, {
      bearerToken: bearer,
      waitMs: parsed.waitMs,
    });
    if (!result.ok) return makeRouterError(result.status, result.code, requestId, result);
    return jsonResponse(result.status, result.reply, requestId, {
      location: HTTP_V1_ROUTES.lease(result.reply.handle),
    });
  };
}

export function serveFleetRouter(
  router: RouterCore,
  options: RouterServeOptions,
  authenticateApiKey: (rawToken: string | undefined) => AuthenticatedPrincipal | null,
): ServedRouter {
  const hostname = options.hostname ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const admin = createAdminAuthenticator(options.adminTokens);
  const audit = Audit.resolveRouterAudit(router, options, admin);
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? WIRE_LIMITS.MAX_JSON_INPUT_BYTES);
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const handleCreateLease = createLeaseHandler(router, authenticateApiKey, maxBodyBytes, audit);
  const ws = createWsProxy({
    maxPreOpenFrames: Math.max(1, options.maxPreOpenFrames ?? DEFAULT_WS_MAX_PREOPEN_FRAMES),
    maxPreOpenBytes: Math.max(1024, options.maxPreOpenBytes ?? DEFAULT_WS_MAX_PREOPEN_BYTES),
    maxWsMessageBytes: Math.max(1024, options.maxWsMessageBytes ?? WIRE_LIMITS.MAX_CDP_FRAME_BYTES),
    maxWsBufferedBytes: Math.max(1024, options.maxWsBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES),
    wsConnectTimeoutMs: Math.max(250, options.wsConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS),
  });
  const controlStore = options.controlStore ?? router.controlStore;
  const reads = new FleetGraduatedReadService({
    targets: () => router.graduatedReadTargets?.() ?? [],
    authHeaders: (actor, bearer) => router.buildDaemonAuthHeaders(actor, bearer),
    allowLoopback: options.allowLoopbackGraduatedReads === true,
    maxBodyBytes,
    fetch: fetchFn,
    onTransportFailure: (nodeId) => router.pool.recordTransportFailure?.(nodeId),
    onTransportSuccess: (nodeId) => router.pool.recordTransportSuccess?.(nodeId),
    auditService: audit.service,
    ...(controlStore ? { controlStore } : {}),
  });
  if (controlStore) {
    const logErr = (kind: string) => (e: unknown) =>
      debuglog("belljar")(`router: ${kind} hydrate failed: ${e}`);
    void reads.hydrate().catch(logErr("reads"));
    void router.webhooks?.hydrate().catch(logErr("webhooks"));
  }
  const fetchRoute = createFleetFetchRoute(router, authenticateApiKey, maxBodyBytes, fetchFn);
  const routeLease = leaseRoute(router, options, authenticateApiKey, hostname, maxBodyBytes, fetchFn, audit);
  let closed = false;
  const server: Server<RouterWsData> = Bun.serve<RouterWsData>({
    hostname,
    port: requestedPort,
    development: false,
    async fetch(req, srv) {
      const requestId = randomUUID();
      let path = "";
      try {
        const url = new URL(req.url);
        path = url.pathname;
        if (req.method === "GET" && path === HTTP_V1_ROUTES.livez) {
          const state = router.isDraining() ? "draining" : "healthy";
          return jsonResponse(200, { ok: true, state }, requestId);
        }
        if (req.method === "GET" && path === HTTP_V1_ROUTES.readyz) {
          const ok = await router.isHealthy();
          if (ok) return jsonResponse(200, { ok: true, state: "healthy" }, requestId);
          const draining = router.isDraining();
          return makeUnavailableError(requestId, {
            reason: draining ? "host_draining" : "intent_store_unavailable",
            extra: { ok: false, state: draining ? "draining" : "not_ready" },
          });
        }
        if (req.method === "GET" && path === HTTP_V1_ROUTES.metrics) {
          return new Response(await formatPrometheusMetrics(router, ws.stats, reads), {
            status: 200,
            headers: {
              "content-type": "text/plain; version=0.0.4; charset=utf-8",
              "cache-control": "no-store",
              "x-request-id": requestId,
              "x-trace-id": requestId,
            },
          });
        }
        if (req.method === "POST" && path === HTTP_V1_ROUTES.adminDrain)
          return audit.drain(req, router, requestId);
        if (req.method === "GET" && path === HTTP_V1_ROUTES.version) {
          const v = { version: CATALOG_VERSION, minClient: CATALOG_MIN_CLIENT_VERSION };
          return jsonResponse(200, v, requestId);
        }
        if (req.method === "GET" && path === HTTP_V1_ROUTES.health) {
          const ok = await router.isHealthy();
          const state: HealthReply["state"] = router.isDraining()
            ? "draining"
            : ok
              ? "accepting"
              : "unhealthy";
          return jsonResponse(ok ? 200 : 503, { state }, requestId);
        }
        const graduated = await reads.handle(req, path, authenticateApiKey, requestId);
        if (graduated) return graduated;
        if (path === HTTP_V1_ROUTES.fetch) return await fetchRoute(req, requestId);
        if (req.method === "POST" && path === HTTP_V1_ROUTES.leases)
          return await handleCreateLease(req, url, requestId);
        return await routeLease(req, srv, url, requestId);
      } catch (error) {
        return handleIngressError(req, path, requestId, error);
      }
    },
    error(err) {
      const id = randomUUID();
      logRouterUnexpectedError(null, id, err);
      return makeRouterError(500, "internal_error", id, { reason: "unexpected_error", retryable: false });
    },
    websocket: ws.handlers,
  });

  const boundPort = server.port ?? requestedPort;
  return {
    auditService: audit.service,
    auditLog: audit.accessLog,
    hostname,
    port: boundPort,
    origin: options.publicOrigin ?? `http://${hostname}:${boundPort}`,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      router.setDraining(true);
      await audit.closeWith(() => router.close());
      server.stop(true);
    },
  };
}
