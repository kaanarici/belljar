// SPDX-License-Identifier: Apache-2.0
// One row per create request, so a retry gets the same session, and a session's end can still be read after
// it is gone. A row from an earlier boot without an end belongs to a session that was lost with it.
import { type Db, type PendingLease, type RetirementReceipt, WIRE_LIMITS } from "@belljar/contracts";

export const JOURNAL_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_creates (principal_id TEXT NOT NULL, key_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, body_hash TEXT NOT NULL, boot_id TEXT NOT NULL, lease_id TEXT,
    entry TEXT NOT NULL, created_at_ms DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (principal_id, key_id, idempotency_key))`,
  "CREATE INDEX IF NOT EXISTS belljar_creates_lease ON belljar_creates (lease_id)",
  // Apart from the creates: "no room" is said far more often than a session starts, and is soon out of date.
  `CREATE TABLE IF NOT EXISTS belljar_refusals (principal_id TEXT NOT NULL, key_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, body_hash TEXT NOT NULL, boot_id TEXT NOT NULL, entry TEXT NOT NULL,
    created_at_ms DOUBLE PRECISION NOT NULL, PRIMARY KEY (principal_id, key_id, idempotency_key))`,
  "CREATE INDEX IF NOT EXISTS belljar_refusals_age ON belljar_refusals (created_at_ms)",
];
const MAX_CREATES_PER_TENANT = 4_096;
/** How many ended sessions are forgotten at once when a tenant has reached the limit. */
const MAKE_ROOM_FOR = 256;
/** A refused key stays refused for as long as a retry of the same request may still be under way. */
const KEEP_REFUSED_MS = 60_000;

export interface CreateKey {
  readonly principalId: string;
  readonly keyId: string;
  readonly idempotencyKey: string;
}
/** How a create went. None of these means its outcome is not known. */
export interface JournalEntry {
  readonly acquired?: PendingLease;
  readonly refused?: { readonly reason: string; readonly retryAfterMs: number };
  readonly failureCode?: string;
  readonly retirement?: RetirementReceipt;
}
export interface JournalRecord extends JournalEntry {
  readonly principalId: string;
  readonly bodyHash: string;
  /** Accepted by an earlier boot that never saw it end. */
  readonly isLost: boolean;
}
interface Row {
  principal_id: string;
  body_hash: string;
  boot_id: string;
  entry: string;
}

export class Journal {
  constructor(
    private readonly db: Promise<Db>,
    private readonly bootId: string,
  ) {}

  #record(row: Row | undefined): JournalRecord | undefined {
    if (!row) return undefined;
    const entry: JournalEntry = JSON.parse(row.entry);
    const isLost = row.boot_id !== this.bootId && !entry.refused && !entry.retirement;
    return { ...entry, principalId: row.principal_id, bodyHash: row.body_hash, isLost };
  }

  #row = ({ principalId, keyId, idempotencyKey }: CreateKey, bodyHash: string, entry: JournalEntry) => ({
    principal_id: principalId,
    key_id: keyId,
    idempotency_key: idempotencyKey,
    body_hash: bodyHash,
    boot_id: this.bootId,
    entry: JSON.stringify(entry),
    created_at_ms: Date.now(),
  });

  async find({ principalId, keyId, idempotencyKey }: CreateKey): Promise<JournalRecord | undefined> {
    const db = await this.db;
    const [row] = await db`SELECT * FROM belljar_creates WHERE principal_id = ${principalId}
      AND key_id = ${keyId} AND idempotency_key = ${idempotencyKey}`;
    if (row) return this.#record(row);
    const [refusal] = await db`SELECT * FROM belljar_refusals WHERE principal_id = ${principalId}
      AND key_id = ${keyId} AND idempotency_key = ${idempotencyKey}
      AND created_at_ms > ${Date.now() - KEEP_REFUSED_MS}`;
    return this.#record(refusal);
  }

  /** Sessions an earlier boot had and never saw end, until somebody was told. */
  async lost(): Promise<{ lease_id: string; principal_id: string }[]> {
    const db = await this.db;
    return db`SELECT lease_id, principal_id FROM belljar_creates WHERE boot_id <> ${this.bootId}
      AND lease_id IS NOT NULL AND json_extract(entry, '$.retirement') IS NULL
      AND json_extract(entry, '$.isLossTold') IS NULL`;
  }
  async lossTold(leaseId: string): Promise<void> {
    const db = await this.db;
    await db`UPDATE belljar_creates SET entry = json_set(entry, '$.isLossTold', 1) WHERE lease_id = ${leaseId}`;
  }

  /** Whoever's it is, without a `principalId`. */
  async byLease(leaseId: string, principalId?: string): Promise<JournalRecord | undefined> {
    const db = await this.db;
    const [row] = await db`SELECT * FROM belljar_creates WHERE lease_id = ${leaseId}
      ${principalId === undefined ? db`` : db`AND principal_id = ${principalId}`}`;
    return this.#record(row);
  }

  /**
   * Written before a browser is asked for, so a crash cannot make a retry start a second one. False when the
   * tenant has too many creates that are not over; those that are make room, oldest first.
   */
  async reserve(key: CreateKey, bodyHash: string): Promise<boolean> {
    const { principalId } = key;
    const db = await this.db;
    const count = async () => {
      const [row] = await db`SELECT COUNT(*) AS n FROM belljar_creates WHERE principal_id = ${principalId}`;
      return Number(row.n);
    };
    if ((await count()) >= MAX_CREATES_PER_TENANT) {
      await db`DELETE FROM belljar_creates WHERE rowid IN (SELECT rowid FROM belljar_creates
        WHERE principal_id = ${principalId} AND json_extract(entry, '$.retirement') IS NOT NULL
        ORDER BY created_at_ms LIMIT ${MAKE_ROOM_FOR})`;
      if ((await count()) >= MAX_CREATES_PER_TENANT) return false;
    }
    await db`INSERT INTO belljar_creates ${db(this.#row(key, bodyHash, {}))}`;
    return true;
  }

  /** No browser was to be had, and the same key gets the same answer for a while. */
  async refuse(key: CreateKey, bodyHash: string, refused: JournalEntry["refused"]): Promise<void> {
    const db = await this.db;
    await db`DELETE FROM belljar_refusals WHERE created_at_ms <= ${Date.now() - KEEP_REFUSED_MS}`;
    await db`INSERT INTO belljar_refusals ${db(this.#row(key, bodyHash, { refused }))}`;
    await this.release(key);
  }

  async settle({ principalId, keyId, idempotencyKey }: CreateKey, entry: JournalEntry): Promise<void> {
    const db = await this.db;
    await db`UPDATE belljar_creates SET entry = ${JSON.stringify(entry)}, lease_id = ${entry.acquired?.leaseId ?? null}
      WHERE principal_id = ${principalId} AND key_id = ${keyId} AND idempotency_key = ${idempotencyKey}`;
  }

  /** Nothing was started: the same key may be used again. */
  async release({ principalId, keyId, idempotencyKey }: CreateKey): Promise<void> {
    const db = await this.db;
    await db`DELETE FROM belljar_creates WHERE principal_id = ${principalId}
      AND key_id = ${keyId} AND idempotency_key = ${idempotencyKey}`;
  }

  async sweep(now = Date.now()): Promise<void> {
    const db = await this.db;
    // From its end, as a session can last as long as this. One that runs has none, and its boot is ours.
    await db`DELETE FROM belljar_creates WHERE ${now - WIRE_LIMITS.DEFAULT_DEDUP_HORIZON_MS} > COALESCE(
      json_extract(entry, '$.retirement.reapedAtMs'),
      CASE WHEN boot_id = ${this.bootId} AND lease_id IS NOT NULL THEN ${now} END, created_at_ms)`;
  }
}
