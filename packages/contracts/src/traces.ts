// SPDX-License-Identifier: Apache-2.0
// Wire types, strict request decoders, route builders, and archived-trace HTTP serving for `.belljartrace`.
import {
  type ArchivedLeaseTrace,
  type ArchivedTracesIndex,
  type ArtifactStore,
  isValidTraceId,
  leaseTraceFileKey,
  leaseTraceIndexKey,
} from "./artifact-types.ts";
import { BelljarError } from "./errors.ts";
import type { WireErrorBody, WireErrorCode } from "./http-types.ts";

export {
  type ArchivedLeaseTrace,
  type ArchivedTracesIndex,
  isValidTraceId,
  leaseTraceFileKey,
  leaseTraceIndexKey,
};

/**
 * Recording limits, the same for local, daemon, and routed sessions. A session keeps every finished
 * recording until it closes and never evicts one: `startTraceRecording` refuses before recording when the
 * session has no room. A recording that reaches `MAX_TRACE_BYTES` stops growing and ends with a signed
 * `size_limit` gap, so `stop()` always returns what was recorded.
 */
export const MAX_TRACES_PER_LEASE = 16;
export const MAX_TRACE_BYTES = 16 * 1024 * 1024;
export const MAX_LEASE_TRACE_BYTES = 64 * 1024 * 1024;

const TRACE_REFUSALS = {
  trace_already_active: {
    status: 409,
    code: "operation_busy",
    message: "A trace recording is already active on this session",
  },
  trace_already_exists: {
    status: 409,
    code: "bad_request",
    message: "This session already has a recording with that traceId",
  },
  trace_limit_exceeded: {
    status: 429,
    code: "operation_busy",
    message: `This session is full (${MAX_TRACES_PER_LEASE} recordings or ${MAX_LEASE_TRACE_BYTES / 2 ** 20} MiB). Save its recordings and open a new session`,
  },
} as const satisfies Record<string, { status: number; code: WireErrorCode; message: string }>;

export type TraceRefusalReason = keyof typeof TRACE_REFUSALS;

/** A recording was refused before it started. Local and remote sessions throw the same `reason`. */
export class TraceRefusedError extends BelljarError {
  readonly code: WireErrorCode;
  readonly status: number;
  readonly reason: TraceRefusalReason;
  constructor(reason: TraceRefusalReason, options?: ErrorOptions) {
    const { status, code, message } = TRACE_REFUSALS[reason];
    super(`${reason}: ${message}`, options);
    this.name = "TraceRefusedError";
    this.code = code;
    this.status = status;
    this.reason = reason;
  }
}

export const isTraceRefusal = (reason: string | undefined): reason is TraceRefusalReason =>
  reason !== undefined && Object.hasOwn(TRACE_REFUSALS, reason);

export const TRACE_CONTENT_TYPE = "application/x-ndjson; charset=utf-8";
export const TRACE_SHA256_HEADER = "x-belljar-trace-sha256";
export const TRACE_PUBKEY_HEADER = "x-belljar-trace-pubkey";

const enc = encodeURIComponent;

export const TRACE_V1_ROUTES = {
  leaseTraces: (leaseId: string) => `/v1/leases/${enc(leaseId)}/traces`,
  leaseTraceStart: (leaseId: string) => `/v1/leases/${enc(leaseId)}/traces/start`,
  leaseTraceStop: (leaseId: string) => `/v1/leases/${enc(leaseId)}/traces/stop`,
  leaseTrace: (leaseId: string, traceId: string) => `/v1/leases/${enc(leaseId)}/traces/${enc(traceId)}`,
} as const;

export interface StartLeaseTraceRequest {
  readonly traceId?: string;
  readonly recordCredentialedGets?: boolean;
}

export interface StartLeaseTraceReply {
  readonly traceId: string;
  readonly active: true;
  readonly startedAtMs: number;
  readonly recordCredentialedGets: boolean;
}

export interface LeaseTraceSummary {
  readonly traceId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly entryCount: number;
  readonly publicKeyPem: string;
  readonly droppedExchanges: number;
  /** Entries left out after the recording reached `MAX_TRACE_BYTES`; above 0 the recording is incomplete. */
  readonly droppedEntries: number;
  readonly startedAtMs: number;
  readonly stoppedAtMs: number;
  readonly archived: boolean;
}

export type StopLeaseTraceReply = LeaseTraceSummary;

export interface ActiveLeaseTraceSummary {
  readonly traceId: string;
  readonly startedAtMs: number;
  readonly droppedExchanges: number;
  readonly recordCredentialedGets: boolean;
}

export interface ListLeaseTracesReply {
  readonly active?: ActiveLeaseTraceSummary;
  readonly traces: readonly LeaseTraceSummary[];
  readonly archived?: boolean;
}

export type TraceDecodeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

const START_KEYS = new Set(["traceId", "recordCredentialedGets"]);

/** Strict decoder for `POST /v1/leases/:id/traces/start`; never accepts signing keys or callbacks. */
export function decodeStartLeaseTraceRequest(raw: unknown): TraceDecodeResult<StartLeaseTraceRequest> {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "invalid_trace_start_request" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!START_KEYS.has(key)) return { ok: false, reason: `unknown_field:${key}` };
  }
  let traceId: string | undefined;
  if (obj.traceId !== undefined) {
    if (!isValidTraceId(obj.traceId)) return { ok: false, reason: "invalid_trace_id" };
    traceId = obj.traceId;
  }
  let recordCredentialedGets: boolean | undefined;
  if (obj.recordCredentialedGets !== undefined) {
    if (typeof obj.recordCredentialedGets !== "boolean") {
      return { ok: false, reason: "invalid_recordCredentialedGets" };
    }
    recordCredentialedGets = obj.recordCredentialedGets;
  }
  return {
    ok: true,
    value: {
      ...(traceId !== undefined ? { traceId } : {}),
      ...(recordCredentialedGets !== undefined ? { recordCredentialedGets } : {}),
    },
  };
}

/** Encodes a PEM public key as a single-line ASCII base64url HTTP header value. */
export function encodeTracePubKeyHeader(pem: string): string {
  return Buffer.from(pem, "utf8").toString("base64url");
}

/** Decodes a base64url `x-belljar-trace-pubkey` HTTP header back into a PEM public key, or `null` if invalid. */
export function decodeTracePubKeyHeader(raw: string | null | undefined): string | null {
  if (!raw || !/^[A-Za-z0-9_-]{16,4096}$/.test(raw.trim())) return null;
  try {
    const decoded = Buffer.from(raw.trim(), "base64url").toString("utf8");
    return decoded.includes("-----BEGIN PUBLIC KEY-----") && decoded.includes("-----END PUBLIC KEY-----")
      ? decoded
      : null;
  } catch {
    return null;
  }
}

/** Builds a standardized `.belljartrace` download response with digest and public key headers. */
export function traceFileResponse(
  body: BodyInit,
  meta: {
    readonly traceId: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly publicKeyPem: string;
  },
  requestId: string,
): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": TRACE_CONTENT_TYPE,
      "content-disposition": `attachment; filename*=UTF-8''${enc(`${meta.traceId}.belljartrace`)}`,
      "content-length": String(meta.bytes),
      etag: `"${meta.sha256.replace(/"/g, "")}"`,
      [TRACE_SHA256_HEADER]: meta.sha256,
      [TRACE_PUBKEY_HEADER]: encodeTracePubKeyHeader(meta.publicKeyPem),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "x-request-id": requestId,
    },
  });
}

function traceJson(status: number, payload: unknown, requestId: string): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": requestId,
      "cache-control": "no-store",
    },
  });
}

function traceError(status: number, code: WireErrorCode, reason: string, requestId: string): Response {
  const body: WireErrorBody = { error: { code, reason, requestId } };
  return traceJson(status, body, requestId);
}

/** Serves post-close archived traces (listing or one `.belljartrace` file), strictly scoped to `principalId`. */
export async function serveArchivedTraces(
  store: ArtifactStore,
  principalId: string,
  leaseId: string,
  traceId: string | undefined,
  requestId: string,
): Promise<Response> {
  const found = await store.get(leaseTraceIndexKey(principalId, leaseId));
  let index: Partial<ArchivedTracesIndex> | undefined;
  if (found) {
    try {
      index = JSON.parse(new TextDecoder().decode(found.body)) as Partial<ArchivedTracesIndex>;
    } catch {
      return traceError(500, "internal_error", "corrupt_traces_index", requestId);
    }
  }
  if (index?.leaseId !== leaseId || !Array.isArray(index.traces)) {
    return traceError(404, "not_found", "lease_not_found", requestId);
  }
  const traces: LeaseTraceSummary[] = index.traces.map((t) => ({
    traceId: t.traceId,
    sha256: t.sha256,
    bytes: t.bytes,
    entryCount: t.entryCount,
    publicKeyPem: t.publicKeyPem,
    droppedExchanges: t.droppedExchanges,
    droppedEntries: t.droppedEntries,
    startedAtMs: t.startedAtMs,
    stoppedAtMs: t.stoppedAtMs,
    archived: true,
  }));
  if (traceId === undefined) {
    const reply: ListLeaseTracesReply = { traces, archived: true };
    return traceJson(200, reply, requestId);
  }
  if (!isValidTraceId(traceId)) {
    return traceError(400, "bad_request", "invalid_trace_id", requestId);
  }
  const entry = traces.find((t) => t.traceId === traceId);
  if (!entry) return traceError(404, "not_found", "trace_not_found", requestId);
  const object = await store.get(leaseTraceFileKey(principalId, leaseId, traceId));
  if (!object) return traceError(404, "not_found", "trace_not_found", requestId);
  return traceFileResponse(
    object.body as Uint8Array<ArrayBuffer>,
    {
      traceId: entry.traceId,
      bytes: object.body.byteLength,
      sha256: entry.sha256,
      publicKeyPem: entry.publicKeyPem,
    },
    requestId,
  );
}
