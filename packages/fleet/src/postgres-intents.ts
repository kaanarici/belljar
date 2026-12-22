// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import * as Intent from "./intent-rules.ts";

const mapRow = (row: Record<string, unknown>): Intent.CreateIntentRecord =>
  Intent.intentRecordFromRow(row, row.tenant_id, row.credential_hash ?? row.credential_id);

export type { ClaimedStaleIntent, ClaimFence } from "./intent-rules.ts";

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

export type PostgresCreateIntentStoreOptions = Intent.CreateIntentStoreOptions;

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

/** Stable transaction-scoped advisory lock key (`"belljar"` = 0x7065656c) serializing quota check + insert and schema setup. */
export const POSTGRES_QUOTA_ADVISORY_LOCK_KEY = 1_885_693_292;

export const POSTGRES_CREATE_INTENTS_TABLE = "fleet_create_intents";

export const REQUIRED_POSTGRES_INTENT_COLUMNS = [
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
] as const;

export const POSTGRES_CREATE_INTENTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS fleet_create_intents (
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
  PRIMARY KEY (tenant_id, credential_hash, idempotency_key)
);
`.trim();

export const POSTGRES_CREATE_INTENTS_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_pg_fleet_intents_updated ON fleet_create_intents (updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_pg_fleet_intents_tenant ON fleet_create_intents (tenant_id, updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_pg_fleet_intents_retain ON fleet_create_intents (retain_until_ms);
CREATE INDEX IF NOT EXISTS idx_pg_fleet_intents_pending_stale ON fleet_create_intents (state, updated_at_ms, claim_expires_at) WHERE state = 'pending';
`.trim();

const POSTGRES: Intent.IntentSqlDialect = {
  principalColumn: "tenant_id",
  credentialColumn: "credential_hash",
  placeholder: (n) => `$${n}`,
  json: "::jsonb",
};
const KEY_WHERE =
  "FROM fleet_create_intents WHERE tenant_id = $1 AND credential_hash = $2 AND idempotency_key = $3";
const EXPIRED_DELETE_SQL =
  "DELETE FROM fleet_create_intents WHERE retain_until_ms > 0 AND retain_until_ms <= $1";
const ADVISORY_LOCK_SQL = "SELECT pg_advisory_xact_lock($1)";
const COUNT_SQL = "SELECT COUNT(*)::bigint AS cnt FROM fleet_create_intents";

/** A frozen or partitioned database keeps its sockets open, so the health query needs its own bound. */
const HEALTH_TIMEOUT_MS = 3_000;

type Queryable = Pick<PostgresQueryClient, "query">;

export class PostgresCreateIntentStore implements Intent.CreateIntentStore {
  private readonly client: PostgresQueryClient;
  private readonly limits: Intent.IntentStoreLimits;
  private closed = false;
  private healthCheck?: Promise<boolean>;

  constructor(client: PostgresQueryClient, options: PostgresCreateIntentStoreOptions = {}) {
    if (typeof client.connect !== "function") {
      throw new Error(
        "PostgresCreateIntentStore requires a PostgresQueryClient implementing connect() for dedicated-connection transactions",
      );
    }
    this.client = client;
    this.limits = Intent.normalizeIntentStoreOptions(options);
  }

  async ensureSchema(): Promise<void> {
    await this.withTransaction(async (tx) => {
      await tx.query(ADVISORY_LOCK_SQL, [POSTGRES_QUOTA_ADVISORY_LOCK_KEY]);
      await tx.query(POSTGRES_CREATE_INTENTS_TABLE_SQL);

      const colsRes = await tx.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
        [POSTGRES_CREATE_INTENTS_TABLE],
      );
      const existingCols = new Set(colsRes.rows.map((r) => String(r.column_name).toLowerCase()));
      const missingColumns = REQUIRED_POSTGRES_INTENT_COLUMNS.filter((col) => !existingCols.has(col));
      if (missingColumns.length > 0) {
        throw new PostgresSchemaMismatchError(
          `Existing "${POSTGRES_CREATE_INTENTS_TABLE}" table has an incompatible column layout; missing required column(s): ${missingColumns.join(", ")}. ` +
            "Drain active routers and migrate or recreate the table before starting (see docs/DEPLOYMENT.md).",
          { tableName: POSTGRES_CREATE_INTENTS_TABLE, missingColumns },
        );
      }
      await tx.query(POSTGRES_CREATE_INTENTS_INDEXES_SQL);
    });
  }

  /** Every create asks, so callers share one check; a frozen database then holds one query, not one per create. */
  isHealthy(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    this.healthCheck ??= this.checkHealth().finally(() => {
      this.healthCheck = undefined;
    });
    return this.healthCheck;
  }

  private async checkHealth(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), HEALTH_TIMEOUT_MS);
    });
    const answered = this.client.query("SELECT 1 AS ok").then(
      () => true,
      () => false,
    );
    try {
      return await Promise.race([answered, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  async count(): Promise<number> {
    return Number((await this.client.query<{ cnt: string | number }>(COUNT_SQL)).rows[0]?.cnt ?? 0);
  }

  async compact(nowMs = Date.now()): Promise<number> {
    const res = await this.client.query(EXPIRED_DELETE_SQL, [nowMs]);
    return Number(res.rowCount ?? res.rows.length ?? 0);
  }

  private async withTransaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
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

  private async isOverQuota(tx: Queryable, tenantId: string): Promise<boolean> {
    const { maxEntries, maxEntriesPerTenant } = this.limits;
    const count = async (sql: string, params?: unknown[]) =>
      Number((await tx.query<{ cnt: string | number }>(sql, params)).rows[0]?.cnt ?? 0);
    return (
      (maxEntries > 0 && (await count(COUNT_SQL)) >= maxEntries) ||
      (maxEntriesPerTenant > 0 &&
        (await count(`${COUNT_SQL} WHERE tenant_id = $1`, [tenantId])) >= maxEntriesPerTenant)
    );
  }

  private async getRow(tx: Queryable, key: Intent.IntentKey): Promise<Intent.CreateIntentRecord | null> {
    const res = await tx.query(`SELECT * ${KEY_WHERE}`, [
      key.principalId,
      key.credentialId,
      key.idempotencyKey,
    ]);
    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  async reserveOrGet(params: Intent.ReserveIntentParams): Promise<Intent.ReserveIntentResult> {
    const now = params.nowMs ?? Date.now();
    const retainUntilMs = Intent.retainUntilFor(this.limits, "pending", now, now);
    const key = [params.principalId, params.credentialId, params.idempotencyKey];

    return this.withTransaction(async (tx): Promise<Intent.ReserveIntentResult> => {
      await tx.query(ADVISORY_LOCK_SQL, [POSTGRES_QUOTA_ADVISORY_LOCK_KEY]);
      for (let attempt = 0; attempt < 2; attempt++) {
        const existing = await this.getRow(tx, params);
        if (existing) {
          if (Intent.effectiveRetainUntilMs(existing, this.limits) > now) {
            return Intent.existingIntentResult(existing, params.bodyHash);
          }
          await tx.query(
            "DELETE FROM fleet_create_intents WHERE tenant_id = $1 AND credential_hash = $2 AND idempotency_key = $3 AND retain_until_ms <= $4",
            [...key, now],
          );
        }

        if (await this.isOverQuota(tx, params.principalId)) {
          await tx.query(EXPIRED_DELETE_SQL, [now]);
          if (await this.isOverQuota(tx, params.principalId)) return { kind: "quota_exceeded" };
        }

        const inserted = await tx.query(
          `INSERT INTO fleet_create_intents (
             tenant_id, credential_hash, idempotency_key, incarnation_id, body_hash, state, attempt_seq,
             tried_nodes_json, created_at_ms, updated_at_ms, retain_until_ms
           ) VALUES ($1, $2, $3, $4, $5, 'pending', 0, '[]'::jsonb, $6, $7, $8)
           ON CONFLICT (tenant_id, credential_hash, idempotency_key) DO NOTHING
           RETURNING *`,
          [...key, randomUUID(), params.bodyHash, now, now, retainUntilMs],
        );
        if (inserted.rows[0]) return { kind: "reserved", record: mapRow(inserted.rows[0]) };

        const winner = await this.getRow(tx, params);
        if (winner) return Intent.existingIntentResult(winner, params.bodyHash);
      }
      return { kind: "conflict" };
    });
  }

  private async moveAttempt(
    params: Intent.BindAttemptParams | Intent.AdvanceAttemptParams,
  ): Promise<Intent.CreateIntentRecord | null> {
    const fence = Intent.parseClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence) return null;
    const now = params.nowMs ?? Date.now();
    const rec = await this.get(params.principalId, params.credentialId, params.idempotencyKey);
    const tried = Intent.nextTriedNodes(rec, params);
    if (!rec || !tried) return null;
    const retainUntilMs = Intent.retainUntilFor(this.limits, "pending", rec.createdAtMs, now);
    const { sql, values } = Intent.attemptTransitionSql(
      POSTGRES,
      params,
      fence,
      rec,
      tried,
      now,
      retainUntilMs,
    );
    const res = await this.client.query(`${sql} RETURNING *`, values);
    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  async bindAttempt(params: Intent.BindAttemptParams): Promise<Intent.CreateIntentRecord | null> {
    return this.moveAttempt(params);
  }

  async advanceAttemptOnRefusal(
    params: Intent.AdvanceAttemptParams,
  ): Promise<Intent.CreateIntentRecord | null> {
    return this.moveAttempt(params);
  }

  private async changed(stmt: { sql: string; values: Intent.SqlValue[] }): Promise<boolean> {
    const res = await this.client.query(`${stmt.sql} RETURNING tenant_id`, stmt.values);
    return (res.rowCount ?? res.rows.length) === 1;
  }

  async markAccepted(params: Intent.MarkAcceptedParams): Promise<boolean> {
    const fence = Intent.parseClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence) return false;
    const now = params.nowMs ?? Date.now();
    const meta = Intent.sanitizeAcceptedMeta(params.meta);
    const createdAtMs = (await this.getRow(this.client, params))?.createdAtMs ?? now;
    const retainUntilMs = Intent.retainUntilFor(this.limits, "accepted", createdAtMs, now, meta);
    return this.changed(Intent.acceptedTransitionSql(POSTGRES, params, fence, meta, now, retainUntilMs));
  }

  async markTerminalRefusal(params: Intent.MarkTerminalRefusalParams): Promise<boolean> {
    const fence = Intent.parseClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence || (params.attemptId === undefined && params.expectedAttemptSeq === undefined)) return false;
    const now = params.nowMs ?? Date.now();
    const retainUntilMs = Intent.retainUntilFor(this.limits, "refused", now, now);
    return this.changed(Intent.refusedTransitionSql(POSTGRES, params, fence, now, retainUntilMs));
  }

  async markTerminalLost(params: Intent.MarkTerminalLostParams): Promise<boolean> {
    const fence = Intent.parseClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence) return false;
    const now = params.nowMs ?? Date.now();
    const createdAtMs = (await this.getRow(this.client, params))?.createdAtMs ?? now;
    const retainUntilMs = Intent.retainUntilFor(this.limits, "lost", createdAtMs, now);
    return this.changed(Intent.lostTransitionSql(POSTGRES, params, fence, now, retainUntilMs));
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
  }): Promise<Intent.ClaimedStaleIntent[]> {
    const claimOwner = params.claimOwner.trim();
    if (claimOwner.length === 0) {
      throw new Error("claimStalePendingIntents requires a non-empty claimOwner");
    }
    const claimToken = randomUUID();
    const nowMs = params.nowMs ?? Date.now();
    const claimExpiresAt = nowMs + Math.max(1, Math.floor(params.claimTtlMs));
    const limit = Math.max(1, Math.min(500, Math.floor(params.limit ?? 50)));
    const res = await this.client.query(
      `UPDATE fleet_create_intents
       SET claim_owner = $1,
           claim_token = $2,
           claim_generation = claim_generation + 1,
           claim_expires_at = $3
       WHERE (tenant_id, credential_hash, idempotency_key) IN (
         SELECT tenant_id, credential_hash, idempotency_key
         FROM fleet_create_intents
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
      ...mapRow(row),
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
  ): Promise<Intent.CreateIntentRecord | null> {
    return this.getRow(this.client, { principalId, credentialId, idempotencyKey });
  }

  async findLeaseOwner({ nodeId, bootId, leaseId }: Intent.PlacedLease) {
    const res = await this.client.query(
      "SELECT * FROM fleet_create_intents WHERE attempt_boot_id = $1 AND attempt_node_id = $2 AND accepted_meta_json::text LIKE $3",
      [bootId, nodeId, `%${leaseId}%`],
    );
    return res.rows.map(mapRow).find((r) => r.acceptedMeta?.daemonLeaseId === leaseId) ?? null;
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
