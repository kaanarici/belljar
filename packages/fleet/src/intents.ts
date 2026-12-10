// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  type AcceptedIntentMeta,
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

export class SqliteSingleWriterLockError extends Error {
  readonly code = "SQLITE_SINGLE_WRITER_LOCKED";
  readonly lockPath: string;
  readonly ownerPid?: number;

  constructor(message: string, details: { lockPath: string; ownerPid?: number }) {
    super(message);
    this.name = "SqliteSingleWriterLockError";
    this.lockPath = details.lockPath;
    if (details.ownerPid !== undefined) {
      this.ownerPid = details.ownerPid;
    }
  }
}

export const DEFAULT_INTENTS_DB_FILENAME = "intents-v2.sqlite";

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

function preparePrivateSqlitePath(dbPath: string): void {
  if (!isFileBackedPath(dbPath)) return;
  const dir = dirname(dbPath);
  if (!existsSync(dir)) {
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
  if (!isFileBackedPath(dbPath)) return;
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

export class SqliteCreateIntentStore implements CreateIntentStore {
  private readonly db: Database;
  private readonly dbPath: string;
  private readonly limits: IntentStoreLimits;
  private closed = false;

  constructor(dbPath: string, options: CreateIntentStoreOptions = {}) {
    if (!dbPath || dbPath.trim().length === 0) {
      throw new Error("SqliteCreateIntentStore requires a non-empty dbPath");
    }
    this.dbPath = dbPath;
    this.limits = normalizeIntentStoreOptions(options);

    const fileBacked = isFileBackedPath(dbPath);
    const resolvedDbPath = fileBacked ? resolve(dbPath) : dbPath;
    if (fileBacked) {
      preparePrivateSqlitePath(resolvedDbPath);
    }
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
          incarnation_id TEXT NOT NULL DEFAULT '',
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
      const ensureColumns = () => {
        const cols = this.db.query("PRAGMA table_info(fleet_create_intents)").all() as Array<{
          name?: string;
        }>;
        const names = new Set(cols.map((c) => String(c.name ?? "")));
        if (!names.has("incarnation_id")) {
          this.db.exec(
            "ALTER TABLE fleet_create_intents ADD COLUMN incarnation_id TEXT NOT NULL DEFAULT '';",
          );
        }
        if (!names.has("claim_owner")) {
          this.db.exec("ALTER TABLE fleet_create_intents ADD COLUMN claim_owner TEXT;");
        }
        if (!names.has("claim_token")) {
          this.db.exec("ALTER TABLE fleet_create_intents ADD COLUMN claim_token TEXT;");
        }
        if (!names.has("claim_generation")) {
          this.db.exec(
            "ALTER TABLE fleet_create_intents ADD COLUMN claim_generation INTEGER NOT NULL DEFAULT 0;",
          );
        }
        if (!names.has("claim_expires_at")) {
          this.db.exec("ALTER TABLE fleet_create_intents ADD COLUMN claim_expires_at INTEGER;");
        }
        const legacyRows = this.db
          .query(
            "SELECT principal_id, credential_id, idempotency_key FROM fleet_create_intents WHERE incarnation_id = ''",
          )
          .all() as Array<{ principal_id: string; credential_id: string; idempotency_key: string }>;
        if (legacyRows.length > 0) {
          const stmt = this.db.query(
            "UPDATE fleet_create_intents SET incarnation_id = ? WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?",
          );
          for (const r of legacyRows) {
            stmt.run(randomUUID(), r.principal_id, r.credential_id, r.idempotency_key);
          }
        }
      };
      if (fileBacked) {
        this.db.exec("BEGIN EXCLUSIVE;");
        try {
          this.db.exec(schemaSql);
          ensureColumns();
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
        ensureColumns();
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
    const row = this.db.query("SELECT COUNT(*) AS cnt FROM fleet_create_intents").get() as {
      cnt: number;
    } | null;
    return Number(row?.cnt ?? 0);
  }

  async compact(nowMs = Date.now()): Promise<number> {
    const res = this.db
      .query("DELETE FROM fleet_create_intents WHERE retain_until_ms > 0 AND retain_until_ms <= ?")
      .run(nowMs);
    return Number(res.changes ?? 0);
  }

  private buildClaimFence(
    incarnationId: string,
    expectedClaim?: ClaimFence,
  ): { ok: true; setClause: string; whereClause: string; params: Array<string | number> } | { ok: false } {
    const trimmedInc = incarnationId.trim();
    if (trimmedInc.length === 0) return { ok: false };
    if (!expectedClaim) {
      return {
        ok: true,
        setClause: "",
        whereClause: " AND incarnation_id = ? AND claim_owner IS NULL AND claim_token IS NULL",
        params: [trimmedInc],
      };
    }
    const owner = expectedClaim.claimOwner.trim();
    const token = expectedClaim.claimToken.trim();
    const claimInc = expectedClaim.incarnationId.trim();
    if (owner.length === 0 || token.length === 0 || claimInc !== trimmedInc) {
      return { ok: false };
    }
    const params: Array<string | number> = [trimmedInc, owner, token];
    let whereClause = " AND incarnation_id = ? AND claim_owner = ? AND claim_token = ?";
    if (expectedClaim.claimGeneration !== undefined) {
      whereClause += " AND claim_generation = ?";
      params.push(expectedClaim.claimGeneration);
    }
    return {
      ok: true,
      setClause: ", claim_owner = NULL, claim_token = NULL, claim_expires_at = NULL",
      whereClause,
      params,
    };
  }

  private mapRow(row: Record<string, unknown>): CreateIntentRecord {
    return intentRecordFromRow(row, row.principal_id, row.credential_id);
  }

  async reserveOrGet(params: {
    principalId: string;
    credentialId: string;
    idempotencyKey: string;
    bodyHash: string;
    nowMs?: number;
  }): Promise<ReserveIntentResult> {
    const now = params.nowMs ?? Date.now();
    const tx = this.db.transaction((): ReserveIntentResult => {
      const existing = this.db
        .query(
          `SELECT * FROM fleet_create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
        )
        .get(params.principalId, params.credentialId, params.idempotencyKey) as Record<
        string,
        unknown
      > | null;
      if (existing) {
        const mapped = this.mapRow(existing);
        if (effectiveRetainUntilMs(mapped, this.limits) <= now) {
          this.db
            .query(
              `DELETE FROM fleet_create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
            )
            .run(params.principalId, params.credentialId, params.idempotencyKey);
        } else {
          if (mapped.bodyHash !== params.bodyHash) {
            return { kind: "conflict" };
          }
          return { kind: "existing", record: mapped };
        }
      }

      const checkOverQuota = (): boolean => {
        if (this.limits.maxEntries > 0) {
          const totalRow = this.db.query(`SELECT COUNT(*) AS cnt FROM fleet_create_intents`).get() as {
            cnt: number;
          } | null;
          if (Number(totalRow?.cnt ?? 0) >= this.limits.maxEntries) return true;
        }
        if (this.limits.maxEntriesPerTenant > 0) {
          const tenantRow = this.db
            .query(`SELECT COUNT(*) AS cnt FROM fleet_create_intents WHERE principal_id = ?`)
            .get(params.principalId) as { cnt: number } | null;
          if (Number(tenantRow?.cnt ?? 0) >= this.limits.maxEntriesPerTenant) return true;
        }
        return false;
      };

      if (checkOverQuota()) {
        this.db
          .query(`DELETE FROM fleet_create_intents WHERE retain_until_ms > 0 AND retain_until_ms <= ?`)
          .run(now);
        if (checkOverQuota()) {
          return { kind: "quota_exceeded" };
        }
      }

      const incarnationId = randomUUID();
      const retainUntilMs = retainUntilFor(this.limits, "pending", now, now);
      this.db
        .query(
          `INSERT INTO fleet_create_intents (
            principal_id, credential_id, idempotency_key, incarnation_id, body_hash, state, attempt_seq, tried_nodes_json, created_at_ms, updated_at_ms, retain_until_ms
          ) VALUES (?, ?, ?, ?, ?, 'pending', 0, '[]', ?, ?, ?)`,
        )
        .run(
          params.principalId,
          params.credentialId,
          params.idempotencyKey,
          incarnationId,
          params.bodyHash,
          now,
          now,
          retainUntilMs,
        );
      return {
        kind: "reserved",
        record: {
          principalId: params.principalId,
          credentialId: params.credentialId,
          idempotencyKey: params.idempotencyKey,
          incarnationId,
          bodyHash: params.bodyHash,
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
    const fence = this.buildClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence.ok) return null;
    const now = params.nowMs ?? Date.now();
    const tx = this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT * FROM fleet_create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
        )
        .get(params.principalId, params.credentialId, params.idempotencyKey) as Record<
        string,
        unknown
      > | null;
      if (!row) return null;
      const rec = this.mapRow(row);
      if (
        rec.state !== "pending" ||
        rec.attempt !== undefined ||
        rec.attemptSeq !== params.expectedAttemptSeq ||
        rec.incarnationId !== params.incarnationId
      ) {
        return null;
      }
      const tried = rec.triedNodes.includes(params.attempt.nodeId)
        ? rec.triedNodes
        : [...rec.triedNodes, params.attempt.nodeId];
      const nextSeq = rec.attemptSeq + 1;
      const retainUntilMs = retainUntilFor(this.limits, "pending", rec.createdAtMs, now);
      const res = this.db
        .query(
          `UPDATE fleet_create_intents
           SET attempt_seq = ?, attempt_node_id = ?, attempt_boot_id = ?, attempt_id = ?, tried_nodes_json = ?, updated_at_ms = ?, retain_until_ms = ?${fence.setClause}
           WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?
             AND state = 'pending' AND attempt_id IS NULL AND attempt_seq = ?${fence.whereClause}`,
        )
        .run(
          nextSeq,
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
          ...fence.params,
        );
      if (Number(res.changes ?? 0) !== 1) return null;
      const { claimOwner: _cleared, ...withoutClaim } = rec;
      return {
        ...withoutClaim,
        attemptSeq: nextSeq,
        attempt: { ...params.attempt },
        triedNodes: tried,
        updatedAtMs: now,
        retainUntilMs,
      };
    });
    return tx.immediate();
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
    const fence = this.buildClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence.ok) return null;
    const now = params.nowMs ?? Date.now();
    const tx = this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT * FROM fleet_create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
        )
        .get(params.principalId, params.credentialId, params.idempotencyKey) as Record<
        string,
        unknown
      > | null;
      if (!row) return null;
      const rec = this.mapRow(row);
      if (
        rec.state !== "pending" ||
        rec.attempt?.attemptId !== params.refusedAttemptId ||
        rec.incarnationId !== params.incarnationId
      ) {
        return null;
      }
      const triedSet = new Set(rec.triedNodes);
      triedSet.add(params.refusedNodeId);
      triedSet.add(params.nextAttempt.nodeId);
      const tried = [...triedSet];
      const nextSeq = rec.attemptSeq + 1;
      const retainUntilMs = retainUntilFor(this.limits, "pending", rec.createdAtMs, now);
      const res = this.db
        .query(
          `UPDATE fleet_create_intents
           SET attempt_seq = ?, attempt_node_id = ?, attempt_boot_id = ?, attempt_id = ?, tried_nodes_json = ?, updated_at_ms = ?, retain_until_ms = ?${fence.setClause}
           WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?
             AND state = 'pending' AND attempt_id = ?${fence.whereClause}`,
        )
        .run(
          nextSeq,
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
          ...fence.params,
        );
      if (Number(res.changes ?? 0) !== 1) return null;
      const { claimOwner: _cleared, ...withoutClaim } = rec;
      return {
        ...withoutClaim,
        attemptSeq: nextSeq,
        attempt: { ...params.nextAttempt },
        triedNodes: tried,
        updatedAtMs: now,
        retainUntilMs,
      };
    });
    return tx.immediate();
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
    const fence = this.buildClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence.ok) return false;
    const now = params.nowMs ?? Date.now();
    const sanitized = sanitizeAcceptedMeta(params.meta);
    const tx = this.db.transaction(() => {
      const existing = this.db
        .query(
          `SELECT created_at_ms FROM fleet_create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
        )
        .get(params.principalId, params.credentialId, params.idempotencyKey) as {
        created_at_ms?: number;
      } | null;
      const createdAtMs = Number(existing?.created_at_ms ?? now);
      const retainUntilMs = retainUntilFor(this.limits, "accepted", createdAtMs, now, sanitized);
      const res = this.db
        .query(
          `UPDATE fleet_create_intents
           SET state = 'accepted', accepted_status = ?, accepted_meta_json = ?, updated_at_ms = ?, retain_until_ms = ?${fence.setClause}
           WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?
             AND state = 'pending' AND attempt_id = ?${fence.whereClause}`,
        )
        .run(
          params.status,
          JSON.stringify(sanitized),
          now,
          retainUntilMs,
          params.principalId,
          params.credentialId,
          params.idempotencyKey,
          params.attemptId,
          ...fence.params,
        );
      return Number(res.changes ?? 0) === 1;
    });
    const updated = tx.immediate();
    tightenSqliteFileModes(this.dbPath);
    return updated;
  }

  async markTerminalRefusal(params: MarkTerminalRefusalParams): Promise<boolean> {
    const fence = this.buildClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence.ok) return false;
    const now = params.nowMs ?? Date.now();
    const retainUntilMs = retainUntilFor(this.limits, "refused", now, now);
    const tx = this.db.transaction(() => {
      if (params.attemptId !== undefined) {
        const res =
          params.expectedAttemptSeq !== undefined
            ? this.db
                .query(
                  `UPDATE fleet_create_intents
                   SET state = 'refused', refusal_reason = ?, retry_after_ms = ?, updated_at_ms = ?, retain_until_ms = ?${fence.setClause}
                   WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?
                     AND state = 'pending' AND attempt_id = ? AND attempt_seq = ?${fence.whereClause}`,
                )
                .run(
                  params.reason,
                  params.retryAfterMs ?? null,
                  now,
                  retainUntilMs,
                  params.principalId,
                  params.credentialId,
                  params.idempotencyKey,
                  params.attemptId,
                  params.expectedAttemptSeq,
                  ...fence.params,
                )
            : this.db
                .query(
                  `UPDATE fleet_create_intents
                   SET state = 'refused', refusal_reason = ?, retry_after_ms = ?, updated_at_ms = ?, retain_until_ms = ?${fence.setClause}
                   WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?
                     AND state = 'pending' AND attempt_id = ?${fence.whereClause}`,
                )
                .run(
                  params.reason,
                  params.retryAfterMs ?? null,
                  now,
                  retainUntilMs,
                  params.principalId,
                  params.credentialId,
                  params.idempotencyKey,
                  params.attemptId,
                  ...fence.params,
                );
        return Number(res.changes ?? 0) === 1;
      }

      if (params.expectedAttemptSeq === undefined) {
        return false;
      }
      const res = this.db
        .query(
          `UPDATE fleet_create_intents
           SET state = 'refused', refusal_reason = ?, retry_after_ms = ?, updated_at_ms = ?, retain_until_ms = ?${fence.setClause}
           WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?
             AND state = 'pending' AND attempt_id IS NULL AND attempt_seq = ?${fence.whereClause}`,
        )
        .run(
          params.reason,
          params.retryAfterMs ?? null,
          now,
          retainUntilMs,
          params.principalId,
          params.credentialId,
          params.idempotencyKey,
          params.expectedAttemptSeq,
          ...fence.params,
        );
      return Number(res.changes ?? 0) === 1;
    });
    return tx.immediate();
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
    const fence = this.buildClaimFence(params.incarnationId, params.expectedClaim);
    if (!fence.ok) return false;
    const now = params.nowMs ?? Date.now();
    const tx = this.db.transaction(() => {
      const existing = this.db
        .query(
          `SELECT created_at_ms FROM fleet_create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
        )
        .get(params.principalId, params.credentialId, params.idempotencyKey) as {
        created_at_ms?: number;
      } | null;
      const createdAtMs = Number(existing?.created_at_ms ?? now);
      const retainUntilMs = retainUntilFor(this.limits, "lost", createdAtMs, now);
      const res = this.db
        .query(
          `UPDATE fleet_create_intents
           SET state = 'lost', updated_at_ms = ?, retain_until_ms = ?${fence.setClause}
           WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?
             AND state = 'pending' AND attempt_id = ?${fence.whereClause}`,
        )
        .run(
          now,
          retainUntilMs,
          params.principalId,
          params.credentialId,
          params.idempotencyKey,
          params.attemptId,
          ...fence.params,
        );
      return Number(res.changes ?? 0) === 1;
    });
    return tx.immediate();
  }

  async get(
    principalId: string,
    credentialId: string,
    idempotencyKey: string,
  ): Promise<CreateIntentRecord | null> {
    const row = this.db
      .query(
        `SELECT * FROM fleet_create_intents WHERE principal_id = ? AND credential_id = ? AND idempotency_key = ?`,
      )
      .get(principalId, credentialId, idempotencyKey) as Record<string, unknown> | null;
    return row ? this.mapRow(row) : null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
