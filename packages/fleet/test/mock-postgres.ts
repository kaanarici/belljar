// SPDX-License-Identifier: Apache-2.0
import {
  type PostgresQueryClient,
  type PostgresQueryResult,
  REQUIRED_POSTGRES_INTENTS_V3_COLUMNS,
} from "../src/postgres-intents.ts";

interface PgIntentRow {
  tenant_id: string;
  credential_hash: string;
  idempotency_key: string;
  incarnation_id: string;
  body_hash: string;
  state: string;
  attempt_seq: number;
  attempt_node_id: string | null;
  attempt_boot_id: string | null;
  attempt_id: string | null;
  tried_nodes_json: unknown;
  accepted_status: number | null;
  accepted_meta_json: unknown;
  refusal_reason: string | null;
  retry_after_ms: number | null;
  created_at_ms: number;
  updated_at_ms: number;
  retain_until_ms: number;
  claim_owner: string | null;
  claim_token: string | null;
  claim_generation: number;
  claim_expires_at: number | null;
  schema_version: number;
  [key: string]: unknown;
}

interface LegacyTableState {
  columns: string[];
  rows: Array<Record<string, unknown>>;
}

export interface InMemoryPostgresClient extends PostgresQueryClient {
  readonly rows: Map<string, PgIntentRow>;
  readonly queries: string[];
  setHealthy(healthy: boolean): void;
  setQueryDelayMs(ms: number): void;
  seedLegacyTable(
    tableName: "fleet_create_intents" | "fleet_create_intents_v2",
    rows: Array<Record<string, unknown>>,
    columns?: string[],
  ): void;
  seedExistingV3Table(columns?: readonly string[]): void;
  isV3TableCreated(): boolean;
  isClosed(): boolean;
}

interface AdvisoryLockEntry {
  holder: number | null;
  waiters: Array<() => void>;
}

/**
 * Verifies the SQL emitted by `PostgresCreateIntentStore` enforces both row incarnation
 * and ownership/claim fencing with exact `$N` parameter positions.
 * Returns `{ matched: true, clearsClaim }` if the row satisfies the WHERE fence, else `{ matched: false }`.
 */
function checkIncarnationAndClaimPredicate(
  normalizedSql: string,
  params: readonly unknown[],
  row: PgIntentRow,
): { matched: boolean; clearsClaim: boolean } {
  const incMatch = normalizedSql.match(/AND incarnation_id = \$(\d+)/);
  if (!incMatch) {
    throw new Error(`Missing mandatory incarnation_id predicate in SQL: ${normalizedSql}`);
  }
  const incParamIdx = Number(incMatch[1]) - 1;
  if (row.incarnation_id !== String(params[incParamIdx])) {
    return { matched: false, clearsClaim: false };
  }

  const unclaimedMatch = normalizedSql.includes("AND claim_owner IS NULL AND claim_token IS NULL");
  const claimedMatch = normalizedSql.match(
    /AND claim_owner = \$(\d+) AND claim_token = \$(\d+)(?: AND claim_generation = \$(\d+))?/,
  );

  if (unclaimedMatch) {
    if (row.claim_owner !== null || row.claim_token !== null) {
      return { matched: false, clearsClaim: false };
    }
    return { matched: true, clearsClaim: false };
  }

  if (claimedMatch) {
    const ownerIdx = Number(claimedMatch[1]) - 1;
    const tokenIdx = Number(claimedMatch[2]) - 1;
    if (row.claim_owner !== String(params[ownerIdx]) || row.claim_token !== String(params[tokenIdx])) {
      return { matched: false, clearsClaim: false };
    }
    if (claimedMatch[3] !== undefined) {
      const genIdx = Number(claimedMatch[3]) - 1;
      if (row.claim_generation !== Number(params[genIdx])) {
        return { matched: false, clearsClaim: false };
      }
    }
    return { matched: true, clearsClaim: true };
  }

  throw new Error(`Missing mandatory claim ownership predicate in SQL: ${normalizedSql}`);
}

/**
 * Deterministic in-memory PostgreSQL query client for `PostgresCreateIntentStore` tests.
 * Enforces exact PK `(tenant_id, credential_hash, idempotency_key)` uniqueness,
 * dedicated-connection transactions (`BEGIN` / `pg_advisory_xact_lock` / `COMMIT` / `ROLLBACK`),
 * mandatory `incarnation_id` + `claim_owner`/`claim_token` fencing, legacy table inspection,
 * and durable fenced stale-intent claims.
 */
export function createInMemoryPostgresClient(): InMemoryPostgresClient {
  const rows = new Map<string, PgIntentRow>();
  const legacyTables = new Map<string, LegacyTableState>();
  const queries: string[] = [];
  const advisoryLocks = new Map<string, AdvisoryLockEntry>();
  let v3TableCreated = false;
  let v3Columns: string[] = [];
  let healthy = true;
  let closed = false;
  let queryDelayMs = 0;
  let nextConnId = 1;

  const pk = (tenantId: string, credentialHash: string, idempotencyKey: string): string =>
    `${tenantId}\0${credentialHash}\0${idempotencyKey}`;
  const clone = (row: PgIntentRow): PgIntentRow => JSON.parse(JSON.stringify(row)) as PgIntentRow;

  const acquireAdvisoryLock = async (lockKey: string, connId: number): Promise<void> => {
    let entry = advisoryLocks.get(lockKey);
    if (!entry) {
      entry = { holder: null, waiters: [] };
      advisoryLocks.set(lockKey, entry);
    }
    if (entry.holder === connId) return;
    while (entry.holder !== null && entry.holder !== connId) {
      await new Promise<void>((resolve) => {
        entry!.waiters.push(resolve);
      });
    }
    entry.holder = connId;
  };

  const releaseAdvisoryLocksFor = (connId: number): void => {
    for (const entry of advisoryLocks.values()) {
      if (entry.holder === connId) {
        entry.holder = null;
        const next = entry.waiters.shift();
        if (next) next();
      }
    }
  };

  const executeQuery = async <Row extends Record<string, unknown> = Record<string, unknown>>(
    connId: number,
    txState: {
      active: boolean;
      snapshot: Map<string, PgIntentRow> | null;
      v3CreatedSnapshot: boolean;
      v3ColumnsSnapshot: string[];
    },
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PostgresQueryResult<Row>> => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    queries.push(normalized);
    if (closed) {
      throw new Error("simulated_postgres_closed");
    }
    if (!healthy) {
      throw new Error("simulated_postgres_unavailable");
    }

    if (queryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, queryDelayMs));
    }

    if (normalized === "BEGIN") {
      txState.active = true;
      txState.snapshot = new Map([...rows.entries()].map(([k, v]) => [k, clone(v)]));
      txState.v3CreatedSnapshot = v3TableCreated;
      txState.v3ColumnsSnapshot = [...v3Columns];
      return { rows: [], rowCount: 0 };
    }

    if (normalized === "COMMIT") {
      txState.active = false;
      txState.snapshot = null;
      releaseAdvisoryLocksFor(connId);
      return { rows: [], rowCount: 0 };
    }

    if (normalized === "ROLLBACK") {
      if (txState.snapshot) {
        rows.clear();
        for (const [k, v] of txState.snapshot.entries()) {
          rows.set(k, v);
        }
        v3TableCreated = txState.v3CreatedSnapshot;
        v3Columns = [...txState.v3ColumnsSnapshot];
      }
      txState.active = false;
      txState.snapshot = null;
      releaseAdvisoryLocksFor(connId);
      return { rows: [], rowCount: 0 };
    }

    if (normalized === "SELECT pg_advisory_xact_lock($1)") {
      const lockKey = String(params[0]);
      await acquireAdvisoryLock(lockKey, connId);
      if (txState.active) {
        txState.snapshot = new Map([...rows.entries()].map(([k, v]) => [k, clone(v)]));
        txState.v3CreatedSnapshot = v3TableCreated;
        txState.v3ColumnsSnapshot = [...v3Columns];
      }
      return { rows: [{ pg_advisory_xact_lock: "" } as unknown as Row], rowCount: 1 };
    }

    if (normalized === "SELECT to_regclass($1) AS table_name") {
      const tableName = String(params[0]);
      const exists = tableName === "fleet_create_intents_v3" ? v3TableCreated : legacyTables.has(tableName);
      return { rows: [{ table_name: exists ? tableName : null } as unknown as Row], rowCount: 1 };
    }

    if (
      normalized ===
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1"
    ) {
      const tableName = String(params[0]);
      const cols =
        tableName === "fleet_create_intents_v3"
          ? v3TableCreated
            ? v3Columns
            : []
          : (legacyTables.get(tableName)?.columns ?? []);
      return {
        rows: cols.map((c) => ({ column_name: c }) as unknown as Row),
        rowCount: cols.length,
      };
    }

    if (
      normalized ===
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name IN ('retain_until_ms', 'expires_at_ms')"
    ) {
      const tableName = String(params[0]);
      const legacy = legacyTables.get(tableName);
      const matchedCols = (legacy?.columns ?? []).filter(
        (c) => c === "retain_until_ms" || c === "expires_at_ms",
      );
      return {
        rows: matchedCols.map((c) => ({ column_name: c }) as unknown as Row),
        rowCount: matchedCols.length,
      };
    }

    const legacyCountMatch = normalized.match(
      /^SELECT COUNT\(\*\)::bigint AS cnt FROM (fleet_create_intents|fleet_create_intents_v2)(?: WHERE (.*))?$/,
    );
    if (legacyCountMatch) {
      const legacyTable = legacyCountMatch[1]!;
      const whereClause = legacyCountMatch[2] ?? "";
      const legacy = legacyTables.get(legacyTable);
      if (!legacy) {
        return { rows: [{ cnt: 0 } as unknown as Row], rowCount: 1 };
      }
      let cnt = 0;
      const nowMs = Number(params[0] ?? 0);
      for (const r of legacy.rows) {
        if (whereClause === "retain_until_ms = 0 OR retain_until_ms > $1") {
          const val = Number(r.retain_until_ms ?? 0);
          if (val === 0 || val > nowMs) cnt += 1;
        } else if (whereClause === "expires_at_ms IS NULL OR expires_at_ms > $1") {
          const val = r.expires_at_ms;
          if (val === null || val === undefined || Number(val) > nowMs) cnt += 1;
        } else {
          cnt += 1;
        }
      }
      return { rows: [{ cnt } as unknown as Row], rowCount: 1 };
    }

    if (normalized.startsWith("CREATE TABLE IF NOT EXISTS fleet_create_intents_v3")) {
      if (!v3TableCreated) {
        v3TableCreated = true;
        v3Columns = [...REQUIRED_POSTGRES_INTENTS_V3_COLUMNS];
      }
      return { rows: [], rowCount: 0 };
    }

    if (normalized.startsWith("CREATE INDEX IF NOT EXISTS ")) {
      return { rows: [], rowCount: 0 };
    }

    if (normalized === "SELECT 1 AS ok") {
      return { rows: [{ ok: 1 } as unknown as Row], rowCount: 1 };
    }

    if (normalized === "SELECT COUNT(*)::bigint AS cnt FROM fleet_create_intents_v3") {
      return { rows: [{ cnt: rows.size } as unknown as Row], rowCount: 1 };
    }

    if (normalized === "SELECT COUNT(*)::bigint AS cnt FROM fleet_create_intents_v3 WHERE tenant_id = $1") {
      const tenantId = String(params[0]);
      let cnt = 0;
      for (const row of rows.values()) {
        if (row.tenant_id === tenantId) cnt += 1;
      }
      return { rows: [{ cnt } as unknown as Row], rowCount: 1 };
    }

    if (
      normalized ===
      "SELECT * FROM fleet_create_intents_v3 WHERE tenant_id = $1 AND credential_hash = $2 AND idempotency_key = $3"
    ) {
      const found = rows.get(pk(String(params[0]), String(params[1]), String(params[2])));
      return { rows: found ? [clone(found) as unknown as Row] : [], rowCount: found ? 1 : 0 };
    }

    // Durable fenced stale-intent claim with non-repeating claim_token and monotonic claim_generation
    if (
      normalized.startsWith(
        "UPDATE fleet_create_intents_v3 SET claim_owner = $1, claim_token = $2, claim_generation = claim_generation + 1, claim_expires_at = $3 WHERE (tenant_id, credential_hash, idempotency_key) IN (",
      ) &&
      normalized.includes("FOR UPDATE SKIP LOCKED") &&
      normalized.endsWith("RETURNING *")
    ) {
      const claimOwner = String(params[0]);
      const claimToken = String(params[1]);
      const claimExpiresAt = Number(params[2]);
      const staleBeforeMs = Number(params[3]);
      const nowMs = Number(params[4]);
      const limit = Number(params[5]);
      const candidates: PgIntentRow[] = [];
      for (const row of rows.values()) {
        if (
          row.state === "pending" &&
          row.updated_at_ms <= staleBeforeMs &&
          (row.claim_expires_at === null || row.claim_expires_at <= nowMs)
        ) {
          candidates.push(row);
        }
      }
      candidates.sort((a, b) => a.updated_at_ms - b.updated_at_ms);
      const claimed = candidates.slice(0, limit);
      for (const row of claimed) {
        row.claim_owner = claimOwner;
        row.claim_token = claimToken;
        row.claim_generation += 1;
        row.claim_expires_at = claimExpiresAt;
      }
      return {
        rows: claimed.map((row) => clone(row) as unknown as Row),
        rowCount: claimed.length,
      };
    }

    if (
      normalized.startsWith("INSERT INTO fleet_create_intents_v3") &&
      normalized.includes("ON CONFLICT (tenant_id, credential_hash, idempotency_key) DO NOTHING")
    ) {
      const tenantId = String(params[0]);
      const credentialHash = String(params[1]);
      const idempotencyKey = String(params[2]);
      const incarnationId = String(params[3]);
      const key = pk(tenantId, credentialHash, idempotencyKey);
      if (rows.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      const row: PgIntentRow = {
        tenant_id: tenantId,
        credential_hash: credentialHash,
        idempotency_key: idempotencyKey,
        incarnation_id: incarnationId,
        body_hash: String(params[4]),
        state: "pending",
        attempt_seq: 0,
        attempt_node_id: null,
        attempt_boot_id: null,
        attempt_id: null,
        tried_nodes_json: [],
        accepted_status: null,
        accepted_meta_json: null,
        refusal_reason: null,
        retry_after_ms: null,
        created_at_ms: Number(params[5]),
        updated_at_ms: Number(params[6]),
        retain_until_ms: Number(params[7]),
        claim_owner: null,
        claim_token: null,
        claim_generation: 0,
        claim_expires_at: null,
        schema_version: 3,
      };
      rows.set(key, row);
      return { rows: [clone(row) as unknown as Row], rowCount: 1 };
    }

    if (
      normalized === "DELETE FROM fleet_create_intents_v3 WHERE retain_until_ms > 0 AND retain_until_ms <= $1"
    ) {
      const nowMs = Number(params[0]);
      let deleted = 0;
      for (const [key, row] of rows.entries()) {
        if (row.retain_until_ms > 0 && row.retain_until_ms <= nowMs) {
          rows.delete(key);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    if (
      normalized ===
      "DELETE FROM fleet_create_intents_v3 WHERE tenant_id = $1 AND credential_hash = $2 AND idempotency_key = $3 AND retain_until_ms <= $4"
    ) {
      const key = pk(String(params[0]), String(params[1]), String(params[2]));
      const nowMs = Number(params[3]);
      const found = rows.get(key);
      if (found && found.retain_until_ms <= nowMs) {
        rows.delete(key);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // bindAttempt
    if (
      normalized.startsWith("UPDATE fleet_create_intents_v3 SET attempt_seq = attempt_seq + 1") &&
      normalized.includes("AND attempt_id IS NULL AND attempt_seq = $10")
    ) {
      const key = pk(String(params[6]), String(params[7]), String(params[8]));
      const found = rows.get(key);
      if (
        found?.state !== "pending" ||
        found.attempt_id !== null ||
        found.attempt_seq !== Number(params[9])
      ) {
        return { rows: [], rowCount: 0 };
      }
      const fence = checkIncarnationAndClaimPredicate(normalized, params, found);
      if (!fence.matched) {
        return { rows: [], rowCount: 0 };
      }
      found.attempt_seq += 1;
      found.attempt_node_id = String(params[0]);
      found.attempt_boot_id = String(params[1]);
      found.attempt_id = String(params[2]);
      found.tried_nodes_json = JSON.parse(String(params[3]));
      found.updated_at_ms = Number(params[4]);
      found.retain_until_ms = Number(params[5]);
      if (fence.clearsClaim) {
        found.claim_owner = null;
        found.claim_token = null;
        found.claim_expires_at = null;
      }
      return { rows: [clone(found) as unknown as Row], rowCount: 1 };
    }

    // advanceAttemptOnRefusal
    if (
      normalized.startsWith("UPDATE fleet_create_intents_v3 SET attempt_seq = attempt_seq + 1") &&
      normalized.includes("AND attempt_id = $10 AND attempt_seq = $11")
    ) {
      const key = pk(String(params[6]), String(params[7]), String(params[8]));
      const found = rows.get(key);
      if (
        found?.state !== "pending" ||
        found.attempt_id !== String(params[9]) ||
        found.attempt_seq !== Number(params[10])
      ) {
        return { rows: [], rowCount: 0 };
      }
      const fence = checkIncarnationAndClaimPredicate(normalized, params, found);
      if (!fence.matched) {
        return { rows: [], rowCount: 0 };
      }
      found.attempt_seq += 1;
      found.attempt_node_id = String(params[0]);
      found.attempt_boot_id = String(params[1]);
      found.attempt_id = String(params[2]);
      found.tried_nodes_json = JSON.parse(String(params[3]));
      found.updated_at_ms = Number(params[4]);
      found.retain_until_ms = Number(params[5]);
      if (fence.clearsClaim) {
        found.claim_owner = null;
        found.claim_token = null;
        found.claim_expires_at = null;
      }
      return { rows: [clone(found) as unknown as Row], rowCount: 1 };
    }

    // markAccepted
    if (normalized.startsWith("UPDATE fleet_create_intents_v3 SET state = 'accepted'")) {
      const key = pk(String(params[4]), String(params[5]), String(params[6]));
      const found = rows.get(key);
      if (found?.state !== "pending" || found.attempt_id !== String(params[7])) {
        return { rows: [], rowCount: 0 };
      }
      const fence = checkIncarnationAndClaimPredicate(normalized, params, found);
      if (!fence.matched) {
        return { rows: [], rowCount: 0 };
      }
      found.state = "accepted";
      found.accepted_status = Number(params[0]);
      found.accepted_meta_json = JSON.parse(String(params[1]));
      found.updated_at_ms = Number(params[2]);
      found.retain_until_ms = Number(params[3]);
      if (fence.clearsClaim) {
        found.claim_owner = null;
        found.claim_token = null;
        found.claim_expires_at = null;
      }
      return { rows: [{ tenant_id: found.tenant_id } as unknown as Row], rowCount: 1 };
    }

    // markTerminalRefusal
    if (normalized.startsWith("UPDATE fleet_create_intents_v3 SET state = 'refused'")) {
      const key = pk(String(params[4]), String(params[5]), String(params[6]));
      const found = rows.get(key);
      if (found?.state !== "pending") {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("AND attempt_id IS NULL AND attempt_seq = $8")) {
        if (found.attempt_id !== null || found.attempt_seq !== Number(params[7])) {
          return { rows: [], rowCount: 0 };
        }
      } else if (normalized.includes("AND attempt_id = $8 AND attempt_seq = $9")) {
        if (found.attempt_id !== String(params[7]) || found.attempt_seq !== Number(params[8])) {
          return { rows: [], rowCount: 0 };
        }
      } else if (normalized.includes("AND attempt_id = $8")) {
        if (found.attempt_id !== String(params[7])) {
          return { rows: [], rowCount: 0 };
        }
      } else {
        throw new Error(`Unhandled markTerminalRefusal SQL in mock Postgres client: ${normalized}`);
      }
      const fence = checkIncarnationAndClaimPredicate(normalized, params, found);
      if (!fence.matched) {
        return { rows: [], rowCount: 0 };
      }
      found.state = "refused";
      found.refusal_reason = String(params[0]);
      found.retry_after_ms = params[1] === null ? null : Number(params[1]);
      found.updated_at_ms = Number(params[2]);
      found.retain_until_ms = Number(params[3]);
      if (fence.clearsClaim) {
        found.claim_owner = null;
        found.claim_token = null;
        found.claim_expires_at = null;
      }
      return { rows: [{ tenant_id: found.tenant_id } as unknown as Row], rowCount: 1 };
    }

    // markTerminalLost
    if (normalized.startsWith("UPDATE fleet_create_intents_v3 SET state = 'lost'")) {
      const key = pk(String(params[2]), String(params[3]), String(params[4]));
      const found = rows.get(key);
      if (found?.state !== "pending" || found.attempt_id !== String(params[5])) {
        return { rows: [], rowCount: 0 };
      }
      const fence = checkIncarnationAndClaimPredicate(normalized, params, found);
      if (!fence.matched) {
        return { rows: [], rowCount: 0 };
      }
      found.state = "lost";
      found.updated_at_ms = Number(params[0]);
      found.retain_until_ms = Number(params[1]);
      if (fence.clearsClaim) {
        found.claim_owner = null;
        found.claim_token = null;
        found.claim_expires_at = null;
      }
      return { rows: [{ tenant_id: found.tenant_id } as unknown as Row], rowCount: 1 };
    }

    throw new Error(`Unhandled SQL in mock Postgres client: ${normalized}`);
  };

  const defaultTxState = {
    active: false,
    snapshot: null as Map<string, PgIntentRow> | null,
    v3CreatedSnapshot: false,
    v3ColumnsSnapshot: [] as string[],
  };

  return {
    rows,
    queries,
    setHealthy(next: boolean) {
      healthy = next;
    },
    setQueryDelayMs(ms: number) {
      queryDelayMs = Math.max(0, ms);
    },
    seedLegacyTable(tableName, legacyRows, columns) {
      const inferredCols =
        columns ??
        (legacyRows.length > 0
          ? [...new Set(legacyRows.flatMap((r) => Object.keys(r)))]
          : ["retain_until_ms"]);
      legacyTables.set(tableName, {
        columns: inferredCols,
        rows: legacyRows.map((r) => JSON.parse(JSON.stringify(r)) as Record<string, unknown>),
      });
    },
    seedExistingV3Table(columns) {
      v3TableCreated = true;
      v3Columns = columns ? [...columns] : [...REQUIRED_POSTGRES_INTENTS_V3_COLUMNS];
    },
    isV3TableCreated() {
      return v3TableCreated;
    },
    isClosed() {
      return closed;
    },
    async connect() {
      if (closed) {
        throw new Error("simulated_postgres_closed");
      }
      const connId = nextConnId++;
      const txState = {
        active: false,
        snapshot: null as Map<string, PgIntentRow> | null,
        v3CreatedSnapshot: false,
        v3ColumnsSnapshot: [] as string[],
      };
      return {
        query<Row extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) {
          return executeQuery<Row>(connId, txState, sql, params);
        },
        release() {
          releaseAdvisoryLocksFor(connId);
        },
      };
    },
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      return executeQuery<Row>(0, defaultTxState, sql, params);
    },
    async close() {
      closed = true;
    },
    async end() {
      closed = true;
    },
  };
}
