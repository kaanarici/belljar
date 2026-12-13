import { debuglog } from "node:util";
import { parseIfMatchGeneration, type WireErrorBody, type WireErrorCode } from "@belljar/contracts";
import { type DaemonAuthStore, extractBearerToken } from "./auth.ts";
import * as Leases from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

export interface DaemonHttpServerOptions {
  hostname?: string;
  port?: number;
  publicOrigin?: string;
  manager: Leases.DaemonLeaseManager;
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
  readonly manager: Leases.DaemonLeaseManager;
  drain(graceMs?: number): Promise<Leases.DrainResult>;
  close(): Promise<void>;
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

export function makeJsonResponse(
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

export async function readBoundedJson(req: Request, maxBytes: number): Promise<unknown> {
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) {
    await req.body
      ?.cancel("unsupported_media_type")
      .catch(() => debuglog("belljar")("http-request: Failed to cancel unsupported body"));
    throw new DaemonHttpError(415, "unsupported_media_type", "expected_application_json");
  }
  const declaredLen = req.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await req.body
        ?.cancel("payload_too_large")
        .catch(() => debuglog("belljar")("http-request: Failed to cancel oversized body"));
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
        await reader
          .cancel("payload_too_large")
          .catch(() => debuglog("belljar")("http-request: Failed to cancel oversized reader"));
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
export const MAX_UPLOAD_JSON_BYTES = Math.ceil(Leases.MAX_UPLOAD_BYTES / 3) * 4 + 4096;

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

export function throwGrantFailure(result: { status: 401 | 403 | 410; reason: string }): never {
  const code = result.status === 410 ? "lease_expired" : result.status === 403 ? "forbidden" : "unauthorized";
  throw new DaemonHttpError(result.status, code, result.reason);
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
  return { profileId, allowedOrigins };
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
