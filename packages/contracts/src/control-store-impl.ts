// SPDX-License-Identifier: Apache-2.0
// Memory, SQLite and Postgres control stores with optional AES-256-GCM webhook secrets at rest.
import type { AuditSqlClient } from "./audit-types.ts";
import { postgresDriver, type Row, type SqlDriver, sqliteDriver } from "./control-store-drivers.ts";
import {
  type ClaimDueDeliveriesOptions,
  type ControlStore,
  type ControlStoreConfig,
  type DeadLetterUpdate,
  deadLetterLimit,
  type EnqueueDeliveryLimits,
  type ListDeadLettersOptions,
  MAX_DEAD_LETTERS_PER_TENANT,
  type RescheduleDeliveryUpdate,
  rowToDelivery,
  rowToPlan,
  type SaveGraduatedPlanResult,
  type SecretCipher,
  type StoredGraduatedPlanRecord,
  type StoredWebhookDelivery,
  type StoredWebhookMeta,
  type StoredWebhookRecord,
  secretAad,
  secretCipher,
  toWebhookDeadLetter,
  type WebhookDeadLetter,
  type WebhookEvent,
  type WebhookQuotaLimits,
} from "./control-store-types.ts";

const DELIVERY_COLUMNS =
  "delivery_id, webhook_id, principal_id, event, lease_id, occurred_at_ms, payload_json, status, attempts, " +
  "max_attempts, next_attempt_at_ms, last_error, last_status, created_at_ms, updated_at_ms";
const PLAN_COLUMNS =
  "principal_id, plan_id, plan_json, plan_digest, audit_every_n, hits, quarantine_reason, created_at_ms, updated_at_ms";
const WEBHOOK_META_COLUMNS = "id, principal_id, url, events_json, created_at_ms";
const WEBHOOK_COLUMNS = "id, principal_id, url, events_json, secret, secret_iv, created_at_ms";

const params = (ph: (n: number) => string, from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ph(from + i)).join(", ");
const CLAIM_CLEAR = "claim_owner = NULL, claim_expires_at_ms = NULL";

/** Shared SQL for SQLite (`?n`) and Postgres (`$n`). */
class SqlControlStore implements ControlStore {
  private readonly cipher: SecretCipher | undefined;
  private readonly w: string;
  private readonly d: string;
  private readonly p: string;

  constructor(
    readonly kind: "memory" | "sqlite" | "postgres",
    private readonly db: SqlDriver,
    prefix: string,
    encryptionKey: Uint8Array | undefined,
  ) {
    if (!/^[a-z_][a-z0-9_]{0,40}$/.test(prefix)) throw new TypeError("invalid_control_store_table_prefix");
    this.cipher = secretCipher(encryptionKey);
    [this.w, this.d, this.p] = [
      `${prefix}_webhooks`,
      `${prefix}_webhook_deliveries`,
      `${prefix}_graduated_plans`,
    ];
  }

  private rowToWebhookMeta(r: Row): StoredWebhookMeta {
    return {
      id: String(r.id),
      principalId: String(r.principal_id),
      url: String(r.url),
      events: JSON.parse(String(r.events_json)) as WebhookEvent[],
      createdAtMs: Number(r.created_at_ms),
    };
  }

  private rowToWebhook(r: Row): StoredWebhookRecord {
    const meta = this.rowToWebhookMeta(r);
    const iv = typeof r.secret_iv === "string" ? r.secret_iv : undefined;
    if (iv && !this.cipher) throw new Error("control_store_encryption_key_required");
    if (!iv && this.cipher) throw new Error("control_store_secret_not_encrypted");
    const secret =
      iv && this.cipher
        ? this.cipher.open(String(r.secret), iv, secretAad(meta.principalId, meta.id))
        : r.secret;
    return { ...meta, secret: String(secret) };
  }

  private webhookInsert(r: StoredWebhookRecord): [string, unknown[]] {
    const sealed = this.cipher?.seal(r.secret, secretAad(r.principalId, r.id)) ?? {
      secret: r.secret,
      iv: null,
    };
    const sql =
      `INSERT INTO ${this.w} (${WEBHOOK_COLUMNS}) VALUES (${params(this.db.ph, 1, 7)}) ON CONFLICT (id) DO UPDATE ` +
      "SET url = excluded.url, events_json = excluded.events_json, secret = excluded.secret, " +
      `secret_iv = excluded.secret_iv WHERE ${this.w}.principal_id = excluded.principal_id`;
    return [
      sql,
      [r.id, r.principalId, r.url, JSON.stringify(r.events), sealed.secret, sealed.iv, r.createdAtMs],
    ];
  }

  async saveWebhook(r: StoredWebhookRecord): Promise<void> {
    const [sql, args] = this.webhookInsert(r);
    await this.db.all(sql, args);
  }
  async saveWebhookIfUnderQuota(r: StoredWebhookRecord, limits: WebhookQuotaLimits): Promise<boolean> {
    const ph = this.db.ph;
    const [sql, args] = this.webhookInsert(r);
    return this.db.tx(
      async (all) => {
        const tenant = Number(
          (await all(`SELECT COUNT(*) AS n FROM ${this.w} WHERE principal_id = ${ph(1)}`, [r.principalId]))[0]
            ?.n ?? 0,
        );
        if (tenant >= limits.maxPerTenant) return false;
        const total = Number((await all(`SELECT COUNT(*) AS n FROM ${this.w}`))[0]?.n ?? 0);
        if (total >= limits.maxTotal) return false;
        await all(sql, args);
        return true;
      },
      { advisoryLock: true },
    );
  }
  async listWebhooks(principalId?: string): Promise<readonly StoredWebhookRecord[]> {
    const where = principalId === undefined ? "" : `WHERE principal_id = ${this.db.ph(1)} `;
    const sql = `SELECT ${WEBHOOK_COLUMNS} FROM ${this.w} ${where}ORDER BY created_at_ms, id`;
    return (await this.db.all(sql, principalId === undefined ? [] : [principalId])).map((r) =>
      this.rowToWebhook(r),
    );
  }
  async listWebhookMetas(principalId?: string): Promise<readonly StoredWebhookMeta[]> {
    const where = principalId === undefined ? "" : `WHERE principal_id = ${this.db.ph(1)} `;
    const sql = `SELECT ${WEBHOOK_META_COLUMNS} FROM ${this.w} ${where}ORDER BY created_at_ms, id`;
    return (await this.db.all(sql, principalId === undefined ? [] : [principalId])).map((r) =>
      this.rowToWebhookMeta(r),
    );
  }
  async getWebhook(principalId: string, webhookId: string): Promise<StoredWebhookRecord | null> {
    const ph = this.db.ph;
    const sql = `SELECT ${WEBHOOK_COLUMNS} FROM ${this.w} WHERE principal_id = ${ph(1)} AND id = ${ph(2)}`;
    const row = (await this.db.all(sql, [principalId, webhookId]))[0];
    return row ? this.rowToWebhook(row) : null;
  }
  async deleteWebhook(principalId: string, webhookId: string): Promise<boolean> {
    const ph = this.db.ph;
    return this.db.tx(async (all) => {
      const sql = `DELETE FROM ${this.w} WHERE principal_id = ${ph(1)} AND id = ${ph(2)} RETURNING id`;
      if (!(await all(sql, [principalId, webhookId])).length) return false;
      await all(`DELETE FROM ${this.d} WHERE principal_id = ${ph(1)} AND webhook_id = ${ph(2)}`, [
        principalId,
        webhookId,
      ]);
      return true;
    });
  }

  async enqueueDelivery(j: StoredWebhookDelivery, limits?: EnqueueDeliveryLimits): Promise<boolean> {
    const ph = this.db.ph;
    const insertSql = `INSERT INTO ${this.d} (${DELIVERY_COLUMNS}) VALUES (${params(ph, 1, 15)}) ON CONFLICT (delivery_id) DO NOTHING`;
    const args = [
      j.deliveryId,
      j.webhookId,
      j.principalId,
      j.event,
      j.leaseId,
      j.occurredAtMs,
      j.payloadJson,
      j.status,
      j.attempts,
      j.maxAttempts,
      j.nextAttemptAtMs,
      j.lastError ?? null,
      j.lastStatus ?? null,
      j.createdAtMs,
      j.updatedAtMs,
    ];
    if (limits?.maxPendingPerTenant === undefined && limits?.maxPendingTotal === undefined) {
      await this.db.all(insertSql, args);
      return true;
    }
    return this.db.tx(async (all) => {
      if ((await all(`SELECT 1 FROM ${this.d} WHERE delivery_id = ${ph(1)}`, [j.deliveryId])).length > 0)
        return true;
      if (limits.maxPendingPerTenant !== undefined) {
        const n = Number(
          (
            await all(
              `SELECT COUNT(*) AS n FROM ${this.d} WHERE principal_id = ${ph(1)} AND status = 'pending'`,
              [j.principalId],
            )
          )[0]?.n ?? 0,
        );
        if (n >= limits.maxPendingPerTenant) return false;
      }
      if (limits.maxPendingTotal !== undefined) {
        const n = Number(
          (await all(`SELECT COUNT(*) AS n FROM ${this.d} WHERE status = 'pending'`))[0]?.n ?? 0,
        );
        if (n >= limits.maxPendingTotal) return false;
      }
      await all(insertSql, args);
      return true;
    });
  }
  async claimDueDeliveries(o: ClaimDueDeliveriesOptions): Promise<readonly StoredWebhookDelivery[]> {
    if (o.limit <= 0) return [];
    const { ph, lockClause } = this.db;
    const due = `status = 'pending' AND next_attempt_at_ms <= ${ph(3)} AND (claim_expires_at_ms IS NULL OR claim_expires_at_ms <= ${ph(3)})`;
    const sql =
      `UPDATE ${this.d} SET claim_owner = ${ph(1)}, claim_expires_at_ms = ${ph(2)} WHERE ${due} AND delivery_id IN ` +
      `(SELECT delivery_id FROM ${this.d} WHERE ${due} ORDER BY next_attempt_at_ms, created_at_ms LIMIT ${ph(4)}${lockClause}) ` +
      `RETURNING ${DELIVERY_COLUMNS}`;
    const rows = await this.db.tx((all) =>
      all(sql, [o.claimOwner, o.nowMs + o.claimTtlMs, o.nowMs, o.limit]),
    );
    return rows
      .map(rowToDelivery)
      .sort((a, b) => a.nextAttemptAtMs - b.nextAttemptAtMs || a.createdAtMs - b.createdAtMs);
  }
  async markDeliverySucceeded(deliveryId: string, claimOwner?: string): Promise<void> {
    const ph = this.db.ph;
    if (claimOwner !== undefined) {
      await this.db.all(`DELETE FROM ${this.d} WHERE delivery_id = ${ph(1)} AND claim_owner = ${ph(2)}`, [
        deliveryId,
        claimOwner,
      ]);
      return;
    }
    await this.db.all(`DELETE FROM ${this.d} WHERE delivery_id = ${ph(1)}`, [deliveryId]);
  }
  async rescheduleDelivery(deliveryId: string, u: RescheduleDeliveryUpdate): Promise<void> {
    const ph = this.db.ph;
    const owner = u.claimOwner !== undefined ? ` AND claim_owner = ${ph(7)}` : "";
    const args = [
      deliveryId,
      u.attempts,
      u.nextAttemptAtMs,
      u.lastError,
      u.lastStatus ?? null,
      u.nowMs ?? Date.now(),
      ...(u.claimOwner !== undefined ? [u.claimOwner] : []),
    ];
    await this.db.all(
      `UPDATE ${this.d} SET attempts = ${ph(2)}, next_attempt_at_ms = ${ph(3)}, last_error = ${ph(4)}, ` +
        `last_status = ${ph(5)}, updated_at_ms = ${ph(6)}, ${CLAIM_CLEAR} WHERE delivery_id = ${ph(1)} AND status = 'pending'${owner}`,
      args,
    );
  }
  async moveDeliveryToDlq(deliveryId: string, u: DeadLetterUpdate): Promise<void> {
    const ph = this.db.ph;
    const owner = u.claimOwner !== undefined ? ` AND claim_owner = ${ph(6)}` : "";
    const args = [
      deliveryId,
      u.attempts,
      u.lastError,
      u.lastStatus ?? null,
      u.nowMs ?? Date.now(),
      ...(u.claimOwner !== undefined ? [u.claimOwner] : []),
    ];
    await this.db.tx(async (all) => {
      const moved = await all(
        `UPDATE ${this.d} SET status = 'dead_letter', attempts = ${ph(2)}, last_error = ${ph(3)}, last_status = ${ph(4)}, ` +
          `updated_at_ms = ${ph(5)}, ${CLAIM_CLEAR} WHERE delivery_id = ${ph(1)} AND status = 'pending'${owner} RETURNING principal_id`,
        args,
      );
      const principalId = moved[0] ? String(moved[0].principal_id) : undefined;
      if (!principalId) return;
      await all(
        `DELETE FROM ${this.d} WHERE principal_id = ${ph(1)} AND status = 'dead_letter' AND delivery_id NOT IN ` +
          `(SELECT delivery_id FROM ${this.d} WHERE principal_id = ${ph(1)} AND status = 'dead_letter' ` +
          `ORDER BY updated_at_ms DESC, delivery_id DESC LIMIT ${ph(2)})`,
        [principalId, MAX_DEAD_LETTERS_PER_TENANT],
      );
    });
  }
  async listDeadLetters(
    principalId: string,
    o: ListDeadLettersOptions = {},
  ): Promise<readonly WebhookDeadLetter[]> {
    const ph = this.db.ph;
    const args: unknown[] = [principalId];
    if (o.webhookId !== undefined) args.push(o.webhookId);
    const byHook = o.webhookId === undefined ? "" : `AND webhook_id = ${ph(2)} `;
    args.push(deadLetterLimit(o.limit));
    const sql =
      `SELECT ${DELIVERY_COLUMNS} FROM ${this.d} WHERE principal_id = ${ph(1)} AND status = 'dead_letter' ${byHook}` +
      `ORDER BY updated_at_ms DESC, delivery_id LIMIT ${ph(args.length)}`;
    return (await this.db.all(sql, args)).map((r) => toWebhookDeadLetter(rowToDelivery(r)));
  }
  async retryDeadLetter(principalId: string, deliveryId: string, nowMs = Date.now()) {
    const ph = this.db.ph;
    const rows = await this.db.all(
      `UPDATE ${this.d} SET status = 'pending', attempts = 0, next_attempt_at_ms = ${ph(3)}, updated_at_ms = ${ph(3)}, ` +
        `${CLAIM_CLEAR} WHERE principal_id = ${ph(1)} AND delivery_id = ${ph(2)} AND status = 'dead_letter' ` +
        `RETURNING ${DELIVERY_COLUMNS}`,
      [principalId, deliveryId, nowMs],
    );
    return rows[0] ? toWebhookDeadLetter(rowToDelivery(rows[0])) : null;
  }
  async deleteDeadLetter(principalId: string, deliveryId: string): Promise<boolean> {
    const ph = this.db.ph;
    const sql = `DELETE FROM ${this.d} WHERE principal_id = ${ph(1)} AND delivery_id = ${ph(2)} AND status = 'dead_letter' RETURNING delivery_id`;
    return (await this.db.all(sql, [principalId, deliveryId])).length > 0;
  }

  async saveGraduatedPlan(r: StoredGraduatedPlanRecord): Promise<SaveGraduatedPlanResult> {
    const ph = this.db.ph;
    return this.db.tx(async (all) => {
      const inserted = await all(
        `INSERT INTO ${this.p} (${PLAN_COLUMNS}) VALUES (${params(ph, 1, 9)}) ` +
          `ON CONFLICT (principal_id, plan_id) DO NOTHING RETURNING ${PLAN_COLUMNS}`,
        [
          r.principalId,
          r.planId,
          r.planJson,
          r.planDigest,
          r.auditEveryN,
          r.hits,
          r.quarantineReason ?? null,
          r.createdAtMs,
          r.updatedAtMs,
        ],
      );
      if (inserted[0]) return { inserted: true, record: rowToPlan(inserted[0]) };
      const existing = (
        await all(
          `SELECT ${PLAN_COLUMNS} FROM ${this.p} WHERE principal_id = ${ph(1)} AND plan_id = ${ph(2)}`,
          [r.principalId, r.planId],
        )
      )[0];
      return { inserted: false, record: existing ? rowToPlan(existing) : r };
    });
  }
  async listGraduatedPlans(principalId?: string): Promise<readonly StoredGraduatedPlanRecord[]> {
    const where = principalId === undefined ? "" : `WHERE principal_id = ${this.db.ph(1)} `;
    const sql = `SELECT ${PLAN_COLUMNS} FROM ${this.p} ${where}ORDER BY created_at_ms, plan_id`;
    return (await this.db.all(sql, principalId === undefined ? [] : [principalId])).map(rowToPlan);
  }
  async getGraduatedPlan(principalId: string, planId: string): Promise<StoredGraduatedPlanRecord | null> {
    const ph = this.db.ph;
    const sql = `SELECT ${PLAN_COLUMNS} FROM ${this.p} WHERE principal_id = ${ph(1)} AND plan_id = ${ph(2)}`;
    const row = (await this.db.all(sql, [principalId, planId]))[0];
    return row ? rowToPlan(row) : null;
  }
  async deleteGraduatedPlan(principalId: string, planId: string): Promise<boolean> {
    const ph = this.db.ph;
    const sql = `DELETE FROM ${this.p} WHERE principal_id = ${ph(1)} AND plan_id = ${ph(2)} RETURNING plan_id`;
    return (await this.db.all(sql, [principalId, planId])).length > 0;
  }
  async recordGraduatedPlanHit(principalId: string, planId: string, nowMs = Date.now()): Promise<number> {
    const ph = this.db.ph;
    const sql =
      `UPDATE ${this.p} SET hits = hits + 1, updated_at_ms = ${ph(3)} ` +
      `WHERE principal_id = ${ph(1)} AND plan_id = ${ph(2)} RETURNING hits`;
    const rows = await this.db.tx((all) => all(sql, [principalId, planId, nowMs]));
    return rows[0] ? Number(rows[0].hits) : 0;
  }
  async quarantineGraduatedPlan(principalId: string, planId: string, reason: string, nowMs = Date.now()) {
    const ph = this.db.ph;
    await this.db.all(
      `UPDATE ${this.p} SET quarantine_reason = ${ph(3)}, updated_at_ms = ${ph(4)} WHERE principal_id = ${ph(1)} AND plan_id = ${ph(2)}`,
      [principalId, planId, reason, nowMs],
    );
  }
  close(): Promise<void> {
    return this.db.close();
  }
}

/** Process-local: the SQLite store's exact SQL on a private `:memory:` database, so semantics never drift. */
export class MemoryControlStore extends SqlControlStore {
  constructor() {
    super("memory", sqliteDriver(":memory:"), "belljar", undefined);
  }
}

/** Durable single-file store (WAL, 0600 file and sidecars, `BEGIN IMMEDIATE` for claims and hit counts). */
export class SqliteControlStore extends SqlControlStore {
  constructor(path: string, options: { encryptionKey?: Uint8Array } = {}) {
    super("sqlite", sqliteDriver(path), "belljar", options.encryptionKey);
  }
}

/** Shared store for HA routers: schema setup takes the advisory lock; delivery claims use `SKIP LOCKED`. */
export class PostgresControlStore extends SqlControlStore {
  constructor(options: {
    client: AuditSqlClient;
    encryptionKey?: Uint8Array;
    tablePrefix?: string;
    ownsClient?: boolean;
  }) {
    const prefix = options.tablePrefix ?? "belljar";
    super(
      "postgres",
      postgresDriver(options.client, prefix, options.ownsClient === true),
      prefix,
      options.encryptionKey,
    );
  }
}

export function createControlStore(config: ControlStoreConfig): ControlStore {
  switch (config.kind) {
    case "memory":
      return new MemoryControlStore();
    case "sqlite":
      return new SqliteControlStore(config.path, config);
    case "postgres":
      return new PostgresControlStore(config);
  }
}
