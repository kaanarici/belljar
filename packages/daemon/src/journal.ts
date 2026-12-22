// SPDX-License-Identifier: Apache-2.0
// One row per create request, so a retry gets the same session, and a session's end can still be read after
// it is gone. A row from an earlier boot without an end belongs to a session that was lost with it.
import {
  type Db,
  HttpError,
  type PendingLease,
  type RetirementReceipt,
  WIRE_LIMITS,
} from "@belljar/contracts";

export const JOURNAL_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_creates (principal_id TEXT NOT NULL, key_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, body_hash TEXT NOT NULL, boot_id TEXT NOT NULL, lease_id TEXT,
    entry TEXT NOT NULL, created_at_ms DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (principal_id, key_id, idempotency_key))`,
  "CREATE INDEX IF NOT EXISTS belljar_creates_lease ON belljar_creates (lease_id)",
];
const MAX_CREATES_PER_TENANT = 4_096;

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

  async find({ principalId, keyId, idempotencyKey }: CreateKey): Promise<JournalRecord | undefined> {
    const db = await this.db;
    const [row] = await db`SELECT * FROM belljar_creates WHERE principal_id = ${principalId}
      AND key_id = ${keyId} AND idempotency_key = ${idempotencyKey}`;
    return this.#record(row);
  }

  async byLease(leaseId: string, principalId: string): Promise<JournalRecord | undefined> {
    const db = await this.db;
    const [row] =
      await db`SELECT * FROM belljar_creates WHERE lease_id = ${leaseId} AND principal_id = ${principalId}`;
    return this.#record(row);
  }

  /** Written before a browser is asked for, so a crash cannot make a retry start a second one. */
  async reserve({ principalId, keyId, idempotencyKey }: CreateKey, bodyHash: string): Promise<void> {
    const db = await this.db;
    const count = async () => {
      const [row] = await db`SELECT COUNT(*) AS n FROM belljar_creates WHERE principal_id = ${principalId}`;
      return Number(row.n);
    };
    if ((await count()) >= MAX_CREATES_PER_TENANT) {
      await this.sweep();
      if ((await count()) >= MAX_CREATES_PER_TENANT)
        throw new HttpError(429, "operation_busy", "idempotency_journal_quota_exceeded", 5_000);
    }
    const row = {
      principal_id: principalId,
      key_id: keyId,
      idempotency_key: idempotencyKey,
      body_hash: bodyHash,
      boot_id: this.bootId,
      entry: "{}",
      created_at_ms: Date.now(),
    };
    await db`INSERT INTO belljar_creates ${db(row)}`;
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
    await db`DELETE FROM belljar_creates WHERE created_at_ms < ${now - WIRE_LIMITS.DEFAULT_DEDUP_HORIZON_MS}`;
  }
}
