// SPDX-License-Identifier: Apache-2.0
import type { CdpGateway } from "@belljar/bridge";
import type {
  ControlRequest,
  CreateLease,
  CreateReply,
  EncryptedProfileMetadata,
  HealthState,
  LeaseStatus,
  LiveViewMode,
  NodeLifecycleState,
  OpReply,
  OpRequest,
  RenderProfile,
  RetirementReason,
  RetirementReceipt,
  UpstreamProxyConfig,
} from "@belljar/contracts";
import type { EncryptedProfileStore, RuntimeSession } from "@belljar/runtime";
import type { AuthenticatedApiKey, DaemonAuthStore, StoredGrantRecord } from "./auth.ts";
import type { DaemonJournal } from "./journal.ts";
import { type ControlReply, LeaseAccess } from "./lease-access.ts";
import { LeaseCreator } from "./lease-create.ts";
import type { LeaseDownloadEntry, LeaseUploadReceipt } from "./lease-files.ts";
import {
  type DaemonCapacity,
  type DaemonHostBackend,
  type DaemonMetricsSnapshot,
  type DrainResult,
  LeaseContext,
  type LeaseProfileRequest,
  type ManagedLease,
  sumLeaseEgressBytes,
  teardownOf,
  wakeWaiters,
} from "./lease-model.ts";
import { LeaseReaper, raceDeadline } from "./lease-reaper.ts";
import { DaemonHttpError } from "./ops.ts";

export {
  isSafeBasename,
  type LeaseDownloadEntry,
  type LeaseUploadReceipt,
  MAX_LEASE_UPLOAD_FILES,
  MAX_LEASE_UPLOAD_TOTAL_BYTES,
  MAX_UPLOAD_BYTES,
} from "./lease-files.ts";
export type {
  DaemonCapacity,
  DaemonHostBackend,
  DaemonHostCapacity,
  DaemonMetricsSnapshot,
  DrainResult,
  LeaseProfileRequest,
  ManagedLeaseReapState,
} from "./lease-model.ts";

export interface DaemonLeaseManagerOptions {
  nodeId: string;
  bootId: string;
  backend: DaemonHostBackend;
  auth: DaemonAuthStore;
  journal: DaemonJournal;
  defaultRenderProfile?: RenderProfile;
  drainGraceMs?: number;
  compactionIntervalMs?: number;
  initialNodeState?: NodeLifecycleState;
  /**
   * When true, DELETE /v1/leases/:id synchronously revokes auth, gateways, op lane, and egress
   * binding, marks the lease `reaping`, returns 200 { ok: true, reaping: true } in <2ms, and
   * finishes VM/Chrome teardown on a bounded background reaper queue while keeping admission slots
   * held. The lease is only marked retired in the journal after `provider.end()` succeeds.
   * Callers may pass `?sync=1` to force synchronous confirmed-reap semantics.
   */
  asyncReap?: boolean;
  /** Maximum concurrent background reap tasks when asyncReap is enabled (default: 4). */
  maxConcurrentReaps?: number;
  /** Hard cap on pending entries waiting in the background reap queue (default: 256). */
  maxReapQueueDepth?: number;
  /** Encrypted principal-bound profile store backing `profileId` on create and `/profile/save`. */
  profileStore?: EncryptedProfileStore;
  /** Optional default upstream proxy used to align remote persona geo/timezone/locale. */
  defaultUpstreamProxy?: UpstreamProxyConfig;
}

/**
 * Coordinates one daemon's leases: node lifecycle and capacity, and delegates admission
 * (`LeaseCreator`), grant-scoped access (`LeaseAccess`), and teardown/drain (`LeaseReaper`).
 */
export class DaemonLeaseManager {
  readonly nodeId: string;
  readonly bootId: string;
  private readonly ctx: LeaseContext;
  private readonly creator: LeaseCreator;
  private readonly access: LeaseAccess;
  private readonly reaper: LeaseReaper;
  private readonly drainGraceMs: number;
  private readonly asyncReap: boolean;
  private healthState: HealthState = "accepting";
  private compactionTimer?: ReturnType<typeof setInterval>;

  constructor(options: DaemonLeaseManagerOptions) {
    this.nodeId = options.nodeId;
    this.bootId = options.bootId;
    this.ctx = new LeaseContext(options.backend, options.auth, options.journal, options.bootId);
    this.creator = new LeaseCreator(
      this.ctx,
      options.profileStore,
      options.defaultRenderProfile,
      options.defaultUpstreamProxy,
    );
    this.access = new LeaseAccess(this.ctx, options.profileStore);
    this.reaper = new LeaseReaper(this.ctx, {
      maxConcurrentReaps: Math.max(1, Math.floor(options.maxConcurrentReaps ?? 4)),
      maxReapQueueDepth: Math.max(1, Math.floor(options.maxReapQueueDepth ?? 256)),
    });
    this.drainGraceMs = options.drainGraceMs ?? 30_000;
    this.asyncReap = Boolean(options.asyncReap);
    if (options.initialNodeState) {
      this.transitionNodeState(options.initialNodeState);
    }

    const intervalMs = options.compactionIntervalMs ?? 60_000;
    if (intervalMs > 0) {
      this.compactionTimer = setInterval(() => {
        this.compact();
      }, intervalMs);
      this.compactionTimer.unref?.();
    }
  }

  getNodeState(): NodeLifecycleState {
    return this.ctx.nodeState;
  }

  /**
   * Transitions the E2B-style 4-state node lifecycle (`healthy | not_ready | draining | shutting_down`).
   * `shutting_down` is terminal and cannot transition back to any other state.
   */
  transitionNodeState(next: NodeLifecycleState): boolean {
    const { ctx } = this;
    if (ctx.nodeState === "shutting_down" && next !== "shutting_down") {
      return false;
    }
    ctx.nodeState = next;
    if (next === "healthy") {
      ctx.draining = false;
      this.healthState = "accepting";
    } else if (next === "not_ready") {
      this.healthState = "unhealthy";
    } else {
      ctx.draining = true;
      this.healthState = next === "draining" ? "draining" : "unhealthy";
      ctx.backend.stopRefill();
    }
    return true;
  }

  getHealthState(): HealthState {
    return this.healthState;
  }

  setHealthState(state: HealthState): void {
    const { ctx } = this;
    if (ctx.nodeState === "shutting_down") {
      return;
    }
    this.healthState = state;
    if (state === "accepting") {
      ctx.nodeState = "healthy";
      ctx.draining = false;
    } else if (state === "draining") {
      ctx.nodeState = "draining";
      ctx.draining = true;
    } else {
      ctx.nodeState = "not_ready";
    }
  }

  outstandingWorkCount(): number {
    return this.creator.inFlightCount + this.reaper.pendingCount;
  }

  private countLeases(match: (managed: ManagedLease) => boolean): number {
    let count = 0;
    for (const managed of this.ctx.leases.values()) {
      if (match(managed)) count += 1;
    }
    return count;
  }

  getMetricsSnapshot(): DaemonMetricsSnapshot {
    let liveEgressBytes = 0;
    for (const managed of this.ctx.leases.values()) {
      if (managed.state.kind === "active") liveEgressBytes += sumLeaseEgressBytes(managed.control);
    }
    const { counters } = this.creator;
    return {
      nodeState: this.ctx.nodeState,
      activeLeases: this.countLeases((m) => m.state.kind === "active"),
      reapingLeases: this.countLeases((m) => m.state.kind === "reaping"),
      reapFailedLeases: this.countLeases((m) => m.state.kind === "reap_failed"),
      outstandingWork: this.outstandingWorkCount(),
      createsAccepted: counters.accepted,
      createsReplayed: counters.replayed,
      createsRefused: counters.refused,
      createsErrored: counters.errored,
      admissionRefusalsByReason: Object.fromEntries(counters.refusalsByReason),
      egressBytesTotal: this.ctx.retiredEgressBytes + liveEgressBytes,
    };
  }

  getCapacity(): DaemonCapacity {
    const { backend, nodeState } = this.ctx;
    const cap = backend.capacity();
    const admission = backend.admissionSnapshot?.().config;
    return {
      ...cap,
      ...(admission
        ? {
            host: {
              memoryMiB: admission.hostMemoryMiB,
              physicalCores: admission.hostPhysicalCores,
              usableMemoryMiB: Math.floor(admission.usableMemoryMiB),
              usableCores: Number(admission.usableCores.toFixed(2)),
            },
          }
        : {}),
      nodeId: this.nodeId,
      bootId: this.bootId,
      lifecycleState: nodeState,
      outstandingWork: this.outstandingWorkCount(),
      activeSlots: Math.max(cap.activeSlots, this.activeLeaseCount()),
      reapingSlots: this.reapingLeaseCount(),
      state: nodeState === "healthy" ? cap.state : nodeState === "draining" ? "draining" : "unhealthy",
    };
  }

  activeLeaseCount(): number {
    return this.countLeases((m) => m.state.kind !== "reaped");
  }

  reapingLeaseCount(): number {
    return this.countLeases((m) => m.state.kind === "reaping" || m.state.kind === "reap_failed");
  }

  pendingReapCount(): number {
    return this.reaper.pendingCount;
  }

  compact(): void {
    const { ctx } = this;
    ctx.auth.compactExpired();
    if (!ctx.journalClosed) {
      ctx.journal.compact();
    }
    ctx.backend.evictRetired?.();
    const now = Date.now();
    for (const [leaseId, managed] of ctx.leases) {
      if (managed.state.kind === "reaped" && now - managed.state.receipt.reapedAtMs > 15 * 60_000) {
        ctx.leases.delete(leaseId);
      }
    }
  }

  createLease(params: {
    actor: AuthenticatedApiKey;
    idempotencyKey: string;
    body: CreateLease;
    profile?: LeaseProfileRequest;
    waitMs: number;
    signal?: AbortSignal;
  }): Promise<{ status: 201 | 202; reply: CreateReply }> {
    return this.creator.createLease(params);
  }

  getLeaseStatus(params: {
    leaseId: string;
    apiKey?: AuthenticatedApiKey;
    grant?: StoredGrantRecord;
    waitMs: number;
    includeOwner: boolean;
    signal?: AbortSignal;
  }): Promise<LeaseStatus> {
    return this.access.getLeaseStatus(params);
  }

  handleControl(params: {
    leaseId: string;
    generation: number;
    grant: StoredGrantRecord;
    request: ControlRequest;
    idempotencyKey?: string;
    /** Origin the live-view `url` is built on (the daemon's public origin). */
    publicOrigin: string;
  }): Promise<ControlReply> {
    return this.access.handleControl(params);
  }

  dispatchOp(params: {
    leaseId: string;
    generation: number;
    rawToken: string;
    request: OpRequest;
    idempotencyKey?: string;
  }): Promise<OpReply> {
    return this.access.dispatchOp(params);
  }

  authorizeLiveView(
    leaseId: string,
    rawToken: string | undefined,
  ): { runtime: RuntimeSession; grantId: string; mode: LiveViewMode; expiresAtMs: number; fps?: number } {
    return this.access.authorizeLiveView(leaseId, rawToken);
  }

  getOrCreateCdpGateway(
    leaseId: string,
    rawToken: string,
  ): Promise<{ gateway: CdpGateway; grant: StoredGrantRecord }> {
    return this.access.getOrCreateCdpGateway(leaseId, rawToken);
  }

  authorizeLeaseFiles(
    leaseId: string,
    rawToken: string | undefined,
    need: "read" | "full",
  ): { managed: ManagedLease; runtime: RuntimeSession } {
    return this.access.authorizeLeaseFiles(leaseId, rawToken, need);
  }

  listDownloads(leaseId: string, rawToken: string | undefined): LeaseDownloadEntry[] {
    return this.access.listDownloads(leaseId, rawToken);
  }

  resolveDownload(
    leaseId: string,
    rawToken: string | undefined,
    filename: string,
  ): { path: string; bytes: number } {
    return this.access.resolveDownload(leaseId, rawToken, filename);
  }

  writeUpload(
    leaseId: string,
    rawToken: string | undefined,
    filename: string,
    contentBase64: string,
  ): LeaseUploadReceipt {
    return this.access.writeUpload(leaseId, rawToken, filename, contentBase64);
  }

  saveProfile(
    leaseId: string,
    rawToken: string | undefined,
    request: LeaseProfileRequest & { expectedVersion?: number },
  ): Promise<EncryptedProfileMetadata> {
    return this.access.saveProfile(leaseId, rawToken, request);
  }

  async deleteLease(params: {
    leaseId: string;
    generation: number;
    actor: AuthenticatedApiKey;
    reason: RetirementReason;
    sync?: boolean;
  }): Promise<RetirementReceipt> {
    const { leaseId, generation, actor, reason, sync } = params;
    const managed = this.ctx.leases.get(leaseId);
    if (!managed) {
      const rec = this.ctx.journal.getLeaseRecord(leaseId);
      if (!rec || rec.principalId !== actor.principalId) {
        throw new DaemonHttpError(404, "not_found", "lease_not_found");
      }
      if (rec.state === "retired" && rec.retirement) {
        if (rec.retirement.generation !== generation) {
          throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
        }
        return { ...rec.retirement, idempotentReplay: true };
      }
      throw new DaemonHttpError(410, "lease_lost", "owner_boot_lost");
    }

    if (managed.principalId !== actor.principalId) {
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    }

    const state = managed.state;
    if (state.kind === "reaped") {
      if (state.receipt.generation !== generation) {
        throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
      }
      return { ...state.receipt, idempotentReplay: true };
    }

    if (generation !== this.ctx.generationOf(managed)) {
      throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
    }

    const teardown = teardownOf(state);
    if (teardown) {
      if (!sync && state.kind === "reaping" && state.provisional) {
        return { ...state.provisional, idempotentReplay: true };
      }
      const receipt = await (sync ? teardown.confirmed : teardown.started);
      return { ...receipt, idempotentReplay: true };
    }

    const background = this.asyncReap && !sync;
    if (background && this.reaper.isFull()) {
      throw new DaemonHttpError(503, "service_unavailable", "reap_queue_full", 250);
    }
    return this.reaper.startTeardown(managed, generation, reason, background).started;
  }

  async drain(graceMs = this.drainGraceMs): Promise<DrainResult> {
    if (this.ctx.drainPromise) return this.ctx.drainPromise;
    this.transitionNodeState("draining");
    this.ctx.drainPromise = this.performDrain(graceMs);
    return this.ctx.drainPromise;
  }

  private async performDrain(graceMs: number): Promise<DrainResult> {
    const { ctx } = this;
    if (this.compactionTimer) {
      clearInterval(this.compactionTimer);
      this.compactionTimer = undefined;
    }

    // Wake any readiness waiters so in-flight createLease calls settle immediately
    for (const managed of ctx.leases.values()) {
      wakeWaiters(managed);
    }

    const startMs = Date.now();
    const clampedGraceMs = Math.max(0, Math.floor(graceMs));
    // Enforce ONE explicit overall deadline across create join, voluntary drain, force-reap,
    // pending reaps, and backend.close(). For graceMs === 0 (immediate shutdown / daemon.close()),
    // skip voluntary waiting and apply a bounded 2s escalation ceiling for force cleanup so a
    // stuck provider.end() or backend.close() can never hang indefinitely.
    const overallCutoff = clampedGraceMs === 0 ? startMs + 2_000 : startMs + clampedGraceMs;
    const voluntaryCutoff =
      clampedGraceMs === 0 ? startMs : startMs + Math.max(1, Math.floor(clampedGraceMs * 0.5));
    const liveActive = () => this.countLeases((m) => m.state.kind === "active");
    let timedOut = false;

    // 1. Join in-flight create reservations within deadline
    while (this.creator.inFlightCount > 0) {
      const createCutoff = liveActive() > 0 ? voluntaryCutoff : overallCutoff;
      const step = await raceDeadline(this.creator.inFlightSettled(), createCutoff);
      if (step.timedOut) {
        timedOut = true;
        break;
      }
    }

    // 2. Wait voluntarily for active leases up to voluntaryCutoff
    while (liveActive() > 0 && Date.now() < voluntaryCutoff) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(25, Math.max(1, voluntaryCutoff - Date.now())));
        t.unref?.();
      });
    }

    // 3. Force-retire all active & reap_failed leases, then 4. join remaining background reaps
    if (await this.reaper.forceRetireAll(overallCutoff)) timedOut = true;
    if (await this.reaper.joinPending(overallCutoff)) timedOut = true;

    // 5. Close backend within overallCutoff
    const backendClosePromise = Promise.resolve().then(() => ctx.backend.close());
    backendClosePromise.catch(() => {});
    const closeStep = await raceDeadline(backendClosePromise, overallCutoff);
    if (closeStep.timedOut) {
      timedOut = true;
    }

    ctx.journalClosed = true;
    ctx.journal.close();
    this.transitionNodeState("shutting_down");

    const unreapedCount = Math.max(
      this.countLeases((m) => m.state.kind !== "reaped"),
      this.reaper.pendingCount,
    );
    return { ok: !timedOut && unreapedCount === 0, timedOut, unreapedCount };
  }
}
