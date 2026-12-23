// SPDX-License-Identifier: Apache-2.0
// The sessions this fleet has placed. Only the daemon that runs one knows when it is over, so each is asked
// about until its daemon has said, also after this router or that daemon was away.
import type { Db } from "@belljar/contracts";
import { KEEP_MS, type Route } from "./handles.ts";
import { askStore } from "./intents.ts";

export const SESSION_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_sessions (lease_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL,
    node_id TEXT NOT NULL, boot_id TEXT NOT NULL, created_at_ms DOUBLE PRECISION NOT NULL,
    deadline_ms DOUBLE PRECISION NOT NULL,
    ask_after_ms DOUBLE PRECISION NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS belljar_sessions_running ON belljar_sessions (node_id, ask_after_ms)",
  "CREATE INDEX IF NOT EXISTS belljar_sessions_deadline ON belljar_sessions (deadline_ms)",
  // Fails here, before a router listens, when a table of this name has another shape.
  "SELECT created_at_ms, ask_after_ms FROM belljar_sessions LIMIT 0",
];
/** A router that died while it told of an end has not told of it: another one does after this long. */
const CLAIM_MS = 30_000;
const NEVER = Number.MAX_SAFE_INTEGER;

interface Row {
  lease_id: string;
  principal_id: string;
  node_id: string;
  boot_id: string;
  deadline_ms: number;
}
const toRoute = (row: Row): Route => ({
  leaseId: row.lease_id,
  principalId: row.principal_id,
  nodeId: row.node_id,
  bootId: row.boot_id,
  deadlineMs: row.deadline_ms,
});

export class Sessions {
  constructor(private readonly db: Promise<Db>) {}

  /** Before anyone is told of it. */
  add({ leaseId, principalId, nodeId, bootId, deadlineMs }: Route, createdAtMs: number): Promise<void> {
    const row = {
      lease_id: leaseId,
      principal_id: principalId,
      node_id: nodeId,
      boot_id: bootId,
      created_at_ms: createdAtMs,
      deadline_ms: deadlineMs,
      ask_after_ms: 0,
    };
    return askStore(this.db, async (db) => {
      await db`INSERT INTO belljar_sessions ${db(row)} ON CONFLICT (lease_id) DO NOTHING`;
    });
  }

  /** For callers who have its id but not its handle. */
  async find(leaseId: string): Promise<Route | undefined> {
    if (!/^[0-9a-f-]{36}$/.test(leaseId)) return undefined;
    const [row]: Row[] = await askStore(
      this.db,
      (db) => db`SELECT * FROM belljar_sessions WHERE lease_id = ${leaseId}`,
    );
    return row && toRoute(row);
  }

  /** Those a daemon has not said are over, the ones due first. Forgets those whose handles no longer work. */
  async running(nodeId: string, limit: number): Promise<Route[]> {
    const now = Date.now();
    const rows: Row[] = await askStore(this.db, async (db) => {
      await db`DELETE FROM belljar_sessions WHERE deadline_ms < ${now - KEEP_MS}`;
      return db`SELECT * FROM belljar_sessions WHERE node_id = ${nodeId} AND ask_after_ms <= ${now}
        ORDER BY deadline_ms LIMIT ${limit}`;
    });
    return rows.map(toRoute);
  }

  /** Has one router tell of a session's end, however many hear of it. Nobody asks again once `tell` is done. */
  async over(leaseId: string, tell: (createdAtMs: number) => Promise<unknown>): Promise<void> {
    const now = Date.now();
    const claimed = await askStore(
      this.db,
      (db) => db`UPDATE belljar_sessions SET ask_after_ms = ${now + CLAIM_MS}
        WHERE lease_id = ${leaseId} AND ask_after_ms <= ${now} RETURNING created_at_ms`,
    );
    const [session] = claimed;
    if (!session) return;
    await tell(session.created_at_ms);
    await askStore(
      this.db,
      (db) => db`UPDATE belljar_sessions SET ask_after_ms = ${NEVER} WHERE lease_id = ${leaseId}`,
    );
  }
}
