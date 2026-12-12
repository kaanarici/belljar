// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hostname as osHostname } from "node:os";
import {
  type CreateLease,
  type CreateReply,
  canonicalWireJson,
  WIRE_LIMITS,
  type WireErrorCode,
} from "@belljar/contracts";
import { createIngressAuthenticator } from "./ingress-auth.ts";
import type {
  AcceptedIntentMeta,
  CreateIntentRecord,
  CreateIntentStore,
  CreateIntentStoreOptions,
  PlacementAttempt,
} from "./intent-rules.ts";
import { SqliteCreateIntentStore } from "./intents.ts";
import {
  type AuthenticatedPrincipal,
  assertNodeTransportSecurity,
  mapClientError,
  NodeClient,
  type PlaceResult,
} from "./node-client.ts";
import { type FleetNodeConfig, NodePlacementPool } from "./placement.ts";
import {
  DEFAULT_RECONCILE_BATCH_SIZE,
  DEFAULT_RECONCILE_CLAIM_TTL_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  DEFAULT_RECONCILE_STALE_AFTER_MS,
  reconcileStalePendingIntents,
} from "./reconciler.ts";
import {
  activeRouteKeyId,
  createRouteKeyring,
  type RouteTokenKeyring,
  signRouteHandle,
  validateRouteKeyring,
  verifyRouteHandle,
} from "./route-token.ts";
import {
  type FleetRouterMetricsSnapshot,
  type RouterServeOptions,
  serveFleetRouter,
} from "./router-server.ts";

export type { FleetAuthTokenConfig } from "./ingress-auth.ts";
export {
  type AuthenticatedPrincipal,
  assertNodeTransportSecurity,
  isLoopbackNodeOrigin,
  type PlaceResult,
} from "./node-client.ts";
export {
  DEFAULT_RECONCILE_BATCH_SIZE,
  DEFAULT_RECONCILE_CLAIM_TTL_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  DEFAULT_RECONCILE_STALE_AFTER_MS,
} from "./reconciler.ts";
export {
  DEFAULT_WS_CONNECT_TIMEOUT_MS,
  DEFAULT_WS_MAX_BUFFERED_BYTES,
  DEFAULT_WS_MAX_PREOPEN_BYTES,
  DEFAULT_WS_MAX_PREOPEN_FRAMES,
  type FleetRouterMetricsSnapshot,
} from "./router-server.ts";

export interface RoutedOwner {
  readonly nodeId: string;
  readonly bootId: string;
  readonly leaseId: string;
  readonly origin: URL;
}

export interface FleetRouterOptions {
  nodes: readonly FleetNodeConfig[];
  keyring?: RouteTokenKeyring;
  routeSecret?: string;
  intentStore?: CreateIntentStore;
  intentsDbPath?: string;
  intentStoreOptions?: CreateIntentStoreOptions;
  /**
   * Optional service token used by the router to authenticate to daemons with an
   * HMAC-signed `X-Belljar-Principal` header instead of forwarding raw client API keys.
   */
  nodeServiceToken?: string;
  /**
   * Explicit opt-in allowing plaintext `http://` to non-loopback node origins.
   * Disabled by default (only `https://` or loopback `http://` is permitted).
   */
  allowInsecureNodeTransport?: boolean;
  pollIntervalMs?: number;
  staleAfterMs?: number;
  probeTimeoutMs?: number;
  createTimeoutMs?: number;
  maxSpilloverHosts?: number;
  handleHorizonMs?: number;
  /** Unique identifier for this router replica (used as reconciler `claimOwner`). */
  routerId?: string;
  /**
   * Periodic stale-pending reconciliation interval in milliseconds.
   * Enabled automatically (`DEFAULT_RECONCILE_INTERVAL_MS`) when `intentStore`
   * supports `claimStalePendingIntents`. Pass `0` to disable.
   */
  reconcileIntervalMs?: number;
  /** Age in milliseconds before an untouched `pending` intent is reclaimed. */
  reconcileStaleAfterMs?: number;
  /** Duration in milliseconds of a reconciler's durable fenced claim lease. */
  reconcileClaimTtlMs?: number;
  /** Max stale pending intents claimed per reconciliation pass. */
  reconcileBatchSize?: number;
  fetch?: typeof globalThis.fetch;
}

export function generateDefaultRouterId(): string {
  return `${osHostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;
}

function newAttemptId(): string {
  return `att_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export class FleetRouter {
  readonly routerId: string;
  readonly pool: NodePlacementPool;
  readonly intentStore: CreateIntentStore;
  private readonly ownsIntentStore: boolean;
  private readonly keyring: RouteTokenKeyring;
  private readonly nodes: NodeClient;
  private readonly maxSpilloverHosts: number;
  private readonly handleHorizonMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly reconcileStaleAfterMs: number;
  private readonly reconcileClaimTtlMs: number;
  private readonly reconcileBatchSize: number;
  private reconcileTimer?: ReturnType<typeof setTimeout>;
  private reconcilingPromise: Promise<number> | null = null;
  private closed = false;
  private draining = false;
  private createsAccepted = 0;
  private createsReplayed = 0;
  private createsRefused = 0;
  private createsErrored = 0;
  private readonly admissionRefusalsByReason = new Map<string, number>();

  constructor(options: FleetRouterOptions) {
    assertNodeTransportSecurity(options.nodes, Boolean(options.allowInsecureNodeTransport));

    if (options.keyring) {
      validateRouteKeyring(options.keyring);
      this.keyring = options.keyring;
    } else if (options.routeSecret !== undefined) {
      this.keyring = createRouteKeyring(options.routeSecret);
    } else {
      throw new Error(
        "FleetRouter requires an explicit keyring or routeSecret (at least 32 bytes); refusing implicit random key",
      );
    }

    if (options.intentStore) {
      this.intentStore = options.intentStore;
      this.ownsIntentStore = false;
    } else if (options.intentsDbPath && options.intentsDbPath.trim().length > 0) {
      this.intentStore = new SqliteCreateIntentStore(options.intentsDbPath, options.intentStoreOptions);
      this.ownsIntentStore = true;
    } else {
      throw new Error(
        "FleetRouter requires an explicit intentStore or intentsDbPath; refusing implicit per-process memory store",
      );
    }

    this.routerId = options.routerId?.trim() || generateDefaultRouterId();
    this.maxSpilloverHosts = Math.max(1, options.maxSpilloverHosts ?? 3);
    this.handleHorizonMs = options.handleHorizonMs ?? WIRE_LIMITS.DEFAULT_DEDUP_HORIZON_MS;
    const supportsReconcile = typeof this.intentStore.claimStalePendingIntents === "function";
    this.reconcileIntervalMs =
      options.reconcileIntervalMs !== undefined
        ? Math.max(0, Math.floor(options.reconcileIntervalMs))
        : supportsReconcile
          ? DEFAULT_RECONCILE_INTERVAL_MS
          : 0;
    this.reconcileStaleAfterMs = Math.max(
      1,
      Math.floor(options.reconcileStaleAfterMs ?? DEFAULT_RECONCILE_STALE_AFTER_MS),
    );
    this.reconcileClaimTtlMs = Math.max(
      100,
      Math.floor(options.reconcileClaimTtlMs ?? DEFAULT_RECONCILE_CLAIM_TTL_MS),
    );
    this.reconcileBatchSize = Math.max(
      1,
      Math.min(500, Math.floor(options.reconcileBatchSize ?? DEFAULT_RECONCILE_BATCH_SIZE)),
    );
    const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.pool = new NodePlacementPool({
      nodes: options.nodes,
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.staleAfterMs !== undefined ? { staleAfterMs: options.staleAfterMs } : {}),
      ...(options.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
      fetch: fetchFn,
    });
    const nodeServiceToken = options.nodeServiceToken?.trim();
    this.nodes = new NodeClient({
      pool: this.pool,
      fetch: fetchFn,
      createTimeoutMs: options.createTimeoutMs ?? 10_000,
      ...(nodeServiceToken ? { nodeServiceToken } : {}),
    });
  }

  start(): void {
    if (this.closed) return;
    this.pool.startPolling();
    this.startReconciler();
  }

  private startReconciler(): void {
    if (
      this.closed ||
      this.reconcileTimer !== undefined ||
      this.reconcileIntervalMs <= 0 ||
      typeof this.intentStore.claimStalePendingIntents !== "function"
    ) {
      return;
    }
    const scheduleNext = () => {
      if (this.closed) return;
      this.reconcileTimer = setTimeout(() => {
        this.reconcileTimer = undefined;
        if (this.closed) return;
        void this.reconcileStalePendingOnce()
          .catch(() => 0)
          .finally(() => {
            scheduleNext();
          });
      }, this.reconcileIntervalMs);
      this.reconcileTimer.unref?.();
    };
    scheduleNext();
  }

  /**
   * Claims stale `pending` intents with `routerId` and resolves them fail-closed
   * using the mandatory `(incarnationId, claimOwner, claimToken)` fence.
   */
  async reconcileStalePendingOnce(nowMs = Date.now()): Promise<number> {
    if (
      this.closed ||
      this.draining ||
      this.reconcilingPromise !== null ||
      typeof this.intentStore.claimStalePendingIntents !== "function"
    ) {
      return 0;
    }
    const run = reconcileStalePendingIntents(
      this.intentStore,
      {
        claimOwner: this.routerId,
        staleAfterMs: this.reconcileStaleAfterMs,
        claimTtlMs: this.reconcileClaimTtlMs,
        batchSize: this.reconcileBatchSize,
      },
      nowMs,
      () => this.closed,
    );
    this.reconcilingPromise = run;
    try {
      return await run;
    } finally {
      if (this.reconcilingPromise === run) {
        this.reconcilingPromise = null;
      }
    }
  }

  setDraining(draining: boolean): void {
    this.draining = draining;
  }

  isDraining(): boolean {
    return this.draining;
  }

  async isHealthy(): Promise<boolean> {
    if (this.draining) return false;
    return this.intentStore.isHealthy();
  }

  buildDaemonAuthHeaders(actor: AuthenticatedPrincipal, rawClientBearer?: string): Record<string, string> {
    return this.nodes.authHeaders(actor, rawClientBearer);
  }

  getMetricsSnapshot(): FleetRouterMetricsSnapshot {
    const refusals: Record<string, number> = {};
    for (const [reason, count] of this.admissionRefusalsByReason) {
      refusals[reason] = count;
    }
    return {
      draining: this.draining,
      createsAccepted: this.createsAccepted,
      createsReplayed: this.createsReplayed,
      createsRefused: this.createsRefused,
      createsErrored: this.createsErrored,
      admissionRefusalsByReason: refusals,
    };
  }

  private recordRefusal(reason: string): void {
    this.createsRefused += 1;
    this.admissionRefusalsByReason.set(reason, (this.admissionRefusalsByReason.get(reason) ?? 0) + 1);
  }

  /**
   * Verifies opaque HMAC-SHA256 route handle before allowlisted registry lookup.
   * Never trusts network addresses from tokens; no active session table is needed.
   */
  owner(handle: string, nowMs = Date.now()): RoutedOwner | null {
    const verified = verifyRouteHandle(this.keyring, handle, nowMs);
    if (!verified) return null;
    const origin = this.pool.lookupNodeOrigin(verified.nodeId);
    if (!origin) return null;
    return {
      nodeId: verified.nodeId,
      bootId: verified.bootId,
      leaseId: verified.leaseId,
      origin,
    };
  }

  private signHandleForReply(nodeId: string, bootId: string, reply: CreateReply): CreateReply {
    const exp = Math.max(reply.acquired.deadlineMs, Date.now()) + this.handleHorizonMs;
    const signedHandle = signRouteHandle(this.keyring, {
      nodeId,
      bootId,
      leaseId: reply.acquired.leaseId,
      exp,
    });
    return {
      ...reply,
      handle: signedHandle,
    };
  }

  private buildAcceptedMeta(attempt: PlacementAttempt, daemonReply: CreateReply): AcceptedIntentMeta {
    return {
      nodeId: attempt.nodeId,
      bootId: attempt.bootId,
      daemonLeaseId: daemonReply.acquired.leaseId,
      routeKeyId: activeRouteKeyId(this.keyring),
      acquired: {
        ok: true,
        leaseId: daemonReply.acquired.leaseId,
        requestId: daemonReply.acquired.requestId,
        principalId: daemonReply.acquired.principalId,
        generation: daemonReply.acquired.generation,
        state: daemonReply.acquired.state,
        acquiredAtMs: daemonReply.acquired.acquiredAtMs,
        deadlineMs: daemonReply.acquired.deadlineMs,
      },
      statusSummary: {
        leaseId: daemonReply.status.leaseId,
        generation: daemonReply.status.generation,
        state: daemonReply.status.state,
        deadlineMs: daemonReply.status.deadlineMs,
      },
    };
  }

  /**
   * Replays an already-accepted intent by forwarding the authenticated idempotent
   * request to the bound daemon. Never serves plaintext owner tokens from disk,
   * and always freshly signs the route handle with the active keyring.
   */
  private async replayAcceptedFromDaemon(
    actor: AuthenticatedPrincipal,
    intent: CreateIntentRecord,
    spec: CreateLease,
    waitMs: number,
    bearerToken: string,
  ): Promise<PlaceResult> {
    const attempt = intent.attempt;
    if (!attempt) {
      this.createsErrored += 1;
      return { ok: false, status: 503, code: "service_unavailable", reason: "accepted_attempt_missing" };
    }
    const origin = this.pool.lookupNodeOrigin(attempt.nodeId);
    if (!origin) {
      this.createsErrored += 1;
      return { ok: false, status: 503, code: "owner_unreachable", reason: "node_not_in_registry" };
    }
    const outcome = await this.nodes.sendCreate({
      origin,
      attempt,
      actor,
      bearerToken,
      spec,
      waitMs,
    });
    if (outcome.kind === "accepted") {
      this.createsReplayed += 1;
      const bootId = outcome.reply.bootId ?? intent.acceptedMeta?.bootId ?? attempt.bootId;
      const signedReply = this.signHandleForReply(attempt.nodeId, bootId, outcome.reply);
      return { ok: true, status: outcome.status, reply: signedReply };
    }
    if (outcome.kind === "lost") {
      return { ok: false, status: 410, code: "lease_lost", reason: "owner_boot_lost" };
    }
    if (outcome.kind === "client_error") {
      return mapClientError(outcome.status, outcome.body);
    }
    if (outcome.kind === "refused") {
      this.recordRefusal(outcome.reason);
      return {
        ok: false,
        status: 429,
        code: "capacity_refused",
        reason: outcome.reason,
        retryAfterMs: outcome.retryAfterMs,
      };
    }
    this.createsErrored += 1;
    return {
      ok: false,
      status: 503,
      code: "owner_unreachable",
      reason: "accepted_replay_node_unreachable",
    };
  }

  async place(
    actor: AuthenticatedPrincipal,
    idempotencyKey: string,
    spec: CreateLease,
    options: { bearerToken: string; waitMs?: number } = { bearerToken: "" },
  ): Promise<PlaceResult> {
    const refuse = (reason: string, retryAfterMs: number): PlaceResult => {
      this.recordRefusal(reason);
      return { ok: false, status: 429, code: "capacity_refused", reason, retryAfterMs };
    };
    const errored = (code: WireErrorCode, reason: string): PlaceResult => {
      this.createsErrored += 1;
      return { ok: false, status: 503, code, reason };
    };
    const lost: PlaceResult = { ok: false, status: 410, code: "lease_lost", reason: "owner_boot_lost" };

    if (this.draining) return refuse("host_draining", 1_000);
    if (!(await this.intentStore.isHealthy()))
      return errored("service_unavailable", "intent_store_unavailable");

    const waitMs = Math.min(
      WIRE_LIMITS.MAX_CREATE_WAIT_MS,
      Math.max(0, options.waitMs ?? WIRE_LIMITS.DEFAULT_CREATE_WAIT_MS),
    );
    const bodyHash = createHash("sha256").update(canonicalWireJson(spec)).digest("hex");
    const key = { principalId: actor.principalId, credentialId: actor.credentialId, idempotencyKey };
    const readIntent = () => this.intentStore.get(key.principalId, key.credentialId, key.idempotencyKey);

    const reserved = await this.intentStore.reserveOrGet({ ...key, bodyHash });
    if (reserved.kind === "conflict") {
      return { ok: false, status: 409, code: "idempotency_conflict", reason: "create_body_mismatch" };
    }
    if (reserved.kind === "quota_exceeded") {
      this.recordRefusal("intent_store_quota_exceeded");
      return {
        ok: false,
        status: 429,
        code: "operation_busy",
        reason: "intent_store_quota_exceeded",
        retryAfterMs: 5_000,
      };
    }

    const reservedIncarnationId = reserved.record.incarnationId;
    let seed: CreateIntentRecord | null = reserved.record;
    let minRetryAfterMs: number | undefined;

    for (let step = 0; step < this.maxSpilloverHosts + 4; step++) {
      // The first pass uses the reserved row; later passes refresh to observe concurrent router replicas.
      let intent = seed ?? (await readIntent());
      seed = null;
      if (!intent) return errored("service_unavailable", "intent_missing");
      if (intent.incarnationId !== reservedIncarnationId) {
        return errored("placement_unknown", "intent_incarnation_changed");
      }
      if (intent.state === "accepted") {
        return this.replayAcceptedFromDaemon(actor, intent, spec, waitMs, options.bearerToken);
      }
      if (intent.state === "refused") {
        return refuse(intent.refusalReason ?? "capacity_refused", intent.retryAfterMs ?? 1_000);
      }
      if (intent.state === "lost") return lost;
      if (intent.claimOwner) return errored("placement_unknown", "intent_reconciliation_in_progress");

      // Bind initial attempt if none bound yet
      if (!intent.attempt) {
        const candidate = this.pool.selectCandidate(spec, new Set(intent.triedNodes));
        if (!candidate) {
          const retryAfterMs = minRetryAfterMs ?? 1_000;
          const refused = await this.intentStore.markTerminalRefusal({
            ...key,
            incarnationId: intent.incarnationId,
            expectedAttemptSeq: intent.attemptSeq,
            reason: "no_eligible_nodes",
            retryAfterMs,
          });
          // Not refused: another replica bound or resolved this intent concurrently; follow it.
          if (!refused) continue;
          return refuse("no_eligible_nodes", retryAfterMs);
        }

        const bound = await this.intentStore.bindAttempt({
          ...key,
          incarnationId: intent.incarnationId,
          expectedAttemptSeq: intent.attemptSeq,
          attempt: { nodeId: candidate.nodeId, bootId: candidate.bootId, attemptId: newAttemptId() },
        });
        if (!bound) {
          const afterBind = await readIntent();
          if (
            !afterBind ||
            afterBind.incarnationId !== reservedIncarnationId ||
            afterBind.claimOwner ||
            (afterBind.state === "pending" && !afterBind.attempt)
          ) {
            return errored(
              "placement_unknown",
              afterBind?.claimOwner ? "intent_reconciliation_in_progress" : "intent_bind_failed",
            );
          }
          // Another router replica won the CAS on the same incarnation; loop and follow their attempt/state.
          continue;
        }
        intent = bound;
      }

      const activeAttempt = intent.attempt;
      if (!activeAttempt) return errored("placement_unknown", "intent_bind_failed");
      const origin = this.pool.lookupNodeOrigin(activeAttempt.nodeId);
      if (!origin) return errored("placement_unknown", "node_not_in_registry");
      const markLost = () =>
        this.intentStore.markTerminalLost({
          ...key,
          incarnationId: intent.incarnationId,
          attemptId: activeAttempt.attemptId,
        });

      // A cached bootId newer than the attempt's is not proof of loss: the new boot may have served
      // this attempt id. With a durable journalDbPath, the daemon journal decides (existing, lost, or refused).
      const liveCap = this.pool.getNodeCapacity(activeAttempt.nodeId);
      const liveBootId = liveCap?.bootId ?? activeAttempt.bootId;
      const attemptingWarm = Boolean(liveCap && liveCap.warmSlots > 0);
      const releaseInFlight = this.pool.beginCreate(activeAttempt.nodeId, attemptingWarm);

      let outcome: Awaited<ReturnType<typeof this.nodes.sendCreate>>;
      try {
        outcome = await this.nodes.sendCreate({
          origin,
          attempt: activeAttempt,
          actor,
          bearerToken: options.bearerToken,
          spec,
          waitMs,
        });
      } finally {
        releaseInFlight();
      }

      if (outcome.kind === "accepted") {
        this.pool.recordAcceptedCreate(activeAttempt.nodeId, attemptingWarm);
        const servingBootId = outcome.reply.bootId ?? liveBootId;
        const servingAttempt = { ...activeAttempt, bootId: servingBootId };
        const createdLeaseId = outcome.reply.acquired.leaseId;
        const createdGeneration = outcome.reply.status?.generation ?? outcome.reply.acquired.generation;
        const signedReply = this.signHandleForReply(activeAttempt.nodeId, servingBootId, outcome.reply);
        const accepted = await this.intentStore.markAccepted({
          ...key,
          incarnationId: intent.incarnationId,
          attemptId: activeAttempt.attemptId,
          status: outcome.status,
          meta: this.buildAcceptedMeta(servingAttempt, outcome.reply),
        });
        if (accepted) {
          this.createsAccepted += 1;
          // The live reply carries the daemon's in-memory owner.token; it is never written to the intent store.
          return { ok: true, status: outcome.status, reply: signedReply };
        }
        const current = await readIntent();
        const isSameAcceptedWinner =
          current?.state === "accepted" &&
          current.incarnationId === intent.incarnationId &&
          current.attemptSeq === intent.attemptSeq &&
          current.attempt?.attemptId === activeAttempt.attemptId &&
          current.acceptedMeta?.daemonLeaseId === createdLeaseId;
        if (isSameAcceptedWinner) {
          this.createsReplayed += 1;
          return { ok: true, status: outcome.status, reply: signedReply };
        }
        await this.nodes.reapOrphanedLease({
          origin,
          leaseId: createdLeaseId,
          generation: createdGeneration,
          actor,
          bearerToken: options.bearerToken,
        });
        return errored("placement_unknown", "intent_claim_conflict");
      }

      if (outcome.kind === "lost") {
        if (!(await markLost())) continue;
        return lost;
      }

      if (outcome.kind === "refused") {
        this.pool.recordCapacityRefusal(activeAttempt.nodeId);
        const retryAfterMs = Math.min(minRetryAfterMs ?? outcome.retryAfterMs, outcome.retryAfterMs);
        minRetryAfterMs = retryAfterMs;
        const excluded = new Set([...intent.triedNodes, activeAttempt.nodeId]);
        const nextCandidate =
          excluded.size >= this.maxSpilloverHosts ? null : this.pool.selectCandidate(spec, excluded);
        if (!nextCandidate) {
          const refused = await this.intentStore.markTerminalRefusal({
            ...key,
            incarnationId: intent.incarnationId,
            attemptId: activeAttempt.attemptId,
            expectedAttemptSeq: intent.attemptSeq,
            reason: outcome.reason,
            retryAfterMs,
          });
          if (!refused) continue;
          return refuse(outcome.reason, retryAfterMs);
        }
        // Advance onto the next candidate; on a lost CAS another replica updated the intent, so loop to converge.
        await this.intentStore.advanceAttemptOnRefusal({
          ...key,
          incarnationId: intent.incarnationId,
          refusedAttemptId: activeAttempt.attemptId,
          refusedNodeId: activeAttempt.nodeId,
          nextAttempt: {
            nodeId: nextCandidate.nodeId,
            bootId: nextCandidate.bootId,
            attemptId: newAttemptId(),
          },
        });
        continue;
      }

      if (outcome.kind === "client_error") {
        return mapClientError(outcome.status, outcome.body);
      }

      // Uncertain timeout or 5xx: never spill over to another host. Leave attempt pinned so retries reconcile.
      return errored("placement_unknown", "node_create_uncertain");
    }

    return refuse("spillover_exhausted", minRetryAfterMs ?? 1_000);
  }

  private halt(): void {
    this.closed = true;
    if (this.reconcileTimer !== undefined) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    this.pool.stop();
  }

  stop(): void {
    this.halt();
    if (this.ownsIntentStore) {
      void this.intentStore.close();
    }
  }

  async close(): Promise<void> {
    this.halt();
    if (this.reconcilingPromise) {
      await this.reconcilingPromise.catch(() => 0);
    }
    if (this.ownsIntentStore) {
      await this.intentStore.close();
    }
  }
}

export interface FleetRouterServerOptions extends FleetRouterOptions, RouterServeOptions {}

export interface FleetRouterServer {
  readonly router: FleetRouter;
  readonly hostname: string;
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

export function createFleetRouterServer(options: FleetRouterServerOptions): FleetRouterServer {
  // Fail-closed ingress auth is validated before the router opens its intent store or starts polling.
  const authenticateApiKey = createIngressAuthenticator(options);
  const router = new FleetRouter(options);
  router.start();
  return { router, ...serveFleetRouter(router, options, authenticateApiKey) };
}
