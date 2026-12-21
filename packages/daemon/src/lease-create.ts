// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { canonicalWireJson, mergeSessionPersona, normalizeSessionStealth } from "@belljar/contracts";
import { ExtensionValidationError } from "@belljar/contracts/extensions";
import { resolveMergedPersona, resolveUpstreamProxyWithGeo } from "@belljar/engine";
import { type EncryptedProfileStore, type LoadedProfile, RuntimeSession } from "@belljar/runtime";
import { type AuthenticatedApiKey, buildPolicyEnforcedEgress } from "./actor-policy.ts";
import { definiteCapacityRefusal, sanitizeAdmissionReason } from "./admission.ts";
import type { JournalCreateRecord } from "./journal.ts";
import { artifactStoreUnavailable, hydrateWorkspace } from "./lease-artifacts.ts";
import { cleanupStagedExtensions, hydrateForNewLease, recordExtensionsLoaded } from "./lease-extensions.ts";
import { removeLeaseFilesDir } from "./lease-files.ts";
import * as Lease from "./lease-model.ts";
import { DaemonHttpError, LeaseOpLane } from "./ops.ts";
export type CreateResult = { status: 201 | 202; reply: Contracts.CreateReply };

export interface CreateCounters {
  accepted: number;
  replayed: number;
  refused: number;
  errored: number;
  readonly refusalsByReason: Map<string, number>;
}

const DEFAULT_RENDER_PROFILE: Contracts.RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
};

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
  private readonly defaultRenderProfile: Contracts.RenderProfile;

  constructor(
    private readonly ctx: Lease.LeaseContext,
    private readonly profileStore: EncryptedProfileStore | undefined,
    defaultRenderProfile: Contracts.RenderProfile | undefined,
    private readonly defaultUpstreamProxy?: Contracts.UpstreamProxyConfig,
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
    managed: Lease.ManagedLease,
    actor: AuthenticatedApiKey,
    waitMs: number,
    signal?: AbortSignal,
  ) {
    if (!this.ctx.draining) {
      await Lease.waitForReadinessOrChange(managed, waitMs, signal);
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
            bootId: this.ctx.bootId,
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

  private capacityRefusal(journalKey: { principalId: string; credentialId: string; idempotencyKey: string }) {
    const { ctx } = this;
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
    return refuse;
  }

  private async prepareLease(
    body: Contracts.CreateLease,
    actor: AuthenticatedApiKey,
    profile?: Lease.LeaseProfileRequest,
  ) {
    const { ctx } = this;
    if (body.ttlMs > actor.maxTtlMs)
      throw new DaemonHttpError(400, "bad_request", "ttl_exceeds_policy_ceiling");
    if ((body.workspaceId !== undefined || body.extensionIds?.length) && !ctx.artifactStore) {
      throw artifactStoreUnavailable();
    }
    const egressChecked = buildPolicyEnforcedEgress(body.egress, actor);
    if (!egressChecked.ok) throw new DaemonHttpError(403, "forbidden", egressChecked.reason);
    const cap = ctx.backend.capacity();
    if (body.engineDigest && body.engineDigest !== cap.engineDigest) {
      throw new DaemonHttpError(400, "bad_request", "engine_digest_mismatch");
    }
    const { persona: personaInput, humanize } = normalizeSessionStealth(body);
    const microvm = cap.isolation === "microvm_single_use";
    if (body.extensionIds?.length && microvm) {
      throw new DaemonHttpError(400, "bad_request", "extensions_unsupported_on_firecracker");
    }
    const fallbackMode = cap.renderModes.includes(this.defaultRenderProfile.mode)
      ? this.defaultRenderProfile.mode
      : (cap.renderModes[0] ?? "headless-new");
    const merged = await mergeSessionPersona(
      personaInput,
      body.renderProfile,
      {
        mode: body.renderProfile?.mode ?? fallbackMode,
        hostPlatform: microvm ? "linux" : process.platform,
        hostArch: microvm ? "x64" : process.arch,
        upstreamProxy: this.defaultUpstreamProxy,
      },
      { resolveMergedPersona, resolveUpstreamProxyWithGeo },
    );
    if (merged) this.hostClosedCheck();
    const baseProfile =
      merged?.renderProfile ??
      (body.renderProfile
        ? { ...this.defaultRenderProfile, ...body.renderProfile }
        : this.defaultRenderProfile);
    const renderProfile =
      body.enablePdfViewer !== undefined
        ? { ...baseProfile, enablePdfViewer: body.enablePdfViewer }
        : baseProfile;
    const resolvedPersona =
      merged && body.enablePdfViewer !== undefined ? { ...merged.persona, renderProfile } : merged?.persona;
    if (!cap.renderModes.includes(renderProfile.mode)) {
      throw new DaemonHttpError(400, "bad_request", "render_mode_unsupported");
    }
    const loadedProfile = profile ? await this.loadProfile(actor.principalId, profile) : undefined;
    const pending = {
      ...(loadedProfile ? { pendingProfile: loadedProfile } : {}),
      ...(body.workspaceId ? { workspaceId: body.workspaceId } : {}),
      ...(body.extensionIds?.length ? { extensionIds: [...new Set(body.extensionIds)] } : {}),
    };
    return { cap, egressChecked, renderProfile, resolvedPersona, humanize, pending };
  }

  private async acquireManagedLease(
    params: {
      actor: AuthenticatedApiKey;
      body: Contracts.CreateLease;
      journalKey: { principalId: string; credentialId: string; idempotencyKey: string };
      refuse: (reason: string, retryAfterMs: number) => DaemonHttpError;
    },
    prepared: Awaited<ReturnType<LeaseCreator["prepareLease"]>>,
    stagedExtensionDirs?: readonly string[],
  ): Promise<Lease.ManagedLease> {
    const { actor, body, journalKey, refuse } = params;
    const { ctx } = this;
    const closedReason = ctx.admissionClosedReason();
    if (closedReason) throw refuse(closedReason, 1_000);
    const deadlineMs = Date.now() + body.ttlMs;
    const spec: Contracts.SessionSpec = {
      principalId: actor.principalId,
      engineDigest: prepared.cap.engineDigest,
      renderProfile: prepared.renderProfile,
      egressPolicy: prepared.egressChecked.policy,
      deadlineMs,
      ...(stagedExtensionDirs?.length ? { stagedExtensionDirs: [...stagedExtensionDirs] } : {}),
    };
    let acquireResult: Awaited<ReturnType<Contracts.HostBackend["provider"]["acquire"]>>;
    try {
      acquireResult = await ctx.backend.provider.acquire(spec, randomUUID(), deadlineMs);
    } catch (error) {
      if (error instanceof ExtensionValidationError) {
        if (!ctx.journalClosed) ctx.journal.releasePendingCreate(journalKey);
        throw new DaemonHttpError(400, "bad_request", error.reason);
      }
      const definite = definiteCapacityRefusal(error);
      if (definite) throw refuse(definite.reason, definite.retryAfterMs);
      // Ambiguous backend throw: never mark definite 429; backend may have partially allocated.
      if (!ctx.journalClosed) ctx.journal.bindUncertain({ ...journalKey, failureCode: "acquire_uncertain" });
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
      void ctx.backend.provider
        .end(acquireResult.leaseId, acquireResult.generation, "pool_shutdown")
        .catch(() => {});
      this.counters.errored += 1;
      throw new DaemonHttpError(503, "service_unavailable", "host_closed");
    }
    ctx.journal.bindAccepted({ ...journalKey, acquired: acquireResult });
    this.counters.accepted += 1;
    return {
      leaseId: acquireResult.leaseId,
      principalId: actor.principalId,
      credentialId: actor.keyId,
      creatorKeyVersion: actor.keyVersion,
      capabilityCeiling: actor.capabilityCeiling,
      acquired: acquireResult,
      ...(prepared.resolvedPersona ? { persona: prepared.resolvedPersona } : {}),
      ...(prepared.humanize !== undefined ? { humanize: prepared.humanize } : {}),
      issuedByIdempotency: new Map(),
      cdpGateways: new Map(),
      cdpGatewayInFlight: new Map(),
      liveViewFps: new Map(),
      opLane: new LeaseOpLane(),
      waiters: new Set(),
      readySettled: false,
      state: { kind: "active" },
      ...prepared.pending,
    };
  }

  async createLease(params: {
    actor: AuthenticatedApiKey;
    idempotencyKey: string;
    body: Contracts.CreateLease;
    profile?: Lease.LeaseProfileRequest;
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
    const pendingFlight = this.createInFlight.get(flightKey);
    if (pendingFlight) {
      await (ctx.draining && ctx.drainPromise
        ? Promise.race([pendingFlight, ctx.drainPromise])
        : pendingFlight);
      this.hostClosedCheck();
    }
    const existing = ctx.journal.getCreate(actor.principalId, actor.keyId, idempotencyKey);
    if (existing) {
      if (existing.bodyHash !== bodyHash)
        throw new DaemonHttpError(409, "idempotency_conflict", "create_body_mismatch");
      return this.reconcileExistingCreate(existing, actor, waitMs, signal);
    }
    const closedReason = ctx.admissionClosedReason();
    if (closedReason) {
      this.recordRefusal(closedReason);
      throw new DaemonHttpError(429, "capacity_refused", closedReason, 1_000);
    }
    const inFlight = Promise.withResolvers<void>();
    this.inFlightCreates.add(inFlight.promise);
    let extCleanup: (() => void) | undefined;
    try {
      const prepared = await this.prepareLease(body, actor, profile);
      const latePending = this.createInFlight.get(flightKey);
      if (latePending) {
        await latePending;
        this.hostClosedCheck();
      }
      const reservation = ctx.journal.reserveCreate({ ...journalKey, bodyHash });
      if (reservation.kind === "conflict")
        throw new DaemonHttpError(409, "idempotency_conflict", "create_body_mismatch");
      if (reservation.kind === "quota_exceeded")
        throw new DaemonHttpError(429, "operation_busy", "idempotency_journal_quota_exceeded", 5_000);
      if (reservation.kind === "existing")
        return this.reconcileExistingCreate(reservation.record, actor, waitMs, signal);
      const flight = Promise.withResolvers<void>();
      this.createInFlight.set(flightKey, flight.promise);
      const refuse = this.capacityRefusal(journalKey);
      let managed: Lease.ManagedLease;
      try {
        let extDirs: string[] | undefined;
        if (body.extensionIds?.length) {
          const releasePending = () => {
            if (!ctx.journalClosed) ctx.journal.releasePendingCreate(journalKey);
          };
          const hydrated = await hydrateForNewLease({
            store: ctx.artifactStore,
            principalId: actor.principalId,
            extensionIds: body.extensionIds,
            capacity: () => ctx.backend.capacity(),
            refuse,
            releasePending,
          });
          extDirs = hydrated.dirs;
          extCleanup = hydrated.cleanup;
        }
        managed = await this.acquireManagedLease({ actor, body, journalKey, refuse }, prepared, extDirs);
        if (extCleanup) {
          managed.stagedExtensionCleanup = extCleanup;
          extCleanup = undefined;
        }
        ctx.admit(managed);
        if (!ctx.draining) this.startReadinessPump(managed);
      } finally {
        this.createInFlight.delete(flightKey);
        flight.resolve();
      }
      return await this.replyFor(managed, actor, waitMs, signal);
    } finally {
      extCleanup?.();
      this.inFlightCreates.delete(inFlight.promise);
      inFlight.resolve();
    }
  }

  private startReadinessPump(managed: Lease.ManagedLease): void {
    const { backend, auth, journal } = this.ctx;
    const released = async (...closers: Array<{ close(): Promise<void> }>): Promise<void> => {
      for (const closer of closers) await closer.close().catch(() => {});
      managed.readySettled = true;
      Lease.wakeWaiters(managed);
    };
    managed.readyPromise = (async () => {
      try {
        const readyResult = await backend.provider.ready(managed.acquired);
        if (managed.extensionIds?.length)
          recordExtensionsLoaded(this.ctx.audit, managed, managed.leaseId, managed.extensionIds);
        const control = await backend.provider.openControl(readyResult.lease, managed.capabilityCeiling, {
          token: readyResult.controlToken.token,
          role: "owner",
        });
        if (Lease.isLeaseEndedOrEnding(managed)) {
          await released(control);
          return;
        }
        const runtime = new RuntimeSession(control, {
          ...(managed.humanize !== undefined ? { humanize: managed.humanize } : {}),
        });
        await runtime
          .enableDownloads()
          .catch((error: unknown) => debuglog("belljar")(`lease: downloads not enabled: ${String(error)}`));
        const profile = managed.pendingProfile;
        const store = this.ctx.artifactStore;
        managed.pendingProfile = undefined;
        try {
          if (profile) await runtime.restoreProfileData(profile.data, profile.metadata.allowedOrigins);
          if (managed.workspaceId && store)
            await hydrateWorkspace(store, managed, runtime, managed.workspaceId);
        } catch (error) {
          await control.close().catch(() => {});
          throw error;
        }
        // A DELETE during restore found no runtime to close: release it here and never grant.
        if (Lease.isLeaseEndedOrEnding(managed)) {
          await released(runtime, control);
          return;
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
        Lease.wakeWaiters(managed);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        managed.failureCode = /expired/i.test(msg) ? "lease_expired" : "readiness_failed";
        if (!this.ctx.journalClosed) {
          journal.recordFailureCode(managed.leaseId, managed.failureCode);
        }
        managed.readySettled = true;
        if (!Lease.isLeaseEndedOrEnding(managed)) {
          const receipt = await backend.provider
            .end(managed.leaseId, this.ctx.generationOf(managed), "engine_crash")
            .catch(() => undefined);
          if (receipt && Lease.isConfirmedRetirementReceipt(receipt)) {
            this.ctx.retire(managed, receipt);
          } else {
            managed.state = { kind: "reap_failed", error: "readiness_cleanup_failed" };
          }
        }
        removeLeaseFilesDir(managed);
        cleanupStagedExtensions(managed);
        Lease.wakeWaiters(managed);
      }
    })();
  }

  private async loadProfile(principalId: string, request: Lease.LeaseProfileRequest): Promise<LoadedProfile> {
    if (!this.profileStore) {
      throw new DaemonHttpError(400, "bad_request", "profile_store_unavailable");
    }
    try {
      // Missing and foreign profiles both return null so profile ids never leak across principals.
      const loaded = await this.profileStore.loadAsync({
        principalId,
        profileId: request.profileId,
        ...(request.allowedOrigins ? { allowedOrigins: request.allowedOrigins } : {}),
      });
      if (!loaded) throw new DaemonHttpError(404, "not_found", "profile_not_found");
      this.ctx.audit?.resource("profile.loaded", principalId, request.profileId);
      return loaded;
    } catch (error) {
      if (error instanceof DaemonHttpError) throw error;
      throw Lease.profileHttpError(error);
    }
  }
}
