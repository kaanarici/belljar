// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import {
  type CreateLease,
  type CreateReply,
  canonicalWireJson,
  WIRE_LIMITS,
  type WireErrorCode,
} from "@belljar/contracts";
import { isCatalogUnavailableError } from "./catalog-errors.ts";
import type {
  AcceptedIntentMeta,
  CreateIntentRecord,
  CreateIntentStore,
  PlacementAttempt,
} from "./intent-rules.ts";
import {
  type AuthenticatedPrincipal,
  mapClientError,
  type NodeClient,
  type PlaceResult,
} from "./node-client.ts";
import type { NodePlacementPool } from "./placement.ts";
import { DEFAULT_UNAVAILABLE_RETRY_AFTER_MS } from "./proxy.ts";
import { activeRouteKeyId, type RouteTokenKeyring, signRouteHandle } from "./route-token.ts";
import type { FleetRouterOptions } from "./router-config.ts";
import type { FleetRouterMetricsSnapshot } from "./router-server.ts";

function newAttemptId(): string {
  return `att_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

interface PlacementRequest {
  actor: AuthenticatedPrincipal;
  spec: CreateLease;
  bearerToken: string;
  waitMs: number;
  key: Pick<CreateIntentRecord, "principalId" | "credentialId" | "idempotencyKey">;
  readIntent: () => Promise<CreateIntentRecord | null>;
  bindInitial: (
    intent: CreateIntentRecord,
    minRetryAfterMs: number | undefined,
  ) => Promise<CreateIntentRecord | PlaceResult | null>;
  refuse: (reason: string, retryAfterMs: number) => PlaceResult;
  errored: (code: WireErrorCode, reason: string) => PlaceResult;
  lost: PlaceResult;
  markNodeContacted: () => void;
}

export class LeasePlacement {
  constructor(
    options: FleetRouterOptions,
    private readonly keyring: RouteTokenKeyring,
    private readonly nodes: NodeClient,
    private readonly pool: NodePlacementPool,
    private readonly intentStore: CreateIntentStore,
  ) {
    this.maxSpilloverHosts = Math.max(1, options.maxSpilloverHosts ?? 3);
    this.handleHorizonMs = options.handleHorizonMs ?? WIRE_LIMITS.DEFAULT_DEDUP_HORIZON_MS;
  }

  private readonly maxSpilloverHosts: number;
  private readonly handleHorizonMs: number;
  draining = false;
  private createsAccepted = 0;
  private createsReplayed = 0;
  private createsRefused = 0;
  private createsErrored = 0;
  private readonly admissionRefusalsByReason = new Map<string, number>();

  getMetricsSnapshot(): FleetRouterMetricsSnapshot {
    return {
      draining: this.draining,
      createsAccepted: this.createsAccepted,
      createsReplayed: this.createsReplayed,
      createsRefused: this.createsRefused,
      createsErrored: this.createsErrored,
      admissionRefusalsByReason: Object.fromEntries(this.admissionRefusalsByReason),
    };
  }

  private recordRefusal(reason: string): void {
    this.createsRefused += 1;
    this.admissionRefusalsByReason.set(reason, (this.admissionRefusalsByReason.get(reason) ?? 0) + 1);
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
    markNodeContacted: () => void,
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
    markNodeContacted();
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
    const errored = (
      code: WireErrorCode,
      reason: string,
      opts: { retryable?: boolean; retryAfterMs?: number } = {},
    ): PlaceResult => {
      this.createsErrored += 1;
      return { ok: false, status: 503, code, reason, ...opts };
    };
    const catalogUnavailable = (): PlaceResult =>
      errored("service_unavailable", "intent_store_unavailable", {
        retryable: true,
        retryAfterMs: DEFAULT_UNAVAILABLE_RETRY_AFTER_MS,
      });
    const lost: PlaceResult = { ok: false, status: 410, code: "lease_lost", reason: "owner_boot_lost" };

    if (this.draining) return refuse("host_draining", 1_000);
    if (spec.engineLabel && !this.pool.hasFreshNodeForEngineLabel(spec.engineLabel)) {
      return { ok: false, status: 400, code: "bad_request", reason: "engine_label_mismatch" };
    }
    let nodeContacted = false;
    const markNodeContacted = () => {
      nodeContacted = true;
    };
    try {
      if (!(await this.intentStore.isHealthy())) return catalogUnavailable();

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

      const bindInitial = async (
        intent: CreateIntentRecord,
        minRetryAfterMs: number | undefined,
      ): Promise<CreateIntentRecord | PlaceResult | null> => {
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
          if (!refused) return null;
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
          return null;
        }
        return bound;
      };
      return await this.drivePlacement(reserved.record, {
        actor,
        spec,
        bearerToken: options.bearerToken,
        waitMs,
        key,
        readIntent,
        bindInitial,
        refuse,
        errored,
        lost,
        markNodeContacted,
      });
    } catch (error) {
      if (isCatalogUnavailableError(error)) {
        return nodeContacted
          ? errored("placement_unknown", "intent_store_unavailable_after_dispatch", { retryable: false })
          : catalogUnavailable();
      }
      throw error;
    }
  }
  private async sendPlacement(ctx: PlacementRequest, origin: URL, attempt: PlacementAttempt, warm: boolean) {
    const create = this.pool.beginCreate(attempt.nodeId, warm);
    try {
      ctx.markNodeContacted();
      const outcome = await this.nodes.sendCreate({
        origin,
        attempt,
        actor: ctx.actor,
        bearerToken: ctx.bearerToken,
        spec: ctx.spec,
        waitMs: ctx.waitMs,
      });
      // Accept before release so a create already counted by a `/capacity` poll is never double-counted.
      if (outcome.kind === "accepted") create.accept();
      return outcome;
    } finally {
      create();
    }
  }
  private async trySpillOnEngineLabelMismatch(
    spec: CreateLease,
    key: PlacementRequest["key"],
    intent: CreateIntentRecord,
    activeAttempt: PlacementAttempt,
    outcome: { status: number; body: unknown },
  ): Promise<boolean> {
    const reason = (outcome.body as { error?: { reason?: string } } | undefined)?.error?.reason;
    if (outcome.status !== 400 || reason !== "engine_label_mismatch") return false;
    const excluded = new Set([...intent.triedNodes, activeAttempt.nodeId]);
    const next = excluded.size >= this.maxSpilloverHosts ? null : this.pool.selectCandidate(spec, excluded);
    if (!next) return false;
    await this.intentStore.advanceAttemptOnRefusal({
      ...key,
      incarnationId: intent.incarnationId,
      refusedAttemptId: activeAttempt.attemptId,
      refusedNodeId: activeAttempt.nodeId,
      nextAttempt: { nodeId: next.nodeId, bootId: next.bootId, attemptId: newAttemptId() },
    });
    return true;
  }

  private async drivePlacement(record: CreateIntentRecord, ctx: PlacementRequest): Promise<PlaceResult> {
    const { actor, spec, bearerToken, waitMs, key, readIntent, bindInitial, refuse, errored, lost } = ctx;
    const reservedIncarnationId = record.incarnationId;
    let seed: CreateIntentRecord | null = record;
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
        return this.replayAcceptedFromDaemon(actor, intent, spec, waitMs, bearerToken, ctx.markNodeContacted);
      }
      if (intent.state === "refused") {
        return refuse(intent.refusalReason ?? "capacity_refused", intent.retryAfterMs ?? 1_000);
      }
      if (intent.state === "lost") return lost;
      if (intent.claimOwner) return errored("placement_unknown", "intent_reconciliation_in_progress");

      // Bind initial attempt if none bound yet
      if (!intent.attempt) {
        const claim = await bindInitial(intent, minRetryAfterMs);
        if (!claim) continue;
        if ("ok" in claim) return claim;
        intent = claim;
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
      const outcome = await this.sendPlacement(ctx, origin, activeAttempt, attemptingWarm);
      if (outcome.kind === "accepted") {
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
          bearerToken,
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
        if (await this.trySpillOnEngineLabelMismatch(spec, key, intent, activeAttempt, outcome)) continue;
        return mapClientError(outcome.status, outcome.body);
      }

      // Uncertain timeout or 5xx: never spill over to another host. Leave attempt pinned so retries reconcile.
      return errored("placement_unknown", "node_create_uncertain");
    }

    return refuse("spillover_exhausted", minRetryAfterMs ?? 1_000);
  }
}
