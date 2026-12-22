// SPDX-License-Identifier: Apache-2.0
// The sessions this fleet has placed. Only the daemon that runs one knows when it is over, so each is asked
// about until its daemon has said, also after this router or that daemon was away.
import type { Db } from "@belljar/contracts";
import { KEEP_MS, type Route } from "./handles.ts";
import { askStore } from "./intents.ts";

export const SESSION_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_sessions (lease_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL,
    node_id TEXT NOT NULL, boot_id TEXT NOT NULL, deadline_ms DOUBLE PRECISION NOT NULL, is_over INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS belljar_sessions_running ON belljar_sessions (node_id, is_over, deadline_ms)",
  "CREATE INDEX IF NOT EXISTS belljar_sessions_deadline ON belljar_sessions (deadline_ms)",
];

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
  add({ leaseId, principalId, nodeId, bootId, deadlineMs }: Route): Promise<void> {
    const row = {
      lease_id: leaseId,
      principal_id: principalId,
      node_id: nodeId,
      boot_id: bootId,
      deadline_ms: deadlineMs,
      is_over: 0,
    };
    return askStore(this.db, async (db) => {
      await db`DELETE FROM belljar_sessions WHERE deadline_ms < ${Date.now() - KEEP_MS}`;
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

  /** Those a daemon has not said are over, the ones due first. */
  async running(nodeId: string, limit: number): Promise<Route[]> {
    const rows: Row[] = await askStore(
      this.db,
      (db) => db`SELECT * FROM belljar_sessions WHERE node_id = ${nodeId} AND is_over = 0
        ORDER BY deadline_ms LIMIT ${limit}`,
    );
    return rows.map(toRoute);
  }

  async over(leaseId: string): Promise<void> {
    await askStore(this.db, (db) => db`UPDATE belljar_sessions SET is_over = 1 WHERE lease_id = ${leaseId}`);
  }
}
