// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  type AccessAuditLog,
  CATALOG_VERSION,
  CatalogDispatcher,
  canonicalWireJson,
  catalogRightsForControl,
  isCatalogOpName,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { AUTOMATION } from "@belljar/engine/internal";
import { type RuntimeSession, runtimeCatalogHandlers } from "@belljar/runtime";
import { type DurableActParams, runDurableAct } from "./effect-gate.ts";
import {
  attachPreencodedJson,
  DaemonHttpError,
  getPreencodedJson,
  mapRuntimeErrorToHttp,
} from "./op-errors.ts";
import { jsonBytes, StateViewMemo, sameCursor } from "./state-view.ts";

export { buildBoundedStateView } from "./state-view.ts";
export { attachPreencodedJson, DaemonHttpError, getPreencodedJson, mapRuntimeErrorToHttp };

const runtimeCatalogDispatcher = new CatalogDispatcher(runtimeCatalogHandlers);

const READ_ALLOWED_OPS = new Set<Contracts.OpName>([
  "snapshot",
  "watch",
  "exportApiSpec",
  "prepareReceipt",
  "handoffDetect",
  "handoffExport",
  "controlQueryText",
  "controlWaitForSelector",
  "controlScreenshot",
  "controlPdf",
  "controlTrace",
  "tabList",
]);

const FULL_ONLY_OPS = new Set<Contracts.OpName>(["controlEvaluateIsolated"]);

export type DurableOp = Pick<DurableActParams, "store" | "project" | "run" | "writer">;

const STATEFUL_SERIALIZED_OPS = new Set<Contracts.OpName>([
  "goto",
  "snapshot",
  "act",
  "run",
  "handoffPause",
  "handoffResume",
  "handoffCancel",
  "handoffImport",
  "controlEvaluateIsolated",
  "tabOpen",
  "tabSwitch",
  "tabClose",
]);

const STATE_VIEW_OPS = new Set<Contracts.OpName>(["goto", "act", "run", "tabOpen", "tabSwitch", "tabClose"]);
const INLINE_STATE_VIEW_BYTES = 2 * 1024 * 1024;
const TRACE_STATE_VIEW_BYTES = 6 * 1024 * 1024;

interface CachedOpEntry {
  argsHash: string;
  byteSize: number;
  promise?: Promise<Contracts.OpReply>;
  completed?: Contracts.OpReply;
  completedAtMs?: number;
}

export interface LeaseOpLaneOptions {
  maxQueued?: number;
  maxCacheBytes?: number;
  maxOutputBytes?: number;
}

export class LeaseOpLane {
  private active = false;
  private readonly queue: Array<() => void> = [];
  private readonly cache = new Map<string, CachedOpEntry>();
  private cacheBytes = 0;
  private metaSeq = 0;
  private closed = false;
  private readonly stateMemo = new StateViewMemo();
  private readonly maxQueued: number;
  private readonly maxCacheBytes: number;
  private readonly maxOutputBytes: number;

  constructor(options: LeaseOpLaneOptions = {}) {
    this.maxQueued = options.maxQueued ?? WIRE_LIMITS.MAX_QUEUED_OPS_PER_LEASE;
    this.maxCacheBytes = options.maxCacheBytes ?? 16 * 1024 * 1024;
    this.maxOutputBytes = options.maxOutputBytes ?? WIRE_LIMITS.MAX_JSON_OUTPUT_BYTES;
  }

  buildMetaDelta(runtime: RuntimeSession): Contracts.SessionMetaDelta {
    this.metaSeq += 1;
    const handoff = runtime.handoff();
    const events = handoff.events();
    return {
      seq: this.metaSeq,
      latestSnapshotId: runtime.latestSnapshotId,
      humanInteractionSeq: runtime.humanInteractionSeq,
      handoffState: handoff.state,
      turn: runtime.writers.turn,
      ...(runtime.writers.interval ? { writer: runtime.writers.interval.writer.kind } : {}),
      networkEnabled: runtime.isNetworkDomainEnabled,
      ...(events.length > 0 ? { recentHandoffEvents: events.slice(-16) } : {}),
    };
  }

  close(): void {
    this.closed = true;
    this.cache.clear();
    this.stateMemo.clear();
    this.cacheBytes = 0;
    const waiters = this.queue.splice(0, this.queue.length);
    for (const wake of waiters) {
      wake();
    }
  }

  private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) {
      throw new DaemonHttpError(410, "lease_expired", "lease_closed");
    }
    if (this.active) {
      if (this.queue.length >= this.maxQueued) {
        throw new DaemonHttpError(429, "operation_busy", "lease_op_queue_full", 250);
      }
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    if (this.closed) {
      throw new DaemonHttpError(410, "lease_expired", "lease_closed");
    }
    this.active = true;
    try {
      return await fn();
    } finally {
      this.active = false;
      if (this.closed) {
        const remaining = this.queue.splice(0, this.queue.length);
        for (const wake of remaining) {
          wake();
        }
      } else {
        const next = this.queue.shift();
        if (next) next();
      }
    }
  }

  private evictCacheToFit(neededBytes: number): void {
    if (neededBytes > this.maxCacheBytes) return;
    for (const [key, entry] of this.cache) {
      if (this.cacheBytes + neededBytes <= this.maxCacheBytes) break;
      if (entry.completed) {
        this.cache.delete(key);
        this.cacheBytes = Math.max(0, this.cacheBytes - entry.byteSize);
      }
    }
  }

  private async invoke(
    runtime: RuntimeSession,
    request: Contracts.OpRequest,
    meta: {
      idempotencyKey?: string;
      clientVersion?: string;
      principalId?: string;
      grantId: string;
      capability: Contracts.ControlCapability;
      auditLog?: AccessAuditLog;
      durable?: DurableOp;
      assertAuthorized: () => void;
    },
  ): Promise<unknown> {
    if (isCatalogOpName(request.op)) {
      const dispatched = await runtimeCatalogDispatcher.invoke(
        { runtime },
        {
          op: request.op,
          args: request.args,
          clientVersion: meta.clientVersion ?? CATALOG_VERSION,
          auth: {
            authenticated: true,
            ...(meta.principalId ? { principalId: meta.principalId } : {}),
            credentialId: meta.grantId,
            rights: catalogRightsForControl("owner", meta.capability),
          },
          ...(meta.auditLog ? { auditLog: meta.auditLog } : {}),
        },
      );
      return dispatched.value;
    }
    const { idempotencyKey } = meta;
    switch (request.op) {
      case "goto": {
        return await runtime.goto(request.args.url, request.args.options);
      }
      case "act": {
        if (meta.durable && idempotencyKey) {
          return await runDurableAct({
            ...meta.durable,
            key: idempotencyKey,
            step: request.args.step,
            options: request.args.options,
            runtime,
            assertAuthorized: meta.assertAuthorized,
          });
        }
        const opts = request.args.options ? { ...request.args.options } : undefined;
        if (idempotencyKey && opts && !opts.idempotencyKey) {
          opts.idempotencyKey = idempotencyKey;
        }
        return await runtime.act(
          request.args.step,
          opts ?? (idempotencyKey ? { idempotencyKey } : undefined),
        );
      }
      case "run": {
        const opts = request.args.options ? { ...request.args.options } : undefined;
        if (idempotencyKey && opts && !opts.idempotencyKey) {
          opts.idempotencyKey = idempotencyKey;
        }
        return await runtime.run(
          request.args.steps,
          opts ?? (idempotencyKey ? { idempotencyKey } : undefined),
        );
      }
      case "exportApiSpec": {
        const spec = await runtime.exportApiSpec();
        return {
          version: spec.version,
          generatedAt: spec.generatedAt,
          sourceUrl: spec.sourceUrl,
          endpoints: spec.endpoints,
          redactedFields: spec.redactedFields,
        };
      }
      case "prepareReceipt": {
        return await runtime.prepareReceiptEvidence(request.args);
      }
      case "handoffDetect": {
        return await runtime.detectHandoff();
      }
      case "handoffPause": {
        const { reason, review } = request.args;
        return await runtime.handoff().pause(reason, review === undefined ? {} : { review });
      }
      case "handoffResume":
        return await runtime.takeBack(request.args);
      case "handoffStop":
        return { turn: runtime.writers.stop().turn, state: runtime.handoff().state };
      case "handoffCancel": {
        return await runtime.handoff().cancel();
      }
      case "handoffExport": {
        return await runtime.handoff().exportState();
      }
      case "handoffImport": {
        await runtime.handoff().importState(request.args.state);
        return null;
      }
      case "controlEvaluateIsolated": {
        using _w = runtime.writers.enter(AUTOMATION);
        return await runtime.control.evaluateIsolated(request.args.expression);
      }
      case "controlWaitForSelector": {
        return await runtime.control.waitForSelector(request.args.selector, request.args.timeoutMs);
      }
      case "controlQueryText": {
        return await runtime.control.queryText(request.args.selector);
      }
      case "controlScreenshot": {
        const bytes = await runtime.control.screenshot();
        return { base64: Buffer.from(bytes).toString("base64") };
      }
      case "controlPdf":
        return await runtime.pdf(request.args);
      case "controlTrace": {
        const budget = Math.min(TRACE_STATE_VIEW_BYTES, this.maxOutputBytes - 64 * 1024);
        return this.stateMemo.view(runtime, budget);
      }
      case "tabList": {
        return await runtime.tabs();
      }
      case "tabOpen": {
        return await runtime.openTab(request.args.url);
      }
      case "tabSwitch": {
        return await runtime.switchTab(request.args.targetId);
      }
      case "tabClose": {
        await runtime.closeTab(request.args.targetId);
        return null;
      }
      case "dialogs":
        return runtime.dialogs();
      case "setDialogPolicy":
        await runtime.setDialogPolicy(request.args.policy);
        return null;
    }
  }

  /**
   * Inlines post-op evidence (a tail delta when the caller sent a cursor), encoding it once and splicing
   * it into `baseJson`; the final wire JSON is attached for `makeJsonResponse`.
   */
  private attachState(
    reply: Contracts.OpReply,
    runtime: RuntimeSession,
    request: Contracts.OpRequest,
    baseJson = JSON.stringify(reply),
    baseBytes = Buffer.byteLength(baseJson, "utf8"),
    omitState = false,
  ): Contracts.OpReply {
    const budget = Math.min(INLINE_STATE_VIEW_BYTES, this.maxOutputBytes - baseBytes - 14);
    if (
      omitState ||
      isCatalogOpName(request.op) ||
      !STATE_VIEW_OPS.has(request.op) ||
      budget <= 0 ||
      typeof runtime.control.flightTrace !== "function" ||
      typeof runtime.control.networkReceipts !== "function"
    ) {
      return attachPreencodedJson(reply, baseJson, baseBytes);
    }
    const state = request.stateCursor
      ? this.stateMemo.delta(runtime, request.stateCursor, budget)
      : { kind: "full" as const, stateView: this.stateMemo.view(runtime, budget) };
    const stateJson = JSON.stringify(state.kind === "delta" ? state.stateDelta : state.stateView);
    const stateBytes = Buffer.byteLength(stateJson, "utf8");
    if (stateBytes > budget) return attachPreencodedJson(reply, baseJson, baseBytes);
    if (state.kind === "delta") reply.stateDelta = state.stateDelta;
    else reply.stateView = state.stateView;
    // ASCII key prefix, so its string length is its UTF-8 length; the replaced `}` is re-appended.
    const prefix = state.kind === "delta" ? ',"stateDelta":' : ',"stateView":';
    const json = `${baseJson.slice(0, -1)}${prefix}${stateJson}}`;
    return attachPreencodedJson(reply, json, baseBytes + prefix.length + stateBytes);
  }

  /** A cached delta is only valid for the cursor it was built against; other replays get fresh state. */
  private forReplay(
    reply: Contracts.OpReply,
    runtime: RuntimeSession,
    request: Contracts.OpRequest,
  ): Contracts.OpReply {
    if (!reply.stateDelta || sameCursor(reply.stateDelta.base, request.stateCursor)) return reply;
    return this.attachState({ value: reply.value, meta: reply.meta }, runtime, request);
  }

  async dispatch(params: {
    runtime: RuntimeSession;
    generation: number;
    grantId: string;
    principalId?: string;
    capability: Contracts.ControlCapability;
    request: Contracts.OpRequest;
    idempotencyKey?: string;
    clientVersion?: string;
    omitState?: boolean;
    auditLog?: AccessAuditLog;
    /** A keyed `act` on this run stream is decided by its durable records, never by this cache. */
    durable?: DurableOp;
    assertAuthorized: () => void;
  }): Promise<Contracts.OpReply> {
    const {
      runtime,
      generation,
      grantId,
      principalId,
      capability,
      request,
      idempotencyKey,
      clientVersion,
      omitState,
      auditLog,
      assertAuthorized,
    } = params;
    const durable = request.op === "act" && idempotencyKey ? params.durable : undefined;

    assertAuthorized();

    const denied = (reason: string): never => {
      throw new DaemonHttpError(403, "forbidden", reason, undefined, {
        retryable: false,
        ...(principalId ? { principalId } : {}),
        credentialId: grantId,
      });
    };
    if (capability === "read" && !READ_ALLOWED_OPS.has(request.op)) denied("capability_read_only");
    if (capability !== "full" && FULL_ONLY_OPS.has(request.op)) denied("capability_requires_full");
    if (request.op === "act" && capability !== "full" && request.args.step.op === "eval") {
      denied("capability_requires_full");
    }
    if (
      request.op === "run" &&
      capability !== "full" &&
      request.args.steps.some((step) => step.op === "eval")
    ) {
      denied("capability_requires_full");
    }

    const cacheKey =
      idempotencyKey && !durable ? `${generation}:${grantId}:${request.op}:${idempotencyKey}` : null;
    const argsHash = cacheKey
      ? createHash("sha256").update(canonicalWireJson(request.args)).digest("hex")
      : "";

    if (cacheKey) {
      const existing = this.cache.get(cacheKey);
      if (existing) {
        if (existing.argsHash !== argsHash) {
          throw new DaemonHttpError(409, "idempotency_conflict", "op_args_mismatch");
        }
        if (existing.completed) {
          assertAuthorized();
          return this.forReplay(existing.completed, runtime, request);
        }
        if (existing.promise) {
          const result = await existing.promise;
          assertAuthorized();
          return this.forReplay(result, runtime, request);
        }
      }
    }

    const execute = async (): Promise<Contracts.OpReply> => {
      assertAuthorized();
      let value: unknown;
      try {
        value = await this.invoke(runtime, request, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(clientVersion !== undefined ? { clientVersion } : {}),
          ...(principalId ? { principalId } : {}),
          grantId,
          capability,
          ...(auditLog ? { auditLog } : {}),
          ...(durable ? { durable } : {}),
          assertAuthorized,
        });
      } catch (error) {
        const mapped = mapRuntimeErrorToHttp(error);
        if (mapped.status === 500) assertAuthorized();
        throw mapped;
      }

      assertAuthorized();
      const reply: Contracts.OpReply = {
        value: value as Contracts.OpReply["value"],
        meta: this.buildMetaDelta(runtime),
      };

      const baseJson = JSON.stringify(reply);
      const baseBytes = Buffer.byteLength(baseJson, "utf8");
      if (baseBytes > this.maxOutputBytes) {
        throw new DaemonHttpError(413, "payload_too_large", "operation_result_exceeds_limit");
      }
      return this.attachState(reply, runtime, request, baseJson, baseBytes, omitState === true);
    };

    // Like `handoffStop`, a reviewer's no must not wait behind the action it is meant to stop.
    const saysNo = request.op === "handoffPause" && request.args.review === false;
    const runOp = (): Promise<Contracts.OpReply> =>
      STATEFUL_SERIALIZED_OPS.has(request.op) && !saysNo ? this.runSerialized(execute) : execute();

    if (!cacheKey) {
      return runOp();
    }

    const promise = runOp();
    const entry: CachedOpEntry = { argsHash, byteSize: 0, promise };
    this.cache.set(cacheKey, entry);

    try {
      const reply = await promise;
      const byteSize = getPreencodedJson(reply)?.byteLength ?? jsonBytes(reply);
      entry.promise = undefined;
      if (byteSize <= this.maxCacheBytes) {
        this.evictCacheToFit(byteSize);
        entry.completed = reply;
        entry.byteSize = byteSize;
        entry.completedAtMs = Date.now();
        this.cacheBytes += byteSize;
      } else {
        this.cache.delete(cacheKey);
      }
      return reply;
    } catch (error) {
      this.cache.delete(cacheKey);
      throw error;
    }
  }
}
