// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  ActionUnknownAfterDispatchError,
  ControlAuthError,
  canonicalWireJson,
  EgressRefusedError,
  LeaseExpiredError,
  StaleGenerationError,
  TabError,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { CdpConnectionClosedError } from "@belljar/engine";
import { ActionRefusalError, type RuntimeSession } from "@belljar/runtime";

export class DaemonHttpError extends Error {
  readonly status: number;
  readonly code: Contracts.WireErrorCode;
  readonly reason?: string;
  readonly retryAfterMs?: number;

  constructor(status: number, code: Contracts.WireErrorCode, reason?: string, retryAfterMs?: number) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "DaemonHttpError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.retryAfterMs = retryAfterMs;
  }
}

const READ_ALLOWED_OPS = new Set<Contracts.OpName>([
  "snapshot",
  "exportApiSpec",
  "prepareReceipt",
  "handoffDetect",
  "handoffExport",
  "controlQueryText",
  "controlWaitForSelector",
  "controlScreenshot",
  "controlTrace",
  "tabList",
]);

const FULL_ONLY_OPS = new Set<Contracts.OpName>(["controlEvaluateIsolated"]);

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

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** Builds the control state view, keeping the newest evidence that fits in maxBytes (truncated: true if trimmed). */
export function buildBoundedStateView(runtime: RuntimeSession, maxBytes: number): Contracts.ControlStateView {
  const lastMainDocumentStatus = runtime.control.getLastMainDocumentStatus?.();
  const view: Contracts.ControlStateView = {
    networkReceipts: runtime.control.networkReceipts(),
    bytesByResourceType: runtime.control.bytesByResourceType(),
    ...(lastMainDocumentStatus !== undefined ? { lastMainDocumentStatus } : {}),
    flightTrace: runtime.control.flightTrace(),
    apiExchanges: runtime.apiExchanges(),
  };
  if (jsonBytes(view) <= maxBytes) return view;

  const { actions, network } = view.flightTrace;
  const lists: ReadonlyArray<ReadonlyArray<{ startedAtMs?: number; capturedAtMs?: number }>> = [
    actions,
    view.networkReceipts,
    network,
    view.apiExchanges ?? [],
  ];
  const keep = lists.map(() => new Set<number>());
  const trim = <T>(list: readonly T[], li: number): T[] => list.filter((_, i) => keep[li]?.has(i));
  const build = (): Contracts.ControlStateView => ({
    ...view,
    networkReceipts: trim(view.networkReceipts, 1),
    flightTrace: { ...view.flightTrace, actions: trim(actions, 0), network: trim(network, 2) },
    ...(view.apiExchanges ? { apiExchanges: trim(view.apiExchanges, 3) } : {}),
    truncated: true,
  });
  const newestFirst = lists
    .flatMap((list, li) =>
      list.map((item, i) => ({
        li,
        i,
        at: item.startedAtMs ?? item.capturedAtMs ?? 0,
        bytes: jsonBytes(item) + 1,
      })),
    )
    .sort((a, b) => b.at - a.at || b.i - a.i);
  let budget = maxBytes - jsonBytes(build());
  for (const item of newestFirst) {
    if (item.bytes > budget) continue;
    budget -= item.bytes;
    keep[item.li]?.add(item.i);
  }
  return build();
}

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
      networkEnabled: runtime.isNetworkDomainEnabled,
      ...(events.length > 0 ? { recentHandoffEvents: events.slice(-16) } : {}),
    };
  }

  close(): void {
    this.closed = true;
    this.cache.clear();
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
    idempotencyKey?: string,
  ): Promise<unknown> {
    switch (request.op) {
      case "goto": {
        return await runtime.goto(request.args.url, request.args.options);
      }
      case "snapshot": {
        const snap = await runtime.snapshot(request.args);
        const wire: Contracts.SnapshotWire = {
          snapshotId: snap.snapshotId,
          url: snap.url,
          title: snap.title,
          tree: snap.tree,
          nodes: snap.nodes,
          nodeCount: snap.nodeCount,
          interactiveCount: snap.interactiveCount,
          diffMode: snap.diffMode,
          estimatedTokens: snap.estimatedTokens,
          savedTokens: snap.savedTokens,
          webMcpTools: snap.webMcpTools,
          snapshotMs: snap.snapshotMs,
          capturedAtMs: snap.capturedAtMs,
        };
        return wire;
      }
      case "act": {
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
        return await runtime.handoff().pause(request.args.reason);
      }
      case "handoffResume": {
        return await runtime.handoff().resume(request.args.updatedState);
      }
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
        using _input = runtime.handoff().beginInput();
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
      case "controlTrace": {
        const budget = Math.min(TRACE_STATE_VIEW_BYTES, this.maxOutputBytes - 64 * 1024);
        return buildBoundedStateView(runtime, budget);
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

  async dispatch(params: {
    runtime: RuntimeSession;
    generation: number;
    grantId: string;
    capability: Contracts.ControlCapability;
    request: Contracts.OpRequest;
    idempotencyKey?: string;
    assertAuthorized: () => void;
  }): Promise<Contracts.OpReply> {
    const { runtime, generation, grantId, capability, request, idempotencyKey, assertAuthorized } = params;

    assertAuthorized();

    if (capability === "read" && !READ_ALLOWED_OPS.has(request.op)) {
      throw new DaemonHttpError(403, "forbidden", "capability_read_only");
    }
    if (capability !== "full" && FULL_ONLY_OPS.has(request.op)) {
      throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
    }
    if (request.op === "act" && capability !== "full" && request.args.step.op === "eval") {
      throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
    }
    if (
      request.op === "run" &&
      capability !== "full" &&
      request.args.steps.some((step) => step.op === "eval")
    ) {
      throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
    }

    const argsHash = createHash("sha256").update(canonicalWireJson(request.args)).digest("hex");
    const cacheKey = idempotencyKey ? `${generation}:${grantId}:${request.op}:${idempotencyKey}` : null;

    if (cacheKey) {
      const existing = this.cache.get(cacheKey);
      if (existing) {
        if (existing.argsHash !== argsHash) {
          throw new DaemonHttpError(409, "idempotency_conflict", "op_args_mismatch");
        }
        if (existing.completed) {
          assertAuthorized();
          return existing.completed;
        }
        if (existing.promise) {
          const result = await existing.promise;
          assertAuthorized();
          return result;
        }
      }
    }

    const execute = async (): Promise<Contracts.OpReply> => {
      assertAuthorized();
      let value: unknown;
      try {
        value = await this.invoke(runtime, request, idempotencyKey);
      } catch (error) {
        const mapped = mapRuntimeErrorToHttp(error);
        if (mapped.status === 500) {
          assertAuthorized();
        }
        throw mapped;
      }

      assertAuthorized();
      const reply: Contracts.OpReply = {
        value: value as Contracts.OpReply["value"],
        meta: this.buildMetaDelta(runtime),
      };

      const encodedBytes = jsonBytes(reply);
      if (encodedBytes > this.maxOutputBytes) {
        throw new DaemonHttpError(413, "payload_too_large", "operation_result_exceeds_limit");
      }
      // Inline the post-op evidence so goto/act/run/tab ops stay one round trip; `,"stateView":` is 13 bytes.
      const viewBudget = Math.min(INLINE_STATE_VIEW_BYTES, this.maxOutputBytes - encodedBytes - 13);
      if (
        STATE_VIEW_OPS.has(request.op) &&
        viewBudget > 0 &&
        typeof runtime.control.flightTrace === "function" &&
        typeof runtime.control.networkReceipts === "function"
      ) {
        const stateView = buildBoundedStateView(runtime, viewBudget);
        if (jsonBytes(stateView) <= viewBudget) reply.stateView = stateView;
      }

      return reply;
    };

    const runOp = (): Promise<Contracts.OpReply> =>
      STATEFUL_SERIALIZED_OPS.has(request.op) ? this.runSerialized(execute) : execute();

    if (!cacheKey) {
      return runOp();
    }

    const promise = runOp();
    const entry: CachedOpEntry = { argsHash, byteSize: 0, promise };
    this.cache.set(cacheKey, entry);

    try {
      const reply = await promise;
      const byteSize = jsonBytes(reply);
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

export function mapRuntimeErrorToHttp(error: unknown): DaemonHttpError {
  if (error instanceof DaemonHttpError) return error;
  if (error instanceof StaleGenerationError) {
    return new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  if (error instanceof LeaseExpiredError) {
    return new DaemonHttpError(410, "lease_expired", "lease_deadline_expired");
  }
  if (error instanceof CdpConnectionClosedError) {
    return new DaemonHttpError(410, "lease_expired", "cdp_connection_closed");
  }
  if (error instanceof ControlAuthError) {
    return new DaemonHttpError(403, "forbidden", error.reason);
  }
  if (error instanceof ActionUnknownAfterDispatchError) {
    return new DaemonHttpError(503, "action_unknown_after_dispatch", "action_outcome_uncertain");
  }
  if (error instanceof EgressRefusedError) {
    return new DaemonHttpError(403, "egress_refused", error.reason);
  }
  if (error instanceof TabError) {
    return error.reason === "tab_not_found"
      ? new DaemonHttpError(404, "not_found", error.reason)
      : new DaemonHttpError(409, "bad_request", error.reason);
  }
  if (error instanceof ActionRefusalError) {
    return new DaemonHttpError(409, "bad_request", `action_refused:${error.reason}`);
  }
  return new DaemonHttpError(500, "internal_error", "operation_failed");
}
