// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import {
  type CreateLease,
  type CreateReply,
  canonicalWireJson,
  type HostBackend,
  normalizeSessionStealth,
  type RenderProfile,
  type ResolvedPersona,
  type SessionSpec,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import { probeUpstreamProxyGeo, resolveMergedPersona } from "@belljar/engine";
import { type EncryptedProfileStore, type LoadedProfile, RuntimeSession } from "@belljar/runtime";
import { type AuthenticatedApiKey, buildPolicyEnforcedEgress } from "./auth.ts";
import type { JournalCreateRecord } from "./journal.ts";
import {
  isConfirmedRetirementReceipt,
  isLeaseEndedOrEnding,
  type LeaseContext,
  type LeaseProfileRequest,
  type ManagedLease,
  profileHttpError,
  waitForReadinessOrChange,
  wakeWaiters,
} from "./lease-model.ts";
import { DaemonHttpError, LeaseOpLane } from "./ops.ts";

export type CreateResult = { status: 201 | 202; reply: CreateReply };

export interface CreateCounters {
  accepted: number;
  replayed: number;
  refused: number;
  errored: number;
  readonly refusalsByReason: Map<string, number>;
}

const DEFAULT_RENDER_PROFILE: RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
};

function sanitizeAdmissionReason(raw: string | undefined): string {
  if (!raw) return "max_active_slots_reached";
  if (raw.includes("host_memory_ceiling")) return "host_memory_ceiling";
  if (raw.includes("host_cpu_ceiling")) return "host_cpu_ceiling";
  if (raw.includes("refill_cap_reached")) return "refill_cap_reached";
  if (raw.includes("warm_slot_not_found")) return "warm_slot_not_found";
  if (raw.includes("draining") || raw.includes("provider_closed")) return "host_draining";
  return "max_active_slots_reached";
}

/** A backend exception that definitely allocated nothing, so it may be journaled as a 429 refusal. */
function definiteCapacityRefusal(error: unknown): { reason: string; retryAfterMs: number } | null {
  if (error instanceof DaemonHttpError && error.code === "capacity_refused") {
    return {
      reason: sanitizeAdmissionReason(error.reason),
      retryAfterMs: Math.max(1_000, error.retryAfterMs ?? 1_000),
    };
  }
  if (!error || typeof error !== "object") return null;
  const obj = error as {
    name?: unknown;
    code?: unknown;
    outcome?: unknown;
    reason?: unknown;
    message?: unknown;
    retryAfterMs?: unknown;
  };
  const isExplicitRefusal =
    obj.name === "HostAdmissionError" ||
    obj.name === "CapacityRefusedError" ||
    obj.code === "capacity_refused" ||
    obj.outcome === "capacity_refused";
  if (!isExplicitRefusal) return null;
  const rawReason =
    typeof obj.reason === "string" ? obj.reason : typeof obj.message === "string" ? obj.message : undefined;
  return {
    reason: sanitizeAdmissionReason(rawReason),
    retryAfterMs:
      typeof obj.retryAfterMs === "number" && Number.isFinite(obj.retryAfterMs)
        ? Math.max(1_000, obj.retryAfterMs)
        : 1_000,
  };
}

/** Idempotent lease admission: journal reservation, provider acquire, and the readiness pump. */
export class LeaseCreator {
  readonly counters: CreateCounters = {
    accepted: 0,
    replayed: 0,
    refused: 0,
    errored: 0,
    refusalsByReason: new Map(),
  };
  private readonly createInFlight = new Map<string, Promise<void>>();
  private readonly inFlightCreates = new Set<Promise<void>>();
  private readonly defaultRenderProfile: RenderProfile;

  constructor(
    private readonly ctx: LeaseContext,
    private readonly profileStore: EncryptedProfileStore | undefined,
    defaultRenderProfile: RenderProfile | undefined,
    private readonly defaultUpstreamProxy?: UpstreamProxyConfig,
  ) {
    this.defaultRenderProfile = defaultRenderProfile ?? DEFAULT_RENDER_PROFILE;
  }

  get inFlightCount(): number {
    return this.inFlightCreates.size;
  }

  inFlightSettled(): Promise<PromiseSettledResult<void>[]> {
    return Promise.allSettled([...this.inFlightCreates]);
  }

  private recordRefusal(reason: string): void {
    this.counters.refused += 1;
    this.counters.refusalsByReason.set(reason, (this.counters.refusalsByReason.get(reason) ?? 0) + 1);
  }

  private hostClosedCheck(): void {
    if (this.ctx.journalClosed) {
      throw new DaemonHttpError(503, "service_unavailable", "host_closed");
    }
  }

  private async replyFor(
    managed: ManagedLease,
    actor: AuthenticatedApiKey,
    waitMs: number,
    signal?: AbortSignal,
  ) {
    if (!this.ctx.draining) {
      await waitForReadinessOrChange(managed, waitMs, signal);
    }
    const status = this.ctx.buildLeaseStatus(managed, { includeOwner: true, callerKeyId: actor.keyId });
    const result: CreateResult = {
      status: status.ready ? 201 : 202,
      reply: { handle: managed.leaseId, bootId: this.ctx.bootId, acquired: managed.acquired, status },
    };
    return result;
  }

  private async reconcileExistingCreate(
    existing: JournalCreateRecord,
    actor: AuthenticatedApiKey,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<CreateResult> {
    if (existing.status === "refused") {
      throw new DaemonHttpError(
        429,
        "capacity_refused",
        existing.refusalReason ?? "max_active_slots_reached",
        existing.retryAfterMs ?? 1_000,
      );
    }
    if (existing.status === "lost") {
      throw new DaemonHttpError(410, "lease_lost", "owner_boot_lost");
    }
    if (existing.status === "uncertain") {
      throw new DaemonHttpError(503, "service_unavailable", existing.failureCode ?? "acquire_uncertain");
    }
    if (existing.status === "accepted" && existing.leaseId && existing.acquired) {
      const managed = this.ctx.leases.get(existing.leaseId);
      if (managed) {
        const result = await this.replyFor(managed, actor, waitMs, signal);
        this.counters.replayed += 1;
        return result;
      }
      if (existing.retirement) {
        this.counters.replayed += 1;
        return {
          status: 201,
          reply: {
            handle: existing.leaseId,
            acquired: existing.acquired,
            status: {
              leaseId: existing.leaseId,
              generation: existing.retirement.generation,
              state: "reaped",
              deadlineMs: existing.acquired.deadlineMs,
              retirement: existing.retirement,
              ...(existing.failureCode ? { failureCode: existing.failureCode } : {}),
            },
          },
        };
      }
      throw new DaemonHttpError(410, "lease_lost", "owner_boot_lost");
    }
    throw new DaemonHttpError(503, "service_unavailable", "create_in_progress");
  }

  async createLease(params: {
    actor: AuthenticatedApiKey;
    idempotencyKey: string;
    body: CreateLease;
    profile?: LeaseProfileRequest;
    waitMs: number;
    signal?: AbortSignal;
  }): Promise<CreateResult> {
    const { actor, idempotencyKey, body, profile, waitMs, signal } = params;
    const { ctx } = this;
    this.hostClosedCheck();

    const bodyHash = createHash("sha256")
      .update(canonicalWireJson(profile ? { ...body, profile } : body))
      .digest("hex");
    const flightKey = `${actor.principalId}|${actor.keyId}|${idempotencyKey}`;
    const journalKey = { principalId: actor.principalId, credentialId: actor.keyId, idempotencyKey };

    // Always reconcile existing or in-flight idempotency reservations before rejecting new creates
    // during drain so a same-key replay after drain() begins never gets a false 429 refusal.
    const pendingFlight = this.createInFlight.get(flightKey);
    if (pendingFlight) {
      await (ctx.draining && ctx.drainPromise
        ? Promise.race([pendingFlight, ctx.drainPromise])
        : pendingFlight);
      this.hostClosedCheck();
    }

    const closedReason = ctx.admissionClosedReason();
    if (closedReason) {
      const existing = ctx.journal.getCreate(actor.principalId, actor.keyId, idempotencyKey);
      if (existing) {
        if (existing.bodyHash !== bodyHash) {
          throw new DaemonHttpError(409, "idempotency_conflict", "create_body_mismatch");
        }
        return this.reconcileExistingCreate(existing, actor, waitMs, signal);
      }
      this.recordRefusal(closedReason);
      throw new DaemonHttpError(429, "capacity_refused", closedReason, 1_000);
    }

    const inFlight = Promise.withResolvers<void>();
    this.inFlightCreates.add(inFlight.promise);

    try {
      if (body.ttlMs > actor.maxTtlMs) {
        throw new DaemonHttpError(400, "bad_request", "ttl_exceeds_policy_ceiling");
      }

      const egressChecked = buildPolicyEnforcedEgress(body.egress, actor);
      if (!egressChecked.ok) {
        throw new DaemonHttpError(403, "forbidden", egressChecked.reason);
      }

      const cap = ctx.backend.capacity();
      if (body.engineDigest && body.engineDigest !== cap.engineDigest) {
        throw new DaemonHttpError(400, "bad_request", "engine_digest_mismatch");
      }

      const { persona: personaInput, humanize } = normalizeSessionStealth(body);
      let resolvedPersona: ResolvedPersona | undefined;
      let renderProfile: RenderProfile = body.renderProfile ?? this.defaultRenderProfile;
      if (personaInput !== undefined) {
        const isLinuxMicrovm = cap.isolation === "microvm_single_use";
        const defaultMode = cap.renderModes.includes(this.defaultRenderProfile.mode)
          ? this.defaultRenderProfile.mode
          : (cap.renderModes[0] ?? "headless-new");
        const mode = body.renderProfile?.mode ?? defaultMode;
        let personaProxy = this.defaultUpstreamProxy;
        if (personaProxy?.probeGeo) {
          const probed = await probeUpstreamProxyGeo(personaProxy);
          this.hostClosedCheck();
          if (probed.geo || probed.timeZone || probed.locale) {
            personaProxy = {
              ...personaProxy,
              ...(probed.geo && !personaProxy.geo ? { geo: probed.geo } : {}),
              ...(probed.timeZone && !personaProxy.timeZone ? { timeZone: probed.timeZone } : {}),
              ...(probed.locale && !personaProxy.locale ? { locale: probed.locale } : {}),
            };
          }
        }
        const merged = resolveMergedPersona(personaInput, body.renderProfile, {
          mode,
          hostPlatform: isLinuxMicrovm ? "linux" : process.platform,
          hostArch: isLinuxMicrovm ? "x64" : process.arch,
          ...(personaProxy ? { upstreamProxy: personaProxy } : {}),
        });
        renderProfile = merged.renderProfile;
        resolvedPersona = merged.persona;
      }
      if (!cap.renderModes.includes(renderProfile.mode)) {
        throw new DaemonHttpError(400, "bad_request", "render_mode_unsupported");
      }

      // Decrypt and authenticate the principal-bound profile before allocating a browser slot.
      const loadedProfile = profile ? this.loadProfile(actor.principalId, profile) : undefined;

      const latePending = this.createInFlight.get(flightKey);
      if (latePending) {
        await latePending;
        this.hostClosedCheck();
      }

      const reservation = ctx.journal.reserveCreate({ ...journalKey, bodyHash });
      if (reservation.kind === "conflict") {
        throw new DaemonHttpError(409, "idempotency_conflict", "create_body_mismatch");
      }
      if (reservation.kind === "quota_exceeded") {
        throw new DaemonHttpError(429, "operation_busy", "idempotency_journal_quota_exceeded", 5_000);
      }
      if (reservation.kind === "existing") {
        return this.reconcileExistingCreate(reservation.record, actor, waitMs, signal);
      }

      const flight = Promise.withResolvers<void>();
      this.createInFlight.set(flightKey, flight.promise);

      const refuse = (reason: string, retryAfterMs: number): DaemonHttpError => {
        if (!ctx.journalClosed) {
          ctx.journal.bindRefused({
            ...journalKey,
            refusalCode: "capacity_refused",
            refusalReason: reason,
            retryAfterMs,
          });
        }
        this.recordRefusal(reason);
        return new DaemonHttpError(429, "capacity_refused", reason, retryAfterMs);
      };

      let managed: ManagedLease;
      try {
        const closedReason = ctx.admissionClosedReason();
        if (closedReason) throw refuse(closedReason, 1_000);

        const deadlineMs = Date.now() + body.ttlMs;
        const spec: SessionSpec = {
          principalId: actor.principalId,
          engineDigest: cap.engineDigest,
          renderProfile,
          egressPolicy: egressChecked.policy,
          deadlineMs,
        };
        let acquireResult: Awaited<ReturnType<HostBackend["provider"]["acquire"]>>;
        try {
          acquireResult = await ctx.backend.provider.acquire(spec, randomUUID(), deadlineMs);
        } catch (error) {
          const definite = definiteCapacityRefusal(error);
          if (definite) throw refuse(definite.reason, definite.retryAfterMs);
          // Ambiguous or unexpected backend exception: never mark as definite 429 refusal,
          // because the backend may have partially allocated before throwing.
          if (!ctx.journalClosed) {
            ctx.journal.bindUncertain({ ...journalKey, failureCode: "acquire_uncertain" });
          }
          this.counters.errored += 1;
          throw new DaemonHttpError(503, "service_unavailable", "acquire_uncertain");
        }
        if (!acquireResult.ok) {
          throw refuse(
            sanitizeAdmissionReason(acquireResult.reason),
            Math.max(1_000, acquireResult.retryAfterMs ?? 1_000),
          );
        }

        if (ctx.journalClosed) {
          // acquire settled after drain() timed out and closed the journal; best-effort retire and abort cleanly.
          void ctx.backend.provider
            .end(acquireResult.leaseId, acquireResult.generation, "pool_shutdown")
            .catch(() => {});
          this.counters.errored += 1;
          throw new DaemonHttpError(503, "service_unavailable", "host_closed");
        }

        ctx.journal.bindAccepted({ ...journalKey, acquired: acquireResult });
        this.counters.accepted += 1;

        managed = {
          leaseId: acquireResult.leaseId,
          principalId: actor.principalId,
          credentialId: actor.keyId,
          creatorKeyVersion: actor.keyVersion,
          capabilityCeiling: actor.capabilityCeiling,
          acquired: acquireResult,
          ...(resolvedPersona ? { persona: resolvedPersona } : {}),
          ...(humanize !== undefined ? { humanize } : {}),
          issuedByIdempotency: new Map(),
          cdpGateways: new Map(),
          cdpGatewayInFlight: new Map(),
          liveViewFps: new Map(),
          opLane: new LeaseOpLane(),
          waiters: new Set(),
          readySettled: false,
          state: { kind: "active" },
          ...(loadedProfile ? { pendingProfile: loadedProfile } : {}),
        };
        ctx.leases.set(managed.leaseId, managed);
        if (!ctx.draining) {
          this.startReadinessPump(managed);
        }
      } finally {
        this.createInFlight.delete(flightKey);
        flight.resolve();
      }

      return await this.replyFor(managed, actor, waitMs, signal);
    } finally {
      this.inFlightCreates.delete(inFlight.promise);
      inFlight.resolve();
    }
  }

  private startReadinessPump(managed: ManagedLease): void {
    const { backend, auth, journal } = this.ctx;
    const released = async (...closers: Array<{ close(): Promise<void> }>): Promise<void> => {
      for (const closer of closers) await closer.close().catch(() => {});
      managed.readySettled = true;
      wakeWaiters(managed);
    };
    managed.readyPromise = (async () => {
      try {
        const readyResult = await backend.provider.ready(managed.acquired);
        // Consume the provider's native owner token immediately to openControl at capabilityCeiling,
        // and never persist or cache the raw native token or internal ready handle.
        const control = await backend.provider.openControl(readyResult.lease, managed.capabilityCeiling, {
          token: readyResult.controlToken.token,
          role: "owner",
        });

        if (isLeaseEndedOrEnding(managed)) {
          await released(control);
          return;
        }

        const runtime = new RuntimeSession(control, {
          ...(managed.humanize !== undefined ? { humanize: managed.humanize } : {}),
        });
        const profile = managed.pendingProfile;
        if (profile) {
          managed.pendingProfile = undefined;
          try {
            await runtime.restoreProfileData(profile.data, profile.metadata.allowedOrigins);
          } catch (error) {
            await control.close().catch(() => {});
            throw error;
          }
          // A DELETE during restore found no runtime to close: release it here and never grant.
          if (isLeaseEndedOrEnding(managed)) {
            await released(runtime, control);
            return;
          }
        }
        const ownerGrant = auth.issueGrant({
          leaseId: managed.leaseId,
          generation: readyResult.lease.generation,
          principalId: managed.principalId,
          scope: "owner_bootstrap",
          capability: managed.capabilityCeiling,
          expiresAtMs: managed.acquired.deadlineMs,
          creatorKeyId: managed.credentialId,
          creatorKeyVersion: managed.creatorKeyVersion,
        });

        const lease = readyResult.lease;
        managed.readyLease = {
          leaseId: lease.leaseId,
          requestId: lease.requestId,
          principalId: lease.principalId,
          generation: lease.generation,
          state: "ready",
          acquiredAtMs: lease.acquiredAtMs,
          readyAtMs: lease.readyAtMs,
          deadlineMs: lease.deadlineMs,
          controlTokenHash: "",
        };
        managed.readiness = readyResult.receipt;
        managed.control = control;
        managed.runtime = runtime;
        managed.ownerBootstrapGrantId = ownerGrant.grantId;
        managed.readySettled = true;
        wakeWaiters(managed);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        managed.failureCode = /expired/i.test(msg) ? "lease_expired" : "readiness_failed";
        if (!this.ctx.journalClosed) {
          journal.recordFailureCode(managed.leaseId, managed.failureCode);
        }
        managed.readySettled = true;
        if (!isLeaseEndedOrEnding(managed)) {
          const receipt = await backend.provider
            .end(managed.leaseId, this.ctx.generationOf(managed), "engine_crash")
            .catch(() => undefined);
          if (receipt && isConfirmedRetirementReceipt(receipt)) {
            this.ctx.retire(managed, receipt);
          } else {
            managed.state = { kind: "reap_failed", error: "readiness_cleanup_failed" };
          }
        }
        wakeWaiters(managed);
      }
    })();
  }

  private loadProfile(principalId: string, request: LeaseProfileRequest): LoadedProfile {
    if (!this.profileStore) {
      throw new DaemonHttpError(400, "bad_request", "profile_store_unavailable");
    }
    // Missing and foreign profiles look identical so profile ids never leak across principals.
    if (!this.profileStore.getMetadata(principalId, request.profileId)) {
      throw new DaemonHttpError(404, "not_found", "profile_not_found");
    }
    try {
      const loaded = this.profileStore.load({
        principalId,
        profileId: request.profileId,
        ...(request.allowedOrigins ? { allowedOrigins: request.allowedOrigins } : {}),
      });
      if (!loaded) throw new DaemonHttpError(404, "not_found", "profile_not_found");
      return loaded;
    } catch (error) {
      throw profileHttpError(error);
    }
  }
}
