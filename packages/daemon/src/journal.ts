// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import {
  type PendingLease,
  type RetirementReceipt,
  sanitizeRetirementReceipt,
  WIRE_LIMITS,
} from "@belljar/contracts";

function isFileBackedSqlitePath(dbPath: string): boolean {
  return Boolean(dbPath && dbPath !== ":memory:" && !dbPath.startsWith("file::memory:"));
}

function preparePrivateSqlitePath(dbPath: string): void {
  if (!isFileBackedSqlitePath(dbPath)) return;
  const dir = dirname(dbPath);
  const dirExisted = existsSync(dir);
  if (!dirExisted) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore on platforms without posix chmod
    }
  }
  if (!existsSync(dbPath)) {
    const fd = openSync(dbPath, "a", 0o600);
    closeSync(fd);
  }
  try {
    chmodSync(dbPath, 0o600);
  } catch {
    // ignore
  }
}

function tightenSqliteFileModes(dbPath: string): void {
  if (!isFileBackedSqlitePath(dbPath)) return;
  for (const suffix of ["", "-wal", "-shm"]) {
    const target = `${dbPath}${suffix}`;
    if (existsSync(target)) {
      try {
        chmodSync(target, 0o600);
      } catch {
        // ignore
      }
    }
  }
}

export type JournalCreateState = "pending" | "accepted" | "refused" | "lost" | "uncertain";

export interface JournalCreateRecord {
  principalId: string;
  credentialId: string;
  idempotencyKey: string;
  bodyHash: string;
  bootId: string;
  status: JournalCreateState;
  leaseId?: string;
  acquired?: PendingLease;
  refusalCode?: string;
  refusalReason?: string;
  retryAfterMs?: number;
  failureCode?: string;
  retirement?: RetirementReceipt;
  createdAtMs: number;
  updatedAtMs: number;
}

// Keep metadata local to a single async admission, including concurrent idempotent retries.
export const admissionLabels = new AsyncLocalStorage<Record<string, string> | undefined>();

export interface JournalLeaseRecord {
  labels: Record<string, string>;
  leaseId: string;
  principalId: string;
  credentialId: string;
  bootId: string;
  state: "active" | "retired" | "lost";
  retirement?: RetirementReceipt;
  updatedAtMs: number;
}

export interface DaemonJournalOptions {
  dbPath?: string;
  bootId: string;
  dedupHorizonMs?: number;
  maxEntriesPerPrincipal?: number;
}

export class DaemonJournal {
  private readonly db: Database;
  private readonly dbPath: string;
  private readonly bootId: string;
  private readonly dedupHorizonMs: number;
  private readonly maxEntriesPerPrincipal: number;
  private closed = false;

  constructor(options: DaemonJournalOptions) {
    this.dbPath = options.dbPath ?? ":memory:";
    this.bootId = options.bootId;
    this.dedupHorizonMs = options.dedupHorizonMs ?? WIRE_LIMITS.DEFAULT_DEDUP_HORIZON_MS;
    this.maxEntriesPerPrincipal = options.maxEntriesPerPrincipal ?? 4_096;
    preparePrivateSqlitePath(this.dbPath);
    this.db = new Database(this.dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS create_intents (
        principal_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        boot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        lease_id TEXT,
        acquired_json TEXT,
        refusal_code TEXT,
        refusal_reason TEXT,
        retry_after_ms INTEGER,
        failure_code TEXT,
        retirement_json TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (principal_id, credential_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_create_intents_principal ON create_intents (principal_id, created_at_ms);
      CREATE INDEX IF NOT EXISTS idx_create_intents_lease ON create_intents (lease_id);
      CREATE TABLE IF NOT EXISTS lease_index (
        lease_id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        boot_id TEXT NOT NULL,
        state TEXT NOT NULL,
        retirement_json TEXT,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    this.db
      .transaction(() => {
        if (!this.db.query("SELECT 1 FROM pragma_table_info('lease_index') WHERE name='labels_json'").get()) {
          this.db.exec("ALTER TABLE lease_index ADD COLUMN labels_json TEXT NOT NULL DEFAULT '{}'");
        }
      })
      .immediate();
    this.markPreviousBootsLost();
    tightenSqliteFileModes(this.dbPath);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private markPreviousBootsLost(): void {
    const now = Date.now();
    this.db
      .query(
        `UPDATE lease_index SET state = 'lost', updated_at_ms = ? WHERE boot_id != ? AND state = 'active'`,
      )
      .run(now, this.bootId);
    this.db
      .query(
        `UPDATE create_intents SET status = 'lost', updated_at_ms = ?
         WHERE boot_id != ? AND (status = 'pending' OR status = 'uncertain' OR (status = 'accepted' AND retirement_json IS NULL))`,
      )
      .run(now, this.bootId);
  }

  private mapCreateRow(row: Record<string, unknown>): JournalCreateRecord {
    return {
      principalId: String(row.principal_id),
      credentialId: String(row.credential_id),
      idempotencyKey: String(row.idempotency_key),
      bodyHash: String(row.body_hash),
      bootId: String(row.boot_id),
      status: String(row.status) as JournalCreateState,
      ...(typeof row.lease_id === "string" ? { leaseId: row.lease_id } : {}),
      ...(typeof row.acquired_json === "string"
        ? { acquired: JSON.parse(row.acquired_json) as PendingLease }
        : {}),
      ...(typeof row.refusal_code === "string" ? { refusalCode: row.refusal_code } : {}),
      ...(typeof row.refusal_reason === "string" ? { refusalReason: row.refusal_reason } : {}),
      ...(typeof row.retry_after_ms === "number" ? { retryAfterMs: row.retry_after_ms } : {}),
      ...(typeof row.failure_code === "string" ? { failureCode: row.failure_code } : {}),
      ...(typeof row.retirement_json === "string"
        ? { retirement: JSON.parse(row.retirement_json) as RetirementReceipt }
        : {}),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  getCreate(principalId: string, credentialId: string, idempotencyKey: string): JournalCreateRecord | null {
    if (this.closed) return null;
    const row = this.db
      .query(
        `SELECT * FROM create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
      )
      .get(principalId, credentialId, idempotencyKey) as Record<string, unknown> | null;
    return row ? this.mapCreateRow(row) : null;
  }

  reserveCreate(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    bodyHash: string;
    nowMs?: number;
  }):
    | { kind: "reserved"; record: JournalCreateRecord }
    | { kind: "existing"; record: JournalCreateRecord }
    | { kind: "conflict" }
    | { kind: "quota_exceeded" } {
    const now = params.nowMs ?? Date.now();
    const existingRow = this.db
      .query(
        `SELECT * FROM create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
      )
      .get(params.principalId, params.credentialId, params.idempotencyKey) as Record<string, unknown> | null;

    if (existingRow) {
      const existing = this.mapCreateRow(existingRow);
      if (existing.bodyHash !== params.bodyHash) {
        return { kind: "conflict" };
      }
      return { kind: "existing", record: existing };
    }

    const countRow = this.db
      .query(`SELECT COUNT(*) AS cnt FROM create_intents WHERE principal_id = ?`)
      .get(params.principalId) as { cnt: number } | null;
    if ((countRow?.cnt ?? 0) >= this.maxEntriesPerPrincipal) {
      this.compact(now);
      const afterCompact = this.db
        .query(`SELECT COUNT(*) AS cnt FROM create_intents WHERE principal_id = ?`)
        .get(params.principalId) as { cnt: number } | null;
      if ((afterCompact?.cnt ?? 0) >= this.maxEntriesPerPrincipal) {
        return { kind: "quota_exceeded" };
      }
    }

    this.db
      .query(
        `INSERT INTO create_intents (
          principal_id, credential_id, idempotency_key, body_hash, boot_id, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        params.principalId,
        params.credentialId,
        params.idempotencyKey,
        params.bodyHash,
        this.bootId,
        now,
        now,
      );
    tightenSqliteFileModes(this.dbPath);

    return {
      kind: "reserved",
      record: {
        principalId: params.principalId,
        credentialId: params.credentialId,
        idempotencyKey: params.idempotencyKey,
        bodyHash: params.bodyHash,
        bootId: this.bootId,
        status: "pending",
        createdAtMs: now,
        updatedAtMs: now,
      },
    };
  }

  releasePendingCreate(params: { principalId: string; credentialId: string; idempotencyKey: string }): void {
    this.db
      .query(
        `DELETE FROM create_intents
         WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ? AND status = 'pending'`,
      )
      .run(params.principalId, params.credentialId, params.idempotencyKey);
  }

  bindAccepted(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    acquired: PendingLease;
    nowMs?: number;
  }): void {
    const now = params.nowMs ?? Date.now();
    this.db
      .query(
        `UPDATE create_intents
         SET status = 'accepted', lease_id = ?, acquired_json = ?, updated_at_ms = ?
         WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
      )
      .run(
        params.acquired.leaseId,
        JSON.stringify(params.acquired),
        now,
        params.principalId,
        params.credentialId,
        params.idempotencyKey,
      );
    this.db
      .query(
        `INSERT OR REPLACE INTO lease_index (lease_id, principal_id, credential_id, boot_id, state, updated_at_ms, labels_json)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(
        params.acquired.leaseId,
        params.principalId,
        params.credentialId,
        this.bootId,
        now,
        JSON.stringify(admissionLabels.getStore() ?? {}),
      );
  }

  bindRefused(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    refusalCode: string;
    refusalReason: string;
    retryAfterMs?: number;
    nowMs?: number;
  }): void {
    const now = params.nowMs ?? Date.now();
    this.db
      .query(
        `UPDATE create_intents
         SET status = 'refused', refusal_code = ?, refusal_reason = ?, retry_after_ms = ?, updated_at_ms = ?
         WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
      )
      .run(
        params.refusalCode,
        params.refusalReason,
        params.retryAfterMs ?? null,
        now,
        params.principalId,
        params.credentialId,
        params.idempotencyKey,
      );
  }

  bindUncertain(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    failureCode?: string;
    nowMs?: number;
  }): void {
    if (this.closed) return;
    const now = params.nowMs ?? Date.now();
    this.db
      .query(
        `UPDATE create_intents
         SET status = 'uncertain', failure_code = ?, updated_at_ms = ?
         WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
      )
      .run(
        params.failureCode ?? "acquire_uncertain",
        now,
        params.principalId,
        params.credentialId,
        params.idempotencyKey,
      );
  }

  recordFailureCode(leaseId: string, failureCode: string, nowMs = Date.now()): void {
    this.db
      .query(`UPDATE create_intents SET failure_code = ?, updated_at_ms = ? WHERE lease_id = ?`)
      .run(failureCode, nowMs, leaseId);
  }

  markRetired(leaseId: string, receipt: RetirementReceipt, nowMs = Date.now()): void {
    const sanitized = sanitizeRetirementReceipt(receipt);
    const json = JSON.stringify(sanitized);
    this.db
      .query(
        `UPDATE lease_index SET state = 'retired', retirement_json = ?, updated_at_ms = ? WHERE lease_id = ?`,
      )
      .run(json, nowMs, leaseId);
    this.db
      .query(`UPDATE create_intents SET retirement_json = ?, updated_at_ms = ? WHERE lease_id = ?`)
      .run(json, nowMs, leaseId);
  }

  getLeaseRecord(leaseId: string): JournalLeaseRecord | null {
    const row = this.db.query(`SELECT * FROM lease_index WHERE lease_id = ?`).get(leaseId) as Record<
      string,
      unknown
    > | null;
    if (!row) return null;
    return {
      leaseId: String(row.lease_id),
      labels: JSON.parse(String(row.labels_json)),
      principalId: String(row.principal_id),
      credentialId: String(row.credential_id),
      bootId: String(row.boot_id),
      state: String(row.state) as "active" | "retired" | "lost",
      ...(typeof row.retirement_json === "string"
        ? { retirement: JSON.parse(row.retirement_json) as RetirementReceipt }
        : {}),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  compact(nowMs = Date.now()): number {
    const cutoff = nowMs - this.dedupHorizonMs;
    // A session can last as long as the horizon: until it has ended, its create key must keep naming it.
    const res1 = this.db
      .query(
        `DELETE FROM create_intents WHERE created_at_ms < ? AND NOT EXISTS (
           SELECT 1 FROM lease_index l WHERE l.lease_id = create_intents.lease_id AND l.state = 'active')`,
      )
      .run(cutoff);
    const res2 = this.db
      .query(`DELETE FROM lease_index WHERE state != 'active' AND updated_at_ms < ?`)
      .run(cutoff);
    return Number(res1.changes ?? 0) + Number(res2.changes ?? 0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
