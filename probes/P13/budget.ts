// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { TcpFaultProxy } from "../../bench/arch-suite/src/tcp-proxy.ts";
import {
  computePercentiles,
  createTraceContext,
  type ErrorCode,
  MeteredProxyServer,
  ModelStubServer,
  ObservabilitySinks,
  OriginStubServer,
  type PercentileStats,
  PricingTable,
  type TraceContext,
} from "./meter.ts";

export type ArmName = "central_reservation" | "bounded_grant";
export type RunState = "running" | "paused" | "stopped";

export interface ResourceAmounts {
  readonly tokens: number;
  readonly bytes: number;
  readonly costNano: number;
}

const ZERO: ResourceAmounts = { tokens: 0, bytes: 0, costNano: 0 };

function assertSafe(a: ResourceAmounts): void {
  if (!Number.isSafeInteger(a.tokens) || !Number.isSafeInteger(a.bytes) || !Number.isSafeInteger(a.costNano)) {
    throw new Error(`Non-safe integer resource amount: ${JSON.stringify(a)}`);
  }
  if (a.tokens < 0 || a.bytes < 0 || a.costNano < 0) {
    throw new Error(`Negative resource amount: ${JSON.stringify(a)}`);
  }
}

export interface ProjectSnapshot {
  readonly id: string;
  readonly cap: ResourceAmounts;
  readonly spent: ResourceAmounts;
  readonly reserved: ResourceAmounts;
  readonly peak: ResourceAmounts;
  readonly warningEmitted: boolean;
}

export interface RunSnapshot {
  readonly id: string;
  readonly projectId: string;
  readonly state: RunState;
  readonly activeMs: number;
}

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as T);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

/**
 * Authoritative central budget ledger backed by SQLite (WAL + BEGIN IMMEDIATE).
 * Serves both Arm A (per-call reservations) and Arm B (bounded grants).
 */
export class CentralBudgetServer {
  private readonly db: Database;
  private server: Server | null = null;
  private port = 0;
  private overCapReservations = 0;
  private dropNextSettleReply = false;
  private droppedSettleReplies = 0;
  private rpcCount = 0;
  private readonly controlListeners = new Set<(runId: string, state: RunState) => void>();
  private canDeliverControl: () => boolean = () => true;

  constructor(
    dbPath: string,
    private readonly sinks: ObservabilitySinks,
  ) {
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        cap_tokens INTEGER NOT NULL,
        cap_bytes INTEGER NOT NULL,
        cap_cost_nano INTEGER NOT NULL,
        spent_tokens INTEGER NOT NULL DEFAULT 0,
        spent_bytes INTEGER NOT NULL DEFAULT 0,
        spent_cost_nano INTEGER NOT NULL DEFAULT 0,
        reserved_tokens INTEGER NOT NULL DEFAULT 0,
        reserved_bytes INTEGER NOT NULL DEFAULT 0,
        reserved_cost_nano INTEGER NOT NULL DEFAULT 0,
        peak_tokens INTEGER NOT NULL DEFAULT 0,
        peak_bytes INTEGER NOT NULL DEFAULT 0,
        peak_cost_nano INTEGER NOT NULL DEFAULT 0,
        warning_emitted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        state TEXT NOT NULL,
        active_ms REAL NOT NULL DEFAULT 0,
        resumed_at_mono_ms REAL
      );
      CREATE TABLE IF NOT EXISTS reservations (
        idem_key TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        tokens INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        cost_nano INTEGER NOT NULL,
        actual_tokens INTEGER NOT NULL DEFAULT 0,
        actual_bytes INTEGER NOT NULL DEFAULT 0,
        actual_cost_nano INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        response_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS grants (
        grant_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        max_tokens INTEGER NOT NULL,
        max_bytes INTEGER NOT NULL,
        max_cost_nano INTEGER NOT NULL,
        used_tokens INTEGER NOT NULL DEFAULT 0,
        used_bytes INTEGER NOT NULL DEFAULT 0,
        used_cost_nano INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        expires_at_mono_ms REAL NOT NULL
      );
    `);
  }

  setControlDeliveryPredicate(fn: () => boolean): void {
    this.canDeliverControl = fn;
  }

  onControl(listener: (runId: string, state: RunState) => void): () => void {
    this.controlListeners.add(listener);
    return () => this.controlListeners.delete(listener);
  }

  armDropNextSettleReply(): void {
    this.dropNextSettleReply = true;
  }

  getStats(): { overCapReservations: number; rpcCount: number; droppedSettleReplies: number } {
    return {
      overCapReservations: this.overCapReservations,
      rpcCount: this.rpcCount,
      droppedSettleReplies: this.droppedSettleReplies,
    };
  }

  resetRpcCount(): void {
    this.rpcCount = 0;
  }

  async start(): Promise<{ port: number; origin: string }> {
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo | null;
        if (!addr) {
          reject(new Error("CentralBudgetServer failed to bind"));
          return;
        }
        this.port = addr.port;
        resolve();
      });
    });
    this.server = server;
    return { port: this.port, origin: `http://127.0.0.1:${this.port}` };
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server) {
      this.server = null;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.db.close();
  }

  private runImmediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  createProject(id: string, cap: ResourceAmounts): void {
    assertSafe(cap);
    this.runImmediate(() => {
      this.db
        .query(
          `INSERT INTO projects (id, cap_tokens, cap_bytes, cap_cost_nano)
           VALUES (?1, ?2, ?3, ?4)`,
        )
        .run(id, cap.tokens, cap.bytes, cap.costNano);
    });
  }

  getProject(id: string): ProjectSnapshot {
    const row = this.db.query("SELECT * FROM projects WHERE id = ?1").get(id) as Record<string, number | string> | null;
    if (!row) throw new Error(`Unknown project ${id}`);
    return {
      id: String(row.id),
      cap: {
        tokens: Number(row.cap_tokens),
        bytes: Number(row.cap_bytes),
        costNano: Number(row.cap_cost_nano),
      },
      spent: {
        tokens: Number(row.spent_tokens),
        bytes: Number(row.spent_bytes),
        costNano: Number(row.spent_cost_nano),
      },
      reserved: {
        tokens: Number(row.reserved_tokens),
        bytes: Number(row.reserved_bytes),
        costNano: Number(row.reserved_cost_nano),
      },
      peak: {
        tokens: Number(row.peak_tokens),
        bytes: Number(row.peak_bytes),
        costNano: Number(row.peak_cost_nano),
      },
      warningEmitted: Number(row.warning_emitted) === 1,
    };
  }

  createRun(id: string, projectId: string): void {
    this.runImmediate(() => {
      this.db
        .query(
          `INSERT INTO runs (id, project_id, state, active_ms, resumed_at_mono_ms)
           VALUES (?1, ?2, 'running', 0, ?3)`,
        )
        .run(id, projectId, performance.now());
    });
  }

  getRun(id: string): RunSnapshot {
    const row = this.db.query("SELECT * FROM runs WHERE id = ?1").get(id) as {
      id: string;
      project_id: string;
      state: RunState;
      active_ms: number;
      resumed_at_mono_ms: number | null;
    } | null;
    if (!row) throw new Error(`Unknown run ${id}`);
    let activeMs = row.active_ms;
    if (row.state === "running" && row.resumed_at_mono_ms !== null) {
      activeMs += performance.now() - row.resumed_at_mono_ms;
    }
    return { id: row.id, projectId: row.project_id, state: row.state, activeMs };
  }

  transitionRun(runId: string, next: RunState, trace: TraceContext): { ok: boolean; state: RunState } {
    const result = this.runImmediate(() => {
      const row = this.db.query("SELECT * FROM runs WHERE id = ?1").get(runId) as {
        id: string;
        project_id: string;
        state: RunState;
        active_ms: number;
        resumed_at_mono_ms: number | null;
      } | null;
      if (!row) throw new Error(`Unknown run ${runId}`);
      if (row.state === "stopped") {
        return { ok: false, state: "stopped" as RunState, projectId: row.project_id };
      }
      const now = performance.now();
      let activeMs = row.active_ms;
      let resumedAt: number | null = row.resumed_at_mono_ms;
      if (row.state === "running" && resumedAt !== null && (next === "paused" || next === "stopped")) {
        activeMs += now - resumedAt;
        resumedAt = null;
      } else if (row.state === "paused" && next === "running") {
        resumedAt = now;
      } else if (row.state === "paused" && next === "stopped") {
        resumedAt = null;
      }
      this.db
        .query("UPDATE runs SET state = ?1, active_ms = ?2, resumed_at_mono_ms = ?3 WHERE id = ?4")
        .run(next, activeMs, resumedAt, runId);

      if (next === "stopped") {
        this.db.query("UPDATE grants SET status = 'revoked' WHERE run_id = ?1 AND status = 'active'").run(runId);
      }
      return { ok: true, state: next, projectId: row.project_id };
    });

    if (result.ok) {
      this.sinks.recordEvent({
        trace,
        type: next === "paused" ? "run.paused" : next === "running" ? "run.resumed" : "run.stopped",
        project: result.projectId,
        run: runId,
      });
      if (this.canDeliverControl()) {
        for (const listener of this.controlListeners) {
          listener(runId, next);
        }
      }
    }
    return { ok: result.ok, state: result.state };
  }

  private checkAndEmitWarning(
    projId: string,
    runId: string,
    trace: TraceContext,
    cap: ResourceAmounts,
    total: ResourceAmounts,
    alreadyEmitted: boolean,
  ): boolean {
    if (alreadyEmitted) return false;
    const hitTokens = cap.tokens > 0 && total.tokens * 10 >= cap.tokens * 8;
    const hitBytes = cap.bytes > 0 && total.bytes * 10 >= cap.bytes * 8;
    const hitCost = cap.costNano > 0 && total.costNano * 10 >= cap.costNano * 8;
    if (hitTokens || hitBytes || hitCost) {
      this.db.query("UPDATE projects SET warning_emitted = 1 WHERE id = ?1").run(projId);
      this.sinks.recordEvent({
        trace,
        type: "budget.warning",
        project: projId,
        run: runId,
        level: "warn",
        detail: {
          tokens: `${total.tokens}/${cap.tokens}`,
          bytes: `${total.bytes}/${cap.bytes}`,
          costNano: `${total.costNano}/${cap.costNano}`,
        },
      });
      return true;
    }
    return false;
  }

  private updatePeaks(projId: string, total: ResourceAmounts, prevPeak: ResourceAmounts): void {
    const pt = Math.max(prevPeak.tokens, total.tokens);
    const pb = Math.max(prevPeak.bytes, total.bytes);
    const pc = Math.max(prevPeak.costNano, total.costNano);
    if (pt !== prevPeak.tokens || pb !== prevPeak.bytes || pc !== prevPeak.costNano) {
      this.db
        .query("UPDATE projects SET peak_tokens = ?1, peak_bytes = ?2, peak_cost_nano = ?3 WHERE id = ?4")
        .run(pt, pb, pc, projId);
    }
  }

  private checkInvariant(cap: ResourceAmounts, total: ResourceAmounts): void {
    if (total.tokens > cap.tokens || total.bytes > cap.bytes || total.costNano > cap.costNano) {
      this.overCapReservations += 1;
    }
  }

  private loadProjectRow(id: string): {
    cap: ResourceAmounts;
    spent: ResourceAmounts;
    reserved: ResourceAmounts;
    peak: ResourceAmounts;
    warningEmitted: boolean;
  } {
    const row = this.db.query("SELECT * FROM projects WHERE id = ?1").get(id) as Record<string, number> | null;
    if (!row) throw new Error(`Unknown project ${id}`);
    return {
      cap: { tokens: Number(row.cap_tokens), bytes: Number(row.cap_bytes), costNano: Number(row.cap_cost_nano) },
      spent: {
        tokens: Number(row.spent_tokens),
        bytes: Number(row.spent_bytes),
        costNano: Number(row.spent_cost_nano),
      },
      reserved: {
        tokens: Number(row.reserved_tokens),
        bytes: Number(row.reserved_bytes),
        costNano: Number(row.reserved_cost_nano),
      },
      peak: { tokens: Number(row.peak_tokens), bytes: Number(row.peak_bytes), costNano: Number(row.peak_cost_nano) },
      warningEmitted: Number(row.warning_emitted) === 1,
    };
  }

  private handleReserve(
    body: { idempotencyKey: string; projectId: string; runId: string; amount: ResourceAmounts },
    trace: TraceContext,
  ): { ok: true; replayed: boolean; warningTriggered: boolean } | { ok: false; code: ErrorCode } {
    assertSafe(body.amount);
    return this.runImmediate(() => {
      const existing = this.db
        .query("SELECT status, response_json FROM reservations WHERE idem_key = ?1")
        .get(body.idempotencyKey) as { status: string; response_json: string } | null;
      if (existing) {
        const parsed = JSON.parse(existing.response_json) as { ok: true; warningTriggered: boolean };
        return { ok: true, replayed: true, warningTriggered: parsed.warningTriggered };
      }

      const run = this.db.query("SELECT state FROM runs WHERE id = ?1").get(body.runId) as { state: RunState } | null;
      if (!run || run.state === "stopped") return { ok: false, code: "run_stopped" as ErrorCode };
      if (run.state === "paused") return { ok: false, code: "run_paused" as ErrorCode };

      const p = this.loadProjectRow(body.projectId);
      const nextTotal: ResourceAmounts = {
        tokens: p.spent.tokens + p.reserved.tokens + body.amount.tokens,
        bytes: p.spent.bytes + p.reserved.bytes + body.amount.bytes,
        costNano: p.spent.costNano + p.reserved.costNano + body.amount.costNano,
      };
      if (
        (p.cap.tokens > 0 && nextTotal.tokens > p.cap.tokens) ||
        (p.cap.bytes > 0 && nextTotal.bytes > p.cap.bytes) ||
        (p.cap.costNano > 0 && nextTotal.costNano > p.cap.costNano)
      ) {
        return { ok: false, code: "budget_exhausted" as ErrorCode };
      }

      this.db
        .query(
          `UPDATE projects
           SET reserved_tokens = reserved_tokens + ?1,
               reserved_bytes = reserved_bytes + ?2,
               reserved_cost_nano = reserved_cost_nano + ?3
           WHERE id = ?4`,
        )
        .run(body.amount.tokens, body.amount.bytes, body.amount.costNano, body.projectId);

      this.checkInvariant(p.cap, nextTotal);
      this.updatePeaks(body.projectId, nextTotal, p.peak);
      const warningTriggered = this.checkAndEmitWarning(
        body.projectId,
        body.runId,
        trace,
        p.cap,
        nextTotal,
        p.warningEmitted,
      );

      const response = { ok: true as const, replayed: false, warningTriggered };
      this.db
        .query(
          `INSERT INTO reservations (idem_key, project_id, run_id, tokens, bytes, cost_nano, status, response_json)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'reserved', ?7)`,
        )
        .run(
          body.idempotencyKey,
          body.projectId,
          body.runId,
          body.amount.tokens,
          body.amount.bytes,
          body.amount.costNano,
          JSON.stringify(response),
        );
      return response;
    });
  }

  private handleSettle(body: {
    idempotencyKey: string;
    actual: ResourceAmounts;
    status: "committed" | "aborted";
  }): { ok: true; replayed: boolean } | { ok: false; code: string } {
    assertSafe(body.actual);
    return this.runImmediate(() => {
      const existing = this.db
        .query("SELECT * FROM reservations WHERE idem_key = ?1")
        .get(body.idempotencyKey) as {
        idem_key: string;
        project_id: string;
        tokens: number;
        bytes: number;
        cost_nano: number;
        status: string;
      } | null;
      if (!existing) return { ok: false, code: "unknown_reservation" };
      if (existing.status !== "reserved") {
        return { ok: true, replayed: true };
      }

      const actTokens = Math.min(body.actual.tokens, existing.tokens);
      const actBytes = Math.min(body.actual.bytes, existing.bytes);
      const actCost = Math.min(body.actual.costNano, existing.cost_nano);

      this.db
        .query(
          `UPDATE projects
           SET reserved_tokens = reserved_tokens - ?1,
               reserved_bytes = reserved_bytes - ?2,
               reserved_cost_nano = reserved_cost_nano - ?3,
               spent_tokens = spent_tokens + ?4,
               spent_bytes = spent_bytes + ?5,
               spent_cost_nano = spent_cost_nano + ?6
           WHERE id = ?7`,
        )
        .run(existing.tokens, existing.bytes, existing.cost_nano, actTokens, actBytes, actCost, existing.project_id);

      this.db
        .query(
          `UPDATE reservations
           SET actual_tokens = ?1, actual_bytes = ?2, actual_cost_nano = ?3, status = ?4
           WHERE idem_key = ?5`,
        )
        .run(actTokens, actBytes, actCost, body.status, body.idempotencyKey);

      return { ok: true, replayed: false };
    });
  }

  private handleGrantAcquire(
    body: {
      projectId: string;
      runId: string;
      workerId: string;
      desired: ResourceAmounts;
      minimum: ResourceAmounts;
      ttlMs: number;
    },
    trace: TraceContext,
  ):
    | { ok: true; grantId: string; epoch: number; allowance: ResourceAmounts; ttlMs: number }
    | { ok: false; code: ErrorCode } {
    assertSafe(body.desired);
    assertSafe(body.minimum);
    return this.runImmediate(() => {
      const run = this.db.query("SELECT state FROM runs WHERE id = ?1").get(body.runId) as { state: RunState } | null;
      if (!run || run.state === "stopped") return { ok: false, code: "run_stopped" as ErrorCode };
      if (run.state === "paused") return { ok: false, code: "run_paused" as ErrorCode };

      const p = this.loadProjectRow(body.projectId);
      const availTokens = Math.max(0, p.cap.tokens - p.spent.tokens - p.reserved.tokens);
      const availBytes = Math.max(0, p.cap.bytes - p.spent.bytes - p.reserved.bytes);
      const availCost = Math.max(0, p.cap.costNano - p.spent.costNano - p.reserved.costNano);

      if (
        body.minimum.tokens > availTokens ||
        body.minimum.bytes > availBytes ||
        body.minimum.costNano > availCost
      ) {
        return { ok: false, code: "budget_exhausted" as ErrorCode };
      }

      const allowance: ResourceAmounts = {
        tokens: Math.min(body.desired.tokens, availTokens),
        bytes: Math.min(body.desired.bytes, availBytes),
        costNano: Math.min(body.desired.costNano, availCost),
      };

      const nextTotal: ResourceAmounts = {
        tokens: p.spent.tokens + p.reserved.tokens + allowance.tokens,
        bytes: p.spent.bytes + p.reserved.bytes + allowance.bytes,
        costNano: p.spent.costNano + p.reserved.costNano + allowance.costNano,
      };

      this.db
        .query(
          `UPDATE projects
           SET reserved_tokens = reserved_tokens + ?1,
               reserved_bytes = reserved_bytes + ?2,
               reserved_cost_nano = reserved_cost_nano + ?3
           WHERE id = ?4`,
        )
        .run(allowance.tokens, allowance.bytes, allowance.costNano, body.projectId);

      this.checkInvariant(p.cap, nextTotal);
      this.updatePeaks(body.projectId, nextTotal, p.peak);
      this.checkAndEmitWarning(body.projectId, body.runId, trace, p.cap, nextTotal, p.warningEmitted);

      const grantId = `g_${randomBytes(6).toString("hex")}`;
      const epoch = 1;
      const expiresAtMonoMs = performance.now() + body.ttlMs;
      this.db
        .query(
          `INSERT INTO grants (
             grant_id, project_id, run_id, worker_id, epoch,
             max_tokens, max_bytes, max_cost_nano, status, expires_at_mono_ms
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', ?9)`,
        )
        .run(
          grantId,
          body.projectId,
          body.runId,
          body.workerId,
          epoch,
          allowance.tokens,
          allowance.bytes,
          allowance.costNano,
          expiresAtMonoMs,
        );

      return { ok: true, grantId, epoch, allowance, ttlMs: body.ttlMs };
    });
  }

  private handleGrantReconcile(body: {
    grantId: string;
    usedItems: Array<{ idempotencyKey: string; actual: ResourceAmounts }>;
    release: boolean;
  }): { ok: true; replayedItems: number; appliedItems: number; runState: RunState } | { ok: false; code: string } {
    return this.runImmediate(() => {
      const grant = this.db.query("SELECT * FROM grants WHERE grant_id = ?1").get(body.grantId) as {
        grant_id: string;
        project_id: string;
        run_id: string;
        max_tokens: number;
        max_bytes: number;
        max_cost_nano: number;
        used_tokens: number;
        used_bytes: number;
        used_cost_nano: number;
        status: string;
      } | null;
      if (!grant) return { ok: false, code: "unknown_grant" };
      if (grant.status === "released") {
        const run = this.db.query("SELECT state FROM runs WHERE id = ?1").get(grant.run_id) as { state: RunState } | null;
        return { ok: true, replayedItems: body.usedItems.length, appliedItems: 0, runState: run?.state ?? "stopped" };
      }

      let deltaTokens = 0;
      let deltaBytes = 0;
      let deltaCost = 0;
      let replayedItems = 0;
      let appliedItems = 0;

      for (const item of body.usedItems) {
        assertSafe(item.actual);
        const exists = this.db
          .query("SELECT 1 FROM reservations WHERE idem_key = ?1")
          .get(item.idempotencyKey);
        if (exists) {
          replayedItems += 1;
          continue;
        }
        appliedItems += 1;
        deltaTokens += item.actual.tokens;
        deltaBytes += item.actual.bytes;
        deltaCost += item.actual.costNano;
        this.db
          .query(
            `INSERT INTO reservations (
               idem_key, project_id, run_id, tokens, bytes, cost_nano,
               actual_tokens, actual_bytes, actual_cost_nano, status, response_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?4, ?5, ?6, 'committed', '{}')`,
          )
          .run(
            item.idempotencyKey,
            grant.project_id,
            grant.run_id,
            item.actual.tokens,
            item.actual.bytes,
            item.actual.costNano,
          );
      }

      const newUsedTokens = Math.min(grant.max_tokens, grant.used_tokens + deltaTokens);
      const newUsedBytes = Math.min(grant.max_bytes, grant.used_bytes + deltaBytes);
      const newUsedCost = Math.min(grant.max_cost_nano, grant.used_cost_nano + deltaCost);
      const appliedTokens = newUsedTokens - grant.used_tokens;
      const appliedBytes = newUsedBytes - grant.used_bytes;
      const appliedCost = newUsedCost - grant.used_cost_nano;

      if (appliedTokens > 0 || appliedBytes > 0 || appliedCost > 0) {
        this.db
          .query(
            `UPDATE grants
             SET used_tokens = ?1, used_bytes = ?2, used_cost_nano = ?3
             WHERE grant_id = ?4`,
          )
          .run(newUsedTokens, newUsedBytes, newUsedCost, grant.grant_id);
        this.db
          .query(
            `UPDATE projects
             SET reserved_tokens = reserved_tokens - ?1,
                 reserved_bytes = reserved_bytes - ?2,
                 reserved_cost_nano = reserved_cost_nano - ?3,
                 spent_tokens = spent_tokens + ?1,
                 spent_bytes = spent_bytes + ?2,
                 spent_cost_nano = spent_cost_nano + ?3
             WHERE id = ?4`,
          )
          .run(appliedTokens, appliedBytes, appliedCost, grant.project_id);
      }

      if (body.release && grant.status !== "released") {
        const remTokens = grant.max_tokens - newUsedTokens;
        const remBytes = grant.max_bytes - newUsedBytes;
        const remCost = grant.max_cost_nano - newUsedCost;
        this.db
          .query(
            `UPDATE projects
             SET reserved_tokens = reserved_tokens - ?1,
                 reserved_bytes = reserved_bytes - ?2,
                 reserved_cost_nano = reserved_cost_nano - ?3
             WHERE id = ?4`,
          )
          .run(remTokens, remBytes, remCost, grant.project_id);
        this.db.query("UPDATE grants SET status = 'released' WHERE grant_id = ?1").run(grant.grant_id);
      }

      const run = this.db.query("SELECT state FROM runs WHERE id = ?1").get(grant.run_id) as { state: RunState } | null;
      return { ok: true, replayedItems, appliedItems, runState: run?.state ?? "stopped" };
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.rpcCount += 1;
    const url = req.url ?? "/";
    const trace = createTraceContext(
      typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined,
    );
    try {
      if (req.method === "POST" && url === "/reserve") {
        const body = await readJsonBody<{
          idempotencyKey: string;
          projectId: string;
          runId: string;
          amount: ResourceAmounts;
        }>(req);
        sendJson(res, 200, this.handleReserve(body, trace));
        return;
      }
      if (req.method === "POST" && url === "/settle") {
        const body = await readJsonBody<{
          idempotencyKey: string;
          actual: ResourceAmounts;
          status: "committed" | "aborted";
        }>(req);
        const result = this.handleSettle(body);
        if (this.dropNextSettleReply) {
          this.dropNextSettleReply = false;
          this.droppedSettleReplies += 1;
          // Destroy socket AFTER SQLite commit to simulate a lost reply.
          res.socket?.destroy();
          return;
        }
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && url === "/grant/acquire") {
        const body = await readJsonBody<{
          projectId: string;
          runId: string;
          workerId: string;
          desired: ResourceAmounts;
          minimum: ResourceAmounts;
          ttlMs: number;
        }>(req);
        sendJson(res, 200, this.handleGrantAcquire(body, trace));
        return;
      }
      if (req.method === "POST" && url === "/grant/reconcile") {
        const body = await readJsonBody<{
          grantId: string;
          usedItems: Array<{ idempotencyKey: string; actual: ResourceAmounts }>;
          release: boolean;
        }>(req);
        sendJson(res, 200, this.handleGrantReconcile(body));
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

export interface ReserveRequest {
  readonly idempotencyKey: string;
  readonly projectId: string;
  readonly runId: string;
  readonly amount: ResourceAmounts;
  readonly trace: TraceContext;
}

export type ReserveDecision =
  | { readonly ok: true; readonly replayed: boolean }
  | { readonly ok: false; readonly code: ErrorCode };

export interface SettleRequest {
  readonly idempotencyKey: string;
  readonly actual: ResourceAmounts;
  readonly status: "committed" | "aborted";
  readonly trace: TraceContext;
}

export interface BudgetClient {
  readonly arm: ArmName;
  readonly workerId: string;
  reserve(req: ReserveRequest): Promise<ReserveDecision>;
  settle(req: SettleRequest): Promise<void>;
  flushPending(): Promise<void>;
  releaseAll(): Promise<void>;
  onControlState(runId: string, state: RunState): void;
}

async function postJson<T>(
  url: string,
  body: unknown,
  trace: TraceContext,
  timeoutMs: number,
): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      traceparent: trace.traceparent,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** Arm A: per-call central reservations (2 HTTP RPCs per call). */
export class CentralReservationClient implements BudgetClient {
  readonly arm: ArmName = "central_reservation";
  private readonly pendingSettlements = new Map<string, SettleRequest>();
  private readonly runStates = new Map<string, RunState>();
  readonly settledReplays = { count: 0 };

  constructor(
    readonly workerId: string,
    private readonly ledgerOrigin: string,
    private readonly rpcTimeoutMs: number,
  ) {}

  onControlState(runId: string, state: RunState): void {
    this.runStates.set(runId, state);
  }

  async reserve(req: ReserveRequest): Promise<ReserveDecision> {
    const localState = this.runStates.get(req.runId);
    if (localState === "stopped") return { ok: false, code: "run_stopped" };
    if (localState === "paused") return { ok: false, code: "run_paused" };
    try {
      const resp = await postJson<
        { ok: true; replayed: boolean } | { ok: false; code: ErrorCode }
      >(
        `${this.ledgerOrigin}/reserve`,
        {
          idempotencyKey: req.idempotencyKey,
          projectId: req.projectId,
          runId: req.runId,
          amount: req.amount,
        },
        req.trace,
        this.rpcTimeoutMs,
      );
      return resp;
    } catch {
      return { ok: false, code: "budget_unavailable" };
    }
  }

  async settle(req: SettleRequest): Promise<void> {
    try {
      const resp = await postJson<{ ok: boolean; replayed?: boolean }>(
        `${this.ledgerOrigin}/settle`,
        {
          idempotencyKey: req.idempotencyKey,
          actual: req.actual,
          status: req.status,
        },
        req.trace,
        this.rpcTimeoutMs,
      );
      if (resp.replayed) this.settledReplays.count += 1;
      this.pendingSettlements.delete(req.idempotencyKey);
    } catch {
      this.pendingSettlements.set(req.idempotencyKey, req);
    }
  }

  async flushPending(): Promise<void> {
    const entries = [...this.pendingSettlements.values()];
    for (const req of entries) {
      await this.settle(req);
    }
  }

  async releaseAll(): Promise<void> {
    await this.flushPending();
  }
}

interface LocalGrant {
  readonly grantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly expiresAtMonoMs: number;
  remTokens: number;
  remBytes: number;
  remCostNano: number;
  inFlightCount: number;
  readonly usedItems: Array<{ idempotencyKey: string; actual: ResourceAmounts }>;
  released: boolean;
}

interface LocalReservation {
  readonly grantId: string;
  readonly reserved: ResourceAmounts;
  settled: boolean;
}

/** Arm B: bounded grants leased from central and debited locally. */
export class BoundedGrantClient implements BudgetClient {
  readonly arm: ArmName = "bounded_grant";
  private readonly activeGrants = new Map<string, LocalGrant>();
  private readonly retiredGrants: LocalGrant[] = [];
  private readonly allGrantsById = new Map<string, LocalGrant>();
  private readonly localReservations = new Map<string, LocalReservation>();
  private readonly runStates = new Map<string, RunState>();
  private readonly acquireLocks = new Map<string, Promise<void>>();
  readonly settledReplays = { count: 0 };

  constructor(
    readonly workerId: string,
    private readonly ledgerOrigin: string,
    private readonly rpcTimeoutMs: number,
    private readonly batch: ResourceAmounts,
    private readonly grantTtlMs: number,
  ) {}

  onControlState(runId: string, state: RunState): void {
    this.runStates.set(runId, state);
    if (state === "stopped") {
      for (const [key, grant] of this.activeGrants.entries()) {
        if (grant.runId === runId) {
          this.retiredGrants.push(grant);
          this.activeGrants.delete(key);
        }
      }
    }
  }

  private scopeKey(projectId: string, runId: string): string {
    return `${projectId}|${runId}`;
  }

  private tryDebitLocal(grant: LocalGrant, amount: ResourceAmounts): boolean {
    if (performance.now() >= grant.expiresAtMonoMs) return false;
    if (grant.remTokens < amount.tokens || grant.remBytes < amount.bytes || grant.remCostNano < amount.costNano) {
      return false;
    }
    grant.remTokens -= amount.tokens;
    grant.remBytes -= amount.bytes;
    grant.remCostNano -= amount.costNano;
    grant.inFlightCount += 1;
    return true;
  }

  async reserve(req: ReserveRequest): Promise<ReserveDecision> {
    const state = this.runStates.get(req.runId);
    if (state === "stopped") return { ok: false, code: "run_stopped" };
    if (state === "paused") return { ok: false, code: "run_paused" };

    const existing = this.localReservations.get(req.idempotencyKey);
    if (existing) {
      return { ok: true, replayed: true };
    }

    const key = this.scopeKey(req.projectId, req.runId);
    const current = this.activeGrants.get(key);
    if (current && this.tryDebitLocal(current, req.amount)) {
      this.localReservations.set(req.idempotencyKey, {
        grantId: current.grantId,
        reserved: req.amount,
        settled: false,
      });
      return { ok: true, replayed: false };
    }

    // Serialize grant refill per (project, run) on this worker.
    let errorResult: { ok: false; code: ErrorCode } | null = null;
    const prev = this.acquireLocks.get(key) ?? Promise.resolve();
    let releaseLock: () => void = () => {};
    const next = new Promise<void>((r) => {
      releaseLock = r;
    });
    this.acquireLocks.set(key, next);
    await prev;

    try {
      const recheckState = this.runStates.get(req.runId);
      if (recheckState === "stopped") return { ok: false, code: "run_stopped" };
      if (recheckState === "paused") return { ok: false, code: "run_paused" };

      const recheckExisting = this.localReservations.get(req.idempotencyKey);
      if (recheckExisting) return { ok: true, replayed: true };

      const g = this.activeGrants.get(key);
      if (g && this.tryDebitLocal(g, req.amount)) {
        this.localReservations.set(req.idempotencyKey, {
          grantId: g.grantId,
          reserved: req.amount,
          settled: false,
        });
        return { ok: true, replayed: false };
      }

      if (g) {
        // Retire insufficient/expired grant; only release unused remainder if nothing is in-flight on it.
        this.activeGrants.delete(key);
        this.retiredGrants.push(g);
        await this.tryReconcileGrant(g, g.inFlightCount === 0, req.trace);
      }

      const desired: ResourceAmounts = {
        tokens: Math.max(this.batch.tokens, req.amount.tokens),
        bytes: Math.max(this.batch.bytes, req.amount.bytes),
        costNano: Math.max(this.batch.costNano, req.amount.costNano),
      };

      const resp = await postJson<
        | { ok: true; grantId: string; epoch: number; allowance: ResourceAmounts; ttlMs: number }
        | { ok: false; code: ErrorCode }
      >(
        `${this.ledgerOrigin}/grant/acquire`,
        {
          projectId: req.projectId,
          runId: req.runId,
          workerId: this.workerId,
          desired,
          minimum: req.amount,
          ttlMs: this.grantTtlMs,
        },
        req.trace,
        this.rpcTimeoutMs,
      );

      if (!resp.ok) {
        errorResult = resp;
        return resp;
      }

      const newGrant: LocalGrant = {
        grantId: resp.grantId,
        projectId: req.projectId,
        runId: req.runId,
        expiresAtMonoMs: performance.now() + resp.ttlMs,
        remTokens: resp.allowance.tokens,
        remBytes: resp.allowance.bytes,
        remCostNano: resp.allowance.costNano,
        inFlightCount: 0,
        usedItems: [],
        released: false,
      };
      this.allGrantsById.set(newGrant.grantId, newGrant);
      if (!this.tryDebitLocal(newGrant, req.amount)) {
        this.retiredGrants.push(newGrant);
        await this.tryReconcileGrant(newGrant, true, req.trace);
        return { ok: false, code: "budget_exhausted" };
      }
      this.activeGrants.set(key, newGrant);
      this.localReservations.set(req.idempotencyKey, {
        grantId: newGrant.grantId,
        reserved: req.amount,
        settled: false,
      });
      return { ok: true, replayed: false };
    } catch {
      return errorResult ?? { ok: false, code: "budget_unavailable" };
    } finally {
      releaseLock();
    }
  }

  async settle(req: SettleRequest): Promise<void> {
    const res = this.localReservations.get(req.idempotencyKey);
    if (!res) return;
    if (res.settled) {
      this.settledReplays.count += 1;
      return;
    }
    res.settled = true;
    const grant = this.allGrantsById.get(res.grantId);
    if (!grant) return;

    grant.inFlightCount = Math.max(0, grant.inFlightCount - 1);
    const actTokens = Math.min(req.actual.tokens, res.reserved.tokens);
    const actBytes = Math.min(req.actual.bytes, res.reserved.bytes);
    const actCost = Math.min(req.actual.costNano, res.reserved.costNano);

    grant.remTokens += res.reserved.tokens - actTokens;
    grant.remBytes += res.reserved.bytes - actBytes;
    grant.remCostNano += res.reserved.costNano - actCost;
    if (actTokens > 0 || actBytes > 0 || actCost > 0) {
      grant.usedItems.push({
        idempotencyKey: req.idempotencyKey,
        actual: { tokens: actTokens, bytes: actBytes, costNano: actCost },
      });
    }
  }

  private async tryReconcileGrant(grant: LocalGrant, release: boolean, trace: TraceContext): Promise<void> {
    if (grant.released && grant.usedItems.length === 0) return;
    const canRelease = release && grant.inFlightCount === 0;
    const snapshot = grant.usedItems.slice();
    if (!canRelease && snapshot.length === 0) return;
    try {
      const resp = await postJson<{ ok: boolean; replayedItems?: number; runState?: RunState }>(
        `${this.ledgerOrigin}/grant/reconcile`,
        {
          grantId: grant.grantId,
          usedItems: snapshot,
          release: canRelease,
        },
        trace,
        this.rpcTimeoutMs,
      );
      if (resp.ok) {
        if (resp.replayedItems) this.settledReplays.count += resp.replayedItems;
        if (snapshot.length > 0) {
          const sentKeys = new Set(snapshot.map((i) => i.idempotencyKey));
          let writeIdx = 0;
          for (let i = 0; i < grant.usedItems.length; i += 1) {
            const item = grant.usedItems[i]!;
            if (!sentKeys.has(item.idempotencyKey)) {
              grant.usedItems[writeIdx] = item;
              writeIdx += 1;
            }
          }
          grant.usedItems.length = writeIdx;
        }
        if (canRelease) grant.released = true;
        if (resp.runState && resp.runState !== "running") {
          this.onControlState(grant.runId, resp.runState);
        }
      }
    } catch {
      // Retain items and retry on flushPending().
    }
  }

  async flushPending(): Promise<void> {
    const trace = createTraceContext();
    for (const grant of this.retiredGrants) {
      await this.tryReconcileGrant(grant, true, trace);
    }
    for (const grant of this.activeGrants.values()) {
      await this.tryReconcileGrant(grant, false, trace);
    }
  }

  async releaseAll(): Promise<void> {
    const trace = createTraceContext();
    for (const grant of this.retiredGrants) {
      await this.tryReconcileGrant(grant, true, trace);
    }
    for (const [key, grant] of [...this.activeGrants.entries()]) {
      await this.tryReconcileGrant(grant, true, trace);
      if (grant.released) this.activeGrants.delete(key);
    }
  }
}

/**
 * OpenAI-compatible model port (R48): contacts ONLY the exact configured endpoint.
 * Never silently falls back to another endpoint.
 */
class ModelPort {
  private readonly endpoints = new Map<string, string>();
  private readonly inFlightByRun = new Map<string, Set<AbortController>>();

  register(name: string, origin: string): void {
    this.endpoints.set(name, origin);
  }

  async probe(name: string): Promise<string[]> {
    const origin = this.endpoints.get(name);
    if (!origin) throw new Error(`Unknown model endpoint ${name}`);
    const res = await fetch(`${origin}/v1/models`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) throw new Error(`Probe failed: HTTP ${res.status}`);
    const json = (await res.json()) as { data: Array<{ id: string }> };
    return json.data.map((d) => d.id);
  }

  cancelRun(runId: string): void {
    const set = this.inFlightByRun.get(runId);
    if (!set) return;
    for (const ac of [...set]) {
      ac.abort();
    }
  }

  async chatCompletion(params: {
    endpointName: string;
    model: string;
    promptTokens: number;
    maxTokens: number;
    completionTokens?: number;
    delayMs?: number;
    idempotencyKey: string;
    projectId: string;
    runId: string;
    sessionId: string;
    trace: TraceContext;
    client: BudgetClient;
    pricing: PricingTable;
    sinks: ObservabilitySinks;
    signal?: AbortSignal;
  }): Promise<{ ok: true; totalTokens: number; replayed: boolean } | { ok: false; code: ErrorCode }> {
    const origin = this.endpoints.get(params.endpointName);
    if (!origin) throw new Error(`Unknown model endpoint ${params.endpointName}`);

    const estTokens = params.promptTokens + params.maxTokens;
    const estCost = params.pricing.priceModel(params.model, params.promptTokens, params.maxTokens);
    const estAmount: ResourceAmounts = {
      tokens: estTokens,
      bytes: 0,
      costNano: Number(estCost.costNanoUsd),
    };

    const decision = await params.client.reserve({
      idempotencyKey: params.idempotencyKey,
      projectId: params.projectId,
      runId: params.runId,
      amount: estAmount,
      trace: params.trace,
    });
    if (!decision.ok) {
      params.sinks.recordError({
        trace: params.trace,
        project: params.projectId,
        run: params.runId,
        session: params.sessionId,
        code: decision.code,
        detail: { endpoint: params.endpointName, model: params.model },
      });
      return decision;
    }

    if (decision.replayed) {
      return { ok: true, totalTokens: params.promptTokens + (params.completionTokens ?? params.maxTokens), replayed: true };
    }

    const ac = new AbortController();
    const onExternalAbort = () => ac.abort();
    if (params.signal) {
      if (params.signal.aborted) ac.abort();
      else params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let set = this.inFlightByRun.get(params.runId);
    if (!set) {
      set = new Set();
      this.inFlightByRun.set(params.runId, set);
    }
    set.add(ac);

    try {
      const res = await fetch(`${origin}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": params.idempotencyKey,
          traceparent: params.trace.traceparent,
        },
        body: JSON.stringify({
          model: params.model,
          prompt_tokens: params.promptTokens,
          max_tokens: params.maxTokens,
          completion_tokens: params.completionTokens ?? params.maxTokens,
          delay_ms: params.delayMs ?? 0,
        }),
        signal: AbortSignal.any([ac.signal, AbortSignal.timeout(5_000)]),
      });
      if (!res.ok) {
        await params.client.settle({
          idempotencyKey: params.idempotencyKey,
          actual: ZERO,
          status: "aborted",
          trace: params.trace,
        });
        params.sinks.recordError({
          trace: params.trace,
          project: params.projectId,
          run: params.runId,
          session: params.sessionId,
          code: "model_unavailable",
          detail: { endpoint: params.endpointName, status: res.status },
        });
        return { ok: false, code: "model_unavailable" };
      }
      const data = (await res.json()) as {
        usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      };
      const actCost = params.pricing.priceModel(
        params.model,
        data.usage.prompt_tokens,
        data.usage.completion_tokens,
      );
      await params.client.settle({
        idempotencyKey: params.idempotencyKey,
        actual: {
          tokens: data.usage.total_tokens,
          bytes: 0,
          costNano: Number(actCost.costNanoUsd),
        },
        status: "committed",
        trace: params.trace,
      });
      return { ok: true, totalTokens: data.usage.total_tokens, replayed: false };
    } catch {
      const cancelled = ac.signal.aborted;
      const code: ErrorCode = cancelled ? "request_cancelled" : "model_unavailable";
      await params.client.settle({
        idempotencyKey: params.idempotencyKey,
        actual: ZERO,
        status: "aborted",
        trace: params.trace,
      });
      params.sinks.recordError({
        trace: params.trace,
        project: params.projectId,
        run: params.runId,
        session: params.sessionId,
        code,
        detail: { endpoint: params.endpointName, model: params.model },
      });
      return { ok: false, code };
    } finally {
      set.delete(ac);
      params.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

interface ArmSuiteReport {
  readonly arm: ArmName;
  readonly pass: boolean;
  readonly scenarios: {
    readonly burst_admission: {
      readonly concurrentUnique: number;
      readonly concurrentDupes: number;
      readonly uniqueSucceeded: number;
      readonly dupesReplayed: number;
      readonly refused: number;
      readonly ledgerTokens: number;
      readonly serverTokens: number;
      readonly capTokens: number;
      readonly utilizationPct: number;
      readonly overCap: number;
      readonly doubleCharges: number;
      readonly exactMatch: boolean;
    };
    readonly concurrent_tokens_and_bytes: {
      readonly totalRequests: number;
      readonly ledgerTokens: number;
      readonly serverTokens: number;
      readonly ledgerBytes: number;
      readonly proxyForwardedBytes: number;
      readonly ledgerCostNano: number;
      readonly warningEmitted: boolean;
      readonly overCap: number;
      readonly exactMatch: boolean;
    };
    readonly warning_80_and_refuse_100: {
      readonly warningsBefore80: number;
      readonly warningsAt80To100: number;
      readonly warningCountTotal: number;
      readonly refusedAfter100: number;
      readonly upstreamCallsAfter100: number;
      readonly pass: boolean;
    };
    readonly pause_stop_cancel: {
      readonly pausedClockDriftMs: number;
      readonly refusedWhilePaused: number;
      readonly resumedSucceeded: boolean;
      readonly activeStopLatencyMs: number;
      readonly activeAbortedCount: number;
      readonly stopPausedSucceeded: boolean;
      readonly resumeAfterStopRefused: boolean;
      readonly reservedRemainingAfterStop: number;
      readonly ledgerTokens: number;
      readonly serverTokens: number;
      readonly pass: boolean;
    };
    readonly network_partition: {
      readonly armBehavior: string;
      readonly blackholeAttempts: number;
      readonly blackholeSucceeded: number;
      readonly blackholeRefused: number;
      readonly overCapDuringPartition: number;
      readonly partitionedStopBoundMs: number;
      readonly droppedSettleReplies: number;
      readonly doubleChargesAfterHeal: number;
      readonly ledgerTokensAfterHeal: number;
      readonly serverTokensAfterHeal: number;
      readonly pass: boolean;
    };
    readonly no_fallback_and_pricing: {
      readonly probePrimaryModels: number;
      readonly probeSecondaryModels: number;
      readonly primaryFailedUnavailable: number;
      readonly secondaryFallbackRequests: number;
      readonly exactModelPriced: boolean;
      readonly prefixSiblingUnpriced: boolean;
      readonly ledgerTokensCharged: number;
      readonly pass: boolean;
    };
    readonly trace_correlation: {
      readonly totalErrors: number;
      readonly matchedAcrossAll3: number;
      readonly mismatches: number;
      readonly traceparentPreserved: boolean;
      readonly prometheusSampleLines: number;
      readonly pass: boolean;
    };
    readonly overhead_bench: {
      readonly calls: number;
      readonly workers: number;
      readonly centralRpcs: number;
      readonly latency: PercentileStats;
      readonly throughputCallsPerSec: number;
    };
  };
  readonly totals: {
    readonly overCapReservations: number;
    readonly doubleCharges: number;
    readonly fallbackRequests: number;
    readonly traceMismatches: number;
    readonly maxCancelMs: number;
    readonly exactTotalsOk: boolean;
  };
}

function makeWorkers(
  arm: ArmName,
  count: number,
  ledgerOrigin: string,
  rpcTimeoutMs: number,
  batch: ResourceAmounts,
  grantTtlMs: number,
): BudgetClient[] {
  const workers: BudgetClient[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `w_${i}`;
    workers.push(
      arm === "central_reservation"
        ? new CentralReservationClient(id, ledgerOrigin, rpcTimeoutMs)
        : new BoundedGrantClient(id, ledgerOrigin, rpcTimeoutMs, batch, grantTtlMs),
    );
  }
  return workers;
}

async function runArm(arm: ArmName, scratchDir: string): Promise<ArmSuiteReport> {
  const sinks = new ObservabilitySinks(join(scratchDir, `${arm}-logs.ndjson`));
  const ledger = new CentralBudgetServer(join(scratchDir, `${arm}.sqlite`), sinks);
  const { port: ledgerPort } = await ledger.start();
  const partitionProxy = new TcpFaultProxy("127.0.0.1", ledgerPort);
  const { origin: ledgerProxyOrigin } = await partitionProxy.start();
  ledger.setControlDeliveryPredicate(() => partitionProxy.getStats().mode === "pass");

  const modelA = new ModelStubServer("model-a", ["exact-model-v1", "exact-model-v1-preview"]);
  const modelB = new ModelStubServer("model-b", ["exact-model-v1-mini"]);
  const originServer = new OriginStubServer();
  const meteredProxy = new MeteredProxyServer("proxy.resi-us");

  await Promise.all([modelA.start(), modelB.start(), originServer.start(), meteredProxy.start()]);

  const port = new ModelPort();
  port.register("primary", modelA.origin);
  port.register("secondary", modelB.origin);

  const pricing = new PricingTable();
  // $1.00 / 1M tokens = 1,000 nano-USD / token; $1.00 / MB (1e6 B) = 1,000 nano-USD / byte
  pricing.setModelRate("exact-model-v1", { inNanoUsdPerToken: 1_000n, outNanoUsdPerToken: 2_000n });
  pricing.setProxyRate("proxy.resi-us", { nanoUsdPerByte: 1_000n });

  const rpcTimeoutMs = 200;
  const grantTtlMs = 400;
  const defaultBatch: ResourceAmounts = { tokens: 1_000, bytes: 16_384, costNano: 20_000_000 };

  try {
    // ------------------------------------------------------------------
    // Scenario 1: burst_admission (100 concurrent unique + 20 dupes)
    // ------------------------------------------------------------------
    const s1Workers = makeWorkers(
      arm,
      10,
      ledgerProxyOrigin,
      rpcTimeoutMs,
      { tokens: 500, bytes: 0, costNano: 500 * 1_600 },
      grantTtlMs,
    );
    const s1Proj = "p_burst";
    const s1Run = "r_burst";
    // Each call: 40 prompt + 60 max = 100 tokens, cost = 40*1000 + 60*2000 = 160,000 nano-USD.
    // Cap = 5,000 tokens (50 calls exact) -> 50 succeed, 50 refuse (or fewer if fragmented).
    ledger.createProject(s1Proj, { tokens: 5_000, bytes: 0, costNano: 50 * 160_000 });
    ledger.createRun(s1Run, s1Proj);
    modelA.resetCounters();

    const burstTasks: Array<Promise<{ ok: boolean; replayed?: boolean; isDupe: boolean }>> = [];
    for (let i = 0; i < 100; i += 1) {
      const worker = s1Workers[i % s1Workers.length]!;
      const key = `burst_${i}`;
      burstTasks.push(
        port
          .chatCompletion({
            endpointName: "primary",
            model: "exact-model-v1",
            promptTokens: 40,
            maxTokens: 60,
            completionTokens: 60,
            delayMs: 5,
            idempotencyKey: key,
            projectId: s1Proj,
            runId: s1Run,
            sessionId: "s_burst",
            trace: createTraceContext(),
            client: worker,
            pricing,
            sinks,
          })
          .then((r) => ({ ok: r.ok, replayed: r.ok ? r.replayed : false, isDupe: false })),
      );
    }
    // 20 concurrent sticky-worker duplicate idempotency-key replays.
    for (let i = 0; i < 20; i += 1) {
      const worker = s1Workers[i % s1Workers.length]!;
      const key = `burst_${i}`;
      burstTasks.push(
        port
          .chatCompletion({
            endpointName: "primary",
            model: "exact-model-v1",
            promptTokens: 40,
            maxTokens: 60,
            completionTokens: 60,
            delayMs: 5,
            idempotencyKey: key,
            projectId: s1Proj,
            runId: s1Run,
            sessionId: "s_burst",
            trace: createTraceContext(),
            client: worker,
            pricing,
            sinks,
          })
          .then((r) => ({ ok: r.ok, replayed: r.ok ? r.replayed : false, isDupe: true })),
      );
    }
    const burstResults = await Promise.all(burstTasks);
    await Promise.all(s1Workers.map((w) => w.releaseAll()));

    const s1Snap = ledger.getProject(s1Proj);
    const s1ModelStats = modelA.getStats();
    const uniqueSucceeded = burstResults.filter((r) => !r.isDupe && r.ok).length;
    const dupesReplayed = burstResults.filter((r) => r.replayed).length;
    const s1Refused = burstResults.filter((r) => !r.isDupe && !r.ok).length;
    const s1DoubleCharges = Math.max(0, s1Snap.spent.tokens / 100 - s1ModelStats.committedRequests);
    const s1OverCap = Math.max(0, s1Snap.peak.tokens - 5_000, s1Snap.spent.tokens - 5_000);
    const s1ExactMatch = s1Snap.spent.tokens === s1ModelStats.totalTokens && s1Snap.reserved.tokens === 0;

    // ------------------------------------------------------------------
    // Scenario 2: concurrent_tokens_and_bytes (50 model + 50 proxy = 100)
    // ------------------------------------------------------------------
    const s2Workers = makeWorkers(arm, 10, ledgerProxyOrigin, rpcTimeoutMs, defaultBatch, grantTtlMs);
    const s2Proj = "p_mixed";
    const s2Run = "r_mixed";
    // Model: 50 calls * (40+60=100 tok, 160k nano) = 5,000 tok, 8M nano. Cap = 4,000 tok.
    // Proxy: 50 calls * 4,096 B = 204,800 B. Cap = 102,400 B (100 KiB = 100 blocks of 1 KiB).
    ledger.createProject(s2Proj, { tokens: 4_000, bytes: 102_400, costNano: 200_000_000 });
    ledger.createRun(s2Run, s2Proj);
    modelA.resetCounters();
    meteredProxy.resetCounters();
    originServer.resetCounters();

    let proxyGateCounter = 0;
    meteredProxy.setGate(async (gReq) => {
      const w = s2Workers[proxyGateCounter++ % s2Workers.length]!;
      const cost = pricing.priceProxy(gReq.proxyName, gReq.bytes);
      const amount: ResourceAmounts = { tokens: 0, bytes: gReq.bytes, costNano: Number(cost.costNanoUsd) };
      const dec = await w.reserve({
        idempotencyKey: gReq.idempotencyKey,
        projectId: gReq.project,
        runId: gReq.run,
        amount,
        trace: gReq.trace,
      });
      if (!dec.ok) {
        sinks.recordError({
          trace: gReq.trace,
          project: gReq.project,
          run: gReq.run,
          session: gReq.session,
          code: dec.code,
          detail: { proxy: gReq.proxyName, bytes: gReq.bytes },
        });
        return dec;
      }
      return {
        ok: true,
        commit: async (actualBytes: number) => {
          const actCost = pricing.priceProxy(gReq.proxyName, actualBytes);
          await w.settle({
            idempotencyKey: gReq.idempotencyKey,
            actual: { tokens: 0, bytes: actualBytes, costNano: Number(actCost.costNanoUsd) },
            status: actualBytes > 0 ? "committed" : "aborted",
            trace: gReq.trace,
          });
        },
      };
    });

    const mixedTasks: Array<Promise<unknown>> = [];
    for (let i = 0; i < 50; i += 1) {
      const w = s2Workers[i % s2Workers.length]!;
      mixedTasks.push(
        port.chatCompletion({
          endpointName: "primary",
          model: "exact-model-v1",
          promptTokens: 40,
          maxTokens: 60,
          completionTokens: 50, // actual < max to verify refund of unused 10 tokens!
          idempotencyKey: `mix_m_${i}`,
          projectId: s2Proj,
          runId: s2Run,
          sessionId: "s_mixed",
          trace: createTraceContext(),
          client: w,
          pricing,
          sinks,
        }),
      );
    }
    for (let i = 0; i < 50; i += 1) {
      const trace = createTraceContext();
      mixedTasks.push(
        fetch(`${meteredProxy.origin}/?target=${encodeURIComponent(`${originServer.origin}/bytes?n=4096`)}`, {
          headers: {
            "x-project-id": s2Proj,
            "x-run-id": s2Run,
            "x-session-id": "s_mixed",
            "idempotency-key": `mix_p_${i}`,
            traceparent: trace.traceparent,
          },
        })
          .then((r) => r.arrayBuffer())
          .catch(() => new ArrayBuffer(0)),
      );
    }
    await Promise.all(mixedTasks);
    await Promise.all(s2Workers.map((w) => w.releaseAll()));

    const s2Snap = ledger.getProject(s2Proj);
    const s2ModelStats = modelA.getStats();
    const s2ProxyStats = meteredProxy.getStats();
    const s2OverCap = Math.max(
      0,
      s2Snap.peak.tokens - 4_000,
      s2Snap.peak.bytes - 102_400,
      s2Snap.spent.tokens - 4_000,
      s2Snap.spent.bytes - 102_400,
    );
    const s2ExactMatch =
      s2Snap.spent.tokens === s2ModelStats.totalTokens &&
      s2Snap.spent.bytes === s2ProxyStats.forwardedBytes &&
      s2Snap.reserved.tokens === 0 &&
      s2Snap.reserved.bytes === 0;

    // ------------------------------------------------------------------
    // Scenario 3: warning_80_and_refuse_100 (stepped 0% -> 120%)
    // ------------------------------------------------------------------
    const s3Worker = makeWorkers(
      arm,
      1,
      ledgerProxyOrigin,
      rpcTimeoutMs,
      { tokens: 100, bytes: 0, costNano: 160_000 }, // 10% grant chunk for exact stepped threshold test
      grantTtlMs,
    )[0]!;
    const s3Proj = "p_warn";
    const s3Run = "r_warn";
    ledger.createProject(s3Proj, { tokens: 1_000, bytes: 0, costNano: 10 * 160_000 });
    ledger.createRun(s3Run, s3Proj);
    modelA.resetCounters();

    let warningsBefore80 = 0;
    let warningsAt80To100 = 0;
    let refusedAfter100 = 0;
    let upstreamAt100 = 0;
    const countWarningsFor = (proj: string) =>
      sinks.events.filter((e) => e.project === proj && e.type === "budget.warning").length;

    for (let step = 1; step <= 12; step += 1) {
      const before = countWarningsFor(s3Proj);
      const r = await port.chatCompletion({
        endpointName: "primary",
        model: "exact-model-v1",
        promptTokens: 40,
        maxTokens: 60,
        completionTokens: 60,
        idempotencyKey: `warn_${step}`,
        projectId: s3Proj,
        runId: s3Run,
        sessionId: "s_warn",
        trace: createTraceContext(),
        client: s3Worker,
        pricing,
        sinks,
      });
      const after = countWarningsFor(s3Proj);
      const delta = after - before;
      if (step < 8) warningsBefore80 += delta;
      else if (step <= 10) warningsAt80To100 += delta;
      if (step === 10) upstreamAt100 = modelA.getStats().totalRequests;
      if (step > 10 && !r.ok && r.code === "budget_exhausted") refusedAfter100 += 1;
    }
    await s3Worker.releaseAll();
    const warningCountTotal = countWarningsFor(s3Proj);
    const upstreamCallsAfter100 = modelA.getStats().totalRequests - upstreamAt100;
    const s3Pass =
      warningsBefore80 === 0 &&
      warningsAt80To100 === 1 &&
      warningCountTotal === 1 &&
      refusedAfter100 === 2 &&
      upstreamCallsAfter100 === 0;

    // ------------------------------------------------------------------
    // Scenario 4: pause_stop_cancel (pause clock, active stop <=2s, stop paused)
    // ------------------------------------------------------------------
    const s4Workers = makeWorkers(arm, 4, ledgerProxyOrigin, rpcTimeoutMs, defaultBatch, grantTtlMs);
    const unsubControl = s4Workers.map((w) =>
      ledger.onControl((runId, state) => {
        w.onControlState(runId, state);
        if (state === "stopped") port.cancelRun(runId);
      }),
    );

    const s4Proj = "p_ctrl";
    const s4RunA = "r_ctrl_active";
    const s4RunB = "r_ctrl_paused";
    ledger.createProject(s4Proj, { tokens: 100_000, bytes: 0, costNano: 200_000_000 });
    ledger.createRun(s4RunA, s4Proj);
    ledger.createRun(s4RunB, s4Proj);
    modelA.resetCounters();

    // Pause r_ctrl_paused and verify budget clock pauses and new calls are refused.
    await Bun.sleep(20);
    ledger.transitionRun(s4RunB, "paused", createTraceContext());
    const activeAtPause = ledger.getRun(s4RunB).activeMs;
    await Bun.sleep(60);
    const activeAfterPauseWait = ledger.getRun(s4RunB).activeMs;
    const pausedClockDriftMs = Math.round((activeAfterPauseWait - activeAtPause) * 1000) / 1000;

    let refusedWhilePaused = 0;
    for (let i = 0; i < 3; i += 1) {
      const r = await port.chatCompletion({
        endpointName: "primary",
        model: "exact-model-v1",
        promptTokens: 40,
        maxTokens: 60,
        idempotencyKey: `paused_${i}`,
        projectId: s4Proj,
        runId: s4RunB,
        sessionId: "s_ctrl",
        trace: createTraceContext(),
        client: s4Workers[0]!,
        pricing,
        sinks,
      });
      if (!r.ok && r.code === "run_paused") refusedWhilePaused += 1;
    }

    // Resume briefly, verify 1 call succeeds, then pause again and stop a paused run.
    ledger.transitionRun(s4RunB, "running", createTraceContext());
    const resumedRes = await port.chatCompletion({
      endpointName: "primary",
      model: "exact-model-v1",
      promptTokens: 40,
      maxTokens: 60,
      idempotencyKey: "resumed_1",
      projectId: s4Proj,
      runId: s4RunB,
      sessionId: "s_ctrl",
      trace: createTraceContext(),
      client: s4Workers[0]!,
      pricing,
      sinks,
    });
    ledger.transitionRun(s4RunB, "paused", createTraceContext());
    const stopPausedRes = ledger.transitionRun(s4RunB, "stopped", createTraceContext());
    const resumeAfterStopRes = ledger.transitionRun(s4RunB, "running", createTraceContext());

    // Launch 20 slow concurrent calls (2,500 ms each) on r_ctrl_active, then stop!
    const slowTasks = Array.from({ length: 20 }, (_, i) =>
      port.chatCompletion({
        endpointName: "primary",
        model: "exact-model-v1",
        promptTokens: 40,
        maxTokens: 60,
        delayMs: 2_500,
        idempotencyKey: `slow_${i}`,
        projectId: s4Proj,
        runId: s4RunA,
        sessionId: "s_ctrl",
        trace: createTraceContext(),
        client: s4Workers[i % s4Workers.length]!,
        pricing,
        sinks,
      }),
    );
    await Bun.sleep(60); // let all 20 reservations enter in-flight
    const stopT0 = performance.now();
    ledger.transitionRun(s4RunA, "stopped", createTraceContext());
    const slowResults = await Promise.all(slowTasks);
    const activeStopLatencyMs = Math.round((performance.now() - stopT0) * 1000) / 1000;
    await Promise.all(s4Workers.map((w) => w.releaseAll()));
    for (const u of unsubControl) u();

    const s4Snap = ledger.getProject(s4Proj);
    const s4ModelStats = modelA.getStats();
    const activeAbortedCount = slowResults.filter((r) => !r.ok).length;
    const s4Pass =
      pausedClockDriftMs === 0 &&
      refusedWhilePaused === 3 &&
      resumedRes.ok &&
      activeStopLatencyMs <= 2_000 &&
      activeAbortedCount === 20 &&
      stopPausedRes.ok &&
      !resumeAfterStopRes.ok &&
      s4Snap.reserved.tokens === 0 &&
      s4Snap.spent.tokens === s4ModelStats.totalTokens;

    // ------------------------------------------------------------------
    // Scenario 5: network_partition (blackhole + dropped settle reply)
    // ------------------------------------------------------------------
    const s5Workers = makeWorkers(
      arm,
      4,
      ledgerProxyOrigin,
      150,
      { tokens: 300, bytes: 0, costNano: 300 * 1_600 }, // 3 calls per worker grant
      grantTtlMs,
    );
    const unsubS5 = s5Workers.map((w) => ledger.onControl((runId, state) => w.onControlState(runId, state)));
    const s5Proj = "p_part";
    const s5Run = "r_part";
    ledger.createProject(s5Proj, { tokens: 2_000, bytes: 0, costNano: 20 * 160_000 });
    ledger.createRun(s5Run, s5Proj);
    modelA.resetCounters();

    // Warm up 1 call per worker so Arm B holds local grants before partition.
    await Promise.all(
      s5Workers.map((w, i) =>
        port.chatCompletion({
          endpointName: "primary",
          model: "exact-model-v1",
          promptTokens: 40,
          maxTokens: 60,
          idempotencyKey: `part_warm_${i}`,
          projectId: s5Proj,
          runId: s5Run,
          sessionId: "s_part",
          trace: createTraceContext(),
          client: w,
          pricing,
          sinks,
        }),
      ),
    );

    // Inject dropped settle reply for Arm A before partition (lost-reply idempotency test).
    if (arm === "central_reservation") {
      ledger.armDropNextSettleReply();
      await port.chatCompletion({
        endpointName: "primary",
        model: "exact-model-v1",
        promptTokens: 40,
        maxTokens: 60,
        idempotencyKey: "part_lost_settle",
        projectId: s5Proj,
        runId: s5Run,
        sessionId: "s_part",
        trace: createTraceContext(),
        client: s5Workers[0]!,
        pricing,
        sinks,
      });
    }

    // Engage real TCP blackhole between workers and central ledger!
    partitionProxy.setMode("blackhole");
    const blackholeTasks = Array.from({ length: 40 }, (_, i) =>
      port.chatCompletion({
        endpointName: "primary",
        model: "exact-model-v1",
        promptTokens: 40,
        maxTokens: 60,
        idempotencyKey: `part_bh_${i}`,
        projectId: s5Proj,
        runId: s5Run,
        sessionId: "s_part",
        trace: createTraceContext(),
        client: s5Workers[i % s5Workers.length]!,
        pricing,
        sinks,
      }),
    );
    const blackholeResults = await Promise.all(blackholeTasks);
    const blackholeSucceeded = blackholeResults.filter((r) => r.ok).length;
    const blackholeRefused = blackholeResults.filter((r) => !r.ok).length;

    // Issue STOP while partitioned, wait for grant TTL to expire (Arm B), verify post-TTL fails closed.
    const partStopT0 = performance.now();
    ledger.transitionRun(s5Run, "stopped", createTraceContext());
    if (arm === "bounded_grant") {
      await Bun.sleep(grantTtlMs + 30);
    }
    const postTtlRes = await port.chatCompletion({
      endpointName: "primary",
      model: "exact-model-v1",
      promptTokens: 40,
      maxTokens: 60,
      idempotencyKey: "part_post_ttl",
      projectId: s5Proj,
      runId: s5Run,
      sessionId: "s_part",
      trace: createTraceContext(),
      client: s5Workers[0]!,
      pricing,
      sinks,
    });
    const partitionedStopBoundMs = Math.round((performance.now() - partStopT0) * 1000) / 1000;

    // Heal partition (reset stalled blackhole sockets, then pass) and flush/reconcile!
    partitionProxy.setMode("reset");
    partitionProxy.setMode("pass");
    await Promise.all(s5Workers.map((w) => w.releaseAll()));
    for (const u of unsubS5) u();

    const s5Snap = ledger.getProject(s5Proj);
    const s5ModelStats = modelA.getStats();
    const s5OverCap = Math.max(0, s5Snap.peak.tokens - 2_000, s5Snap.spent.tokens - 2_000);
    const s5DoubleCharges = Math.max(0, s5Snap.spent.tokens / 100 - s5ModelStats.committedRequests);
    const s5Pass =
      s5OverCap === 0 &&
      s5DoubleCharges === 0 &&
      !postTtlRes.ok &&
      partitionedStopBoundMs <= 2_000 &&
      s5Snap.spent.tokens === s5ModelStats.totalTokens &&
      s5Snap.reserved.tokens === 0 &&
      (arm === "central_reservation" ? blackholeSucceeded === 0 : blackholeSucceeded <= 8);

    // ------------------------------------------------------------------
    // Scenario 6: no_fallback_and_pricing (R48 + R54)
    // ------------------------------------------------------------------
    const s6Worker = makeWorkers(arm, 1, ledgerProxyOrigin, rpcTimeoutMs, defaultBatch, grantTtlMs)[0]!;
    const s6Proj = "p_nofallback";
    const s6Run = "r_nofallback";
    ledger.createProject(s6Proj, { tokens: 10_000, bytes: 0, costNano: 50_000_000 });
    ledger.createRun(s6Run, s6Proj);
    modelA.resetCounters();
    modelB.resetCounters();

    const probeA = await port.probe("primary");
    const probeB = await port.probe("secondary");
    await modelA.stop(); // Shut down primary model endpoint!

    let primaryFailedUnavailable = 0;
    const customTraceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    for (let i = 0; i < 10; i += 1) {
      const r = await port.chatCompletion({
        endpointName: "primary",
        model: "exact-model-v1",
        promptTokens: 40,
        maxTokens: 60,
        idempotencyKey: `nf_${i}`,
        projectId: s6Proj,
        runId: s6Run,
        sessionId: "s_nf",
        trace: i === 0 ? createTraceContext(customTraceparent) : createTraceContext(),
        client: s6Worker,
        pricing,
        sinks,
      });
      if (!r.ok && r.code === "model_unavailable") primaryFailedUnavailable += 1;
    }
    await s6Worker.releaseAll();

    const s6Snap = ledger.getProject(s6Proj);
    const secondaryFallbackRequests = modelB.getStats().totalRequests;
    const exactPriced = pricing.priceModel("exact-model-v1", 10, 10);
    const prefixSibling = pricing.priceModel("exact-model-v1-preview", 10, 10);
    const s6Pass =
      probeA.length === 2 &&
      probeB.length === 1 &&
      primaryFailedUnavailable === 10 &&
      secondaryFallbackRequests === 0 &&
      !exactPriced.unpriced &&
      prefixSibling.unpriced &&
      s6Snap.spent.tokens === 0 &&
      s6Snap.reserved.tokens === 0;

    // Restart modelA for overhead bench (re-register new port).
    await modelA.start();
    port.register("primary", modelA.origin);

    // ------------------------------------------------------------------
    // Scenario 7: trace_correlation (verify ALL errors across 3 sinks)
    // ------------------------------------------------------------------
    const corr = sinks.verifyErrorTraceCorrelation();
    const promText = sinks.renderPrometheus();
    const traceparentPreserved = sinks.logs.some(
      (l) => l.trace_id === "4bf92f3577b34da6a3ce929d0e0e4736" && l.code === "model_unavailable",
    );
    const s7Pass = corr.totalErrors > 0 && corr.mismatches === 0 && traceparentPreserved;

    // ------------------------------------------------------------------
    // Scenario 8: overhead_bench (500 calls across 10 workers, 0 ms stub)
    // ------------------------------------------------------------------
    const s8Workers = makeWorkers(
      arm,
      10,
      ledgerProxyOrigin,
      rpcTimeoutMs,
      { tokens: 5_000, bytes: 0, costNano: 5_000 * 1_600 }, // 50 calls/grant
      5_000,
    );
    const s8Proj = "p_bench";
    const s8Run = "r_bench";
    ledger.createProject(s8Proj, { tokens: 1_000_000, bytes: 0, costNano: 2_000_000_000 });
    ledger.createRun(s8Run, s8Proj);
    ledger.resetRpcCount();
    const latencies: number[] = [];
    const benchT0 = performance.now();
    await Promise.all(
      Array.from({ length: 10 }, async (_, wi) => {
        const w = s8Workers[wi]!;
        for (let j = 0; j < 50; j += 1) {
          const t0 = performance.now();
          await port.chatCompletion({
            endpointName: "primary",
            model: "exact-model-v1",
            promptTokens: 40,
            maxTokens: 60,
            delayMs: 0,
            idempotencyKey: `bench_${wi}_${j}`,
            projectId: s8Proj,
            runId: s8Run,
            sessionId: "s_bench",
            trace: createTraceContext(),
            client: w,
            pricing,
            sinks,
          });
          latencies.push(performance.now() - t0);
        }
      }),
    );
    const benchElapsedSec = (performance.now() - benchT0) / 1000;
    const centralRpcs = ledger.getStats().rpcCount;
    await Promise.all(s8Workers.map((w) => w.releaseAll()));

    const ledgerStats = ledger.getStats();
    const totalOverCap = ledgerStats.overCapReservations + s1OverCap + s2OverCap + s5OverCap;
    const totalDoubleCharges = s1DoubleCharges + s5DoubleCharges;
    const exactTotalsOk = s1ExactMatch && s2ExactMatch && s4Snap.spent.tokens === s4ModelStats.totalTokens && s5Snap.spent.tokens === s5ModelStats.totalTokens;
    const maxCancelMs = Math.max(activeStopLatencyMs, partitionedStopBoundMs);
    const overallPass =
      totalOverCap === 0 &&
      totalDoubleCharges === 0 &&
      exactTotalsOk &&
      s3Pass &&
      s4Pass &&
      s5Pass &&
      s6Pass &&
      s7Pass &&
      maxCancelMs <= 2_000;

    return {
      arm,
      pass: overallPass,
      scenarios: {
        burst_admission: {
          concurrentUnique: 100,
          concurrentDupes: 20,
          uniqueSucceeded,
          dupesReplayed,
          refused: s1Refused,
          ledgerTokens: s1Snap.spent.tokens,
          serverTokens: s1ModelStats.totalTokens,
          capTokens: 5_000,
          utilizationPct: Math.round((s1Snap.spent.tokens / 5_000) * 10000) / 100,
          overCap: s1OverCap,
          doubleCharges: s1DoubleCharges,
          exactMatch: s1ExactMatch,
        },
        concurrent_tokens_and_bytes: {
          totalRequests: 100,
          ledgerTokens: s2Snap.spent.tokens,
          serverTokens: s2ModelStats.totalTokens,
          ledgerBytes: s2Snap.spent.bytes,
          proxyForwardedBytes: s2ProxyStats.forwardedBytes,
          ledgerCostNano: s2Snap.spent.costNano,
          warningEmitted: s2Snap.warningEmitted,
          overCap: s2OverCap,
          exactMatch: s2ExactMatch,
        },
        warning_80_and_refuse_100: {
          warningsBefore80,
          warningsAt80To100,
          warningCountTotal,
          refusedAfter100,
          upstreamCallsAfter100,
          pass: s3Pass,
        },
        pause_stop_cancel: {
          pausedClockDriftMs,
          refusedWhilePaused,
          resumedSucceeded: resumedRes.ok,
          activeStopLatencyMs,
          activeAbortedCount,
          stopPausedSucceeded: stopPausedRes.ok,
          resumeAfterStopRefused: !resumeAfterStopRes.ok,
          reservedRemainingAfterStop: s4Snap.reserved.tokens,
          ledgerTokens: s4Snap.spent.tokens,
          serverTokens: s4ModelStats.totalTokens,
          pass: s4Pass,
        },
        network_partition: {
          armBehavior:
            arm === "central_reservation"
              ? "fail-closed immediately (0 spend during partition)"
              : "bounded local spend up to held grant ceiling, fail-closed on exhaustion/TTL",
          blackholeAttempts: 40,
          blackholeSucceeded,
          blackholeRefused,
          overCapDuringPartition: s5OverCap,
          partitionedStopBoundMs,
          droppedSettleReplies: ledgerStats.droppedSettleReplies,
          doubleChargesAfterHeal: s5DoubleCharges,
          ledgerTokensAfterHeal: s5Snap.spent.tokens,
          serverTokensAfterHeal: s5ModelStats.totalTokens,
          pass: s5Pass,
        },
        no_fallback_and_pricing: {
          probePrimaryModels: probeA.length,
          probeSecondaryModels: probeB.length,
          primaryFailedUnavailable,
          secondaryFallbackRequests,
          exactModelPriced: !exactPriced.unpriced,
          prefixSiblingUnpriced: prefixSibling.unpriced,
          ledgerTokensCharged: s6Snap.spent.tokens,
          pass: s6Pass,
        },
        trace_correlation: {
          totalErrors: corr.totalErrors,
          matchedAcrossAll3: corr.matchedAcrossAll3,
          mismatches: corr.mismatches,
          traceparentPreserved,
          prometheusSampleLines: promText.trim().split("\n").length,
          pass: s7Pass,
        },
        overhead_bench: {
          calls: 500,
          workers: 10,
          centralRpcs,
          latency: computePercentiles(latencies),
          throughputCallsPerSec: Math.round((500 / benchElapsedSec) * 100) / 100,
        },
      },
      totals: {
        overCapReservations: totalOverCap,
        doubleCharges: totalDoubleCharges,
        fallbackRequests: secondaryFallbackRequests,
        traceMismatches: corr.mismatches,
        maxCancelMs,
        exactTotalsOk,
      },
    };
  } finally {
    await Promise.allSettled([
      modelA.stop(),
      modelB.stop(),
      originServer.stop(),
      meteredProxy.stop(),
      partitionProxy.close(),
      ledger.stop(),
    ]);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let outJson: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out-json" && args[i + 1]) {
      outJson = args[i + 1] ?? null;
      i += 1;
    }
  }

  const scratchDir = mkdtempSync(join(tmpdir(), "belljar-p13-"));
  const loadStart = loadavg().map((v) => Math.round(v * 100) / 100);
  try {
    const central = await runArm("central_reservation", scratchDir);
    const bounded = await runArm("bounded_grant", scratchDir);
    const loadEnd = loadavg().map((v) => Math.round(v * 100) / 100);
    const report = {
      probe: "P13",
      timestamp: new Date().toISOString(),
      bunVersion: Bun.version,
      platform: `${process.platform}/${process.arch}`,
      loadavg: { start: loadStart, end: loadEnd },
      arms: { central_reservation: central, bounded_grant: bounded },
    };
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (outJson) {
      writeFileSync(outJson, json, "utf8");
    }
    process.stdout.write(json);
    if (!central.pass || !bounded.pass) {
      process.exitCode = 1;
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
