// SPDX-License-Identifier: Apache-2.0

export const ANON_DENIAL_BUCKET_MS = 10_000;

export const FIXED_ANON_DENIAL_REASONS = [
  "missing_credentials",
  "invalid_token",
  "unknown_grant",
  "invalid_origin",
  "invalid_handle",
  "version_unsupported",
  "other",
] as const;

export type FixedAnonDenialReason = (typeof FIXED_ANON_DENIAL_REASONS)[number];

export interface AuthenticatedDenialRecord {
  readonly kind: "auth_deny";
  readonly nodeId: string;
  readonly tsMs: number;
  readonly principalId: string;
  readonly credentialId?: string;
  readonly op: string;
  readonly code: string;
  readonly reason: string;
  readonly status: number;
}

export interface AnonymousDenialBucketRecord {
  readonly kind: "anon_deny_bucket";
  readonly nodeId: string;
  readonly bucketStartMs: number;
  readonly bucketEndMs: number;
  readonly total: number;
  readonly reasons: Readonly<Partial<Record<FixedAnonDenialReason, number>>>;
}

export type AccessAuditRecord = AuthenticatedDenialRecord | AnonymousDenialBucketRecord;
export type AccessAuditSink = (record: AccessAuditRecord) => void;

const MAX_AUDIT_REASON_CHARS = 96;

/** Maps arbitrary unauthenticated failure reasons onto a bounded fixed enum; discards raw ids/tokens. */
export function classifyAnonDenialReason(reason: string | undefined, code?: string): FixedAnonDenialReason {
  if (code === "version_unsupported") return "version_unsupported";
  const r = (reason ?? "").toLowerCase();
  if (r.includes("origin")) return "invalid_origin";
  if (r.includes("handle")) return "invalid_handle";
  if (r.includes("missing_bearer") || r.includes("missing_credentials")) return "missing_credentials";
  if (r.includes("unknown_grant")) return "unknown_grant";
  if (
    r.includes("invalid_api_key") ||
    r.includes("invalid_bearer") ||
    r.includes("invalid_grant") ||
    r.includes("invalid_or_missing_grant") ||
    r.includes("invalid_admin") ||
    r.includes("invalid_capacity") ||
    r.includes("invalid_ticket") ||
    r.includes("unknown_ticket") ||
    r.includes("raw_token_in_url") ||
    r.includes("api_key_in_url")
  ) {
    return "invalid_token";
  }
  return "other";
}

function sanitizeAuditText(raw: string): string {
  return raw.replace(/[\r\n\t]/g, " ").slice(0, MAX_AUDIT_REASON_CHARS);
}

/**
 * Dual-lane denial audit logger (ADR 02, I06):
 * - Authenticated denials write one individual record immediately (zero raw credentials).
 * - Anonymous denials coalesce in-memory per aligned 10 s bucket and fixed reason, emitting at most
 *   one aggregate record per node per bucket on rollover or flush (zero per-request appends, no new streams).
 */
export class AccessAuditLog {
  private readonly nodeId: string;
  private readonly sink: AccessAuditSink;
  private readonly bucketMs: number;
  private activeBucketStartMs: number | null = null;
  private activeTotal = 0;
  private activeReasons: Partial<Record<FixedAnonDenialReason, number>> = {};
  private _sinkWrites = 0;
  private _authDenials = 0;
  private _anonDenials = 0;
  private _bucketFlushes = 0;

  constructor(options: { nodeId: string; sink: AccessAuditSink; bucketMs?: number }) {
    this.nodeId = options.nodeId;
    this.sink = options.sink;
    this.bucketMs = options.bucketMs ?? ANON_DENIAL_BUCKET_MS;
  }

  get sinkWrites(): number {
    return this._sinkWrites;
  }

  get authenticatedDenials(): number {
    return this._authDenials;
  }

  get anonymousDenials(): number {
    return this._anonDenials;
  }

  get bucketFlushes(): number {
    return this._bucketFlushes;
  }

  recordAuthenticatedDenial(entry: {
    principalId: string;
    credentialId?: string;
    op: string;
    code: string;
    reason: string;
    status: number;
    tsMs?: number;
  }): void {
    this._authDenials += 1;
    this._sinkWrites += 1;
    this.sink({
      kind: "auth_deny",
      nodeId: this.nodeId,
      tsMs: entry.tsMs ?? Date.now(),
      principalId: sanitizeAuditText(entry.principalId),
      ...(entry.credentialId ? { credentialId: sanitizeAuditText(entry.credentialId) } : {}),
      op: sanitizeAuditText(entry.op),
      code: sanitizeAuditText(entry.code),
      reason: sanitizeAuditText(entry.reason),
      status: entry.status,
    });
  }

  recordAnonymousDenial(reason: FixedAnonDenialReason, tsMs = Date.now()): void {
    const bucketStartMs = Math.floor(tsMs / this.bucketMs) * this.bucketMs;
    if (this.activeBucketStartMs !== null && bucketStartMs !== this.activeBucketStartMs) {
      this.emitActiveBucket();
    }
    this.activeBucketStartMs = bucketStartMs;
    this.activeTotal += 1;
    this._anonDenials += 1;
    this.activeReasons[reason] = (this.activeReasons[reason] ?? 0) + 1;
  }

  /** Flushes the active anonymous bucket when it has closed (or unconditionally when `force` is true). */
  flush(nowMs = Date.now(), force = false): boolean {
    if (this.activeBucketStartMs === null || this.activeTotal === 0) return false;
    const currentBucket = Math.floor(nowMs / this.bucketMs) * this.bucketMs;
    if (!force && currentBucket <= this.activeBucketStartMs) return false;
    this.emitActiveBucket();
    return true;
  }

  private emitActiveBucket(): void {
    if (this.activeBucketStartMs === null || this.activeTotal === 0) return;
    const record: AnonymousDenialBucketRecord = {
      kind: "anon_deny_bucket",
      nodeId: this.nodeId,
      bucketStartMs: this.activeBucketStartMs,
      bucketEndMs: this.activeBucketStartMs + this.bucketMs,
      total: this.activeTotal,
      reasons: { ...this.activeReasons },
    };
    this.activeBucketStartMs = null;
    this.activeTotal = 0;
    this.activeReasons = {};
    this._bucketFlushes += 1;
    this._sinkWrites += 1;
    this.sink(record);
  }
}
