import { debuglog } from "node:util";
import {
  type AccessAuditLog,
  CATALOG_ERRORS,
  CATALOG_MIN_CLIENT_VERSION,
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  classifyAnonDenialReason,
  decodeOpRequest,
  type HealthReply,
  HTTP_V1_ROUTES,
  isCatalogOpName,
  negotiateCatalogVersion,
  type OpRequest,
  parseIfMatchGeneration,
  readBoundedJson as readBoundedJsonResult,
  type WireErrorBody,
  type WireErrorCode,
} from "@belljar/contracts";
import type { AuditService } from "@belljar/contracts/audit";
import type { ControlStore } from "@belljar/contracts/control-store";
import { type EncryptedProfileStore, normalizeAllowedOrigins } from "@belljar/runtime";
import { type DaemonAuthStore, extractBearerToken } from "./auth.ts";
import { profileHttpError } from "./lease-model.ts";
import type * as Leases from "./leases.ts";
import { DaemonHttpError, getPreencodedJson } from "./ops.ts";

export { attachPreencodedJson, getPreencodedJson } from "./ops.ts";

export interface DaemonHttpServerOptions {
  hostname?: string;
  port?: number;
  publicOrigin?: string;
  manager: Leases.DaemonLeaseManager;
  auth: DaemonAuthStore;
  auditLog?: AccessAuditLog;
  /** Serves `GET /v1/audit` and `POST /v1/audit/export`; `startDaemon` always supplies one. */
  auditService?: AuditService;
  idleShutdownMs?: number;
  onIdleShutdown?: () => void;
  /** Serve on this unix socket instead of hostname:port; `publicOrigin` then names the public front. */
  unix?: string;
  /** Answer `connection: close` on every plain response, so a handed-off socket carries one request. */
  closeAfterResponse?: boolean;
  /** Extra work that keeps idle shutdown away, such as live session owners. */
  isBusy?: () => boolean;
  /** The agent front hands creates to session owners; its own server must never launch a browser. */
  refuseCreates?: boolean;
  /** Durable graduated-read plans (webhooks get it through the lease manager). Never closed here. */
  controlStore?: ControlStore;
  /** Cookies for authenticated graduated reads; the same store backs lease profiles. */
  profileStore?: EncryptedProfileStore;
}

export interface DaemonHttpServer {
  readonly nodeId: string;
  readonly bootId: string;
  readonly hostname: string;
  readonly port: number;
  readonly origin: string;
  readonly manager: Leases.DaemonLeaseManager;
  readonly auth: DaemonAuthStore;
  readonly auditService?: AuditService;
  health(): Response;
  drain(graceMs?: number): Promise<Leases.DrainResult>;
  close(): Promise<void>;
}

/** The agent's own server never creates: a create that reached it was not routed to an owner. */
export function refusedCreate(req: Request, options: DaemonHttpServerOptions): Response | undefined {
  if (
    !options.refuseCreates ||
    req.method !== "POST" ||
    new URL(req.url).pathname !== HTTP_V1_ROUTES.leases
  ) {
    return undefined;
  }
  return makeErrorResponse(503, "service_unavailable", crypto.randomUUID(), {
    reason: "create_not_routed_to_owner",
    retryAfterMs: 100,
    retryable: true,
  });
}

/** Marks a plain response `connection: close` when the server hands each socket one request. */
export function closeIfAsked(
  res: Response | undefined,
  options: DaemonHttpServerOptions,
): Response | undefined {
  if (res && options.closeAfterResponse) res.headers.set("connection", "close");
  return res;
}

/** One JSON line on stderr per unexpected 500; the client only ever sees `internal_error` + requestId. */
export function logUnexpectedError(req: Request, requestId: string, error: unknown): void {
  let path = "";
  try {
    path = new URL(req.url).pathname;
  } catch {
    // keep empty path

    debuglog("belljar")("http-request: Could not parse request path");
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

export function makeErrorResponse(
  status: number,
  code: WireErrorCode,
  requestId: string,
  options: {
    reason?: string;
    message?: string;
    retryAfterMs?: number;
    retryable?: boolean;
    authenticated?: boolean;
  } = {},
): Response {
  const catalogMeta = (CATALOG_ERRORS as Readonly<Record<string, { retryable: boolean }>>)[code];
  const retryable = options.retryable ?? catalogMeta?.retryable;
  const body: WireErrorBody = {
    error: {
      code,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.message ? { message: options.message } : {}),
      ...(retryable !== undefined ? { retryable } : {}),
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

/** Rejects cross-origin browser requests carrying an Origin header outside the serving origin/host. */
export function assertAllowedRequestOrigin(req: Request, serverOrigin: string): void {
  const rawOrigin = req.headers.get("origin");
  if (!rawOrigin) return;
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new DaemonHttpError(403, "forbidden", "origin_not_allowed", undefined, { retryable: false });
  }
  const reqHost = req.headers.get("host");
  if (parsed.origin === serverOrigin) return;
  if (reqHost && parsed.host === reqHost) return;
  throw new DaemonHttpError(403, "forbidden", "origin_not_allowed", undefined, { retryable: false });
}

/** Decodes `/ops` body and negotiates `x-belljar-catalog-version` for catalog operations. */
export function decodeOpsBodyWithVersion(
  req: Request,
  rawBody: unknown,
): { request: OpRequest; negotiatedVersion?: string } {
  const rawOp =
    typeof rawBody === "object" && rawBody !== null && !Array.isArray(rawBody)
      ? (rawBody as { op?: unknown }).op
      : undefined;
  let clientVersion: string = CATALOG_VERSION;
  let negotiatedVersion: string | undefined;
  if (typeof rawOp === "string" && isCatalogOpName(rawOp)) {
    const header = req.headers.get(CATALOG_VERSION_HEADER);
    const effective = header === null && rawOp === "snapshot" ? CATALOG_MIN_CLIENT_VERSION : (header ?? "");
    const ver = negotiateCatalogVersion(effective, CATALOG_MIN_CLIENT_VERSION, CATALOG_VERSION);
    if (!ver.ok) {
      throw new DaemonHttpError(426, "version_unsupported", ver.reason, undefined, { retryable: false });
    }
    clientVersion = ver.version;
    negotiatedVersion = ver.version;
  }
  const decoded = decodeOpRequest(rawBody, clientVersion);
  if (!decoded.ok) {
    const code = typeof rawOp === "string" && isCatalogOpName(rawOp) ? "invalid_argument" : "bad_request";
    throw new DaemonHttpError(400, code, decoded.reason, undefined, { retryable: false });
  }
  return { request: decoded.value, ...(negotiatedVersion ? { negotiatedVersion } : {}) };
}

/** Records HTTP-level access denials into the dual-lane I06 audit log (authenticated vs anonymous). */
export function recordDaemonHttpDenial(
  auditLog: AccessAuditLog | undefined,
  auth: DaemonAuthStore,
  req: Request,
  op: string,
  err: DaemonHttpError,
): void {
  if (!auditLog) return;
  const isAccessDenial =
    err.status === 401 ||
    err.status === 403 ||
    err.status === 404 ||
    err.status === 410 ||
    err.status === 426;
  if (!isAccessDenial) return;
  let principalId = err.principalId;
  let credentialId = err.credentialId;
  if (!principalId) {
    const revoked = auth.identifyRevokedApiKey(extractBearerToken(req));
    if (revoked) {
      principalId = revoked.principalId;
      credentialId = revoked.keyId;
    }
  }
  if (principalId) {
    auditLog.recordAuthenticatedDenial({
      principalId,
      ...(credentialId ? { credentialId } : {}),
      op,
      code: err.code,
      reason: err.reason ?? err.code,
      status: err.status,
    });
  } else {
    auditLog.recordAnonymousDenial(classifyAnonDenialReason(err.reason, err.code));
  }
}

export function healthResponse(manager: Leases.DaemonLeaseManager, requestId: string): Response {
  const state = manager.getHealthState();
  return makeJsonResponse(state === "accepting" ? 200 : 503, { state } satisfies HealthReply, requestId);
}

export function makeJsonResponse(
  status: number,
  payload: unknown,
  requestId: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(getPreencodedJson(payload)?.json ?? JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": requestId,
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export async function readBoundedJson(req: Request, maxBytes: number): Promise<unknown> {
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) {
    await req.body
      ?.cancel("unsupported_media_type")
      .catch(() => debuglog("belljar")("http-request: Failed to cancel unsupported body"));
    throw new DaemonHttpError(415, "unsupported_media_type", "expected_application_json");
  }
  const read = await readBoundedJsonResult(req, maxBytes);
  if (read.ok) return read.value;
  throw read.reason === "payload_too_large"
    ? new DaemonHttpError(413, "payload_too_large", "request_body_too_large")
    : new DaemonHttpError(400, "bad_request", "invalid_json");
}

export function parseBoundedWaitMs(raw: string | null, defaultMs: number, maxMs: number): number {
  if (raw === null || raw === "") return defaultMs;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new DaemonHttpError(400, "bad_request", "invalid_waitMs");
  }
  return Math.min(maxMs, parsed);
}

const PROFILE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_PROFILE_ORIGINS = 64;

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function badRequest(reason: string): DaemonHttpError {
  return new DaemonHttpError(400, "bad_request", reason);
}

export function requireBearer(req: Request, reason = "missing_bearer"): string {
  const token = extractBearerToken(req);
  if (!token) throw new DaemonHttpError(401, "unauthorized", reason);
  return token;
}

export function requireIfMatchGeneration(req: Request): number {
  const ifMatch = req.headers.get("if-match");
  if (!ifMatch) throw new DaemonHttpError(428, "precondition_required", "missing_if_match_generation");
  const generation = parseIfMatchGeneration(ifMatch);
  if (generation === null) throw badRequest("invalid_if_match_format");
  return generation;
}

export function throwGrantFailure(result: {
  status: 401 | 403 | 410;
  reason: string;
  principalId?: string;
  credentialId?: string;
}): never {
  const code = result.status === 410 ? "lease_expired" : result.status === 403 ? "forbidden" : "unauthorized";
  throw new DaemonHttpError(result.status, code, result.reason, undefined, {
    retryable: false,
    ...(result.principalId ? { principalId: result.principalId } : {}),
    ...(result.credentialId ? { credentialId: result.credentialId } : {}),
  });
}

export function decodeProfileRequest(
  profileId: unknown,
  allowedOrigins: unknown,
): Leases.LeaseProfileRequest {
  if (typeof profileId !== "string" || !PROFILE_ID_RE.test(profileId)) throw badRequest("invalid_profileId");
  if (allowedOrigins === undefined) return { profileId };
  if (
    !Array.isArray(allowedOrigins) ||
    allowedOrigins.length > MAX_PROFILE_ORIGINS ||
    !allowedOrigins.every((o): o is string => typeof o === "string" && o.length > 0 && o.length <= 2048)
  ) {
    throw badRequest("invalid_allowedOrigins");
  }
  try {
    return { profileId, allowedOrigins: normalizeAllowedOrigins(allowedOrigins) };
  } catch (error) {
    throw profileHttpError(error);
  }
}

/** Splits the optional `profileId`/`profileAllowedOrigins` extension off a create body before the wire decoder. */
export function splitCreateProfile(raw: unknown): { rest: unknown; profile?: Leases.LeaseProfileRequest } {
  if (!isPlainRecord(raw) || (!("profileId" in raw) && !("profileAllowedOrigins" in raw)))
    return { rest: raw };
  const { profileId, profileAllowedOrigins, ...rest } = raw;
  return { rest, profile: decodeProfileRequest(profileId, profileAllowedOrigins) };
}

export function decodeStrictBody(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isPlainRecord(raw)) throw badRequest("body_must_be_object");
  const unknown = Object.keys(raw).find((k) => !allowed.includes(k));
  if (unknown) throw badRequest(`unknown_field_${unknown}`);
  return raw;
}

export function decodeLeaseIdSegment(raw: string): string | null {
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

export type WsOrigin = (req: Request) => string;
