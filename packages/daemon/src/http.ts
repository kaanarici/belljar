// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  CATALOG_MIN_CLIENT_VERSION,
  CATALOG_VERSION,
  decodeCreateLease,
  HTTP_V1_ROUTES,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { Server } from "bun";
import { type DaemonAuditWiring, serveAuditRequest } from "./audit-wiring.ts";
import { extractBearerToken } from "./auth.ts";
import { createDaemonSockets, type DaemonWsData } from "./daemon-sockets.ts";
import { EFFECTS_ROUTE, serveEffectRoute } from "./effect-route.ts";
import { createRemoteFetchRoute } from "./fetch-route.ts";
import { DaemonGraduatedReadStore } from "./graduated-reads.ts";
import { agentOwners, serveLeaseRequest } from "./http-lease-routes.ts";
import {
  assertAllowedRequestOrigin,
  badRequest,
  closeIfAsked,
  type DaemonHttpServer,
  type DaemonHttpServerOptions,
  healthResponse,
  logUnexpectedError,
  makeErrorResponse,
  makeJsonResponse,
  parseBoundedWaitMs,
  readBoundedJson,
  recordDaemonHttpDenial,
  refusedCreate,
  splitCreateProfile,
} from "./http-request.ts";
import { serveWorkspaceRoute } from "./lease-artifacts.ts";
import { bindDirectory, listResponse } from "./lease-directory.ts";
import { serveDaemonExtensionRoute } from "./lease-extensions.ts";
import type { DrainResult } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";
import { serveWebhookRoute } from "./webhook-route.ts";

async function serveNodeRequest(
  req: Request,
  url: URL,
  { manager, auth }: DaemonHttpServerOptions,
  requestId: string,
  formatPrometheusMetrics: () => string,
) {
  const path = url.pathname;
  if (req.method === "GET" && path === HTTP_V1_ROUTES.livez) {
    return makeJsonResponse(200, { ok: true, state: manager.getNodeState() }, requestId);
  }
  if (req.method === "GET" && path === HTTP_V1_ROUTES.readyz) {
    const nodeState = manager.getNodeState();
    const ready = nodeState === "healthy";
    return makeJsonResponse(ready ? 200 : 503, { ok: ready, state: nodeState }, requestId);
  }
  if (req.method === "GET" && path === HTTP_V1_ROUTES.metrics) {
    return new Response(formatPrometheusMetrics(), {
      status: 200,
      headers: {
        "content-type": "text/plain; version=0.0.4; charset=utf-8",
        "cache-control": "no-store",
        "x-request-id": requestId,
      },
    });
  }
  if (req.method === "POST" && path === HTTP_V1_ROUTES.adminDrain) {
    if (!auth.hasAdminTokens()) throw new DaemonHttpError(403, "forbidden", "admin_drain_disabled");
    if (!auth.authenticateAdmin(extractBearerToken(req))) {
      throw new DaemonHttpError(401, "unauthorized", "invalid_admin_credential");
    }
    const graceRaw = url.searchParams.get("graceMs");
    let graceMs: number | undefined;
    if (graceRaw !== null && graceRaw !== "") {
      const parsed = Number.parseInt(graceRaw, 10);
      if (!Number.isFinite(parsed) || parsed < 0) throw badRequest("invalid_graceMs");
      graceMs = parsed;
    }
    manager.transitionNodeState("draining");
    manager.audit?.record({
      event: "admin.drain",
      principalId: null,
      outcome: "ok",
      ...(graceMs !== undefined ? { meta: { graceMs } } : {}),
    });
    void manager.drain(graceMs);
    return makeJsonResponse(
      202,
      {
        ok: true,
        state: manager.getNodeState(),
        activeLeases: agentOwners.get(manager)?.active ?? manager.activeLeaseCount(),
        outstandingWork: manager.outstandingWorkCount(),
      },
      requestId,
    );
  }
  if (req.method === "GET" && path === HTTP_V1_ROUTES.version) {
    return makeJsonResponse(
      200,
      { version: CATALOG_VERSION, minClient: CATALOG_MIN_CLIENT_VERSION },
      requestId,
    );
  }
  if (req.method === "GET" && path === HTTP_V1_ROUTES.health) {
    return healthResponse(manager, requestId);
  }
  if (req.method === "GET" && path === HTTP_V1_ROUTES.capacity) {
    if (!auth.authenticateCapacityReader(extractBearerToken(req))) {
      throw new DaemonHttpError(401, "unauthorized", "invalid_capacity_credential");
    }
    if (manager.getHealthState() === "starting") {
      return makeErrorResponse(503, "service_unavailable", requestId, { reason: "sampler_uninitialized" });
    }
    const capacity = manager.getCapacity();
    const owners = agentOwners.get(manager);
    return makeJsonResponse(
      200,
      owners ? { ...capacity, activeSlots: owners.active, maxActiveSlots: owners.maxOwners } : capacity,
      requestId,
    );
  }

  if (req.method === "POST" && path === HTTP_V1_ROUTES.leases) {
    const actor = auth.authenticateRequestActor(req);
    if (!actor) throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
    const idempotencyKey = req.headers.get("idempotency-key")?.trim();
    if (!idempotencyKey || idempotencyKey.length > 256) {
      return makeErrorResponse(400, "bad_request", requestId, { reason: "missing_idempotency_key" });
    }
    const waitMs = parseBoundedWaitMs(
      url.searchParams.get("waitMs"),
      WIRE_LIMITS.DEFAULT_CREATE_WAIT_MS,
      WIRE_LIMITS.MAX_CREATE_WAIT_MS,
    );
    const { rest, profile } = splitCreateProfile(
      await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES),
    );
    const decoded = decodeCreateLease(rest);
    if (!decoded.ok) {
      return makeErrorResponse(400, "bad_request", requestId, { reason: decoded.reason });
    }
    const result = await manager.creator.createLease({
      actor,
      idempotencyKey,
      body: decoded.value,
      ...(profile ? { profile } : {}),
      waitMs,
      signal: req.signal,
    });
    return makeJsonResponse(result.status, result.reply, requestId, {
      location: HTTP_V1_ROUTES.lease(result.reply.handle),
    });
  }
  return makeErrorResponse(404, "not_found", requestId, { reason: "route_not_found" });
}

function serveWorkspaces(
  req: Request,
  url: URL,
  { manager, auth }: DaemonHttpServerOptions,
  requestId: string,
  origin: string,
) {
  assertAllowedRequestOrigin(req, origin);
  const principalId = auth.authenticateRequestActor(req)?.principalId;
  const hook = manager.audit?.workspaceHook;
  return serveWorkspaceRoute(req, url.pathname, manager.artifactStore, principalId, requestId, hook);
}

function serveArtifactRoute(
  req: Request,
  url: URL,
  options: DaemonHttpServerOptions,
  requestId: string,
  origin: string,
) {
  if (url.pathname.startsWith(`${HTTP_V1_ROUTES.workspaces}/`)) {
    return serveWorkspaces(req, url, options, requestId, origin);
  }
  if (
    url.pathname === HTTP_V1_ROUTES.extensions ||
    url.pathname.startsWith(`${HTTP_V1_ROUTES.extensions}/`)
  ) {
    assertAllowedRequestOrigin(req, origin);
    return serveDaemonExtensionRoute(
      req,
      url.pathname,
      options.manager.artifactStore,
      options.auth,
      requestId,
      options.manager.audit,
      (err) => recordDaemonHttpDenial(options.auditLog, options.auth, req, url.pathname, err),
    );
  }
  return undefined;
}

export type DaemonHttpOptions = DaemonHttpServerOptions & {
  graduatedReads?: DaemonGraduatedReadStore;
  allowLoopbackGraduatedReads?: boolean;
  /** Lets `POST /v1/fetch` name loopback origins. Default false. */
  allowLoopbackFetch?: boolean;
  /** Flushed (and closed when owned) after the drain on `close()`. */
  audit?: DaemonAuditWiring;
};
export function isRecordingExport(method: string, path: string): boolean {
  return method === "GET" && /^\/v1\/leases\/[^/]+\/live\/recording\/export$/.test(path);
}

// Bun 1.4.4 ignores per-request timeout overrides on Unix sockets. Use the same handler
// on a lazy export-only listener so the standard idle limit still protects other routes.
const exportListeners = new WeakMap<DaemonHttpServerOptions["manager"], () => string>();
export function recordingSocket(server: DaemonHttpServer): string {
  const listen = exportListeners.get(server.manager);
  if (!listen) throw new Error("owner_export_unavailable");
  return listen();
}

function listenForExports(
  path: string,
  serve: (req: Request, srv: Server<DaemonWsData>) => Promise<Response | undefined>,
) {
  // Bun's UnixServeOptions omits idleTimeout even though the Unix listener honors it.
  const bind = { unix: path, idleTimeout: 0 } satisfies Bun.Serve.UnixServeOptions<DaemonWsData> & {
    idleTimeout: number;
  };
  return Bun.serve<DaemonWsData>({
    ...(bind as Bun.Serve.UnixServeOptions<DaemonWsData>),
    async fetch(req, srv) {
      if (!isRecordingExport(req.method, new URL(req.url).pathname))
        return new Response(null, { status: 404 });
      const response = await serve(req, srv);
      if (!response) throw new Error("missing_recording_response");
      response.headers.set("connection", "close");
      return response;
    },
  });
}

function publicWsOrigin(base: string, req: Request): string {
  try {
    const u = new URL(base);
    const wsProto = u.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProto}//${u.host}`;
  } catch {
    const fallback = new URL(req.url);
    const wsProto = fallback.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProto}//${fallback.host}`;
  }
}

export function createDaemonHttpServer(options: DaemonHttpOptions): DaemonHttpServer {
  const hostname = options.hostname ?? "127.0.0.1";
  const reads =
    options.graduatedReads ??
    new DaemonGraduatedReadStore({ allowLoopback: Boolean(options.allowLoopbackGraduatedReads) });
  reads.bindStores(options);
  const requestedPort = options.port ?? 0;
  const { manager, auth, auditLog } = options;
  const auditService = options.auditService ?? options.audit?.audit.service;
  reads.bindAudit(manager.audit);
  const remoteFetch = createRemoteFetchRoute(options);
  const owners = bindDirectory(options);

  let inFlightRequests = 0;
  let lastActivityAtMs = Date.now();
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let serverClosed = false;
  let server: Server<DaemonWsData>;

  const sockets = createDaemonSockets(manager, () => {
    lastActivityAtMs = Date.now();
  });
  const metrics = () => sockets.formatPrometheusMetrics() + reads.formatPrometheusMetrics();

  const toPublicWsOrigin = (req: Request) =>
    publicWsOrigin(options.publicOrigin ?? `http://${hostname}:${server.port}`, req);
  server = Bun.serve<DaemonWsData>({
    ...(options.unix ? { unix: options.unix } : { hostname, port: requestedPort }),
    fetch: async (req, srv) => closeIfAsked(refusedCreate(req, options) ?? (await serve(req, srv)), options),
    websocket: sockets.websocket,
  });

  let exports: Server<DaemonWsData> | undefined;
  if (options.unix && !options.refuseCreates) {
    const path = `${options.unix}.e`;
    exportListeners.set(manager, () => {
      exports ??= listenForExports(path, serve);
      return path;
    });
  }

  async function serve(req: Request, srv: Server<DaemonWsData>): Promise<Response | undefined> {
    const requestId = randomUUID();
    inFlightRequests += 1;
    lastActivityAtMs = Date.now();
    try {
      const url = new URL(req.url);
      if (isRecordingExport(req.method, url.pathname)) srv.timeout(req, 0);
      if (/^\/v1\/webhooks(?:\/|$)/.test(url.pathname))
        return await serveWebhookRoute(req, options, requestId, origin);
      if (url.pathname === HTTP_V1_ROUTES.audit || url.pathname === HTTP_V1_ROUTES.auditExport) {
        assertAllowedRequestOrigin(req, origin);
        return await serveAuditRequest(req, url, { auth, service: auditService, auditLog }, requestId);
      }
      const graduated = await reads.handle(req, url.pathname, auth, requestId);
      if (graduated) return graduated;
      if (url.pathname === HTTP_V1_ROUTES.fetch) return await remoteFetch(req, requestId, origin);
      if (url.pathname.startsWith(EFFECTS_ROUTE)) {
        return await serveEffectRoute(req, url.pathname, auth, manager, requestId, origin);
      }
      const artifact = serveArtifactRoute(req, url, options, requestId, origin);
      if (artifact) return await artifact;
      if (url.pathname.startsWith(`${HTTP_V1_ROUTES.leases}/`)) {
        return await serveLeaseRequest(req, srv, url, options, requestId, origin, toPublicWsOrigin);
      }
      if (req.method === "GET" && url.pathname === HTTP_V1_ROUTES.leases) {
        assertAllowedRequestOrigin(req, origin);
        return await listResponse(options, req, url, requestId, owners);
      }
      return await serveNodeRequest(req, url, options, requestId, metrics);
    } catch (error) {
      if (error instanceof DaemonHttpError) {
        recordDaemonHttpDenial(auditLog, auth, req, new URL(req.url).pathname, error);
        return makeErrorResponse(error.status, error.code, requestId, {
          ...(error.reason ? { reason: error.reason } : {}),
          ...(error.wireMessage ? { message: error.wireMessage } : {}),
          ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
        });
      }
      logUnexpectedError(req, requestId, error);
      return makeErrorResponse(500, "internal_error", requestId, { reason: "unexpected_error" });
    } finally {
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      lastActivityAtMs = Date.now();
    }
  }

  const boundPort = server.port ?? requestedPort;
  const origin = options.publicOrigin ?? `http://${hostname}:${boundPort}`;

  let closePromise: Promise<DrainResult> | null = null;
  const closeAll = (graceMs = 0): Promise<DrainResult> => {
    if (closePromise) return closePromise;
    serverClosed = true;
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = undefined;
    }
    closePromise = (async () => {
      const result = await manager.drain(graceMs);
      exportListeners.delete(manager);
      exports?.stop(true);
      server.stop(true);
      await options.audit?.close();
      return result;
    })();
    return closePromise;
  };

  if (options.idleShutdownMs !== undefined && options.idleShutdownMs > 0) {
    const idleCutoff = options.idleShutdownMs;
    const pollMs = Math.min(1_000, Math.max(100, Math.floor(idleCutoff / 4)));
    idleTimer = setInterval(() => {
      if (
        !serverClosed &&
        inFlightRequests === 0 &&
        manager.activeLeaseCount() === 0 &&
        !options.isBusy?.() &&
        manager.pendingReapCount() === 0 &&
        Date.now() - lastActivityAtMs >= idleCutoff
      ) {
        void closeAll(0).finally(() => {
          options.onIdleShutdown?.();
        });
      }
    }, pollMs);
    idleTimer.unref?.();
  }

  return {
    nodeId: manager.nodeId,
    bootId: manager.bootId,
    hostname,
    port: boundPort,
    origin,
    manager,
    auth,
    ...(auditService ? { auditService } : {}),
    health() {
      lastActivityAtMs = Date.now();
      return healthResponse(manager, randomUUID());
    },
    drain(graceMs?: number): Promise<DrainResult> {
      return closeAll(graceMs);
    },
    async close(): Promise<void> {
      await closeAll(0);
    },
  };
}
