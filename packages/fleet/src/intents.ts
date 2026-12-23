// SPDX-License-Identifier: Apache-2.0
// One row per create request, so that a retry, at whichever router, finds the session instead of starting
// another. Every change names the version of the row it was decided on; of two that race, one finds the row
// changed and looks again. Owner tokens are never stored.
import { randomUUID } from "node:crypto";
import { type Db, exclusively, HttpError, type PendingLease, settlesWithin } from "@belljar/contracts";

const COLUMNS = [
  "tenant_id TEXT NOT NULL",
  "credential_id TEXT NOT NULL",
  "idempotency_key TEXT NOT NULL",
  "body_hash TEXT NOT NULL",
  "version TEXT NOT NULL",
  "state TEXT NOT NULL",
  "node_id TEXT",
  "boot_id TEXT",
  "attempt_id TEXT",
  "tried TEXT NOT NULL",
  "acquired TEXT",
  "reason TEXT",
  "retry_after_ms DOUBLE PRECISION",
  "updated_at_ms DOUBLE PRECISION NOT NULL",
  "keep_until_ms DOUBLE PRECISION NOT NULL",
];
export const INTENT_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_intents (${COLUMNS.join(", ")},
    PRIMARY KEY (tenant_id, credential_id, idempotency_key))`,
  "CREATE INDEX IF NOT EXISTS belljar_intents_keep ON belljar_intents (keep_until_ms)",
  "CREATE INDEX IF NOT EXISTS belljar_intents_state ON belljar_intents (state, updated_at_ms)",
  // Fails here, before a router listens, when a table of this name has another shape.
  `SELECT ${COLUMNS.map((column) => column.split(" ")[0]).join(", ")} FROM belljar_intents LIMIT 0`,
];

/** Postgres can stop answering without closing a connection, and nobody should wait for that. */
const ANSWER_MS = 3_000;
const KEEP_MS = 24 * 60 * 60_000;
/** A refused key stays refused for as long as a retry of the same request may still be under way. */
const KEEP_REFUSED_MS = 60_000;
/** A create nobody has worked on for this long was abandoned by its router. */
const ABANDONED_MS = 60_000;

export interface IntentKey {
  readonly tenantId: string;
  readonly credentialId: string;
  readonly idempotencyKey: string;
}
export interface Intent extends IntentKey {
  readonly bodyHash: string;
  readonly version: string;
  readonly state: "pending" | "accepted" | "refused" | "lost";
  /** The daemon asked last, and the key it was asked under: it may have started the session. */
  readonly nodeId?: string;
  readonly attemptId?: string;
  readonly bootId?: string;
  readonly tried: readonly string[];
  readonly acquired?: PendingLease;
  readonly reason?: string;
  readonly retryAfterMs?: number;
}
type Change = Partial<Omit<Intent, keyof IntentKey | "bodyHash" | "version">>;

interface IntentRow {
  tenant_id: string;
  credential_id: string;
  idempotency_key: string;
  body_hash: string;
  version: string;
  state: string;
  node_id?: string | null;
  attempt_id?: string | null;
  boot_id?: string | null;
  tried: string;
  acquired?: string | null;
  reason?: string | null;
  retry_after_ms?: number | null;
}
const toIntent = (row: IntentRow): Intent => ({
  tenantId: row.tenant_id,
  credentialId: row.credential_id,
  idempotencyKey: row.idempotency_key,
  bodyHash: row.body_hash,
  version: row.version,
  state: row.state as Intent["state"],
  nodeId: row.node_id ?? undefined,
  attemptId: row.attempt_id ?? undefined,
  bootId: row.boot_id ?? undefined,
  tried: JSON.parse(row.tried),
  acquired: row.acquired ? JSON.parse(row.acquired) : undefined,
  reason: row.reason ?? undefined,
  retryAfterMs: row.retry_after_ms ?? undefined,
});

async function find(
  db: Db,
  { tenantId, credentialId, idempotencyKey }: IntentKey,
): Promise<Intent | undefined> {
  const [row] = await db`SELECT * FROM belljar_intents WHERE tenant_id = ${tenantId}
    AND credential_id = ${credentialId} AND idempotency_key = ${idempotencyKey} AND keep_until_ms > ${Date.now()}`;
  return row && toIntent(row);
}
/** Those that count against the limits. A refusal started nothing. */
async function count(db: Db, tenantId?: string): Promise<number> {
  const [row] = await db`SELECT COUNT(*) AS n FROM belljar_intents WHERE state <> 'refused'
    ${tenantId === undefined ? db`` : db`AND tenant_id = ${tenantId}`}`;
  return Number(row.n);
}

/** Sessions that exist need no database: only creates and readiness suffer when it is down. */
export async function askStore<T>(opening: Promise<Db>, question: (db: Db) => Promise<T>): Promise<T> {
  const answer = opening.then(question);
  const isTimely = await settlesWithin(answer, ANSWER_MS);
  const down = new HttpError(503, "service_unavailable", "intent_store_unavailable", 1_000, {
    retryable: true,
  });
  if (!isTimely) throw down;
  return answer.catch((error: unknown) => {
    throw error instanceof HttpError ? error : down;
  });
}

export class Intents {
  constructor(
    private readonly db: Promise<Db>,
    /** 0 means no limit. */
    private readonly limits: { readonly total: number; readonly perTenant: number },
  ) {}

  #ask = <T>(question: (db: Db) => Promise<T>): Promise<T> => askStore(this.db, question);

  find = (key: IntentKey): Promise<Intent | undefined> => this.#ask((db) => find(db, key));
  count = (): Promise<number> => this.#ask((db) => count(db));

  /** The row for this key, new or not. */
  open(key: IntentKey, bodyHash: string): Promise<Intent> {
    const work = async (tx: Db) => {
      const known = await find(tx, key);
      if (known) return known;
      const now = Date.now();
      await tx`DELETE FROM belljar_intents WHERE keep_until_ms <= ${now}`;
      const { total, perTenant } = this.limits;
      const isFull = (limit: number, count: number) => limit > 0 && count >= limit;
      if (isFull(perTenant, await count(tx, key.tenantId)) || isFull(total, await count(tx)))
        throw new HttpError(429, "operation_busy", "intent_store_quota_exceeded", 60_000);
      const row = {
        tenant_id: key.tenantId,
        credential_id: key.credentialId,
        idempotency_key: key.idempotencyKey,
        body_hash: bodyHash,
        version: randomUUID(),
        state: "pending",
        tried: "[]",
        updated_at_ms: now,
        keep_until_ms: now + KEEP_MS,
      };
      await tx`INSERT INTO belljar_intents ${tx(row)}`;
      return toIntent(row);
    };
    return this.#ask((db) => exclusively(db, work));
  }

  /** The changed row, or undefined when it is no longer the version `intent` was read at. */
  change(intent: Intent, change: Change): Promise<Intent | undefined> {
    const next = { ...intent, ...change };
    const { state, nodeId, bootId, attemptId, tried, acquired, reason, retryAfterMs } = next;
    const now = Date.now();
    return this.#ask(async (db) => {
      const [row] = await db`UPDATE belljar_intents SET version = ${randomUUID()}, state = ${state},
        node_id = ${nodeId ?? null}, boot_id = ${bootId ?? null}, attempt_id = ${attemptId ?? null},
        tried = ${JSON.stringify(tried)}, acquired = ${acquired ? JSON.stringify(acquired) : null},
        reason = ${reason ?? null}, retry_after_ms = ${retryAfterMs ?? null}, updated_at_ms = ${now},
        keep_until_ms = ${now + (state === "refused" ? KEEP_REFUSED_MS : KEEP_MS)}
      WHERE tenant_id = ${intent.tenantId} AND credential_id = ${intent.credentialId}
        AND idempotency_key = ${intent.idempotencyKey} AND version = ${intent.version}
      RETURNING *`;
      return row && toIntent(row);
    });
  }

  /** Nothing was started and the request itself was refused: its key is free again. */
  async drop({ tenantId, credentialId, idempotencyKey, version }: Intent): Promise<void> {
    await this.#ask(
      (db) => db`DELETE FROM belljar_intents WHERE tenant_id = ${tenantId} AND credential_id = ${credentialId}
        AND idempotency_key = ${idempotencyKey} AND version = ${version}`,
    );
  }

  /**
   * Closes creates whose router went away. If a daemon had been asked, its session may be running, but nobody
   * was told of it; it ends when its time is up.
   */
  async reconcile(): Promise<void> {
    const db = await this.db;
    const now = Date.now();
    await db`UPDATE belljar_intents SET state = CASE WHEN node_id IS NULL THEN 'refused' ELSE 'lost' END,
        reason = 'router_abandoned', version = ${randomUUID()}, updated_at_ms = ${now},
        keep_until_ms = CASE WHEN node_id IS NULL THEN ${now + KEEP_REFUSED_MS} ELSE keep_until_ms END
      WHERE state = 'pending' AND updated_at_ms < ${now - ABANDONED_MS}`;
  }
}
