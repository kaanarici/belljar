// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { CdpGateway, CdpGatewaySocket } from "@belljar/bridge";
import {
  decodeControlRequest,
  decodeCreateLease,
  decodeLiveViewInput,
  decodeOpRequest,
  decodeRetirementReason,
  type HealthReply,
  HTTP_V1_ROUTES,
  parseIfMatchGeneration,
  WIRE_LIMITS,
  type WireErrorBody,
  type WireErrorCode,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import {
  createLiveViewNonce,
  LiveViewerLimitError,
  liveViewPageHeaders,
  renderLiveViewPage,
} from "@belljar/runtime";
import type { Server, ServerWebSocket } from "bun";
import { type DaemonAuthStore, extractBearerToken } from "./auth.ts";
import {
  type DaemonLeaseManager,
  type DrainResult,
  type LeaseProfileRequest,
  MAX_UPLOAD_BYTES,
} from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

interface DaemonWsData {
  readonly gateway: CdpGateway;
}

export interface DaemonHttpServerOptions {
  hostname?: string;
  port?: number;
  publicOrigin?: string;
  manager: DaemonLeaseManager;
  auth: DaemonAuthStore;
  idleShutdownMs?: number;
  onIdleShutdown?: () => void;
}

export interface DaemonHttpServer {
  readonly nodeId: string;
  readonly bootId: string;
  readonly hostname: string;
  readonly port: number;
  readonly origin: string;
  readonly manager: DaemonLeaseManager;
  drain(graceMs?: number): Promise<DrainResult>;
  close(): Promise<void>;
}

/** One JSON line on stderr per unexpected 500; the client only ever sees `internal_error` + requestId. */
function logUnexpectedError(req: Request, requestId: string, error: unknown): void {
  let path = "";
  try {
    path = new URL(req.url).pathname;
  } catch {
    // keep empty path
  }
  const err = error instanceof Error ? error : undefined;
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      requestId,
      method: req.method,
      path,
      error: err ? `${err.name}: ${err.message}` : String(error),
      ...(err?.stack ? { stack: err.stack } : {}),
    })}\n`,
  );
}

function makeErrorResponse(
  status: number,
  code: WireErrorCode,
  requestId: string,
  options: { reason?: string; retryAfterMs?: number; authenticated?: boolean } = {},
): Response {
  const body: WireErrorBody = {
    error: {
      code,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
      requestId,
    },
  };
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-request-id": requestId,
    "cache-control": "no-store",
  };
  if (status === 429 && options.retryAfterMs !== undefined) {
    headers["retry-after"] = String(Math.max(1, Math.ceil(options.retryAfterMs / 1000)));
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function makeJsonResponse(
  status: number,
  payload: unknown,
  requestId: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": requestId,
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

async function readBoundedJson(req: Request, maxBytes: number): Promise<unknown> {
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) {
    await req.body?.cancel("unsupported_media_type").catch(() => {});
    throw new DaemonHttpError(415, "unsupported_media_type", "expected_application_json");
  }
  const declaredLen = req.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await req.body?.cancel("payload_too_large").catch(() => {});
      throw new DaemonHttpError(413, "payload_too_large", "request_body_too_large");
    }
  }
  if (!req.body) {
    throw new DaemonHttpError(400, "bad_request", "invalid_json");
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("payload_too_large").catch(() => {});
        throw new DaemonHttpError(413, "payload_too_large", "request_body_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  try {
    return JSON.parse(text);
  } catch {
    throw new DaemonHttpError(400, "bad_request", "invalid_json");
  }
}

function parseBoundedWaitMs(raw: string | null, defaultMs: number, maxMs: number): number {
  if (raw === null || raw === "") return defaultMs;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new DaemonHttpError(400, "bad_request", "invalid_waitMs");
  }
  return Math.min(maxMs, parsed);
}

const LIVE_HEARTBEAT_MS = 5_000;
const LIVE_INPUT_MAX_BYTES = 16 * 1024;
const LIVE_MAX_QUEUED_CHUNKS = 8;

/** SSE frames for one live-view grant; the grant is re-verified on every heartbeat. */
async function openLiveStream(
  manager: DaemonLeaseManager,
  leaseId: string,
  token: string,
): Promise<Response> {
  const auth = manager.authorizeLiveView(leaseId, token);
  const encoder = new TextEncoder();
  let open = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const pendingChunks: string[] = [];
  let viewer: { remove: () => void } | undefined;
  const stop = (): void => {
    if (!open) return;
    open = false;
    clearInterval(heartbeat);
    viewer?.remove();
    if (streamController) {
      try {
        streamController.close();
      } catch {
        // already closed by the client
      }
    }
  };
  const write = (chunk: string): void => {
    if (!open) throw new Error("live_stream_closed");
    if (!streamController) {
      if (pendingChunks.length < LIVE_MAX_QUEUED_CHUNKS) pendingChunks.push(chunk);
      return;
    }
    // Slow consumer: drop rather than buffer unbounded frames.
    if ((streamController.desiredSize ?? 0) < -LIVE_MAX_QUEUED_CHUNKS) return;
    streamController.enqueue(encoder.encode(chunk));
  };
  try {
    viewer = await auth.runtime.addLiveViewer(
      { write, end: () => stop() },
      {
        ttlMs: Math.max(1, auth.expiresAtMs - Date.now()),
        tokenId: auth.grantId,
        ...(auth.fps ? { minFrameIntervalMs: Math.round(1000 / auth.fps) } : {}),
      },
    );
  } catch (err) {
    if (err instanceof LiveViewerLimitError) {
      throw new DaemonHttpError(429, "capacity_refused", "too_many_live_viewers", 1_000);
    }
    throw err;
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (!open) {
        try {
          controller.close();
        } catch {
          // already closed
        }
        return;
      }
      write(": connected\n\n");
      for (const chunk of pendingChunks.splice(0)) {
        write(chunk);
      }
      heartbeat = setInterval(() => {
        try {
          manager.authorizeLiveView(leaseId, token);
          write(": ping\n\n");
        } catch {
          stop();
        }
      }, LIVE_HEARTBEAT_MS);
    },
    cancel() {
      stop();
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "x-belljar-live-view": auth.mode,
    },
  });
}

async function handleLiveRoute(
  req: Request,
  subPath: string,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
): Promise<Response> {
  if (req.method === "GET" && subPath === "/live") {
    const nonce = createLiveViewNonce();
    return new Response(renderLiveViewPage(nonce), { status: 200, headers: liveViewPageHeaders(nonce) });
  }
  const token = extractBearerToken(req);
  if (req.method === "GET" && subPath === "/live/stream") {
    return openLiveStream(manager, leaseId, token ?? "");
  }
  if (req.method === "GET" && subPath === "/live/frame") {
    const frame = await manager.authorizeLiveView(leaseId, token).runtime.liveFrame();
    manager.authorizeLiveView(leaseId, token);
    if (!frame) return new Response(null, { status: 204, headers: { "x-request-id": requestId } });
    return new Response(Buffer.from(frame.data, "base64"), {
      status: 200,
      headers: { "content-type": "image/jpeg", "cache-control": "no-store", "x-request-id": requestId },
    });
  }
  if (req.method === "POST" && subPath === "/live/input") {
    const auth = manager.authorizeLiveView(leaseId, token);
    if (auth.mode !== "interactive") {
      throw new DaemonHttpError(403, "forbidden", "live_view_watch_only");
    }
    const decoded = decodeLiveViewInput(await readBoundedJson(req, LIVE_INPUT_MAX_BYTES));
    if (!decoded.ok) {
      throw new DaemonHttpError(400, "bad_request", decoded.reason);
    }
    const { runtime } = manager.authorizeLiveView(leaseId, token);
    const humanInteractionSeq = await runtime.dispatchHumanInput(decoded.value);
    return makeJsonResponse(200, { ok: true, humanInteractionSeq }, requestId);
  }
  throw new DaemonHttpError(405, "bad_request", "method_not_allowed");
}

const PROFILE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_PROFILE_ORIGINS = 64;
const MAX_UPLOAD_JSON_BYTES = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 4096;

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function badRequest(reason: string): DaemonHttpError {
  return new DaemonHttpError(400, "bad_request", reason);
}

function decodeProfileRequest(profileId: unknown, allowedOrigins: unknown): LeaseProfileRequest {
  if (typeof profileId !== "string" || !PROFILE_ID_RE.test(profileId)) throw badRequest("invalid_profileId");
  if (allowedOrigins === undefined) return { profileId };
  if (
    !Array.isArray(allowedOrigins) ||
    allowedOrigins.length > MAX_PROFILE_ORIGINS ||
    !allowedOrigins.every((o): o is string => typeof o === "string" && o.length > 0 && o.length <= 2048)
  ) {
    throw badRequest("invalid_allowedOrigins");
  }
  return { profileId, allowedOrigins };
}

/** Splits the optional `profileId`/`profileAllowedOrigins` extension off a create body before the wire decoder. */
function splitCreateProfile(raw: unknown): { rest: unknown; profile?: LeaseProfileRequest } {
  if (!isPlainRecord(raw) || (!("profileId" in raw) && !("profileAllowedOrigins" in raw)))
    return { rest: raw };
  const { profileId, profileAllowedOrigins, ...rest } = raw;
  return { rest, profile: decodeProfileRequest(profileId, profileAllowedOrigins) };
}

function decodeStrictBody(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isPlainRecord(raw)) throw badRequest("body_must_be_object");
  const unknown = Object.keys(raw).find((k) => !allowed.includes(k));
  if (unknown) throw badRequest(`unknown_field_${unknown}`);
  return raw;
}

function decodeLeaseIdSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.length > 256 || decoded.includes("/") || decoded.includes("..")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function createDaemonHttpServer(options: DaemonHttpServerOptions): DaemonHttpServer {
  const hostname = options.hostname ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const { manager, auth } = options;

  let inFlightRequests = 0;
  let lastActivityAtMs = Date.now();
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let serverClosed = false;
  let server: Server<DaemonWsData>;

  const wsAdapters = new WeakMap<ServerWebSocket<DaemonWsData>, CdpGatewaySocket>();
  let wsActive = 0;
  let wsTotal = 0;
  const wsClosesByCode = new Map<string, number>();

  const formatPrometheusMetrics = (): string => {
    const snap = manager.getMetricsSnapshot();
    const lines: string[] = [
      "# HELP belljar_daemon_node_state Current daemon lifecycle state (1 = active).",
      "# TYPE belljar_daemon_node_state gauge",
    ];
    for (const st of ["healthy", "not_ready", "draining", "shutting_down"] as const) {
      lines.push(`belljar_daemon_node_state{state="${st}"} ${snap.nodeState === st ? 1 : 0}`);
    }
    lines.push(
      "# HELP belljar_daemon_leases Current leases tracked by reap state.",
      "# TYPE belljar_daemon_leases gauge",
      `belljar_daemon_leases{state="active"} ${snap.activeLeases}`,
      `belljar_daemon_leases{state="reaping"} ${snap.reapingLeases}`,
      `belljar_daemon_leases{state="reap_failed"} ${snap.reapFailedLeases}`,
      "# HELP belljar_daemon_outstanding_work In-flight create and reap operations.",
      "# TYPE belljar_daemon_outstanding_work gauge",
      `belljar_daemon_outstanding_work ${snap.outstandingWork}`,
      "# HELP belljar_daemon_lease_creates_total Lease create requests by outcome.",
      "# TYPE belljar_daemon_lease_creates_total counter",
      `belljar_daemon_lease_creates_total{outcome="accepted"} ${snap.createsAccepted}`,
      `belljar_daemon_lease_creates_total{outcome="replayed"} ${snap.createsReplayed}`,
      `belljar_daemon_lease_creates_total{outcome="refused"} ${snap.createsRefused}`,
      `belljar_daemon_lease_creates_total{outcome="error"} ${snap.createsErrored}`,
      "# HELP belljar_daemon_admission_refusals_total Lease admission refusals by reason.",
      "# TYPE belljar_daemon_admission_refusals_total counter",
    );
    for (const [reason, count] of Object.entries(snap.admissionRefusalsByReason)) {
      const safeReason = reason.replace(/["\\\n]/g, "_");
      lines.push(`belljar_daemon_admission_refusals_total{reason="${safeReason}"} ${count}`);
    }
    lines.push(
      "# HELP belljar_daemon_egress_bytes_total Total egress bytes metered across daemon leases.",
      "# TYPE belljar_daemon_egress_bytes_total counter",
      `belljar_daemon_egress_bytes_total ${snap.egressBytesTotal}`,
      "# HELP belljar_daemon_ws_connections_active Active CDP WebSocket connections.",
      "# TYPE belljar_daemon_ws_connections_active gauge",
      `belljar_daemon_ws_connections_active ${wsActive}`,
      "# HELP belljar_daemon_ws_connections_total Total CDP WebSocket connections opened.",
      "# TYPE belljar_daemon_ws_connections_total counter",
      `belljar_daemon_ws_connections_total ${wsTotal}`,
      "# HELP belljar_daemon_ws_closes_total Total CDP WebSocket closes by code.",
      "# TYPE belljar_daemon_ws_closes_total counter",
    );
    for (const [code, count] of wsClosesByCode) {
      lines.push(`belljar_daemon_ws_closes_total{code="${code}"} ${count}`);
    }
    return `${lines.join("\n")}\n`;
  };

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
          if (!auth.hasAdminTokens()) {
            return makeErrorResponse(403, "forbidden", requestId, {
              reason: "admin_drain_disabled",
            });
          }
          const token = extractBearerToken(req);
          if (!auth.authenticateAdmin(token)) {
            return makeErrorResponse(401, "unauthorized", requestId, {
              reason: "invalid_admin_credential",
            });
          }
          const graceRaw = url.searchParams.get("graceMs");
          let graceMs: number | undefined;
          if (graceRaw !== null && graceRaw !== "") {
            const parsed = Number.parseInt(graceRaw, 10);
            if (!Number.isFinite(parsed) || parsed < 0) {
              return makeErrorResponse(400, "bad_request", requestId, { reason: "invalid_graceMs" });
            }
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

        // Unauthenticated health probe (zero tenant/engine/lease leaks)
        if (req.method === "GET" && path === HTTP_V1_ROUTES.health) {
          const state = manager.getHealthState();
          const body: HealthReply = { state };
          return new Response(JSON.stringify(body), {
            status: state === "accepting" ? 200 : 503,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "x-request-id": requestId,
            },
          });
        }

        // 2. Internal capacity probe (separate capacity-reader credential)
        if (req.method === "GET" && path === HTTP_V1_ROUTES.capacity) {
          const token = extractBearerToken(req);
          if (!auth.authenticateCapacityReader(token)) {
            return makeErrorResponse(401, "unauthorized", requestId, {
              reason: "invalid_capacity_credential",
            });
          }
          if (manager.getHealthState() === "starting") {
            return makeErrorResponse(503, "service_unavailable", requestId, {
              reason: "sampler_uninitialized",
            });
          }
          return makeJsonResponse(200, manager.getCapacity(), requestId);
        }

        // 3. POST /v1/leases
        if (req.method === "POST" && path === HTTP_V1_ROUTES.leases) {
          const actor = auth.authenticateRequestActor(req);
          if (!actor) {
            return makeErrorResponse(401, "unauthorized", requestId, { reason: "invalid_api_key" });
          }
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
          const result = await manager.createLease({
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

        // Lease-scoped routes: /v1/leases/:id[...]
        const leaseMatch = path.match(/^\/v1\/leases\/([^/]+)(\/.*)?$/);
        if (!leaseMatch?.[1]) {
          return makeErrorResponse(404, "not_found", requestId, { reason: "route_not_found" });
        }
        const leaseId = decodeLeaseIdSegment(leaseMatch[1]);
        if (!leaseId) {
          return makeErrorResponse(400, "bad_request", requestId, { reason: "invalid_lease_id" });
        }
        const subPath = leaseMatch[2] ?? "";

        // 4. GET /v1/leases/:id
        if (req.method === "GET" && subPath === "") {
          const token = extractBearerToken(req);
          if (!token) {
            return makeErrorResponse(401, "unauthorized", requestId, { reason: "missing_credentials" });
          }
          const apiKey = auth.authenticateRequestActor(req);
          let grantResult: ReturnType<DaemonAuthStore["verifyGrant"]> | undefined;
          if (!apiKey) {
            grantResult = auth.verifyGrant(token, {
              leaseId,
              scopes: ["owner_bootstrap", "session", "cdp_owner", "cdp_observer"],
            });
            if (!grantResult.ok) {
              return makeErrorResponse(
                grantResult.status,
                grantResult.status === 410
                  ? "lease_expired"
                  : grantResult.status === 403
                    ? "forbidden"
                    : "unauthorized",
                requestId,
                { reason: grantResult.reason },
              );
            }
          }
          const waitMs = parseBoundedWaitMs(url.searchParams.get("waitMs"), 0, WIRE_LIMITS.MAX_GET_WAIT_MS);
          const includeOwner = url.searchParams.get("include") === "owner";
          const statusObj = await manager.getLeaseStatus({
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
          if (!actor) {
            return makeErrorResponse(401, "unauthorized", requestId, { reason: "invalid_api_key" });
          }
          const ifMatch = req.headers.get("if-match");
          if (!ifMatch) {
            return makeErrorResponse(428, "precondition_required", requestId, {
              reason: "missing_if_match_generation",
            });
          }
          const generation = parseIfMatchGeneration(ifMatch);
          if (generation === null) {
            return makeErrorResponse(400, "bad_request", requestId, { reason: "invalid_if_match_format" });
          }
          const reasonRes = decodeRetirementReason(url.searchParams.get("reason"));
          if (!reasonRes.ok) {
            return makeErrorResponse(400, "bad_request", requestId, { reason: reasonRes.reason });
          }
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
          const token = extractBearerToken(req);
          const verified = auth.verifyGrant(token, {
            leaseId,
            scopes: ["owner_bootstrap", "session"],
          });
          if (!verified.ok) {
            return makeErrorResponse(
              verified.status,
              verified.status === 410
                ? "lease_expired"
                : verified.status === 403
                  ? "forbidden"
                  : "unauthorized",
              requestId,
              { reason: verified.reason },
            );
          }
          const ifMatch = req.headers.get("if-match");
          if (!ifMatch) {
            return makeErrorResponse(428, "precondition_required", requestId, {
              reason: "missing_if_match_generation",
            });
          }
          const generation = parseIfMatchGeneration(ifMatch);
          if (generation === null) {
            return makeErrorResponse(400, "bad_request", requestId, { reason: "invalid_if_match_format" });
          }
          const rawBody = await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES);
          const decoded = decodeControlRequest(rawBody);
          if (!decoded.ok) {
            return makeErrorResponse(400, "bad_request", requestId, { reason: decoded.reason });
          }
          const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
          const result = await manager.handleControl({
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
          const token = extractBearerToken(req);
          if (!token) {
            return makeErrorResponse(401, "unauthorized", requestId, { reason: "missing_bearer" });
          }
          const ifMatch = req.headers.get("if-match");
          if (!ifMatch) {
            return makeErrorResponse(428, "precondition_required", requestId, {
              reason: "missing_if_match_generation",
            });
          }
          const generation = parseIfMatchGeneration(ifMatch);
          if (generation === null) {
            return makeErrorResponse(400, "bad_request", requestId, { reason: "invalid_if_match_format" });
          }
          const rawBody = await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES);
          const decoded = decodeOpRequest(rawBody);
          if (!decoded.ok) {
            return makeErrorResponse(400, "bad_request", requestId, { reason: decoded.reason });
          }
          const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
          const reply = await manager.dispatchOp({
            leaseId,
            generation,
            rawToken: token,
            request: decoded.value,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
          return makeJsonResponse(200, reply, requestId);
        }

        // 8. Lease-scoped files: downloads (read), uploads and encrypted profile save (full)
        if (req.method === "GET" && subPath === "/downloads") {
          const downloads = manager.listDownloads(leaseId, extractBearerToken(req));
          return makeJsonResponse(200, { downloads }, requestId);
        }
        if (req.method === "GET" && subPath.startsWith("/downloads/")) {
          let filename: string;
          try {
            filename = decodeURIComponent(subPath.slice("/downloads/".length));
          } catch {
            throw badRequest("invalid_filename");
          }
          const file = manager.resolveDownload(leaseId, extractBearerToken(req), filename);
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
          manager.authorizeLeaseFiles(leaseId, token, "full");
          const body = decodeStrictBody(await readBoundedJson(req, MAX_UPLOAD_JSON_BYTES), [
            "filename",
            "contentBase64",
          ]);
          if (typeof body.filename !== "string") throw badRequest("invalid_filename");
          if (typeof body.contentBase64 !== "string") throw badRequest("invalid_base64");
          const receipt = manager.writeUpload(leaseId, token, body.filename, body.contentBase64);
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
            (typeof expectedVersion !== "number" ||
              !Number.isSafeInteger(expectedVersion) ||
              expectedVersion < 0)
          ) {
            throw badRequest("invalid_expectedVersion");
          }
          const metadata = await manager.saveProfile(leaseId, token, {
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
        const normalizedSubPath =
          subPath.endsWith("/") && subPath.length > 1 ? subPath.slice(0, -1) : subPath;
        if (
          req.method === "GET" &&
          (normalizedSubPath === "/cdp/json/version" ||
            normalizedSubPath === "/cdp/json/list" ||
            normalizedSubPath === "/cdp/json")
        ) {
          const token = extractBearerToken(req);
          if (!token) {
            return makeErrorResponse(401, "unauthorized", requestId, { reason: "missing_bearer" });
          }
          const { gateway } = await manager.getOrCreateCdpGateway(leaseId, token);
          const publicWsUrl = `${toPublicWsOrigin(req)}${HTTP_V1_ROUTES.leaseCdpWs(leaseId)}`;
          const payload =
            normalizedSubPath === "/cdp/json/version"
              ? await gateway.getVersionPayload(publicWsUrl)
              : await gateway.getTargetListPayload(publicWsUrl);
          return makeJsonResponse(200, payload, requestId);
        }

        if (req.method === "GET" && subPath === "/cdp/ws") {
          const token = extractBearerToken(req);
          if (!token) {
            return makeErrorResponse(401, "unauthorized", requestId, { reason: "missing_bearer" });
          }
          const { gateway } = await manager.getOrCreateCdpGateway(leaseId, token);
          const upgraded = srv.upgrade(req, {
            data: { gateway },
          });
          if (upgraded) return undefined;
          return makeErrorResponse(400, "bad_request", requestId, { reason: "websocket_upgrade_required" });
        }

        return makeErrorResponse(404, "not_found", requestId, { reason: "route_not_found" });
      } catch (error) {
        if (error instanceof DaemonHttpError) {
          return makeErrorResponse(error.status, error.code, requestId, {
            ...(error.reason ? { reason: error.reason } : {}),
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
    websocket: {
      // Transport ceiling only: the gateway refuses frames over MAX_CDP_FRAME_BYTES with BACKPRESSURE.
      maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
      open(ws) {
        wsActive += 1;
        wsTotal += 1;
        const { gateway } = ws.data;
        const adapter: CdpGatewaySocket = {
          send(data: string) {
            ws.send(data);
          },
          close(code?: number, reason?: string) {
            ws.close(code, reason);
          },
          getBufferedAmount() {
            return ws.getBufferedAmount();
          },
        };
        wsAdapters.set(ws, adapter);
        const attached = gateway.attachSocket(adapter);
        if (!attached.ok) {
          ws.close(attached.code, attached.reason);
        }
      },
      message(ws, message) {
        lastActivityAtMs = Date.now();
        const adapter = wsAdapters.get(ws);
        if (!adapter) {
          ws.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "unregistered_socket");
          return;
        }
        const text =
          typeof message === "string"
            ? message
            : Buffer.from(message instanceof Uint8Array ? message : new Uint8Array(message)).toString("utf8");
        void ws.data.gateway.handleMessage(adapter, text);
      },
      close(ws, code) {
        wsActive = Math.max(0, wsActive - 1);
        const codeKey = String(code ?? 1000);
        wsClosesByCode.set(codeKey, (wsClosesByCode.get(codeKey) ?? 0) + 1);
        const adapter = wsAdapters.get(ws);
        if (adapter) {
          ws.data.gateway.detachSocket(adapter);
          wsAdapters.delete(ws);
        }
      },
    },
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
    drain(graceMs?: number): Promise<DrainResult> {
      return closeAll(graceMs);
    },
    async close(): Promise<void> {
      await closeAll(0);
    },
  };
}
