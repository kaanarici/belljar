// SPDX-License-Identifier: Apache-2.0
// The audit log: who did what to which lease. Entries name secrets, files and origins, never their contents.
import type { Db } from "./db.ts";
import { badRequest, HttpError, jsonReply } from "./http-server.ts";
import { ignored } from "./process.ts";
import { decode, int, map, object, oneOf, text } from "./shape.ts";

const log = ignored("audit");

export const AUDIT_EVENT_TYPES = [
  "lease.created",
  "lease.ended",
  "lease.lost",
  "lease.proxy_rotated",
  "fetch.executed",
  "graduated_read.executed",
  "graduated_read.quarantined",
  "auth.grant_issued",
  "auth.grant_revoked",
  "auth.denied",
  "egress.blocked",
  "secret.registered",
  "secret.deleted",
  "secret.filled",
  "secret.exfil_blocked",
  "profile.saved",
  "profile.loaded",
  "file.uploaded",
  "file.downloaded",
  "workspace.put",
  "workspace.deleted",
  "extension.uploaded",
  "extension.deleted",
  "extension.loaded",
  "admin.drain",
  "webhook.created",
  "webhook.deleted",
  "trace.started",
  "trace.stopped",
  "trace.downloaded",
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

export interface AuditEvent {
  readonly id: string;
  readonly tsMs: number;
  readonly nodeId: string;
  readonly event: AuditEventType;
  readonly outcome: "ok" | "denied" | "error";
  /** Null for what the server did on its own. */
  readonly principalId: string | null;
  readonly credentialId?: string;
  readonly leaseId?: string;
  readonly resourceId?: string;
  readonly reason?: string;
  readonly meta?: Readonly<Record<string, string | number | boolean | undefined>>;
}
/** An `id` recorded twice keeps its first entry, so replicas can report the same event. */
export type AuditRecord = Omit<AuditEvent, "id" | "tsMs" | "nodeId"> &
  Partial<Pick<AuditEvent, "id" | "tsMs">>;

export interface AuditQuery {
  readonly principalId?: string;
  readonly event?: AuditEventType;
  readonly leaseId?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  /** The previous page's `nextCursor`. */
  readonly cursor?: string;
  readonly limit?: number;
}
export interface AuditQueryPage {
  readonly events: readonly AuditEvent[];
  readonly nextCursor?: string;
}

export const AUDIT_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_audit (id TEXT PRIMARY KEY, ts_ms DOUBLE PRECISION NOT NULL,
    principal_id TEXT, lease_id TEXT, event TEXT NOT NULL, entry TEXT NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS belljar_audit_order ON belljar_audit (ts_ms, id)",
];
/** A log that is only in memory keeps this many entries. */
const MEMORY_ENTRIES = 10_000;

const whole = (min: number, max: number) => map(text(16, /^\d+$/), (digits) => int(min, max)(Number(digits)));
const auditQuery = object<AuditQuery>({
  principalId: text(256),
  event: oneOf(...AUDIT_EVENT_TYPES),
  leaseId: text(256),
  sinceMs: whole(0, Number.MAX_SAFE_INTEGER),
  untilMs: whole(0, Number.MAX_SAFE_INTEGER),
  cursor: text(200, /^\d+:./),
  limit: whole(1, 500),
});

export class AuditLog {
  #writes: Promise<unknown> = Promise.resolve();
  #recorded = 0;

  constructor(
    private readonly db: Promise<Db>,
    private readonly nodeId: string,
  ) {}

  /** Never holds up or fails the request it reports. */
  record(record: AuditRecord): void {
    void this.write(record).catch(log);
  }
  /** Settles once it is written down, and fails when it cannot be. Ids made here sort in the order they were made. */
  write({ id = Bun.randomUUIDv7(), ...record }: AuditRecord): Promise<void> {
    const entry: AuditEvent = { id, tsMs: Date.now(), nodeId: this.nodeId, ...record };
    const { principalId, leaseId = null, event, tsMs } = entry;
    const row = {
      id,
      ts_ms: tsMs,
      principal_id: principalId,
      lease_id: leaseId,
      event,
      entry: JSON.stringify(entry),
    };
    const written = this.#writes.then(async () => {
      const db = await this.db;
      await db`INSERT INTO belljar_audit ${db(row)} ON CONFLICT (id) DO NOTHING`;
      if (db.options.filename === ":memory:" && ++this.#recorded % 1_000 === 0)
        await db`DELETE FROM belljar_audit WHERE id NOT IN
          (SELECT id FROM belljar_audit ORDER BY ts_ms DESC, id DESC LIMIT ${MEMORY_ENTRIES})`;
    });
    this.#writes = Promise.allSettled([written]);
    return written;
  }

  async flush(): Promise<void> {
    await this.#writes;
  }

  /** Oldest first. */
  async query({ principalId, event, leaseId, sinceMs = 0, untilMs, cursor, limit = 100 }: AuditQuery) {
    await this.flush();
    const db = await this.db;
    const [, afterMs = "-1", afterId = ""] = /^(\d+):(.*)$/.exec(cursor ?? "") ?? [];
    const rows: { id: string; ts_ms: number; entry: string }[] = await db`
      SELECT id, ts_ms, entry FROM belljar_audit
      WHERE ts_ms >= ${sinceMs} AND (ts_ms > ${Number(afterMs)} OR (ts_ms = ${Number(afterMs)} AND id > ${afterId}))
      ${untilMs === undefined ? db`` : db`AND ts_ms < ${untilMs}`}
      ${principalId === undefined ? db`` : db`AND principal_id = ${principalId}`}
      ${event === undefined ? db`` : db`AND event = ${event}`}
      ${leaseId === undefined ? db`` : db`AND lease_id = ${leaseId}`}
      ORDER BY ts_ms, id LIMIT ${limit}`;
    const last = rows.length === limit ? rows.at(-1) : undefined;
    const events = rows.map((row): AuditEvent => JSON.parse(row.entry));
    return { events, nextCursor: last && `${last.ts_ms}:${last.id}` } satisfies AuditQueryPage;
  }

  /** `GET /v1/audit`: a tenant reads its own entries, an admin everyone's. */
  async serve(
    req: Request,
    { principalId, isAdmin }: { principalId?: string; isAdmin: boolean },
    requestId: string,
  ): Promise<Response> {
    if (req.method !== "GET") throw new HttpError(404, "not_found", "route_not_found");
    if (!isAdmin && principalId === undefined) throw new HttpError(401, "unauthorized", "invalid_api_key");
    const asked = decode(auditQuery, Object.fromEntries(new URL(req.url).searchParams));
    if (!asked.ok) throw badRequest(asked.reason);
    const scope = isAdmin ? asked.value.principalId : principalId;
    if (asked.value.principalId !== undefined && asked.value.principalId !== scope)
      throw new HttpError(403, "forbidden", "principal_mismatch");
    return jsonReply(200, await this.query({ ...asked.value, principalId: scope }), requestId);
  }
}
