// SPDX-License-Identifier: Apache-2.0
// Append-only hash-chained audit stores (memory, SQLite, Postgres) and the access-denial audit bridge.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { debuglog } from "node:util";
import { AccessAuditLog, type AccessAuditRecord, type AccessAuditSink } from "./access-audit.ts";
import {
  AUDIT_EXPORT_MAX_EVENTS,
  AUDIT_GENESIS_HASH,
  AUDIT_QUERY_MAX_LIMIT,
  type AuditEvent,
  type AuditEventInput,
  type AuditExportRequest,
  type AuditQuery,
  type AuditQueryPage,
  type AuditSqlClient,
  type AuditStore,
  type AuditStoreConfig,
  isAuditEventType,
  sanitizeAuditEventInput,
  sealAuditEvent,
} from "./audit-types.ts";

const log = debuglog("belljar");

export function encodeAuditCursor(seq: number): string {
  return Buffer.from(JSON.stringify({ seq })).toString("base64url");
}

/** Accepts a base64url `{ seq }` cursor or a bare positive integer; `null` for anything else. */
export function decodeAuditCursor(raw: string): number | null {
  if (/^[1-9]\d{0,14}$/.test(raw)) return Number(raw);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(raw)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const seq = (parsed as { seq?: unknown } | null)?.seq;
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

interface NormalizedQuery {
  readonly afterSeq: number;
  readonly limit: number;
  readonly principalId?: string | null;
  readonly event?: string;
  readonly leaseId?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
}

function normalizeQuery(q: AuditQuery): NormalizedQuery {
  const afterSeq = q.cursor === undefined ? 0 : decodeAuditCursor(q.cursor);
  if (afterSeq === null) throw new TypeError("invalid_audit_cursor");
  if (q.event !== undefined && !isAuditEventType(q.event)) throw new TypeError("invalid_audit_event");
  const limit = Math.min(AUDIT_QUERY_MAX_LIMIT, Math.max(1, Math.trunc(q.limit ?? 100) || 100));
  return { ...q, afterSeq, limit };
}

const exportLimit = (r: AuditExportRequest) =>
  Math.min(AUDIT_EXPORT_MAX_EVENTS, Math.max(1, Math.trunc(r.maxEvents ?? 10_000) || 10_000));

function matches(e: AuditEvent, q: NormalizedQuery): boolean {
  return (
    e.seq > q.afterSeq &&
    (q.principalId === undefined || e.principalId === q.principalId) &&
    (q.event === undefined || e.event === q.event) &&
    (q.leaseId === undefined || e.leaseId === q.leaseId) &&
    (q.sinceMs === undefined || e.tsMs >= q.sinceMs) &&
    (q.untilMs === undefined || e.tsMs < q.untilMs)
  );
}

function toPage(rows: readonly AuditEvent[], limit: number): AuditQueryPage {
  const events = rows.slice(0, limit);
  const last = events.at(-1);
  return rows.length > limit && last ? { events, nextCursor: encodeAuditCursor(last.seq) } : { events };
}

/** Picks the contiguous run described on `AuditExportRequest` out of seq-ascending candidates. */
function contiguousRun(sorted: readonly AuditEvent[], r: AuditExportRequest): AuditEvent[] {
  const fromSeq = r.fromSeq ?? 1;
  const start = sorted.findIndex((e) => e.seq >= fromSeq && (r.sinceMs === undefined || e.tsMs >= r.sinceMs));
  if (start < 0) return [];
  const max = exportLimit(r);
  const out: AuditEvent[] = [];
  for (let i = start; i < sorted.length && out.length < max; i++) {
    const e = sorted[i];
    if (!e || (r.untilMs !== undefined && e.tsMs >= r.untilMs)) break;
    out.push(e);
  }
  return out;
}

/** Process-local and bounded; evicting old events keeps `latest()` so the chain continues unbroken. */
export class MemoryAuditStore implements AuditStore {
  readonly kind = "memory" as const;
  private readonly events: AuditEvent[] = [];
  private last: { seq: number; hash: string } = { seq: 0, hash: AUDIT_GENESIS_HASH };
  private readonly maxEvents: number;

  constructor(options: { maxEvents?: number } = {}) {
    this.maxEvents = Math.max(1, Math.trunc(options.maxEvents ?? 50_000) || 50_000);
  }

  async append(input: AuditEventInput): Promise<AuditEvent> {
    const body = sanitizeAuditEventInput(input);
    const known = input.id === undefined ? undefined : this.events.find((e) => e.id === body.id);
    if (known) return known;
    const event = sealAuditEvent(body, this.last.seq ? this.last : null);
    this.events.push(event);
    this.last = { seq: event.seq, hash: event.hash };
    while (this.events.length > this.maxEvents) this.events.shift();
    return event;
  }

  async query(query: AuditQuery): Promise<AuditQueryPage> {
    const q = normalizeQuery(query);
    const rows: AuditEvent[] = [];
    for (const e of this.events) {
      if (matches(e, q)) rows.push(e);
      if (rows.length > q.limit) break;
    }
    return toPage(rows, q.limit);
  }

  async exportRange(request: AuditExportRequest): Promise<readonly AuditEvent[]> {
    return contiguousRun(this.events, request);
  }

  async latest(): Promise<{ seq: number; hash: string }> {
    return { ...this.last };
  }

  async close(): Promise<void> {}
}

const COLUMNS =
  "seq, id, ts_ms, node_id, event, principal_id, credential_id, lease_id, resource_id, outcome, reason, meta_json, prev_hash, hash";
const tableSql = (t: string) =>
  `CREATE TABLE IF NOT EXISTS ${t} (seq BIGINT PRIMARY KEY, id TEXT NOT NULL, ts_ms BIGINT NOT NULL, ` +
  "node_id TEXT NOT NULL, event TEXT NOT NULL, principal_id TEXT, credential_id TEXT, lease_id TEXT, " +
  "resource_id TEXT, outcome TEXT NOT NULL, reason TEXT, meta_json TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL)";
const indexSql = (t: string) => [
  `CREATE INDEX IF NOT EXISTS ${t}_principal_seq ON ${t} (principal_id, seq)`,
  `CREATE INDEX IF NOT EXISTS ${t}_ts ON ${t} (ts_ms)`,
  `CREATE INDEX IF NOT EXISTS ${t}_id ON ${t} (id)`,
];

const params = (e: AuditEvent): unknown[] => [
  e.seq,
  e.id,
  e.tsMs,
  e.nodeId,
  e.event,
  e.principalId,
  e.credentialId ?? null,
  e.leaseId ?? null,
  e.resourceId ?? null,
  e.outcome,
  e.reason ?? null,
  e.meta ? JSON.stringify(e.meta) : null,
  e.prevHash,
  e.hash,
];

function rowToEvent(row: Record<string, unknown>): AuditEvent {
  const opt = (column: string, key: string) =>
    typeof row[column] === "string" ? { [key]: row[column] as string } : {};
  return {
    seq: Number(row.seq),
    id: String(row.id),
    tsMs: Number(row.ts_ms),
    nodeId: String(row.node_id),
    event: String(row.event) as AuditEvent["event"],
    principalId: typeof row.principal_id === "string" ? row.principal_id : null,
    ...opt("credential_id", "credentialId"),
    ...opt("lease_id", "leaseId"),
    ...opt("resource_id", "resourceId"),
    outcome: String(row.outcome) as AuditEvent["outcome"],
    ...opt("reason", "reason"),
    ...(typeof row.meta_json === "string" ? { meta: JSON.parse(row.meta_json) as AuditEvent["meta"] } : {}),
    prevHash: String(row.prev_hash),
    hash: String(row.hash),
  };
}

/** SQL for `query` and the bounded candidate scan for `exportRange`, shared by SQLite (`?`) and Postgres (`$n`). */
function selectSql(table: string, q: NormalizedQuery, ph: (n: number) => string) {
  const args: unknown[] = [q.afterSeq];
  const where = [`seq > ${ph(1)}`];
  const add = (sql: (p: string) => string, value: unknown) => {
    args.push(value);
    where.push(sql(ph(args.length)));
  };
  if (q.principalId === null) where.push("principal_id IS NULL");
  else if (q.principalId !== undefined) add((p) => `principal_id = ${p}`, q.principalId);
  if (q.event !== undefined) add((p) => `event = ${p}`, q.event);
  if (q.leaseId !== undefined) add((p) => `lease_id = ${p}`, q.leaseId);
  if (q.sinceMs !== undefined) add((p) => `ts_ms >= ${p}`, q.sinceMs);
  if (q.untilMs !== undefined) add((p) => `ts_ms < ${p}`, q.untilMs);
  args.push(q.limit + 1);
  const sql = `SELECT ${COLUMNS} FROM ${table} WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ${ph(args.length)}`;
  return { sql, args };
}

/** Candidates for `contiguousRun`: every event from the first match onward, capped at `maxEvents + 1`. */
function exportScan(table: string, r: AuditExportRequest, ph: (n: number) => string) {
  const since = r.sinceMs ?? 0;
  const sql =
    `SELECT ${COLUMNS} FROM ${table} WHERE seq >= (SELECT MIN(seq) FROM ${table} WHERE seq >= ${ph(1)} ` +
    `AND ts_ms >= ${ph(2)}) ORDER BY seq ASC LIMIT ${ph(3)}`;
  return { sql, args: [r.fromSeq ?? 1, since, exportLimit(r) + 1] };
}

const LATEST_SQL = (t: string) => `SELECT seq, hash FROM ${t} ORDER BY seq DESC LIMIT 1`;
const INSERT_SQL = (t: string, ph: (n: number) => string) =>
  `INSERT INTO ${t} (${COLUMNS}) VALUES (${Array.from({ length: 14 }, (_, i) => ph(i + 1)).join(", ")})`;
const BY_ID_SQL = (t: string, ph: (n: number) => string) =>
  `SELECT ${COLUMNS} FROM ${t} WHERE id = ${ph(1)} LIMIT 1`;
const lastOf = (row: Record<string, unknown> | undefined) =>
  row ? { seq: Number(row.seq), hash: String(row.hash) } : null;

/** Durable single-file store; `BEGIN IMMEDIATE` serializes appends across processes sharing the file. */
export class SqliteAuditStore implements AuditStore {
  readonly kind = "sqlite" as const;
  private readonly db: Database;
  private readonly diskPath: string | undefined;
  private sidecarsHardened = false;
  private static readonly TABLE = "audit_events";

  constructor(path: string) {
    const disk = path !== ":memory:";
    this.diskPath = disk ? path : undefined;
    if (disk) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
      chmodSync(path, 0o600);
    }
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (disk) this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(tableSql(SqliteAuditStore.TABLE));
    for (const sql of indexSql(SqliteAuditStore.TABLE)) this.db.exec(sql);
    this.hardenSidecars();
  }

  private hardenSidecars(): void {
    if (!this.diskPath) return;
    let present = 0;
    for (const side of [`${this.diskPath}-wal`, `${this.diskPath}-shm`]) {
      if (existsSync(side)) {
        chmodSync(side, 0o600);
        present += 1;
      }
    }
    if (present === 2) this.sidecarsHardened = true;
  }

  async append(input: AuditEventInput): Promise<AuditEvent> {
    const body = sanitizeAuditEventInput(input);
    const t = SqliteAuditStore.TABLE;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const known =
        input.id === undefined
          ? undefined
          : this.all(
              BY_ID_SQL(t, () => "?"),
              [body.id],
            )[0];
      if (known) {
        this.db.exec("COMMIT");
        return known;
      }
      const prev = lastOf(this.db.query(LATEST_SQL(t)).get() as Record<string, unknown> | undefined);
      const event = sealAuditEvent(body, prev);
      this.db.query(INSERT_SQL(t, () => "?")).run(...(params(event) as SQLQueryBindings[]));
      this.db.exec("COMMIT");
      if (!this.sidecarsHardened) this.hardenSidecars();
      return event;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rbErr) {
        log(`audit sqlite: rollback failed after append error: ${String(rbErr)}`);
      }
      throw error;
    }
  }

  private all(sql: string, args: readonly unknown[]): AuditEvent[] {
    return (this.db.query(sql).all(...(args as SQLQueryBindings[])) as Record<string, unknown>[]).map(
      rowToEvent,
    );
  }

  async query(query: AuditQuery): Promise<AuditQueryPage> {
    const q = normalizeQuery(query);
    const { sql, args } = selectSql(SqliteAuditStore.TABLE, q, () => "?");
    return toPage(this.all(sql, args), q.limit);
  }

  async exportRange(request: AuditExportRequest): Promise<readonly AuditEvent[]> {
    const { sql, args } = exportScan(SqliteAuditStore.TABLE, request, () => "?");
    return contiguousRun(this.all(sql, args), request);
  }

  async latest(): Promise<{ seq: number; hash: string }> {
    const row = this.db.query(LATEST_SQL(SqliteAuditStore.TABLE)).get() as
      | Record<string, unknown>
      | undefined;
    return lastOf(row) ?? { seq: 0, hash: AUDIT_GENESIS_HASH };
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

/** Transaction-scoped advisory lock key serializing schema setup and every append (fleet intents use ...292). */
export const AUDIT_POSTGRES_ADVISORY_LOCK_KEY = 1_885_693_293;
const pg = (n: number) => `$${n}`;

export class PostgresAuditStore implements AuditStore {
  readonly kind = "postgres" as const;
  private readonly client: AuditSqlClient;
  private readonly table: string;
  private ready: Promise<void> | undefined;

  constructor(options: { client: AuditSqlClient; tableName?: string }) {
    const table = options.tableName ?? "belljar_audit_events";
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table)) throw new TypeError("invalid_audit_table_name");
    if (typeof options.client.connect !== "function") throw new TypeError("audit_postgres_requires_connect");
    this.client = options.client;
    this.table = table;
  }

  private async transaction<T>(fn: (tx: Pick<AuditSqlClient, "query">) => Promise<T>): Promise<T> {
    const conn = await this.client.connect();
    try {
      await conn.query("BEGIN");
      await conn.query("SELECT pg_advisory_xact_lock($1)", [AUDIT_POSTGRES_ADVISORY_LOCK_KEY]);
      const result = await fn(conn);
      await conn.query("COMMIT");
      return result;
    } catch (error) {
      await conn.query("ROLLBACK").catch((e: unknown) => log(`audit: postgres rollback failed: ${e}`));
      throw error;
    } finally {
      await conn.release();
    }
  }

  private init(): Promise<void> {
    this.ready ??= this.transaction(async (tx) => {
      await tx.query(tableSql(this.table));
      for (const sql of indexSql(this.table)) await tx.query(sql);
    }).catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  async append(input: AuditEventInput): Promise<AuditEvent> {
    const body = sanitizeAuditEventInput(input);
    await this.init();
    return this.transaction(async (tx) => {
      const known =
        input.id === undefined ? undefined : (await tx.query(BY_ID_SQL(this.table, pg), [body.id])).rows[0];
      if (known) return rowToEvent(known);
      const prev = lastOf((await tx.query(LATEST_SQL(this.table))).rows[0]);
      const event = sealAuditEvent(body, prev);
      await tx.query(INSERT_SQL(this.table, pg), params(event));
      return event;
    });
  }

  private async all(sql: string, args: readonly unknown[]): Promise<AuditEvent[]> {
    await this.init();
    return (await this.client.query(sql, args)).rows.map(rowToEvent);
  }

  async query(query: AuditQuery): Promise<AuditQueryPage> {
    const q = normalizeQuery(query);
    const { sql, args } = selectSql(this.table, q, pg);
    return toPage(await this.all(sql, args), q.limit);
  }

  async exportRange(request: AuditExportRequest): Promise<readonly AuditEvent[]> {
    const { sql, args } = exportScan(this.table, request, pg);
    return contiguousRun(await this.all(sql, args), request);
  }

  async latest(): Promise<{ seq: number; hash: string }> {
    await this.init();
    return (
      lastOf((await this.client.query(LATEST_SQL(this.table))).rows[0]) ?? {
        seq: 0,
        hash: AUDIT_GENESIS_HASH,
      }
    );
  }

  async close(): Promise<void> {
    await (this.client.close ?? this.client.end)?.call(this.client);
  }
}

export function createAuditStore(config: AuditStoreConfig): AuditStore {
  switch (config.kind) {
    case "memory":
      return new MemoryAuditStore(config);
    case "sqlite":
      return new SqliteAuditStore(config.path);
    case "postgres":
      return new PostgresAuditStore(config);
  }
}

function accessRecordToAudit(nodeId: string, record: AccessAuditRecord): AuditEventInput {
  if (record.kind === "auth_deny") {
    return {
      event: "auth.denied",
      nodeId,
      principalId: record.principalId,
      outcome: "denied",
      tsMs: record.tsMs,
      ...(record.credentialId ? { credentialId: record.credentialId } : {}),
      reason: record.reason,
      meta: { op: record.op, code: record.code, status: record.status },
    };
  }
  // Reasons travel as one string: keys such as `invalid_token` would trip the secret-key redaction.
  const reasons = Object.entries(record.reasons)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, n]) => `${reason}:${n}`)
    .join(",");
  return {
    event: "auth.anon_denied_bucket",
    nodeId,
    principalId: null,
    outcome: "denied",
    tsMs: record.bucketStartMs,
    meta: {
      total: record.total,
      bucketStartMs: record.bucketStartMs,
      bucketEndMs: record.bucketEndMs,
      reasons,
    },
  };
}

/** An `AccessAuditLog` whose records also land in the audit log, keeping I06 anonymous coalescing. */
export function createBridgedAccessAuditLog(options: {
  nodeId: string;
  record: (input: AuditEventInput) => unknown;
  extraSink?: AccessAuditSink;
  bucketMs?: number;
}): AccessAuditLog {
  const sink: AccessAuditSink = (record) => {
    const written = options.record(accessRecordToAudit(options.nodeId, record));
    if (written instanceof Promise)
      written.catch((e: unknown) => log(`audit: access bridge write failed: ${e}`));
    options.extraSink?.(record);
  };
  return new AccessAuditLog({
    nodeId: options.nodeId,
    sink,
    ...(options.bucketMs !== undefined ? { bucketMs: options.bucketMs } : {}),
  });
}
