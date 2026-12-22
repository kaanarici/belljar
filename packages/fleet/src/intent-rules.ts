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

export interface IntentKey {
  principalId: string;
  credentialId: string;
  idempotencyKey: string;
}

export interface ReserveIntentParams extends IntentKey {
  bodyHash: string;
  nowMs?: number;
}

/** Common shape of every fenced write on an existing intent row. */
export interface FencedIntentWrite extends IntentKey {
  /** Mandatory row incarnation UUID preventing cross-lifetime ABA overwrites. */
  incarnationId: string;
  nowMs?: number;
  /** Required for reconciler writes on claimed intents; omit for ordinary unclaimed router writes. */
  expectedClaim?: ClaimFence;
}

export interface BindAttemptParams extends FencedIntentWrite {
  expectedAttemptSeq: number;
  attempt: PlacementAttempt;
}

export interface AdvanceAttemptParams extends FencedIntentWrite {
  refusedAttemptId: string;
  refusedNodeId: string;
  nextAttempt: PlacementAttempt;
}

export interface MarkAcceptedParams extends FencedIntentWrite {
  attemptId: string;
  status: 201 | 202;
  meta: AcceptedIntentMeta;
}

export interface MarkTerminalRefusalParams extends FencedIntentWrite {
  /** Required when refusing a bound attempt; omit when refusing an unbound intent. */
  attemptId?: string;
  /** Required when refusing an unbound intent (`attemptId` omitted) to enforce atomic CAS. */
  expectedAttemptSeq?: number;
  reason: string;
  retryAfterMs?: number;
}

export interface MarkTerminalLostParams extends FencedIntentWrite {
  attemptId: string;
}

export type PlacedLease = Pick<PlacementAttempt, "nodeId" | "bootId"> & { readonly leaseId: string };

export interface CreateIntentStore {
  isHealthy(): Promise<boolean>;
  reserveOrGet(params: ReserveIntentParams): Promise<ReserveIntentResult>;
  bindAttempt(params: BindAttemptParams): Promise<CreateIntentRecord | null>;
  advanceAttemptOnRefusal(params: AdvanceAttemptParams): Promise<CreateIntentRecord | null>;
  markAccepted(params: MarkAcceptedParams): Promise<boolean>;
  markTerminalRefusal(params: MarkTerminalRefusalParams): Promise<boolean>;
  markTerminalLost(params: MarkTerminalLostParams): Promise<boolean>;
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
  /** Who created a lease, for a router that never saw it. Unindexed: only for a lease found lost. */
  findLeaseOwner?(lease: PlacedLease): Promise<Pick<IntentKey, "principalId" | "credentialId"> | null>;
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
  const ttlEnd = params.createdAtMs + params.intentTtlMs;
  if (params.state === "refused") return params.updatedAtMs + params.refusedIntentTtlMs;
  if (params.state === "accepted") return Math.max(ttlEnd, acceptedLeaseDeadlineMs(params.acceptedMeta));
  if (params.state === "lost") return ttlEnd;
  return Math.max(ttlEnd, params.updatedAtMs + WIRE_LIMITS.MAX_TTL_MS);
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
    acceptedMeta,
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
  const retainUntilMs = optionalNumber(row.retain_until_ms) ?? 0;
  return {
    principalId: String(principalId),
    credentialId: String(credentialId),
    idempotencyKey: String(row.idempotency_key),
    incarnationId: String(row.incarnation_id),
    bodyHash: String(row.body_hash),
    state: String(row.state) as CreateIntentState,
    attemptSeq: Number(row.attempt_seq),
    attempt,
    triedNodes: parseJsonColumn<string[]>(row.tried_nodes_json, []),
    acceptedStatus: acceptedStatus === 201 || acceptedStatus === 202 ? acceptedStatus : undefined,
    acceptedMeta: rawMeta ? sanitizeAcceptedMeta(rawMeta) : undefined,
    refusalReason: typeof row.refusal_reason === "string" ? row.refusal_reason : undefined,
    retryAfterMs: optionalNumber(row.retry_after_ms),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    retainUntilMs: retainUntilMs > 0 ? retainUntilMs : undefined,
    claimOwner: typeof row.claim_owner === "string" && row.claim_owner ? row.claim_owner : undefined,
  };
}

/** Resolves a reserve against a live existing row: same body is a replay, any other body conflicts. */
export function existingIntentResult(record: CreateIntentRecord, bodyHash: string): ReserveIntentResult {
  return record.bodyHash === bodyHash ? { kind: "existing", record } : { kind: "conflict" };
}

const isAdvance = (p: BindAttemptParams | AdvanceAttemptParams): p is AdvanceAttemptParams =>
  "refusedAttemptId" in p;

/**
 * Tried nodes after binding the first attempt or replacing a refused one, or `null` when the
 * row is no longer the expected `pending` incarnation/attempt.
 */
export function nextTriedNodes(
  rec: CreateIntentRecord | null,
  p: BindAttemptParams | AdvanceAttemptParams,
): string[] | null {
  if (rec?.state !== "pending" || rec.incarnationId !== p.incarnationId) return null;
  if (isAdvance(p)) {
    if (rec.attempt?.attemptId !== p.refusedAttemptId) return null;
    return [...new Set([...rec.triedNodes, p.refusedNodeId, p.nextAttempt.nodeId])];
  }
  if (rec.attempt !== undefined || rec.attemptSeq !== p.expectedAttemptSeq) return null;
  return rec.triedNodes.includes(p.attempt.nodeId) ? rec.triedNodes : [...rec.triedNodes, p.attempt.nodeId];
}

/** Validated claim fence: `[incarnation]` for unclaimed writes, else `[incarnation, owner, token, generation?]`. */
export interface ParsedClaimFence {
  readonly values: ReadonlyArray<string | number>;
  readonly claimed: boolean;
}

const CLAIM_FENCE_COLUMNS = ["incarnation_id", "claim_owner", "claim_token", "claim_generation"] as const;

/**
 * Validates row-incarnation and ownership/claim fencing; `null` means the write must be rejected.
 *
 * - Ordinary router writes (`expectedClaim` omitted): strictly unclaimed-only
 *   (`incarnation_id = ? AND claim_owner IS NULL AND claim_token IS NULL`), never
 *   clearing or bypassing an active reconciler claim.
 * - Reconciler writes (`expectedClaim` supplied): require exact match on
 *   `(incarnation_id, claim_owner, claim_token)` (plus `claim_generation` when supplied)
 *   and atomically clear the claim upon transition.
 */
export function parseClaimFence(incarnationId: string, expectedClaim?: ClaimFence): ParsedClaimFence | null {
  const inc = incarnationId.trim();
  if (inc.length === 0) return null;
  if (!expectedClaim) return { values: [inc], claimed: false };
  const owner = expectedClaim.claimOwner.trim();
  const token = expectedClaim.claimToken.trim();
  if (owner.length === 0 || token.length === 0 || expectedClaim.incarnationId.trim() !== inc) return null;
  const generation = expectedClaim.claimGeneration;
  return {
    values: generation === undefined ? [inc, owner, token] : [inc, owner, token, generation],
    claimed: true,
  };
}

export type SqlValue = string | number | null;
export type SqlBind = (value: SqlValue) => string;

/** Column layout and placeholder style of one intent-store backend. */
export interface IntentSqlDialect {
  readonly principalColumn: string;
  readonly credentialColumn: string;
  readonly placeholder: (position: number) => string;
  /** Cast suffix applied to bound JSON values. */
  readonly json: string;
}

/**
 * Builds a fenced `pending`-row transition. `$` binds a value and returns its placeholder, so
 * parameters are numbered in textual order: SET, row key, `where`, then the claim fence.
 */
export function pendingTransitionSql(
  dialect: IntentSqlDialect,
  key: IntentKey,
  fence: ParsedClaimFence,
  set: ($: SqlBind) => string,
  where: ($: SqlBind) => string,
): { sql: string; values: SqlValue[] } {
  const values: SqlValue[] = [];
  const $: SqlBind = (value) => dialect.placeholder(values.push(value));
  const setSql = set($);
  const keySql = `${dialect.principalColumn} = ${$(key.principalId)} AND ${dialect.credentialColumn} = ${$(key.credentialId)} AND idempotency_key = ${$(key.idempotencyKey)}`;
  const whereSql = where($);
  const fenceSql = fence.values.map((v, i) => ` AND ${CLAIM_FENCE_COLUMNS[i]} = ${$(v)}`).join("");
  const sql =
    `UPDATE fleet_create_intents SET ${setSql}` +
    (fence.claimed ? ", claim_owner = NULL, claim_token = NULL, claim_expires_at = NULL" : "") +
    ` WHERE ${keySql} AND state = 'pending' AND ${whereSql}${fenceSql}` +
    (fence.claimed ? "" : " AND claim_owner IS NULL AND claim_token IS NULL");
  return { sql, values };
}

/** Bind (`attempt_id IS NULL`) or advance (`attempt_id = refused`) an attempt on the observed row. */
export function attemptTransitionSql(
  dialect: IntentSqlDialect,
  p: BindAttemptParams | AdvanceAttemptParams,
  fence: ParsedClaimFence,
  rec: CreateIntentRecord,
  tried: readonly string[],
  nowMs: number,
  retainUntilMs: number,
): { sql: string; values: SqlValue[] } {
  const attempt = isAdvance(p) ? p.nextAttempt : p.attempt;
  return pendingTransitionSql(
    dialect,
    p,
    fence,
    ($) =>
      `attempt_seq = attempt_seq + 1, attempt_node_id = ${$(attempt.nodeId)}, attempt_boot_id = ${$(attempt.bootId)}, attempt_id = ${$(attempt.attemptId)}, tried_nodes_json = ${$(JSON.stringify(tried))}${dialect.json}, updated_at_ms = ${$(nowMs)}, retain_until_ms = ${$(retainUntilMs)}`,
    ($) =>
      isAdvance(p)
        ? `attempt_id = ${$(p.refusedAttemptId)} AND attempt_seq = ${$(rec.attemptSeq)}`
        : `attempt_id IS NULL AND attempt_seq = ${$(p.expectedAttemptSeq)}`,
  );
}

export function acceptedTransitionSql(
  dialect: IntentSqlDialect,
  p: MarkAcceptedParams,
  fence: ParsedClaimFence,
  meta: AcceptedIntentMeta,
  nowMs: number,
  retainUntilMs: number,
): { sql: string; values: SqlValue[] } {
  return pendingTransitionSql(
    dialect,
    p,
    fence,
    ($) =>
      `state = 'accepted', accepted_status = ${$(p.status)}, accepted_meta_json = ${$(JSON.stringify(meta))}${dialect.json}, updated_at_ms = ${$(nowMs)}, retain_until_ms = ${$(retainUntilMs)}`,
    ($) => `attempt_id = ${$(p.attemptId)}`,
  );
}

/** Callers must reject refusals carrying neither `attemptId` nor `expectedAttemptSeq` before building. */
export function refusedTransitionSql(
  dialect: IntentSqlDialect,
  p: MarkTerminalRefusalParams,
  fence: ParsedClaimFence,
  nowMs: number,
  retainUntilMs: number,
): { sql: string; values: SqlValue[] } {
  return pendingTransitionSql(
    dialect,
    p,
    fence,
    ($) =>
      `state = 'refused', refusal_reason = ${$(p.reason)}, retry_after_ms = ${$(p.retryAfterMs ?? null)}, updated_at_ms = ${$(nowMs)}, retain_until_ms = ${$(retainUntilMs)}`,
    ($) => {
      const attempt = p.attemptId === undefined ? "attempt_id IS NULL" : `attempt_id = ${$(p.attemptId)}`;
      return p.expectedAttemptSeq === undefined
        ? attempt
        : `${attempt} AND attempt_seq = ${$(p.expectedAttemptSeq)}`;
    },
  );
}

export function lostTransitionSql(
  dialect: IntentSqlDialect,
  p: MarkTerminalLostParams,
  fence: ParsedClaimFence,
  nowMs: number,
  retainUntilMs: number,
): { sql: string; values: SqlValue[] } {
  return pendingTransitionSql(
    dialect,
    p,
    fence,
    ($) => `state = 'lost', updated_at_ms = ${$(nowMs)}, retain_until_ms = ${$(retainUntilMs)}`,
    ($) => `attempt_id = ${$(p.attemptId)}`,
  );
}
