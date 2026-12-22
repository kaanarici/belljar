import type { ActionEffect, ActionStep, ObservedActionRequest } from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";

export const TRACE_FORMAT = "belljar-trace/v1";
export const TRACE_FILE_EXTENSION = ".belljartrace";
export const TRACE_HTTP_BODY_LIMIT = 64 * 1024;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
/** `ActionStep` in JSON form: RegExps become `/source/flags`, node targets become their `@eN` ref. */
export type TraceActionStep = { readonly op: string } & { readonly [key: string]: JsonValue };

export interface TraceHeader {
  readonly kind: "header";
  readonly format: typeof TRACE_FORMAT;
  readonly traceId: string;
  readonly principalId: string;
  readonly createdAtMs: number;
  readonly startUrl: string;
}

/** Semantic identity of an action's target, so replay re-finds it by role and name instead of by `@eN` position. */
export interface TraceTargetDescriptor {
  readonly role: string;
  readonly name?: string;
}

interface Stamped {
  readonly seq: number;
  readonly timestampMs: number;
}

export type TraceEntry =
  | (Stamped & {
      readonly kind: "navigate";
      readonly url: string;
      readonly finalUrl: string;
      readonly status?: number;
    })
  | (Stamped & {
      readonly kind: "snapshot";
      readonly url: string;
      readonly snapshotId: number;
      readonly tree: string;
      readonly estimatedTokens: number;
    })
  | (Stamped & {
      readonly kind: "action";
      readonly step: TraceActionStep;
      readonly effect: ActionEffect;
      readonly refusalReason?: string;
      readonly urlAfter: string;
      readonly requestMatched?: ObservedActionRequest;
      readonly targetDescriptor?: TraceTargetDescriptor;
    })
  | (Stamped & {
      readonly kind: "http";
      readonly method: string;
      readonly url: string;
      readonly status: number;
      readonly contentType?: string;
      readonly requestHeaders?: Readonly<Record<string, string>>;
      readonly responseHeaders?: Readonly<Record<string, string>>;
      readonly responseBody?: JsonValue;
      readonly responseBodyTruncated?: boolean;
      /** The page sent credentials (cookies or auth) with this request. */
      readonly credentialed?: boolean;
    })
  | (Stamped & {
      readonly kind: "gap";
      /** `size_limit` closes a recording that reached `MAX_TRACE_BYTES`; everything after it is missing. */
      readonly reason: "http_ring_overrun" | "size_limit";
      readonly dropped: number;
    });

export type TraceSnapshotEntry = Extract<TraceEntry, { kind: "snapshot" }>;
export type TraceActionEntry = Extract<TraceEntry, { kind: "action" }>;
export type TraceHttpEntry = Extract<TraceEntry, { kind: "http" }>;
export type TraceGapEntry = Extract<TraceEntry, { kind: "gap" }>;

export interface TraceSignature {
  readonly kind: "signature";
  readonly entryCount: number;
  readonly sha256: string;
  readonly algorithm: "ed25519";
  readonly signatureBase64: string;
  readonly publicKeyPem?: string;
}

export interface SignedTrace {
  readonly ndjson: string;
  readonly traceId: string;
  readonly entryCount: number;
  readonly sha256: string;
  readonly publicKeyPem: string;
  /** Number of captured HTTP exchanges dropped before trace flush when the capture ring overran (omitted when 0). */
  readonly droppedExchanges?: number;
  /** Entries left out after the recording reached its size limit (omitted when 0). */
  readonly droppedEntries?: number;
}

/** In-process brand set populated only by `TraceRecorder.finalize()`; JSON-deserialized objects are never members. */
const IN_PROCESS_SIGNED_TRACES = new WeakSet<SignedTrace>();

export function markInProcessSignedTrace(trace: SignedTrace): SignedTrace {
  IN_PROCESS_SIGNED_TRACES.add(trace);
  return trace;
}

export function isInProcessSignedTrace(trace: SignedTrace): boolean {
  return IN_PROCESS_SIGNED_TRACES.has(trace);
}

export interface VerifiedTrace {
  readonly header: TraceHeader;
  readonly entries: readonly TraceEntry[];
  readonly sha256: string;
  readonly publicKeyPem: string;
  /** True when the caller supplied the key; false means integrity only (key came from the file). */
  readonly keyPinned: boolean;
}

export type TraceVerificationCode =
  | "invalid_format"
  | "hash_mismatch"
  | "signature_invalid"
  | "missing_signature";

export class TraceVerificationError extends BelljarError {
  readonly code: TraceVerificationCode;
  constructor(code: TraceVerificationCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "TraceVerificationError";
    this.code = code;
  }
}

/** Same credential-header rule the egress broker redacts with (token/secret/key/session-like names). */
const CREDENTIAL_HEADER =
  /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:token|secret|api[-_]?key|key|session|password|passwd|credential)/i;

export function stripSecretHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADER.test(key)) out[key.toLowerCase()] = value;
  }
  return out;
}

/** Credential-named query or fragment params (OAuth codes, tokens, signatures, session ids, keys). */
const SECRET_URL_PARAM =
  /token|secret|passw(?:or)?d|session|(?:api|access)[-_]?key|credential|signature|^(?:key|auth|authorization|code|sig)$|[-_]sig$/i;

function rewriteSecretParams(params: string, mode: "redact" | "strip"): string | undefined {
  const parsed = new URLSearchParams(params);
  if (!parsed.keys().some((key) => SECRET_URL_PARAM.test(key))) return undefined;
  const out = new URLSearchParams();
  for (const [key, value] of parsed) {
    if (!SECRET_URL_PARAM.test(key)) out.append(key, value);
    else if (mode === "redact") out.append(key, "[REDACTED]");
  }
  return out.toString();
}

/**
 * Redacts (or with `"strip"`, removes) credential-named query and fragment params and URL userinfo.
 * URLs without any are returned byte-for-byte, so ordinary navigations replay exactly as recorded.
 */
export function scrubTraceUrl(raw: string, mode: "redact" | "strip" = "redact"): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  let changed = false;
  const search = rewriteSecretParams(url.search.slice(1), mode);
  if (search !== undefined) {
    url.search = search;
    changed = true;
  }
  const hash = url.hash.includes("=") ? rewriteSecretParams(url.hash.slice(1), mode) : undefined;
  if (hash !== undefined) {
    url.hash = hash;
    changed = true;
  }
  if (url.username || url.password) {
    url.username = "";
    url.password = "";
    changed = true;
  }
  return changed ? url.href : raw;
}

const EMBEDDED_URL = /https?:\/\/[^\s"'<>]*[^\s"'<>).,;]/g;

/** Scrubs every absolute URL inside a string: snapshot trees, link hrefs, selectors, step URLs. */
export function scrubEmbeddedUrls(text: string): string {
  return text.includes("://") ? text.replace(EMBEDDED_URL, (url) => scrubTraceUrl(url)) : text;
}

export function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  const text = JSON.stringify(value, (_key, v: unknown) =>
    v instanceof RegExp ? `/${v.source}/${v.flags}` : v,
  );
  return text === undefined ? undefined : (JSON.parse(text) as JsonValue);
}

/** Canonical JSON form of a step, so recorded and replayed steps compare byte-for-byte. */
export function normalizeTraceStep(step: ActionStep): TraceActionStep {
  const target =
    "target" in step && step.target !== undefined && typeof step.target !== "string"
      ? step.target.ref
      : undefined;
  const json = toJsonValue(target === undefined ? step : { ...step, target });
  if (!json || typeof json !== "object" || Array.isArray(json) || typeof json.op !== "string") {
    throw new TypeError("Action step must serialize to a JSON object with an op.");
  }
  return { ...json, op: json.op };
}
