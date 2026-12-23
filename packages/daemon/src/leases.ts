import type * as Contracts from "@belljar/contracts";
import type { UpstreamProxyPool } from "@belljar/engine";
import type { EncryptedProfileStore } from "@belljar/runtime";
import type { AuthenticatedApiKey } from "./actor-policy.ts";
import type { DaemonAudit } from "./audit-wiring.ts";
import type { DaemonAuthStore } from "./auth.ts";
import { admissionLabels, type DaemonJournal } from "./journal.ts";
import { LeaseAccess } from "./lease-access.ts";
import { LeaseCreator } from "./lease-create.ts";
import * as Lease from "./lease-model.ts";
import { LeaseReaper, raceDeadline } from "./lease-reaper.ts";
import { DaemonHttpError } from "./ops.ts";
import { DaemonWebhooks } from "./webhooks.ts";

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

class DirectoryLeaseCreator extends LeaseCreator {
  override createLease(params: Parameters<LeaseCreator["createLease"]>[0]) {
    const labels = params.body.labels;
    return admissionLabels.run(labels && { ...labels }, () => super.createLease(params));
  }
}

/** Records each lease's refused egress before teardown drops its control channel. */
class AuditedLeaseReaper extends LeaseReaper {
  constructor(
    private readonly leaseCtx: Lease.LeaseContext,
    options: ConstructorParameters<typeof LeaseReaper>[1],
  ) {
    super(leaseCtx, options);
  }

  override startTeardown(...args: Parameters<LeaseReaper["startTeardown"]>) {
    this.leaseCtx.audit?.observeEgress(args[0]);
    return super.startTeardown(...args);
  }
}

export interface DaemonLeaseManagerOptions extends Contracts.WebhookOptions {
  nodeId: string;
  bootId: string;
  backend: Lease.DaemonHostBackend;
  auth: DaemonAuthStore;
  journal: DaemonJournal;
  defaultRenderProfile?: Contracts.RenderProfile;
  drainGraceMs?: number;
  compactionIntervalMs?: number;
  initialNodeState?: Contracts.NodeLifecycleState;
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
  /** Post-close download archive and persistent workspaces (`/v1/workspaces`, `CreateLease.workspaceId`). */
  artifactStore?: Contracts.ArtifactStore;
  defaultUpstreamProxy?: Contracts.UpstreamProxyConfig;
  defaultFallbackUpstreamProxies?: readonly Contracts.UpstreamProxyConfig[];
  onLeaseAdmitted?: (leaseId: string) => void;
  audit?: DaemonAudit;
  proxyPool?: UpstreamProxyPool;
  allowLoopbackProxy?: boolean;
  /** Lets explicit proxy rotations enable remote DNS (`socks5h:` / `allowUpstreamHostnameResolution`). Default false. */
  allowRemoteProxyDns?: boolean;
  caBundlePem?: string | readonly string[];
}

/** The pause before trying again to end an expired session that would not end. */
const EXPIRY_RETRY_MS = 1_000;

export class DaemonLeaseManager {
  readonly webhooks: DaemonWebhooks;
  readonly nodeId: string;
  readonly bootId: string;
  private readonly ctx: Lease.LeaseContext;
  readonly creator: LeaseCreator;
  readonly access: LeaseAccess;
  private readonly reaper: LeaseReaper;
  readonly proxyPool?: UpstreamProxyPool;
  readonly allowLoopbackProxy: boolean;
  readonly allowRemoteProxyDns: boolean;
  readonly caBundlePem?: string | readonly string[];
  readonly defaultUpstreamProxy?: Contracts.UpstreamProxyConfig;
  readonly defaultFallbackUpstreamProxies?: readonly Contracts.UpstreamProxyConfig[];
  private readonly drainGraceMs: number;
  private readonly asyncReap: boolean;
  private healthState: Contracts.HealthState = "accepting";
  private compactionTimer?: ReturnType<typeof setInterval>;

  constructor(options: DaemonLeaseManagerOptions) {
    this.nodeId = options.nodeId;
    this.bootId = options.bootId;
    this.ctx = new Lease.LeaseContext(options.backend, options.auth, options.journal, options.bootId);
    this.ctx.artifactStore = options.artifactStore;
    const { audit } = options;
    this.ctx.audit = audit;
    const onMutation = audit?.webhookHook(options.onMutation) ?? options.onMutation;
    const { allowLoopbackWebhooks, webhookTimeoutMs, controlStore, maxAttempts, retryBackoffMs } = options;
    this.webhooks = new DaemonWebhooks({
      allowLoopbackWebhooks,
      webhookTimeoutMs,
      ...(controlStore ? { controlStore, claimOwner: options.claimOwner ?? options.nodeId } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(retryBackoffMs !== undefined ? { retryBackoffMs } : {}),
      ...(options.dlqPollIntervalMs !== undefined ? { dlqPollIntervalMs: options.dlqPollIntervalMs } : {}),
      ...(onMutation ? { onMutation } : {}),
    });
    this.webhooks.bind(this.ctx, options.onLeaseAdmitted);
    if (audit) this.auditLifecycle(audit);
    this.endExpired();
    this.creator = new DirectoryLeaseCreator(
      this.ctx,
      options.profileStore,
      options.defaultRenderProfile,
      options.defaultUpstreamProxy,
    );
    this.access = new LeaseAccess(this.ctx, options.profileStore);
    this.reaper = new AuditedLeaseReaper(this.ctx, {
      maxConcurrentReaps: Math.max(1, Math.floor(options.maxConcurrentReaps ?? 4)),
      maxReapQueueDepth: Math.max(1, Math.floor(options.maxReapQueueDepth ?? 256)),
    });
    this.proxyPool = options.proxyPool;
    this.allowLoopbackProxy = options.allowLoopbackProxy === true;
    this.allowRemoteProxyDns = options.allowRemoteProxyDns === true;
    this.caBundlePem = options.caBundlePem;
    this.defaultUpstreamProxy = options.defaultUpstreamProxy;
    this.defaultFallbackUpstreamProxies = options.defaultFallbackUpstreamProxies;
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

  get audit(): DaemonAudit | undefined {
    return this.ctx.audit;
  }

  get backend(): Lease.DaemonHostBackend {
    return this.ctx.backend;
  }

  generationOf(managed: Lease.ManagedLease): number {
    return this.ctx.generationOf(managed);
  }

  /**
   * Ends each session when its time is up or nobody uses it, as if its client had. The provider stops the browser
   * then by itself, but nothing above it hears of that: not the journal, the webhooks, nor the agent that keeps a
   * place for the session. A drain waits for sessions, so it needs to hear of it too.
   */
  private endExpired(): void {
    const { ctx } = this;
    const { onAdmitted, onRetired } = ctx;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const wait = (id: string, ms: number): void => {
      const timer = setTimeout(end, Math.min(ms, 2 ** 31 - 1), id);
      timer.unref();
      timers.set(id, timer);
    };
    const end = (id: string): void => {
      const lease = ctx.leases.get(id);
      if (!lease || lease.state.kind === "reaped" || ctx.journalClosed) return;
      const due = ctx.backend.provider.endsAt?.(id) ?? {
        atMs: lease.acquired.deadlineMs,
        reason: "deadline_expired" as const,
      };
      const left = due.atMs - Date.now();
      if (left > 0) {
        wait(id, left);
        return;
      }
      const ending =
        Lease.teardownOf(lease.state) ??
        this.reaper.startTeardown(lease, ctx.generationOf(lease), due.reason, false);
      ending.confirmed.catch(() => wait(id, EXPIRY_RETRY_MS));
    };
    ctx.onAdmitted = (id) => {
      onAdmitted?.(id);
      end(id);
    };
    ctx.onRetired = (id) => {
      clearTimeout(timers.get(id));
      timers.delete(id);
      onRetired?.(id);
    };
  }

  /** Chains lease admission and confirmed retirement into the audit log, after the webhook hooks. */
  private auditLifecycle(audit: DaemonAudit): void {
    const { ctx } = this;
    const { onAdmitted, onRetired } = ctx;
    ctx.onAdmitted = (id) => {
      onAdmitted?.(id);
      const lease = ctx.leases.get(id);
      if (lease) audit.leaseCreated(lease);
    };
    ctx.onRetired = (id) => {
      const lease = ctx.leases.get(id);
      if (lease?.state.kind === "reaped") audit.leaseRetired(lease, lease.state.receipt);
      onRetired?.(id);
    };
  }

  ownerMetadata(leaseId: string) {
    const managed = this.ctx.leases.get(leaseId);
    if (!managed) throw new Error("unknown_owner_lease");
    return { principalId: managed.principalId, labels: managed.labels ?? {} };
  }

  listLeases(principalId: string): Contracts.LeaseSummaryV1[] {
    const leases: Contracts.LeaseSummaryV1[] = [];
    const now = Date.now();
    for (const managed of this.ctx.leases.values()) {
      if (
        managed.principalId !== principalId ||
        Lease.isLeaseEndedOrEnding(managed) ||
        managed.failureCode ||
        managed.acquired.deadlineMs <= now
      )
        continue;
      const status = this.ctx.buildLeaseStatus(managed);
      if (status.state === "revoked" || status.state === "reaped") continue;
      leases.push({
        leaseId: managed.leaseId,
        handle: managed.leaseId,
        state: status.ready ? "active" : "starting",
        createdAtMs: managed.acquired.acquiredAtMs,
        expiresAtMs: managed.acquired.deadlineMs,
        labels: { ...managed.labels },
        generation: status.generation,
      });
    }
    return leases;
  }

  getNodeState(): Contracts.NodeLifecycleState {
    return this.ctx.nodeState;
  }

  /**
   * Transitions the E2B-style 4-state node lifecycle (`healthy | not_ready | draining | shutting_down`).
   * `shutting_down` is terminal and cannot transition back to any other state.
   */
  transitionNodeState(next: Contracts.NodeLifecycleState): boolean {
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

  getHealthState(): Contracts.HealthState {
    return this.healthState;
  }

  setHealthState(state: Contracts.HealthState): void {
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

  private countLeases(match: (managed: Lease.ManagedLease) => boolean): number {
    let count = 0;
    for (const managed of this.ctx.leases.values()) {
      if (match(managed)) count += 1;
    }
    return count;
  }

  getMetricsSnapshot(): Lease.DaemonMetricsSnapshot {
    let liveEgressBytes = 0;
    for (const managed of this.ctx.leases.values()) {
      if (managed.state.kind === "active") liveEgressBytes += Lease.sumLeaseEgressBytes(managed.control);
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

  getCapacity(): Lease.DaemonCapacity {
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

  /** Called only after confirmed provider teardown and journal retirement. */
  onLeaseRetired(callback: (leaseId: string) => void): void {
    this.webhooks.onRetired = callback;
  }

  get artifactStore(): Contracts.ArtifactStore | undefined {
    return this.ctx.artifactStore;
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
    const now = Date.now();
    for (const [leaseId, managed] of ctx.leases) {
      this.webhooks.observeProvider(ctx, managed);
      if (managed.state.kind === "reaped" && now - managed.state.receipt.reapedAtMs > 15 * 60_000) {
        ctx.leases.delete(leaseId);
      }
    }
    ctx.backend.evictRetired?.();
  }

  async deleteLease(params: {
    leaseId: string;
    generation: number;
    actor: AuthenticatedApiKey;
    reason: Contracts.RetirementReason;
    sync?: boolean;
  }): Promise<Contracts.RetirementReceipt> {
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

    const teardown = Lease.teardownOf(state);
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

  async drain(graceMs = this.drainGraceMs): Promise<Lease.DrainResult> {
    if (this.ctx.drainPromise) return this.ctx.drainPromise;
    this.transitionNodeState("draining");
    this.ctx.drainPromise = this.performDrain(graceMs);
    return this.ctx.drainPromise;
  }

  private async performDrain(graceMs: number): Promise<Lease.DrainResult> {
    const { ctx } = this;

    // Wake any readiness waiters so in-flight createLease calls settle immediately
    for (const managed of ctx.leases.values()) {
      Lease.wakeWaiters(managed);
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

    // Kept until here: sessions can take a drain hours, and what has expired must still go.
    clearInterval(this.compactionTimer);
    this.compactionTimer = undefined;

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

    await this.webhooks.close();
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
