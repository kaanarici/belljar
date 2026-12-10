// SPDX-License-Identifier: Apache-2.0
// Store-independent intent rules shared by the SQLite and Postgres intent stores.
import { type LeaseState, type PendingLease, WIRE_LIMITS } from "@belljar/contracts";

export interface PlacementAttempt {
  nodeId: string;
  bootId: string;
  attemptId: string;
}

export type CreateIntentState = "pending" | "accepted" | "refused" | "lost";

/**
 * Non-secret metadata persisted for an accepted create intent.
 * Never contains owner.token, grant tokens, or any bearer credential.
 */
export interface AcceptedIntentMeta {
  readonly nodeId: string;
  readonly bootId: string;
  readonly daemonLeaseId: string;
  readonly routeKeyId: string;
  readonly acquired: PendingLease;
  readonly statusSummary: {
    readonly leaseId: string;
    readonly generation: number;
    readonly state: LeaseState;
    readonly deadlineMs: number;
  };
}

export interface ClaimFence {
  readonly claimOwner: string;
  readonly claimToken: string;
  readonly incarnationId: string;
  /** Optional monotonic claim generation check (verified when provided). */
  readonly claimGeneration?: number;
}

export interface CreateIntentRecord {
  principalId: string;
  credentialId: string;
  idempotencyKey: string;
  /** Non-repeating UUID minted on every row INSERT; eliminates cross-lifetime ABA races. */
  incarnationId: string;
  bodyHash: string;
  state: CreateIntentState;
  attemptSeq: number;
  attempt?: PlacementAttempt;
  triedNodes: string[];
  acceptedStatus?: 201 | 202;
  acceptedMeta?: AcceptedIntentMeta;
  refusalReason?: string;
  retryAfterMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
  retainUntilMs?: number;
  /** Active reconciler owner when claimed (never exposes `claimToken`). */
  claimOwner?: string;
}

export interface ClaimedStaleIntent extends CreateIntentRecord {
  readonly claimOwner: string;
  readonly claimToken: string;
  readonly claimGeneration: number;
  readonly claimExpiresAtMs: number;
}

export interface CreateIntentStoreOptions {
  maxEntries?: number;
  maxEntriesPerTenant?: number;
  intentTtlMs?: number;
  refusedIntentTtlMs?: number;
  /**
   * Test-only opt-in allowing `intentTtlMs < IDEMPOTENCY_TTL_MS` (24h).
   * In production (default `false`), accepted/pending/lost intents are always clamped to
   * at least `IDEMPOTENCY_TTL_MS` (24h) to preserve the contractual dedup horizon.
   */
  allowShortTestTtl?: boolean;
}

export const DEFAULT_INTENT_MAX_ENTRIES = 100_000;
export const DEFAULT_INTENT_MAX_ENTRIES_PER_TENANT = 10_000;
export const IDEMPOTENCY_TTL_MS = WIRE_LIMITS.DEFAULT_DEDUP_HORIZON_MS;
export const DEFAULT_INTENT_TTL_MS = IDEMPOTENCY_TTL_MS;
export const DEFAULT_REFUSED_INTENT_TTL_MS = 15 * 60_000;

export type ReserveIntentResult =
  | { kind: "reserved"; record: CreateIntentRecord }
  | { kind: "existing"; record: CreateIntentRecord }
  | { kind: "conflict" }
  | { kind: "quota_exceeded" };

export interface MarkTerminalRefusalParams {
  principalId: string;
  credentialId: string;
  idempotencyKey: string;
  /** Mandatory row incarnation UUID preventing cross-lifetime ABA overwrites. */
  incarnationId: string;
  /** Required when refusing a bound attempt; omit when refusing an unbound intent. */
  attemptId?: string;
  /** Required when refusing an unbound intent (`attemptId` omitted) to enforce atomic CAS. */
  expectedAttemptSeq?: number;
  reason: string;
  retryAfterMs?: number;
  nowMs?: number;
  /** Required for reconciler writes on claimed intents; omit for ordinary unclaimed router writes. */
  expectedClaim?: ClaimFence;
}

export interface CreateIntentStore {
  isHealthy(): Promise<boolean>;
  reserveOrGet(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    bodyHash: string;
    nowMs?: number;
  }): Promise<ReserveIntentResult>;
  bindAttempt(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    incarnationId: string;
    expectedAttemptSeq: number;
    attempt: PlacementAttempt;
    nowMs?: number;
    expectedClaim?: ClaimFence;
  }): Promise<CreateIntentRecord | null>;
  advanceAttemptOnRefusal(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    incarnationId: string;
    refusedAttemptId: string;
    refusedNodeId: string;
    nextAttempt: PlacementAttempt;
    nowMs?: number;
    expectedClaim?: ClaimFence;
  }): Promise<CreateIntentRecord | null>;
  markAccepted(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    incarnationId: string;
    attemptId: string;
    status: 201 | 202;
    meta: AcceptedIntentMeta;
    nowMs?: number;
    expectedClaim?: ClaimFence;
  }): Promise<boolean>;
  markTerminalRefusal(params: MarkTerminalRefusalParams): Promise<boolean>;
  markTerminalLost(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    incarnationId: string;
    attemptId: string;
    nowMs?: number;
    expectedClaim?: ClaimFence;
  }): Promise<boolean>;
  claimStalePendingIntents?(params: {
    staleBeforeMs: number;
    claimOwner: string;
    claimTtlMs: number;
    nowMs?: number;
    limit?: number;
  }): Promise<ClaimedStaleIntent[]>;
  compact(nowMs?: number): Promise<number>;
  count(): Promise<number>;
  get(principalId: string, credentialId: string, idempotencyKey: string): Promise<CreateIntentRecord | null>;
  close(): Promise<void>;
}

export function sanitizeAcceptedMeta(meta: AcceptedIntentMeta): AcceptedIntentMeta {
  return {
    nodeId: String(meta.nodeId),
    bootId: String(meta.bootId),
    daemonLeaseId: String(meta.daemonLeaseId),
    routeKeyId: String(meta.routeKeyId),
    acquired: {
      ok: true,
      leaseId: String(meta.acquired.leaseId),
      requestId: String(meta.acquired.requestId),
      principalId: String(meta.acquired.principalId),
      generation: Number(meta.acquired.generation),
      state: meta.acquired.state,
      acquiredAtMs: Number(meta.acquired.acquiredAtMs),
      deadlineMs: Number(meta.acquired.deadlineMs),
    },
    statusSummary: {
      leaseId: String(meta.statusSummary.leaseId),
      generation: Number(meta.statusSummary.generation),
      state: meta.statusSummary.state,
      deadlineMs: Number(meta.statusSummary.deadlineMs),
    },
  };
}

function acceptedLeaseDeadlineMs(meta?: AcceptedIntentMeta): number {
  if (!meta) return 0;
  const acquiredDeadline = Number.isFinite(meta.acquired.deadlineMs) ? meta.acquired.deadlineMs : 0;
  const statusDeadline = Number.isFinite(meta.statusSummary.deadlineMs) ? meta.statusSummary.deadlineMs : 0;
  return Math.max(acquiredDeadline, statusDeadline);
}

export function computeRetainUntilMs(params: {
  state: CreateIntentState;
  createdAtMs: number;
  updatedAtMs: number;
  acceptedMeta?: AcceptedIntentMeta;
  intentTtlMs: number;
  refusedIntentTtlMs: number;
}): number {
  if (params.state === "refused") {
    return params.updatedAtMs + params.refusedIntentTtlMs;
  }
  if (params.state === "accepted") {
    return Math.max(params.createdAtMs + params.intentTtlMs, acceptedLeaseDeadlineMs(params.acceptedMeta));
  }
  if (params.state === "lost") {
    return params.createdAtMs + params.intentTtlMs;
  }
  return Math.max(params.createdAtMs + params.intentTtlMs, params.updatedAtMs + WIRE_LIMITS.MAX_TTL_MS);
}

export interface IntentStoreLimits {
  readonly maxEntries: number;
  readonly maxEntriesPerTenant: number;
  readonly intentTtlMs: number;
  readonly refusedIntentTtlMs: number;
}

/** `0` disables a cap; TTLs are clamped to the 24h dedup horizon unless `allowShortTestTtl`. */
export function normalizeIntentStoreOptions(options: CreateIntentStoreOptions): IntentStoreLimits {
  const defaultMaxEntries =
    options.maxEntriesPerTenant !== undefined && options.maxEntriesPerTenant > DEFAULT_INTENT_MAX_ENTRIES
      ? options.maxEntriesPerTenant
      : DEFAULT_INTENT_MAX_ENTRIES;
  const maxEntries = options.maxEntries === 0 ? 0 : Math.max(1, options.maxEntries ?? defaultMaxEntries);
  const maxEntriesPerTenant =
    options.maxEntriesPerTenant === 0
      ? 0
      : Math.max(
          1,
          options.maxEntriesPerTenant ??
            (maxEntries > 0
              ? Math.min(DEFAULT_INTENT_MAX_ENTRIES_PER_TENANT, maxEntries)
              : DEFAULT_INTENT_MAX_ENTRIES_PER_TENANT),
        );
  const effectiveFloor = options.allowShortTestTtl ? 1_000 : IDEMPOTENCY_TTL_MS;
  return {
    maxEntries,
    maxEntriesPerTenant,
    intentTtlMs: Math.max(effectiveFloor, options.intentTtlMs ?? DEFAULT_INTENT_TTL_MS),
    refusedIntentTtlMs: Math.max(
      1_000,
      options.refusedIntentTtlMs ??
        (options.intentTtlMs !== undefined
          ? Math.min(options.intentTtlMs, DEFAULT_REFUSED_INTENT_TTL_MS)
          : DEFAULT_REFUSED_INTENT_TTL_MS),
    ),
  };
}

export function retainUntilFor(
  limits: IntentStoreLimits,
  state: CreateIntentState,
  createdAtMs: number,
  updatedAtMs: number,
  acceptedMeta?: AcceptedIntentMeta,
): number {
  return computeRetainUntilMs({
    state,
    createdAtMs,
    updatedAtMs,
    ...(acceptedMeta ? { acceptedMeta } : {}),
    intentTtlMs: limits.intentTtlMs,
    refusedIntentTtlMs: limits.refusedIntentTtlMs,
  });
}

/** A stored row never expires earlier than the current TTL policy says it should. */
export function effectiveRetainUntilMs(rec: CreateIntentRecord, limits: IntentStoreLimits): number {
  const computed = retainUntilFor(limits, rec.state, rec.createdAtMs, rec.updatedAtMs, rec.acceptedMeta);
  return rec.retainUntilMs !== undefined ? Math.max(rec.retainUntilMs, computed) : computed;
}

function parseJsonColumn<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

function optionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Maps a raw intent row (SQLite or Postgres column layout) to a record; callers pass the key columns. */
export function intentRecordFromRow(
  row: Record<string, unknown>,
  principalId: unknown,
  credentialId: unknown,
): CreateIntentRecord {
  const attempt: PlacementAttempt | undefined =
    typeof row.attempt_node_id === "string" &&
    typeof row.attempt_boot_id === "string" &&
    typeof row.attempt_id === "string"
      ? { nodeId: row.attempt_node_id, bootId: row.attempt_boot_id, attemptId: row.attempt_id }
      : undefined;
  const rawMeta = parseJsonColumn<AcceptedIntentMeta | null>(row.accepted_meta_json, null);
  const acceptedStatus = optionalNumber(row.accepted_status);
  const retryAfterMs = optionalNumber(row.retry_after_ms);
  const retainUntilMs = optionalNumber(row.retain_until_ms) ?? 0;
  return {
    principalId: String(principalId),
    credentialId: String(credentialId),
    idempotencyKey: String(row.idempotency_key),
    incarnationId: String(row.incarnation_id),
    bodyHash: String(row.body_hash),
    state: String(row.state) as CreateIntentState,
    attemptSeq: Number(row.attempt_seq),
    ...(attempt ? { attempt } : {}),
    triedNodes: parseJsonColumn<string[]>(row.tried_nodes_json, []),
    ...(acceptedStatus === 201 || acceptedStatus === 202 ? { acceptedStatus } : {}),
    ...(rawMeta ? { acceptedMeta: sanitizeAcceptedMeta(rawMeta) } : {}),
    ...(typeof row.refusal_reason === "string" ? { refusalReason: row.refusal_reason } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    ...(retainUntilMs > 0 ? { retainUntilMs } : {}),
    ...(typeof row.claim_owner === "string" && row.claim_owner.length > 0
      ? { claimOwner: row.claim_owner }
      : {}),
  };
}
