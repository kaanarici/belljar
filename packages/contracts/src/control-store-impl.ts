// SPDX-License-Identifier: Apache-2.0
// Memory, SQLite and Postgres control stores with optional AES-256-GCM webhook secrets at rest.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { debuglog } from "node:util";
import type { AuditSqlClient } from "./audit-types.ts";
import {
  type ClaimDueDeliveriesOptions,
  CONTROL_STORE_POSTGRES_ADVISORY_LOCK_KEY,
  type ControlStore,
  type ControlStoreConfig,
  type DeadLetterUpdate,
  deadLetterLimit,
  type ListDeadLettersOptions,
  type RescheduleDeliveryUpdate,
  rowToDelivery,
  rowToPlan,
  type SecretCipher,
  type StoredGraduatedPlanRecord,
  type StoredWebhookDelivery,
  type StoredWebhookRecord,
  secretAad,
  secretCipher,
  toWebhookDeadLetter,
  type WebhookDeadLetter,
  type WebhookEvent,
} from "./control-store-types.ts";
import { readSecretFile } from "./http-security.ts";

const log = debuglog("belljar");
type Row = Record<string, unknown>;
type All = (sql: string, args?: readonly unknown[]) => Promise<Row[]>;

const DELIVERY_COLUMNS =
  "delivery_id, webhook_id, principal_id, event, lease_id, occurred_at_ms, payload_json, status, attempts, " +
  "max_attempts, next_attempt_at_ms, last_error, last_status, created_at_ms, updated_at_ms";
const PLAN_COLUMNS =
  "principal_id, plan_id, plan_json, plan_digest, audit_every_n, hits, quarantine_reason, created_at_ms, updated_at_ms";
const WEBHOOK_COLUMNS = "id, principal_id, url, events_json, secret, secret_iv, created_at_ms";

const schemaSql = (p: string) => [
  `CREATE TABLE IF NOT EXISTS ${p}_webhooks (id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, url TEXT NOT NULL, ` +
    "events_json TEXT NOT NULL, secret TEXT NOT NULL, secret_iv TEXT, created_at_ms BIGINT NOT NULL)",
  `CREATE INDEX IF NOT EXISTS ${p}_webhooks_principal ON ${p}_webhooks (principal_id, created_at_ms)`,
  `CREATE TABLE IF NOT EXISTS ${p}_webhook_deliveries (delivery_id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL, ` +
    "principal_id TEXT NOT NULL, event TEXT NOT NULL, lease_id TEXT NOT NULL, occurred_at_ms BIGINT NOT NULL, " +
    "payload_json TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL, " +
    "next_attempt_at_ms BIGINT NOT NULL, last_error TEXT, last_status INTEGER, claim_owner TEXT, " +
    "claim_expires_at_ms BIGINT, created_at_ms BIGINT NOT NULL, updated_at_ms BIGINT NOT NULL)",
  `CREATE INDEX IF NOT EXISTS ${p}_deliveries_due ON ${p}_webhook_deliveries (status, next_attempt_at_ms)`,
  `CREATE INDEX IF NOT EXISTS ${p}_deliveries_tenant ON ${p}_webhook_deliveries (principal_id, status, updated_at_ms)`,
  `CREATE INDEX IF NOT EXISTS ${p}_deliveries_webhook ON ${p}_webhook_deliveries (webhook_id)`,
  `CREATE TABLE IF NOT EXISTS ${p}_graduated_plans (principal_id TEXT NOT NULL, plan_id TEXT NOT NULL, ` +
    "plan_json TEXT NOT NULL, plan_digest TEXT NOT NULL, audit_every_n INTEGER NOT NULL, hits BIGINT NOT NULL, " +
    "quarantine_reason TEXT, created_at_ms BIGINT NOT NULL, updated_at_ms BIGINT NOT NULL, " +
    "PRIMARY KEY (principal_id, plan_id))",
];

interface SqlDriver {
  readonly ph: (n: number) => string;
  /** Appended to the claim subquery: `FOR UPDATE SKIP LOCKED` on Postgres. */
  readonly lockClause: string;
  all: All;
  tx<T>(fn: (all: All) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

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

  private rowToWebhook(r: Row): StoredWebhookRecord {
    const [id, principalId] = [String(r.id), String(r.principal_id)];
    const iv = typeof r.secret_iv === "string" ? r.secret_iv : undefined;
    if (iv && !this.cipher) throw new Error("control_store_encryption_key_required");
    if (!iv && this.cipher) throw new Error("control_store_secret_not_encrypted");
    const secret =
      iv && this.cipher ? this.cipher.open(String(r.secret), iv, secretAad(principalId, id)) : r.secret;
    return {
      id,
      principalId,
      url: String(r.url),
      events: JSON.parse(String(r.events_json)) as WebhookEvent[],
      secret: String(secret),
      createdAtMs: Number(r.created_at_ms),
    };
  }

  async saveWebhook(r: StoredWebhookRecord): Promise<void> {
    const sealed = this.cipher?.seal(r.secret, secretAad(r.principalId, r.id)) ?? {
      secret: r.secret,
      iv: null,
    };
    await this.db.all(
      `INSERT INTO ${this.w} (${WEBHOOK_COLUMNS}) VALUES (${params(this.db.ph, 1, 7)}) ON CONFLICT (id) DO UPDATE ` +
        "SET url = excluded.url, events_json = excluded.events_json, secret = excluded.secret, " +
        `secret_iv = excluded.secret_iv WHERE ${this.w}.principal_id = excluded.principal_id`,
      [r.id, r.principalId, r.url, JSON.stringify(r.events), sealed.secret, sealed.iv, r.createdAtMs],
    );
  }
  async listWebhooks(principalId?: string): Promise<readonly StoredWebhookRecord[]> {
    const where = principalId === undefined ? "" : `WHERE principal_id = ${this.db.ph(1)} `;
    const sql = `SELECT ${WEBHOOK_COLUMNS} FROM ${this.w} ${where}ORDER BY created_at_ms, id`;
    return (await this.db.all(sql, principalId === undefined ? [] : [principalId])).map((r) =>
      this.rowToWebhook(r),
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

  async enqueueDelivery(j: StoredWebhookDelivery): Promise<void> {
    await this.db.all(
      `INSERT INTO ${this.d} (${DELIVERY_COLUMNS}) VALUES (${params(this.db.ph, 1, 15)}) ON CONFLICT (delivery_id) DO NOTHING`,
      [
        ...[
          j.deliveryId,
          j.webhookId,
          j.principalId,
          j.event,
          j.leaseId,
          j.occurredAtMs,
          j.payloadJson,
          j.status,
        ],
        ...[j.attempts, j.maxAttempts, j.nextAttemptAtMs, j.lastError ?? null, j.lastStatus ?? null],
        ...[j.createdAtMs, j.updatedAtMs],
      ],
    );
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
  async markDeliverySucceeded(deliveryId: string): Promise<void> {
    await this.db.all(`DELETE FROM ${this.d} WHERE delivery_id = ${this.db.ph(1)}`, [deliveryId]);
  }
  async rescheduleDelivery(deliveryId: string, u: RescheduleDeliveryUpdate): Promise<void> {
    const ph = this.db.ph;
    await this.db.all(
      `UPDATE ${this.d} SET attempts = ${ph(2)}, next_attempt_at_ms = ${ph(3)}, last_error = ${ph(4)}, ` +
        `last_status = ${ph(5)}, updated_at_ms = ${ph(6)}, ${CLAIM_CLEAR} WHERE delivery_id = ${ph(1)} AND status = 'pending'`,
      [deliveryId, u.attempts, u.nextAttemptAtMs, u.lastError, u.lastStatus ?? null, u.nowMs ?? Date.now()],
    );
  }
  async moveDeliveryToDlq(deliveryId: string, u: DeadLetterUpdate): Promise<void> {
    const ph = this.db.ph;
    await this.db.all(
      `UPDATE ${this.d} SET status = 'dead_letter', attempts = ${ph(2)}, last_error = ${ph(3)}, last_status = ${ph(4)}, ` +
        `updated_at_ms = ${ph(5)}, ${CLAIM_CLEAR} WHERE delivery_id = ${ph(1)} AND status = 'pending'`,
      [deliveryId, u.attempts, u.lastError, u.lastStatus ?? null, u.nowMs ?? Date.now()],
    );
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

  async saveGraduatedPlan(r: StoredGraduatedPlanRecord): Promise<void> {
    await this.db.all(
      `INSERT INTO ${this.p} (${PLAN_COLUMNS}) VALUES (${params(this.db.ph, 1, 9)}) ON CONFLICT (principal_id, plan_id) ` +
        "DO UPDATE SET plan_json = excluded.plan_json, plan_digest = excluded.plan_digest, audit_every_n = " +
        "excluded.audit_every_n, hits = excluded.hits, quarantine_reason = excluded.quarantine_reason, " +
        "updated_at_ms = excluded.updated_at_ms",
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

function sqliteDriver(path: string): SqlDriver {
  const disk = path !== ":memory:";
  if (disk) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
  }
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 5000");
  if (disk) db.exec("PRAGMA journal_mode = WAL");
  for (const sql of schemaSql("belljar")) db.exec(sql);
  const harden = () => {
    if (!disk) return;
    for (const side of [`${path}-wal`, `${path}-shm`]) if (existsSync(side)) chmodSync(side, 0o600);
  };
  harden();
  // One connection: every statement and transaction runs in order, never interleaved with another.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const all: All = async (sql, args = []) => db.query(sql).all(...(args as SQLQueryBindings[])) as Row[];
  return {
    ph: (n) => `?${n}`,
    lockClause: "",
    all: (sql, args) => serial(() => all(sql, args)),
    tx: (fn) =>
      serial(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = await fn(all);
          db.exec("COMMIT");
          harden();
          return result;
        } catch (error) {
          try {
            db.exec("ROLLBACK");
          } catch (rollbackError) {
            log(`control store sqlite: rollback failed: ${String(rollbackError)}`);
          }
          throw error;
        }
      }),
    close: () => serial(async () => db.close()),
  };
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

function postgresDriver(client: AuditSqlClient, prefix: string): SqlDriver {
  if (typeof client.connect !== "function") throw new TypeError("control_store_postgres_requires_connect");
  const tx = async <T>(fn: (all: All) => Promise<T>): Promise<T> => {
    const conn = await client.connect();
    try {
      await conn.query("BEGIN");
      await conn.query("SELECT pg_advisory_xact_lock($1)", [CONTROL_STORE_POSTGRES_ADVISORY_LOCK_KEY]);
      const result = await fn(async (sql, args) => [...(await conn.query(sql, args)).rows]);
      await conn.query("COMMIT");
      return result;
    } catch (error) {
      await conn
        .query("ROLLBACK")
        .catch((e: unknown) => log(`control store: postgres rollback failed: ${e}`));
      throw error;
    } finally {
      await conn.release();
    }
  };
  let ready: Promise<void> | undefined;
  const init = () => {
    ready ??= tx(async (all) => {
      for (const sql of schemaSql(prefix)) await all(sql);
    }).catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    return ready;
  };
  return {
    ph: (n) => `$${n}`,
    lockClause: " FOR UPDATE SKIP LOCKED",
    all: async (sql, args) => {
      await init();
      return [...(await client.query(sql, args)).rows];
    },
    tx: async (fn) => {
      await init();
      return tx(fn);
    },
    close: async () => {
      await (client.close ?? client.end)?.call(client);
    },
  };
}

/** Shared store for HA routers: schema setup and claims run under the advisory lock with `SKIP LOCKED`. */
export class PostgresControlStore extends SqlControlStore {
  constructor(options: { client: AuditSqlClient; encryptionKey?: Uint8Array; tablePrefix?: string }) {
    const prefix = options.tablePrefix ?? "belljar";
    super("postgres", postgresDriver(options.client, prefix), prefix, options.encryptionKey);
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

/** 32 bytes as 64 hex characters or 43-44 base64 characters; anything else throws. */
function decodeKey(raw: string): Uint8Array {
  const text = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, "hex");
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) return Buffer.from(text, "base64");
  throw new Error("control store encryption key must be 32 bytes (64 hex or base64)");
}

export type ControlStoreOpenResult =
  | { ok: true; store: ControlStore | undefined }
  | { ok: false; error: string };

/** SQLite for `--control-db <path>`, Postgres for `ctx.postgresClient`, else `undefined` (in-memory default). */
export async function openControlStore(
  settings: Readonly<Partial<Record<"control-db" | "control-encryption-key-file", string>>>,
  env: Readonly<Record<string, string | undefined>>,
  ctx: { postgresClient?: AuditSqlClient } = {},
): Promise<ControlStoreOpenResult> {
  const file = settings["control-encryption-key-file"];
  const db = settings["control-db"];
  try {
    if (file && (statSync(file).mode & 0o077) !== 0) throw new Error(`key file "${file}" must be mode 0600`);
    const raw = file
      ? readSecretFile(file, { label: "Control store encryption key" })
      : env.BELLJAR_CONTROL_ENCRYPTION_KEY;
    const encryptionKey = raw?.trim() ? decodeKey(raw) : undefined;
    const durable = db && db !== ":memory:";
    if (encryptionKey && !durable && !ctx.postgresClient)
      return { ok: false, error: "control store encryption key needs --control-db or a Postgres client" };
    const options = encryptionKey ? { encryptionKey } : {};
    if (durable) return { ok: true, store: new SqliteControlStore(db, options) };
    if (ctx.postgresClient)
      return { ok: true, store: new PostgresControlStore({ client: ctx.postgresClient, ...options }) };
    return { ok: true, store: undefined };
  } catch (error) {
    return { ok: false, error: `control store: ${error instanceof Error ? error.message : String(error)}` };
  }
}
