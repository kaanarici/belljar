// SPDX-License-Identifier: Apache-2.0
// Trace recordings on the wire: limits, refusals, requests and replies.
import { BelljarError } from "./errors.ts";
import type { WireErrorCode } from "./http-types.ts";
import { bool, type DecodeResult, decode, object, refuse } from "./shape.ts";

/** Ids customers choose for workspaces and extensions. */
export const isValidId = (raw: unknown): raw is string =>
  typeof raw === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw);
export const isValidTraceId = (raw: unknown): raw is string =>
  typeof raw === "string" && /^(?!(?:start|stop)$)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw);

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

const startTrace = object<StartLeaseTraceRequest>({
  traceId: (raw) => (isValidTraceId(raw) ? raw : refuse("invalid_trace_id")),
  recordCredentialedGets: bool,
});

/** `POST /v1/leases/:id/traces/start`; an empty body starts a trace with defaults. */
export const decodeStartLeaseTraceRequest = (raw: unknown): DecodeResult<StartLeaseTraceRequest> =>
  decode(startTrace, raw ?? {}, "invalid_trace_start_request");

/** The digest and the public key travel in headers, the key as base64url. */
export const traceReplyHeaders = ({
  sha256,
  publicKeyPem,
}: Pick<LeaseTraceSummary, "sha256" | "publicKeyPem">) => ({
  "content-type": TRACE_CONTENT_TYPE,
  [TRACE_SHA256_HEADER]: sha256,
  [TRACE_PUBKEY_HEADER]: Buffer.from(publicKeyPem).toString("base64url"),
});
