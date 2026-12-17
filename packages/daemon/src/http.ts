// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  CATALOG_MIN_CLIENT_VERSION,
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  decodeControlRequest,
  decodeCreateLease,
  decodeRetirementReason,
  type HealthReply,
  HTTP_V1_ROUTES,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { Server } from "bun";
import { type DaemonAuthStore, extractBearerToken } from "./auth.ts";
import { createDaemonSockets, type DaemonWsData } from "./daemon-sockets.ts";
import { EFFECT_RUN_HEADER, EFFECTS_ROUTE, serveEffectRoute } from "./effect-route.ts";
import { DaemonGraduatedReadStore } from "./graduated-reads.ts";
import {
  assertAllowedRequestOrigin,
  badRequest,
  type DaemonHttpServer,
  type DaemonHttpServerOptions,
  decodeLeaseIdSegment,
  decodeOpsBodyWithVersion,
  decodeProfileRequest,
  decodeStrictBody,
  logUnexpectedError,
  MAX_UPLOAD_JSON_BYTES,
  makeErrorResponse,
  makeJsonResponse,
  parseBoundedWaitMs,
  readBoundedJson,
  recordDaemonHttpDenial,
  requireBearer,
  requireIfMatchGeneration,
  splitCreateProfile,
  throwGrantFailure,
  type WsOrigin,
} from "./http-request.ts";
import type { DaemonLeaseManager, DrainResult } from "./leases.ts";
import { handleLiveRoute } from "./live-route.ts";
import { DaemonHttpError } from "./ops.ts";

async function serveNodeRequest(
  req: Request,
  url: URL,
  { manager, auth }: DaemonHttpServerOptions,
  requestId: string,
  formatPrometheusMetrics: () => string,
) {
  const path = url.pathname;
  // 1. Liveness, readiness, Prometheus metrics, health, and admin drain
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
    void manager.drain(graceMs);
    return makeJsonResponse(
      202,
      {
        ok: true,
        state: manager.getNodeState(),
        activeLeases: manager.activeLeaseCount(),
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
    const state = manager.getHealthState();
    const body: HealthReply = { state };
    return makeJsonResponse(state === "accepting" ? 200 : 503, body, requestId);
  }
  if (req.method === "GET" && path === HTTP_V1_ROUTES.capacity) {
    if (!auth.authenticateCapacityReader(extractBearerToken(req))) {
      throw new DaemonHttpError(401, "unauthorized", "invalid_capacity_credential");
    }
    if (manager.getHealthState() === "starting") {
      return makeErrorResponse(503, "service_unavailable", requestId, { reason: "sampler_uninitialized" });
    }
    return makeJsonResponse(200, manager.getCapacity(), requestId);
  }

  // 3. POST /v1/leases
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

async function serveLeaseRequest(
  req: Request,
  srv: Server<DaemonWsData>,
  url: URL,
  { manager, auth, auditLog }: DaemonHttpServerOptions,
  requestId: string,
  origin: string,
  toPublicWsOrigin: WsOrigin,
) {
  assertAllowedRequestOrigin(req, origin);
  const path = url.pathname;
  const leaseMatch = path.match(/^\/v1\/leases\/([^/]+)(\/.*)?$/);
  if (!leaseMatch?.[1]) throw new DaemonHttpError(404, "not_found", "route_not_found");
  const leaseId = decodeLeaseIdSegment(leaseMatch[1]);
  if (!leaseId) throw badRequest("invalid_lease_id");
  const subPath = leaseMatch[2] ?? "";

  // 4. GET /v1/leases/:id
  if (req.method === "GET" && subPath === "") {
    const token = requireBearer(req, "missing_credentials");
    const apiKey = auth.authenticateRequestActor(req);
    let grantResult: ReturnType<DaemonAuthStore["verifyGrant"]> | undefined;
    if (!apiKey) {
      grantResult = auth.verifyGrant(token, {
        leaseId,
        scopes: ["owner_bootstrap", "session", "cdp_owner", "cdp_observer"],
      });
      if (!grantResult.ok) throwGrantFailure(grantResult);
    }
    const waitMs = parseBoundedWaitMs(url.searchParams.get("waitMs"), 0, WIRE_LIMITS.MAX_GET_WAIT_MS);
    const includeOwner = url.searchParams.get("include") === "owner";
    const statusObj = await manager.access.getLeaseStatus({
      leaseId,
      ...(apiKey ? { apiKey } : {}),
      ...(grantResult?.ok ? { grant: grantResult.grant } : {}),
      waitMs,
      includeOwner,
      signal: req.signal,
    });
    return makeJsonResponse(200, statusObj, requestId);
  }

  // 5. DELETE /v1/leases/:id
  if (req.method === "DELETE" && subPath === "") {
    const actor = auth.authenticateRequestActor(req);
    if (!actor) throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
    const generation = requireIfMatchGeneration(req);
    const reasonRes = decodeRetirementReason(url.searchParams.get("reason"));
    if (!reasonRes.ok) throw badRequest(reasonRes.reason);
    const syncRaw = url.searchParams.get("sync");
    const sync = syncRaw === "1" || syncRaw === "true";
    const receipt = await manager.deleteLease({
      leaseId,
      generation,
      actor,
      reason: reasonRes.value,
      ...(sync ? { sync: true } : {}),
    });
    return makeJsonResponse(200, receipt, requestId);
  }

  // 6. POST /v1/leases/:id/control
  if (req.method === "POST" && subPath === "/control") {
    const verified = auth.verifyGrant(extractBearerToken(req), {
      leaseId,
      scopes: ["owner_bootstrap", "session"],
    });
    if (!verified.ok) throwGrantFailure(verified);
    const generation = requireIfMatchGeneration(req);
    const decoded = decodeControlRequest(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!decoded.ok) throw badRequest(decoded.reason);
    const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
    const result = await manager.access.handleControl({
      leaseId,
      generation,
      grant: verified.grant,
      request: decoded.value,
      publicOrigin: origin,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    if (result.status === 204) {
      return new Response(null, {
        status: 204,
        headers: { "x-request-id": requestId, "cache-control": "no-store" },
      });
    }
    return makeJsonResponse(result.status, result.reply, requestId);
  }

  // 7. POST /v1/leases/:id/ops
  if (req.method === "POST" && subPath === "/ops") {
    const token = requireBearer(req);
    const verified = auth.verifyGrant(token, { leaseId, scopes: ["session"] });
    if (!verified.ok) throwGrantFailure(verified);
    const generation = requireIfMatchGeneration(req);
    const rawBody = await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES);
    const { request, negotiatedVersion } = decodeOpsBodyWithVersion(req, rawBody);
    const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
    const omitState = req.headers.get("x-belljar-state") === "none";
    const effectRun = req.headers.get(EFFECT_RUN_HEADER)?.trim() || undefined;
    const reply = await manager.access.dispatchOp({
      leaseId,
      generation,
      rawToken: token,
      request,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(negotiatedVersion ? { clientVersion: negotiatedVersion } : {}),
      ...(omitState ? { omitState: true } : {}),
      ...(auditLog ? { auditLog } : {}),
      ...(effectRun ? { effectRun } : {}),
    });
    return makeJsonResponse(
      200,
      reply,
      requestId,
      negotiatedVersion ? { [CATALOG_VERSION_HEADER]: negotiatedVersion } : {},
    );
  }

  return serveLeaseResource(req, srv, leaseId, subPath, manager, requestId, toPublicWsOrigin);
}
async function serveLeaseResource(
  req: Request,
  srv: Server<DaemonWsData>,
  leaseId: string,
  subPath: string,
  manager: DaemonLeaseManager,
  requestId: string,
  toPublicWsOrigin: WsOrigin,
) {
  // 8. Lease-scoped files: downloads (read), uploads and encrypted profile save (full)
  if (req.method === "GET" && subPath === "/downloads") {
    const downloads = manager.access.listDownloads(leaseId, extractBearerToken(req));
    return makeJsonResponse(200, { downloads }, requestId);
  }
  if (req.method === "GET" && subPath.startsWith("/downloads/")) {
    let filename: string;
    try {
      filename = decodeURIComponent(subPath.slice("/downloads/".length));
    } catch {
      throw badRequest("invalid_filename");
    }
    const file = manager.access.resolveDownload(leaseId, extractBearerToken(req), filename);
    return new Response(Bun.file(file.path), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        "content-length": String(file.bytes),
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "x-request-id": requestId,
      },
    });
  }
  if (req.method === "POST" && subPath === "/uploads") {
    const token = extractBearerToken(req);
    manager.access.authorizeLeaseFiles(leaseId, token, "full");
    const body = decodeStrictBody(await readBoundedJson(req, MAX_UPLOAD_JSON_BYTES), [
      "filename",
      "contentBase64",
    ]);
    if (typeof body.filename !== "string") throw badRequest("invalid_filename");
    if (typeof body.contentBase64 !== "string") throw badRequest("invalid_base64");
    const receipt = manager.access.writeUpload(leaseId, token, body.filename, body.contentBase64);
    return makeJsonResponse(201, receipt, requestId);
  }
  if (req.method === "POST" && subPath === "/profile/save") {
    const token = extractBearerToken(req);
    const body = decodeStrictBody(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES), [
      "profileId",
      "allowedOrigins",
      "expectedVersion",
    ]);
    const { expectedVersion } = body;
    if (
      expectedVersion !== undefined &&
      (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
    ) {
      throw badRequest("invalid_expectedVersion");
    }
    const metadata = await manager.access.saveProfile(leaseId, token, {
      ...decodeProfileRequest(body.profileId, body.allowedOrigins),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    return makeJsonResponse(200, metadata, requestId);
  }

  // 9. Embeddable live view: page, SSE frames, single frame, interactive input
  if (subPath === "/live" || subPath.startsWith("/live/")) {
    return await handleLiveRoute(req, subPath, leaseId, manager, requestId);
  }

  // 10. CDP Discovery & WebSocket Upgrade (accept optional trailing slash for Playwright connectOverCDP)
  const normalizedSubPath = subPath.endsWith("/") && subPath.length > 1 ? subPath.slice(0, -1) : subPath;
  if (
    req.method === "GET" &&
    (normalizedSubPath === "/cdp/json/version" ||
      normalizedSubPath === "/cdp/json/list" ||
      normalizedSubPath === "/cdp/json")
  ) {
    const { gateway } = await manager.access.getOrCreateCdpGateway(leaseId, requireBearer(req));
    const publicWsUrl = `${toPublicWsOrigin(req)}${HTTP_V1_ROUTES.leaseCdpWs(leaseId)}`;
    const payload =
      normalizedSubPath === "/cdp/json/version"
        ? await gateway.getVersionPayload(publicWsUrl)
        : await gateway.getTargetListPayload(publicWsUrl);
    return makeJsonResponse(200, payload, requestId);
  }

  if (req.method === "GET" && subPath === "/cdp/ws") {
    const { gateway } = await manager.access.getOrCreateCdpGateway(leaseId, requireBearer(req));
    const upgraded = srv.upgrade(req, { data: { gateway } });
    if (upgraded) return undefined;
    return makeErrorResponse(400, "bad_request", requestId, { reason: "websocket_upgrade_required" });
  }

  return makeErrorResponse(404, "not_found", requestId, { reason: "route_not_found" });
}
export type DaemonHttpOptions = DaemonHttpServerOptions & {
  graduatedReads?: DaemonGraduatedReadStore;
  allowLoopbackGraduatedReads?: boolean;
};
export function createDaemonHttpServer(options: DaemonHttpOptions): DaemonHttpServer {
  const hostname = options.hostname ?? "127.0.0.1";
  const reads =
    options.graduatedReads ??
    new DaemonGraduatedReadStore({ allowLoopback: Boolean(options.allowLoopbackGraduatedReads) });
  const requestedPort = options.port ?? 0;
  const { manager, auth, auditLog } = options;
  const services = { manager, auth, ...(auditLog ? { auditLog } : {}) };

  let inFlightRequests = 0;
  let lastActivityAtMs = Date.now();
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let serverClosed = false;
  let server: Server<DaemonWsData>;

  const sockets = createDaemonSockets(manager, () => {
    lastActivityAtMs = Date.now();
  });
  const metrics = () => sockets.formatPrometheusMetrics() + reads.formatPrometheusMetrics();

  const toPublicWsOrigin = (req: Request): string => {
    const base = options.publicOrigin ?? `http://${hostname}:${server.port}`;
    try {
      const u = new URL(base);
      const wsProto = u.protocol === "https:" ? "wss:" : "ws:";
      return `${wsProto}//${u.host}`;
    } catch {
      const fallback = new URL(req.url);
      const wsProto = fallback.protocol === "https:" ? "wss:" : "ws:";
      return `${wsProto}//${fallback.host}`;
    }
  };

  server = Bun.serve<DaemonWsData>({
    hostname,
    port: requestedPort,
    async fetch(req, srv) {
      const requestId = randomUUID();
      inFlightRequests += 1;
      lastActivityAtMs = Date.now();
      try {
        const url = new URL(req.url);
        const graduated = await reads.handle(req, url.pathname, auth, requestId);
        if (graduated) return graduated;
        if (url.pathname.startsWith(EFFECTS_ROUTE)) {
          return await serveEffectRoute(req, url.pathname, auth, manager, requestId, origin);
        }
        if (url.pathname.startsWith(`${HTTP_V1_ROUTES.leases}/`)) {
          return await serveLeaseRequest(req, srv, url, services, requestId, origin, toPublicWsOrigin);
        }
        return await serveNodeRequest(req, url, services, requestId, metrics);
      } catch (error) {
        if (error instanceof DaemonHttpError) {
          recordDaemonHttpDenial(auditLog, auth, req, new URL(req.url).pathname, error);
          return makeErrorResponse(error.status, error.code, requestId, {
            ...(error.reason ? { reason: error.reason } : {}),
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
    },
    websocket: sockets.websocket,
  });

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
      server.stop(true);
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
    drain(graceMs?: number): Promise<DrainResult> {
      return closeAll(graceMs);
    },
    async close(): Promise<void> {
      await closeAll(0);
    },
  };
}
