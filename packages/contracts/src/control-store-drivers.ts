// SPDX-License-Identifier: Apache-2.0
// SQLite and Postgres drivers for SqlControlStore: 0600 WAL sidecars, BEGIN IMMEDIATE, and SKIP LOCKED.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { debuglog } from "node:util";
import type { AuditSqlClient } from "./audit-types.ts";
import { CONTROL_STORE_POSTGRES_ADVISORY_LOCK_KEY } from "./control-store-types.ts";

const log = debuglog("belljar");
export type Row = Record<string, unknown>;
export type All = (sql: string, args?: readonly unknown[]) => Promise<Row[]>;

export interface SqlDriver {
  readonly ph: (n: number) => string;
  /** Appended to the claim subquery: `FOR UPDATE SKIP LOCKED` on Postgres. */
  readonly lockClause: string;
  all: All;
  tx<T>(fn: (all: All) => Promise<T>, options?: { advisoryLock?: boolean }): Promise<T>;
  close(): Promise<void>;
}

export const schemaSql = (p: string) => [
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

export function sqliteDriver(path: string): SqlDriver {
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
    all: (sql, args) =>
      serial(async () => {
        const rows = await all(sql, args);
        harden();
        return rows;
      }),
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

export function postgresDriver(client: AuditSqlClient, prefix: string, ownsClient: boolean): SqlDriver {
  if (typeof client.connect !== "function") throw new TypeError("control_store_postgres_requires_connect");
  const tx = async <T>(
    fn: (all: All) => Promise<T>,
    options: { advisoryLock?: boolean } = {},
  ): Promise<T> => {
    const conn = await client.connect();
    try {
      await conn.query("BEGIN");
      if (options.advisoryLock) {
        await conn.query("SELECT pg_advisory_xact_lock($1)", [CONTROL_STORE_POSTGRES_ADVISORY_LOCK_KEY]);
      }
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
    ready ??= tx(
      async (all) => {
        for (const sql of schemaSql(prefix)) await all(sql);
      },
      { advisoryLock: true },
    ).catch((error: unknown) => {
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
    tx: async (fn, options) => {
      await init();
      return tx(fn, options);
    },
    close: async () => {
      if (ownsClient) await (client.close ?? client.end)?.call(client);
    },
  };
}
