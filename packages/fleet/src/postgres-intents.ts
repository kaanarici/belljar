// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  type AcceptedIntentMeta,
  type ClaimedStaleIntent,
  type ClaimFence,
  type CreateIntentRecord,
  type CreateIntentStore,
  type CreateIntentStoreOptions,
  effectiveRetainUntilMs,
  type IntentStoreLimits,
  intentRecordFromRow,
  type MarkTerminalRefusalParams,
  normalizeIntentStoreOptions,
  type PlacementAttempt,
  type ReserveIntentResult,
  retainUntilFor,
  sanitizeAcceptedMeta,
} from "./intent-rules.ts";

export type { ClaimedStaleIntent, ClaimFence };

export interface PostgresQueryResult<Row extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount?: number | null;
}

export interface PostgresCheckedOutClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PostgresQueryResult<Row>>;
  release(): void | Promise<void>;
}

/**
 * Minimal zero-dependency query client compatible with `Bun.sql` (`createBunPostgresQueryClient`),
 * `pg` (`Pool`/`Client`), and `postgres.js` (via thin wrapper).
 */
export interface PostgresQueryClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PostgresQueryResult<Row>>;
  /**
   * Required dedicated-connection checkout (compatible with `Bun.SQL.reserve()` and `pg.Pool.connect()`).
   * Transactional methods execute on a single checked-out connection so `BEGIN`,
   * `pg_advisory_xact_lock`, quota counts, and `INSERT` stay pinned to one session.
   */
  connect(): Promise<PostgresCheckedOutClient>;
  close?(): Promise<void> | void;
  end?(): Promise<void> | void;
}

export interface PostgresCreateIntentStoreOptions extends CreateIntentStoreOptions {
  /**
   * Explicit operator opt-in allowing `ensureSchema()` to start on `fleet_create_intents_v3`
   * even when legacy `fleet_create_intents` or `fleet_create_intents_v2` tables still contain
   * unexpired rows. Default `false` (fail closed with `PostgresLegacySchemaError` on every boot).
   */
  allowFreshTableWithLegacyData?: boolean;
}

export class PostgresLegacySchemaError extends Error {
  readonly code = "POSTGRES_LEGACY_SCHEMA_MIGRATION_REQUIRED";
  readonly legacyTable: string;
  readonly activeRowCount: number;

  constructor(message: string, details: { legacyTable: string; activeRowCount: number }) {
    super(message);
    this.name = "PostgresLegacySchemaError";
    this.legacyTable = details.legacyTable;
    this.activeRowCount = details.activeRowCount;
  }
}

export class PostgresSchemaMismatchError extends Error {
  readonly code = "POSTGRES_SCHEMA_MISMATCH";
  readonly tableName: string;
  readonly missingColumns: readonly string[];

  constructor(message: string, details: { tableName: string; missingColumns: readonly string[] }) {
    super(message);
    this.name = "PostgresSchemaMismatchError";
    this.tableName = details.tableName;
    this.missingColumns = [...details.missingColumns];
  }
}

/** Stable transaction-scoped advisory lock key (`"belljar"` = 0x7065656c) serializing quota check + insert and schema cutover guard. */
export const POSTGRES_QUOTA_ADVISORY_LOCK_KEY = 1_885_693_292;

export const POSTGRES_CREATE_INTENTS_TABLE = "fleet_create_intents_v3";

export const LEGACY_POSTGRES_INTENT_TABLES = ["fleet_create_intents", "fleet_create_intents_v2"] as const;

export const REQUIRED_POSTGRES_INTENTS_V3_COLUMNS = [
  "tenant_id",
  "credential_hash",
  "idempotency_key",
  "incarnation_id",
  "body_hash",
  "state",
  "attempt_seq",
  "attempt_node_id",
  "attempt_boot_id",
  "attempt_id",
  "tried_nodes_json",
  "accepted_status",
  "accepted_meta_json",
  "refusal_reason",
  "retry_after_ms",
  "created_at_ms",
  "updated_at_ms",
  "retain_until_ms",
  "claim_owner",
  "claim_token",
  "claim_generation",
  "claim_expires_at",
  "schema_version",
] as const;

export const POSTGRES_CREATE_INTENTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS fleet_create_intents_v3 (
  tenant_id TEXT NOT NULL,
  credential_hash TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  incarnation_id TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt_seq INTEGER NOT NULL,
  attempt_node_id TEXT,
  attempt_boot_id TEXT,
  attempt_id TEXT,
  tried_nodes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  accepted_status INTEGER,
  accepted_meta_json JSONB,
  refusal_reason TEXT,
  retry_after_ms INTEGER,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  retain_until_ms BIGINT NOT NULL DEFAULT 0,
  claim_owner TEXT,
  claim_token TEXT,
  claim_generation INTEGER NOT NULL DEFAULT 0,
  claim_expires_at BIGINT,
  schema_version INTEGER NOT NULL DEFAULT 3,
  PRIMARY KEY (tenant_id, credential_hash, idempotency_key)
);
`.trim();

export const POSTGRES_CREATE_INTENTS_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_pg_fleet_intents_v3_updated ON fleet_create_intents_v3 (updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_pg_fleet_intents_v3_tenant ON fleet_create_intents_v3 (tenant_id, updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_pg_fleet_intents_v3_retain ON fleet_create_intents_v3 (retain_until_ms);
CREATE INDEX IF NOT EXISTS idx_pg_fleet_intents_v3_pending_stale ON fleet_create_intents_v3 (state, updated_at_ms, claim_expires_at) WHERE state = 'pending';
`.trim();

/**
 * Builds mandatory row-incarnation and ownership/claim predicates using sequential `$N`
 * placeholders derived directly from `queryParams.push(...)`.
 *
 * - Ordinary router writes (`expectedClaim` omitted): strictly unclaimed-only
 *   (`incarnation_id = $k AND claim_owner IS NULL AND claim_token IS NULL`), never
 *   clearing or bypassing an active reconciler claim.
 * - Reconciler writes (`expectedClaim` supplied): require exact match on
 *   `(incarnation_id, claim_owner, claim_token)` (plus `claim_generation` when supplied)
 *   and atomically clear the claim upon transition.
 */
function validateAndAppendClaimPredicate(
  queryParams: unknown[],
  incarnationId: string,
  expectedClaim?: ClaimFence,
): { ok: true; setClaimClause: string; whereClaimClause: string } | { ok: false } {
  const trimmedInc = incarnationId.trim();
  if (trimmedInc.length === 0) {
    return { ok: false };
  }
  const incIdx = queryParams.push(trimmedInc);
  if (!expectedClaim) {
    return {
      ok: true,
      setClaimClause: "",
      whereClaimClause: ` AND incarnation_id = $${incIdx} AND claim_owner IS NULL AND claim_token IS NULL`,
    };
  }
  const owner = expectedClaim.claimOwner.trim();
  const token = expectedClaim.claimToken.trim();
  const claimInc = expectedClaim.incarnationId.trim();
  if (owner.length === 0 || token.length === 0 || claimInc !== trimmedInc) {
    return { ok: false };
  }
  const ownerIdx = queryParams.push(owner);
  const tokenIdx = queryParams.push(token);
  let whereClaimClause = ` AND incarnation_id = $${incIdx} AND claim_owner = $${ownerIdx} AND claim_token = $${tokenIdx}`;
  if (expectedClaim.claimGeneration !== undefined) {
    const genIdx = queryParams.push(expectedClaim.claimGeneration);
    whereClaimClause += ` AND claim_generation = $${genIdx}`;
  }
  return {
    ok: true,
    setClaimClause:
      ",\n           claim_owner = NULL,\n           claim_token = NULL,\n           claim_expires_at = NULL",
    whereClaimClause,
  };
}

export class PostgresCreateIntentStore implements CreateIntentStore {
  private readonly client: PostgresQueryClient;
  private readonly limits: IntentStoreLimits;
  private readonly allowFreshTableWithLegacyData: boolean;
  private closed = false;

  constructor(client: PostgresQueryClient, options: PostgresCreateIntentStoreOptions = {}) {
    if (typeof client.connect !== "function") {
      throw new Error(
        "PostgresCreateIntentStore requires a PostgresQueryClient implementing connect() for dedicated-connection transactions",
      );
    }
    this.client = client;
    this.limits = normalizeIntentStoreOptions(options);
    this.allowFreshTableWithLegacyData = Boolean(options.allowFreshTableWithLegacyData);
  }

  private async tableExists(tx: Pick<PostgresQueryClient, "query">, tableName: string): Promise<boolean> {
    const res = await tx.query<{ table_name: string | null }>("SELECT to_regclass($1) AS table_name", [
      tableName,
    ]);
    const value = res.rows[0]?.table_name;
    return typeof value === "string" && value.length > 0;
  }

  private async countLegacyActiveRows(
    tx: Pick<PostgresQueryClient, "query">,
    legacyTable: (typeof LEGACY_POSTGRES_INTENT_TABLES)[number],
    nowMs: number,
  ): Promise<number> {
    const colsRes = await tx.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name IN ('retain_until_ms', 'expires_at_ms')",
      [legacyTable],
    );
    const colNames = new Set(colsRes.rows.map((r) => String(r.column_name)));
    if (colNames.has("retain_until_ms")) {
      const res = await tx.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::bigint AS cnt FROM ${legacyTable} WHERE retain_until_ms = 0 OR retain_until_ms > $1`,
        [nowMs],
      );
      return Number(res.rows[0]?.cnt ?? 0);
    }
    if (colNames.has("expires_at_ms")) {
      const res = await tx.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::bigint AS cnt FROM ${legacyTable} WHERE expires_at_ms IS NULL OR expires_at_ms > $1`,
        [nowMs],
      );
      return Number(res.rows[0]?.cnt ?? 0);
    }
    const res = await tx.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::bigint AS cnt FROM ${legacyTable}`,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async ensureSchema(nowMs = Date.now()): Promise<void> {
    await this.withTransaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1)", [POSTGRES_QUOTA_ADVISORY_LOCK_KEY]);

      if (!this.allowFreshTableWithLegacyData) {
        for (const legacyTable of LEGACY_POSTGRES_INTENT_TABLES) {
          if (!(await this.tableExists(tx, legacyTable))) continue;
          const activeRowCount = await this.countLegacyActiveRows(tx, legacyTable, nowMs);
          if (activeRowCount > 0) {
            throw new PostgresLegacySchemaError(
              `Refusing to start on ${POSTGRES_CREATE_INTENTS_TABLE}: legacy table "${legacyTable}" still contains ${activeRowCount} unexpired/active intent row(s). ` +
                "Starting against v3 while active legacy intent rows exist risks split-ledger duplicate leases during upgrade. " +
                "Follow the cutover/migration procedure in docs/DEPLOYMENT.md (drain old routers and wait out or migrate active rows, or set allowFreshTableWithLegacyData: true / --allow-fresh-table-with-legacy-data / BELLJAR_FLEET_ALLOW_FRESH_TABLE_WITH_LEGACY_DATA=1 only after verifying zero in-flight creates).",
              { legacyTable, activeRowCount },
            );
          }
        }
      }

      await tx.query(POSTGRES_CREATE_INTENTS_TABLE_SQL);

      const colsRes = await tx.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
        [POSTGRES_CREATE_INTENTS_TABLE],
      );
      const existingCols = new Set(colsRes.rows.map((r) => String(r.column_name).toLowerCase()));
      const missingColumns = REQUIRED_POSTGRES_INTENTS_V3_COLUMNS.filter((col) => !existingCols.has(col));
      if (missingColumns.length > 0) {
        throw new PostgresSchemaMismatchError(
          `Existing "${POSTGRES_CREATE_INTENTS_TABLE}" table has an incompatible column layout; missing required column(s): ${missingColumns.join(", ")}. ` +
            "Drain active routers and migrate or recreate the v3 table before starting (see docs/DEPLOYMENT.md).",
          {
            tableName: POSTGRES_CREATE_INTENTS_TABLE,
            missingColumns,
          },
        );
      }

      await tx.query(POSTGRES_CREATE_INTENTS_INDEXES_SQL);
    });
  }

  async isHealthy(): Promise<boolean> {
    if (this.closed) return false;
    try {
      await this.client.query("SELECT 1 AS ok");
      return true;
    } catch {
      return false;
    }
  }

  async count(): Promise<number> {
    const res = await this.client.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::bigint AS cnt FROM fleet_create_intents_v3",
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async compact(nowMs = Date.now()): Promise<number> {
    const res = await this.client.query(
      "DELETE FROM fleet_create_intents_v3 WHERE retain_until_ms > 0 AND retain_until_ms <= $1",
      [nowMs],
    );
    return Number(res.rowCount ?? res.rows.length ?? 0);
  }

  private mapRow(row: Record<string, unknown>): CreateIntentRecord {
    return intentRecordFromRow(row, row.tenant_id, row.credential_hash ?? row.credential_id);
  }

  private async withTransaction<T>(fn: (tx: Pick<PostgresQueryClient, "query">) => Promise<T>): Promise<T> {
    const dedicated = await this.client.connect();
    try {
      await dedicated.query("BEGIN");
      const result = await fn(dedicated);
      await dedicated.query("COMMIT");
      return result;
    } catch (error) {
      await dedicated.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      await dedicated.release();
    }
  }

  private async isOverQuota(tx: Pick<PostgresQueryClient, "query">, tenantId: string): Promise<boolean> {
    if (this.limits.maxEntries > 0) {
      const totalRes = await tx.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::bigint AS cnt FROM fleet_create_intents_v3",
      );
      if (Number(totalRes.rows[0]?.cnt ?? 0) >= this.limits.maxEntries) return true;
    }
    if (this.limits.maxEntriesPerTenant > 0) {
      const tenantRes = await tx.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::bigint AS cnt FROM fleet_create_intents_v3 WHERE tenant_id = $1",
        [tenantId],
      );
      if (Number(tenantRes.rows[0]?.cnt ?? 0) >= this.limits.maxEntriesPerTenant) return true;
    }
    return false;
  }

  async reserveOrGet(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    bodyHash: string;
    nowMs?: number;
  }): Promise<ReserveIntentResult> {
    const now = params.nowMs ?? Date.now();
    const retainUntilMs = retainUntilFor(this.limits, "pending", now, now);

    return this.withTransaction(async (tx): Promise<ReserveIntentResult> => {
      await tx.query("SELECT pg_advisory_xact_lock($1)", [POSTGRES_QUOTA_ADVISORY_LOCK_KEY]);

      for (let attempt = 0; attempt < 2; attempt++) {
        const existingRes = await tx.query(
          "SELECT * FROM fleet_create_intents_v3 WHERE tenant_id = $1 AND credential_hash = $2 AND idempotency_key = $3",
          [params.principalId, params.credentialId, params.idempotencyKey],
        );
        if (existingRes.rows[0]) {
          const mapped = this.mapRow(existingRes.rows[0]);
          if (effectiveRetainUntilMs(mapped, this.limits) <= now) {
            await tx.query(
              "DELETE FROM fleet_create_intents_v3 WHERE tenant_id = $1 AND credential_hash = $2 AND idempotency_key = $3 AND retain_until_ms <= $4",
              [params.principalId, params.credentialId, params.idempotencyKey, now],
            );
          } else {
            if (mapped.bodyHash !== params.bodyHash) {
              return { kind: "conflict" };
            }
            return { kind: "existing", record: mapped };
          }
        }

        if (await this.isOverQuota(tx, params.principalId)) {
          await tx.query(
            "DELETE FROM fleet_create_intents_v3 WHERE retain_until_ms > 0 AND retain_until_ms <= $1",
            [now],
          );
          if (await this.isOverQuota(tx, params.principalId)) {
            return { kind: "quota_exceeded" };
          }
        }

        const incarnationId = randomUUID();
        const inserted = await tx.query(
          `INSERT INTO fleet_create_intents_v3 (
             tenant_id, credential_hash, idempotency_key, incarnation_id, body_hash, state, attempt_seq,
             tried_nodes_json, created_at_ms, updated_at_ms, retain_until_ms, schema_version
           ) VALUES ($1, $2, $3, $4, $5, 'pending', 0, '[]'::jsonb, $6, $7, $8, 3)
           ON CONFLICT (tenant_id, credential_hash, idempotency_key) DO NOTHING
           RETURNING *`,
          [
            params.principalId,
            params.credentialId,
            params.idempotencyKey,
            incarnationId,
            params.bodyHash,
            now,
            now,
            retainUntilMs,
          ],
        );

        if (inserted.rows[0]) {
          return { kind: "reserved", record: this.mapRow(inserted.rows[0]) };
        }

        const winnerRes = await tx.query(
          "SELECT * FROM fleet_create_intents_v3 WHERE tenant_id = $1 AND credential_hash = $2 AND idempotency_key = $3",
          [params.principalId, params.credentialId, params.idempotencyKey],
        );
        if (winnerRes.rows[0]) {
          const winner = this.mapRow(winnerRes.rows[0]);
          if (winner.bodyHash !== params.bodyHash) {
            return { kind: "conflict" };
          }
          return { kind: "existing", record: winner };
        }
      }

      return { kind: "conflict" };
    });
  }

  async bindAttempt(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    incarnationId: string;
    expectedAttemptSeq: number;
    attempt: PlacementAttempt;
    nowMs?: number;
    expectedClaim?: ClaimFence;
  }): Promise<CreateIntentRecord | null> {
    const now = params.nowMs ?? Date.now();
    const existing = await this.get(params.principalId, params.credentialId, params.idempotencyKey);
    if (
      existing?.state !== "pending" ||
      existing.attempt !== undefined ||
      existing.attemptSeq !== params.expectedAttemptSeq ||
      existing.incarnationId !== params.incarnationId
    ) {
      return null;
    }

    const tried = existing.triedNodes.includes(params.attempt.nodeId)
      ? existing.triedNodes
      : [...existing.triedNodes, params.attempt.nodeId];
    const retainUntilMs = retainUntilFor(this.limits, "pending", existing.createdAtMs, now);

    const queryParams: unknown[] = [
      params.attempt.nodeId,
      params.attempt.bootId,
      params.attempt.attemptId,
      JSON.stringify(tried),
      now,
      retainUntilMs,
      params.principalId,
      params.credentialId,
      params.idempotencyKey,
      params.expectedAttemptSeq,
    ];
    const fence = validateAndAppendClaimPredicate(queryParams, params.incarnationId, params.expectedClaim);
    if (!fence.ok) return null;

    const res = await this.client.query(
      `UPDATE fleet_create_intents_v3
       SET attempt_seq = attempt_seq + 1,
           attempt_node_id = $1,
           attempt_boot_id = $2,
           attempt_id = $3,
           tried_nodes_json = $4::jsonb,
           updated_at_ms = $5,
           retain_until_ms = $6${fence.setClaimClause}
       WHERE tenant_id = $7
         AND credential_hash = $8
         AND idempotency_key = $9
         AND state = 'pending'
         AND attempt_id IS NULL
         AND attempt_seq = $10${fence.whereClaimClause}
       RETURNING *`,
      queryParams,
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async advanceAttemptOnRefusal(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    incarnationId: string;
    refusedAttemptId: string;
    refusedNodeId: string;
    nextAttempt: PlacementAttempt;
    nowMs?: number;
    expectedClaim?: ClaimFence;
  }): Promise<CreateIntentRecord | null> {
    const now = params.nowMs ?? Date.now();
    const existing = await this.get(params.principalId, params.credentialId, params.idempotencyKey);
    if (
      existing?.state !== "pending" ||
      existing.attempt?.attemptId !== params.refusedAttemptId ||
      existing.incarnationId !== params.incarnationId
    ) {
      return null;
    }
    const triedSet = new Set(existing.triedNodes);
    triedSet.add(params.refusedNodeId);
    triedSet.add(params.nextAttempt.nodeId);
    const tried = [...triedSet];
    const retainUntilMs = retainUntilFor(this.limits, "pending", existing.createdAtMs, now);

    const queryParams: unknown[] = [
      params.nextAttempt.nodeId,
      params.nextAttempt.bootId,
      params.nextAttempt.attemptId,
      JSON.stringify(tried),
      now,
      retainUntilMs,
      params.principalId,
      params.credentialId,
      params.idempotencyKey,
      params.refusedAttemptId,
      existing.attemptSeq,
    ];
    const fence = validateAndAppendClaimPredicate(queryParams, params.incarnationId, params.expectedClaim);
    if (!fence.ok) return null;

    const res = await this.client.query(
      `UPDATE fleet_create_intents_v3
       SET attempt_seq = attempt_seq + 1,
           attempt_node_id = $1,
           attempt_boot_id = $2,
           attempt_id = $3,
           tried_nodes_json = $4::jsonb,
           updated_at_ms = $5,
           retain_until_ms = $6${fence.setClaimClause}
       WHERE tenant_id = $7
         AND credential_hash = $8
         AND idempotency_key = $9
         AND state = 'pending'
         AND attempt_id = $10
         AND attempt_seq = $11${fence.whereClaimClause}
       RETURNING *`,
      queryParams,
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async markAccepted(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    incarnationId: string;
    attemptId: string;
    status: 201 | 202;
    meta: AcceptedIntentMeta;
    nowMs?: number;
    expectedClaim?: ClaimFence;
  }): Promise<boolean> {
    const now = params.nowMs ?? Date.now();
    const sanitized = sanitizeAcceptedMeta(params.meta);
    const existing = await this.get(params.principalId, params.credentialId, params.idempotencyKey);
    const createdAtMs = existing?.createdAtMs ?? now;
    const retainUntilMs = retainUntilFor(this.limits, "accepted", createdAtMs, now, sanitized);

    const queryParams: unknown[] = [
      params.status,
      JSON.stringify(sanitized),
      now,
      retainUntilMs,
      params.principalId,
      params.credentialId,
      params.idempotencyKey,
      params.attemptId,
    ];
    const fence = validateAndAppendClaimPredicate(queryParams, params.incarnationId, params.expectedClaim);
    if (!fence.ok) return false;

    const res = await this.client.query(
      `UPDATE fleet_create_intents_v3
       SET state = 'accepted',
           accepted_status = $1,
           accepted_meta_json = $2::jsonb,
           updated_at_ms = $3,
           retain_until_ms = $4${fence.setClaimClause}
       WHERE tenant_id = $5
         AND credential_hash = $6
         AND idempotency_key = $7
         AND state = 'pending'
         AND attempt_id = $8${fence.whereClaimClause}
       RETURNING tenant_id`,
      queryParams,
    );
    return (res.rowCount ?? res.rows.length) === 1;
  }

  async markTerminalRefusal(params: MarkTerminalRefusalParams): Promise<boolean> {
    const now = params.nowMs ?? Date.now();
    const retainUntilMs = retainUntilFor(this.limits, "refused", now, now);

    if (params.attemptId !== undefined) {
      if (params.expectedAttemptSeq !== undefined) {
        const queryParams: unknown[] = [
          params.reason,
          params.retryAfterMs ?? null,
          now,
          retainUntilMs,
          params.principalId,
          params.credentialId,
          params.idempotencyKey,
          params.attemptId,
          params.expectedAttemptSeq,
        ];
        const fence = validateAndAppendClaimPredicate(
          queryParams,
          params.incarnationId,
          params.expectedClaim,
        );
        if (!fence.ok) return false;

        const res = await this.client.query(
          `UPDATE fleet_create_intents_v3
           SET state = 'refused',
               refusal_reason = $1,
               retry_after_ms = $2,
               updated_at_ms = $3,
               retain_until_ms = $4${fence.setClaimClause}
           WHERE tenant_id = $5
             AND credential_hash = $6
             AND idempotency_key = $7
             AND state = 'pending'
             AND attempt_id = $8
             AND attempt_seq = $9${fence.whereClaimClause}
           RETURNING tenant_id`,
          queryParams,
        );
        return (res.rowCount ?? res.rows.length) === 1;
      }

      const queryParams: unknown[] = [
        params.reason,
        params.retryAfterMs ?? null,
        now,
        retainUntilMs,
        params.principalId,
        params.credentialId,
        params.idempotencyKey,
        params.attemptId,
      ];
      const fence = validateAndAppendClaimPredicate(queryParams, params.incarnationId, params.expectedClaim);
      if (!fence.ok) return false;

      const res = await this.client.query(
        `UPDATE fleet_create_intents_v3
         SET state = 'refused',
             refusal_reason = $1,
             retry_after_ms = $2,
             updated_at_ms = $3,
             retain_until_ms = $4${fence.setClaimClause}
         WHERE tenant_id = $5
           AND credential_hash = $6
           AND idempotency_key = $7
           AND state = 'pending'
           AND attempt_id = $8${fence.whereClaimClause}
         RETURNING tenant_id`,
        queryParams,
      );
      return (res.rowCount ?? res.rows.length) === 1;
    }

    if (params.expectedAttemptSeq === undefined) {
      return false;
    }

    const queryParams: unknown[] = [
      params.reason,
      params.retryAfterMs ?? null,
      now,
      retainUntilMs,
      params.principalId,
      params.credentialId,
      params.idempotencyKey,
      params.expectedAttemptSeq,
    ];
    const fence = validateAndAppendClaimPredicate(queryParams, params.incarnationId, params.expectedClaim);
    if (!fence.ok) return false;

    const res = await this.client.query(
      `UPDATE fleet_create_intents_v3
       SET state = 'refused',
           refusal_reason = $1,
           retry_after_ms = $2,
           updated_at_ms = $3,
           retain_until_ms = $4${fence.setClaimClause}
       WHERE tenant_id = $5
         AND credential_hash = $6
         AND idempotency_key = $7
         AND state = 'pending'
         AND attempt_id IS NULL
         AND attempt_seq = $8${fence.whereClaimClause}
       RETURNING tenant_id`,
      queryParams,
    );
    return (res.rowCount ?? res.rows.length) === 1;
  }

  async markTerminalLost(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    incarnationId: string;
    attemptId: string;
    nowMs?: number;
    expectedClaim?: ClaimFence;
  }): Promise<boolean> {
    const now = params.nowMs ?? Date.now();
    const existing = await this.get(params.principalId, params.credentialId, params.idempotencyKey);
    const createdAtMs = existing?.createdAtMs ?? now;
    const retainUntilMs = retainUntilFor(this.limits, "lost", createdAtMs, now);

    const queryParams: unknown[] = [
      now,
      retainUntilMs,
      params.principalId,
      params.credentialId,
      params.idempotencyKey,
      params.attemptId,
    ];
    const fence = validateAndAppendClaimPredicate(queryParams, params.incarnationId, params.expectedClaim);
    if (!fence.ok) return false;

    const res = await this.client.query(
      `UPDATE fleet_create_intents_v3
       SET state = 'lost',
           updated_at_ms = $1,
           retain_until_ms = $2${fence.setClaimClause}
       WHERE tenant_id = $3
         AND credential_hash = $4
         AND idempotency_key = $5
         AND state = 'pending'
         AND attempt_id = $6${fence.whereClaimClause}
       RETURNING tenant_id`,
      queryParams,
    );
    return (res.rowCount ?? res.rows.length) === 1;
  }

  /**
   * Reconciler helper: atomically acquires durable expiring fenced claims on stale `pending`
   * intents, minting a non-repeating UUID `claim_token` and incrementing `claim_generation`
   * so any stale reconciler or delayed ordinary router write is strictly rejected.
   */
  async claimStalePendingIntents(params: {
    staleBeforeMs: number;
    claimOwner: string;
    claimTtlMs: number;
    nowMs?: number;
    limit?: number;
  }): Promise<ClaimedStaleIntent[]> {
    const claimOwner = params.claimOwner.trim();
    if (claimOwner.length === 0) {
      throw new Error("claimStalePendingIntents requires a non-empty claimOwner");
    }
    const claimToken = randomUUID();
    const ttlMs = Math.max(1, Math.floor(params.claimTtlMs));
    const nowMs = params.nowMs ?? Date.now();
    const claimExpiresAt = nowMs + ttlMs;
    const limit = Math.max(1, Math.min(500, Math.floor(params.limit ?? 50)));
    const res = await this.client.query(
      `UPDATE fleet_create_intents_v3
       SET claim_owner = $1,
           claim_token = $2,
           claim_generation = claim_generation + 1,
           claim_expires_at = $3
       WHERE (tenant_id, credential_hash, idempotency_key) IN (
         SELECT tenant_id, credential_hash, idempotency_key
         FROM fleet_create_intents_v3
         WHERE state = 'pending'
           AND updated_at_ms <= $4
           AND (claim_expires_at IS NULL OR claim_expires_at <= $5)
         ORDER BY updated_at_ms ASC
         LIMIT $6
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [claimOwner, claimToken, claimExpiresAt, params.staleBeforeMs, nowMs, limit],
    );
    return res.rows.map((row) => ({
      ...this.mapRow(row),
      claimOwner: String(row.claim_owner ?? claimOwner),
      claimToken: String(row.claim_token ?? claimToken),
      claimGeneration: Number(row.claim_generation ?? 1),
      claimExpiresAtMs: Number(row.claim_expires_at ?? claimExpiresAt),
    }));
  }

  async get(
    principalId: string,
    credentialId: string,
    idempotencyKey: string,
  ): Promise<CreateIntentRecord | null> {
    const res = await this.client.query(
      `SELECT * FROM fleet_create_intents_v3 WHERE tenant_id = $1 AND credential_hash = $2 AND idempotency_key = $3`,
      [principalId, credentialId, idempotencyKey],
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (typeof this.client.close === "function") {
      await this.client.close();
    } else if (typeof this.client.end === "function") {
      await this.client.end();
    }
  }
}
