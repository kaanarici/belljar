// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as Intent from "./intent-rules.ts";

const SQLITE: Intent.IntentSqlDialect = {
  principalColumn: "principal_id",
  credentialColumn: "credential_id",
  placeholder: () => "?",
  json: "",
};
const KEY_WHERE =
  "FROM fleet_create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?";
const EXPIRED_DELETE_SQL =
  "DELETE FROM fleet_create_intents WHERE retain_until_ms > 0 AND retain_until_ms <= ?";
const mapRow = (row: Record<string, unknown>): Intent.CreateIntentRecord =>
  Intent.intentRecordFromRow(row, row.principal_id, row.credential_id);

export class SqliteSingleWriterLockError extends Error {
  readonly code = "SQLITE_SINGLE_WRITER_LOCKED";
  readonly lockPath: string;
  readonly ownerPid?: number;

  constructor(message: string, details: { lockPath: string; ownerPid?: number }) {
    super(message);
    this.name = "SqliteSingleWriterLockError";
    this.lockPath = details.lockPath;
    if (details.ownerPid !== undefined) this.ownerPid = details.ownerPid;
  }
}

export const DEFAULT_INTENTS_DB_FILENAME = "intents.sqlite";

function isFileBackedPath(dbPath: string): boolean {
  return Boolean(dbPath && dbPath !== ":memory:" && !dbPath.startsWith("file::memory:"));
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_"))) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY/i.test(message);
}

function tryChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // ignore on platforms without posix chmod
  }
}

function preparePrivateSqlitePath(dbPath: string): void {
  if (!isFileBackedPath(dbPath)) return;
  const dir = dirname(dbPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tryChmod(dir, 0o700);
  }
  if (!existsSync(dbPath)) closeSync(openSync(dbPath, "a", 0o600));
  tryChmod(dbPath, 0o600);
}

function tightenSqliteFileModes(dbPath: string): void {
  if (!isFileBackedPath(dbPath)) return;
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${dbPath}${suffix}`)) tryChmod(`${dbPath}${suffix}`, 0o600);
  }
}

export class SqliteCreateIntentStore implements Intent.CreateIntentStore {
  private readonly db: Database;
  private readonly dbPath: string;
  private readonly limits: Intent.IntentStoreLimits;
  private closed = false;

  constructor(dbPath: string, options: Intent.CreateIntentStoreOptions = {}) {
    if (!dbPath || dbPath.trim().length === 0) {
      throw new Error("SqliteCreateIntentStore requires a non-empty dbPath");
    }
    this.dbPath = dbPath;
    this.limits = Intent.normalizeIntentStoreOptions(options);

    const fileBacked = isFileBackedPath(dbPath);
    const resolvedDbPath = fileBacked ? resolve(dbPath) : dbPath;
    if (fileBacked) preparePrivateSqlitePath(resolvedDbPath);
    this.db = new Database(dbPath, { create: true });
    try {
      if (fileBacked) {
        this.db.exec("PRAGMA busy_timeout = 0;");
        this.db.exec("PRAGMA locking_mode = EXCLUSIVE;");
      }
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA secure_delete = ON;");
      const schemaSql = `
        CREATE TABLE IF NOT EXISTS fleet_create_intents (
          principal_id TEXT NOT NULL,
          credential_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          incarnation_id TEXT NOT NULL,
          body_hash TEXT NOT NULL,
          state TEXT NOT NULL,
          attempt_seq INTEGER NOT NULL,
          attempt_node_id TEXT,
          attempt_boot_id TEXT,
          attempt_id TEXT,
          tried_nodes_json TEXT NOT NULL,
          accepted_status INTEGER,
          accepted_meta_json TEXT,
          refusal_reason TEXT,
          retry_after_ms INTEGER,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          retain_until_ms INTEGER NOT NULL DEFAULT 0,
          claim_owner TEXT,
          claim_token TEXT,
          claim_generation INTEGER NOT NULL DEFAULT 0,
          claim_expires_at INTEGER,
          PRIMARY KEY (principal_id, credential_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_fleet_intents_updated ON fleet_create_intents (updated_at_ms);
        CREATE INDEX IF NOT EXISTS idx_fleet_intents_principal ON fleet_create_intents (principal_id, updated_at_ms);
        CREATE INDEX IF NOT EXISTS idx_fleet_intents_retain ON fleet_create_intents (retain_until_ms);
      `;
      if (fileBacked) {
        this.db.exec("BEGIN EXCLUSIVE;");
        try {
          this.db.exec(schemaSql);
          this.db.exec("COMMIT;");
        } catch (innerErr) {
          try {
            this.db.exec("ROLLBACK;");
          } catch {
            // ignore rollback failure
          }
          throw innerErr;
        }
      } else {
        this.db.exec(schemaSql);
      }
      this.db.exec("PRAGMA busy_timeout = 5000;");
      tightenSqliteFileModes(dbPath);
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // ignore close error on failed init
      }
      if (fileBacked && isSqliteBusyError(error)) {
        throw new SqliteSingleWriterLockError(
          `SQLite intent store "${dbPath}" is already exclusively locked (${resolvedDbPath}). SQLite is single-host, single-writer only; use PostgresCreateIntentStore for multi-router HA.`,
          { lockPath: resolvedDbPath },
        );
      }
      throw error;
    }
  }

  async isHealthy(): Promise<boolean> {
    if (this.closed) return false;
    try {
      this.db.query("SELECT 1").get();
      return true;
    } catch {
      return false;
    }
  }

  async count(): Promise<number> {
    return Number(this.one("SELECT COUNT(*) AS cnt FROM fleet_create_intents")?.cnt ?? 0);
  }

  async compact(nowMs = Date.now()): Promise<number> {
    return Number(this.db.query(EXPIRED_DELETE_SQL).run(nowMs).changes ?? 0);
  }

  private one(sql: string, ...values: Intent.SqlValue[]): Record<string, unknown> | null {
    return this.db.query(sql).get(...values) as Record<string, unknown> | null;
  }

  private changed(stmt: { sql: string; values: Intent.SqlValue[] }): boolean {
    return Number(this.db.query(stmt.sql).run(...stmt.values).changes ?? 0) === 1;
  }

  private overQuota(principalId: string): boolean {
    const { maxEntries, maxEntriesPerTenant } = this.limits;
    const count = (where: string, ...values: Intent.SqlValue[]) =>
      Number(this.one(`SELECT COUNT(*) AS cnt FROM fleet_create_intents${where}`, ...values)?.cnt ?? 0);
    return (
      (maxEntries > 0 && count("") >= maxEntries) ||
      (maxEntriesPerTenant > 0 && count(" WHERE principal_id = ?", principalId) >= maxEntriesPerTenant)
    );
  }

  async reserveOrGet(params: Intent.ReserveIntentParams): Promise<Intent.ReserveIntentResult> {
    const now = params.nowMs ?? Date.now();
    const key = [params.principalId, params.credentialId, params.idempotencyKey];
    const tx = this.db.transaction((): Intent.ReserveIntentResult => {
      const existing = this.one(`SELECT * ${KEY_WHERE}`, ...key);
      if (existing) {
        const mapped = mapRow(existing);
        if (Intent.effectiveRetainUntilMs(mapped, this.limits) > now)
          return Intent.existingIntentResult(mapped, params.bodyHash);
        this.db.query(`DELETE ${KEY_WHERE}`).run(...key);
      }
      if (this.overQuota(params.principalId)) {
        this.db.query(EXPIRED_DELETE_SQL).run(now);
        if (this.overQuota(params.principalId)) return { kind: "quota_exceeded" };
      }
      const incarnationId = randomUUID();
      const retainUntilMs = Intent.retainUntilFor(this.limits, "pending", now, now);
      this.db
        .query(
          `INSERT INTO fleet_create_intents (
            principal_id, credential_id, idempotency_key, incarnation_id, body_hash, state, attempt_seq, tried_nodes_json, created_at_ms, updated_at_ms, retain_until_ms
          ) VALUES (?, ?, ?, ?, ?, 'pending', 0, '[]', ?, ?, ?)`,
        )
        .run(...key, incarnationId, params.bodyHash, now, now, retainUntilMs);
      const { principalId, credentialId, idempotencyKey, bodyHash } = params;
      return {
        kind: "reserved",
        record: {
          principalId,
          credentialId,
          idempotencyKey,
          incarnationId,
          bodyHash,
          state: "pending",
          attemptSeq: 0,
          triedNodes: [],
          createdAtMs: now,
          updatedAtMs: now,
          retainUntilMs,
        },
      };
    });
    const result = tx.immediate();
    tightenSqliteFileModes(this.dbPath);
    return result;
  }

  /** Reads the row and applies a fenced bind/advance transition inside one IMMEDIATE transaction. */
  private moveAttempt(
    params: Intent.BindAttemptParams | Intent.AdvanceAttemptParams,
  ): Intent.CreateIntentRecord | null {
    const fence = Intent.parseClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence) return null;
    const now = params.nowMs ?? Date.now();
    return this.db
      .transaction(() => {
        const rec = this.getSync(params.principalId, params.credentialId, params.idempotencyKey);
        const tried = Intent.nextTriedNodes(rec, params);
        if (!rec || !tried) return null;
        const retainUntilMs = Intent.retainUntilFor(this.limits, "pending", rec.createdAtMs, now);
        const { sql, values } = Intent.attemptTransitionSql(
          SQLITE,
          params,
          fence,
          rec,
          tried,
          now,
          retainUntilMs,
        );
        const row = this.one(`${sql} RETURNING *`, ...values);
        return row ? mapRow(row) : null;
      })
      .immediate();
  }

  async bindAttempt(params: Intent.BindAttemptParams): Promise<Intent.CreateIntentRecord | null> {
    return this.moveAttempt(params);
  }

  async advanceAttemptOnRefusal(
    params: Intent.AdvanceAttemptParams,
  ): Promise<Intent.CreateIntentRecord | null> {
    return this.moveAttempt(params);
  }

  async markAccepted(params: Intent.MarkAcceptedParams): Promise<boolean> {
    const fence = Intent.parseClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence) return false;
    const now = params.nowMs ?? Date.now();
    const meta = Intent.sanitizeAcceptedMeta(params.meta);
    const updated = this.db
      .transaction(() => {
        const createdAtMs = this.createdAtMs(params, now);
        const retainUntilMs = Intent.retainUntilFor(this.limits, "accepted", createdAtMs, now, meta);
        return this.changed(Intent.acceptedTransitionSql(SQLITE, params, fence, meta, now, retainUntilMs));
      })
      .immediate();
    tightenSqliteFileModes(this.dbPath);
    return updated;
  }

  async markTerminalRefusal(params: Intent.MarkTerminalRefusalParams): Promise<boolean> {
    const fence = Intent.parseClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence || (params.attemptId === undefined && params.expectedAttemptSeq === undefined)) return false;
    const now = params.nowMs ?? Date.now();
    const retainUntilMs = Intent.retainUntilFor(this.limits, "refused", now, now);
    return this.changed(Intent.refusedTransitionSql(SQLITE, params, fence, now, retainUntilMs));
  }

  async markTerminalLost(params: Intent.MarkTerminalLostParams): Promise<boolean> {
    const fence = Intent.parseClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence) return false;
    const now = params.nowMs ?? Date.now();
    return this.db
      .transaction(() => {
        const retainUntilMs = Intent.retainUntilFor(this.limits, "lost", this.createdAtMs(params, now), now);
        return this.changed(Intent.lostTransitionSql(SQLITE, params, fence, now, retainUntilMs));
      })
      .immediate();
  }

  private createdAtMs(key: Intent.IntentKey, fallback: number): number {
    const row = this.one(
      `SELECT created_at_ms ${KEY_WHERE}`,
      key.principalId,
      key.credentialId,
      key.idempotencyKey,
    );
    return Number(row?.created_at_ms ?? fallback);
  }

  private getSync(
    principalId: string,
    credentialId: string,
    idempotencyKey: string,
  ): Intent.CreateIntentRecord | null {
    const row = this.one(`SELECT * ${KEY_WHERE}`, principalId, credentialId, idempotencyKey);
    return row ? mapRow(row) : null;
  }

  async get(
    principalId: string,
    credentialId: string,
    idempotencyKey: string,
  ): Promise<Intent.CreateIntentRecord | null> {
    return this.getSync(principalId, credentialId, idempotencyKey);
  }

  async findLeaseOwner({ nodeId, bootId, leaseId }: Intent.PlacedLease) {
    const rows = this.db
      .query(
        "SELECT * FROM fleet_create_intents WHERE attempt_boot_id = ? AND attempt_node_id = ? AND accepted_meta_json LIKE ?",
      )
      .all(bootId, nodeId, `%${leaseId}%`) as Record<string, unknown>[];
    return rows.map(mapRow).find((r) => r.acceptedMeta?.daemonLeaseId === leaseId) ?? null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
