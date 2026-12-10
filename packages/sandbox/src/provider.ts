import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AcquireResult,
  type BrowserControl,
  type CapacityV1,
  type ControlAttachOptions,
  type ControlCapability,
  HostAdmissionController,
  type HostAdmissionOptions,
  type HostAdmissionSnapshot,
  IncompleteCloseError,
  type IssueControlTokenOptions,
  type LeaseProvider,
  type LeaseStatus,
  type MemoryForkProvider,
  type PendingLease,
  type ReadyLease,
  type ReadyResult,
  type RenderProfile,
  type RetirementReason,
  type RetirementReceipt,
  type ScopedControlToken,
  type SessionSpec,
} from "@belljar/contracts";
import { capacityFromAdmission, LeaseCustody, refuseAcquire } from "@belljar/engine/internal";
import { type ActiveSandboxLease, LeaseBinder } from "./lease-binding.ts";
import { ManifestVerificationError, type SignedCohortManifest, verifyCohortManifest } from "./manifest.ts";
import { MemoryForker } from "./memory-fork.ts";
import { MicroVmHost, type MicroVmSlot } from "./microvm.ts";
import { validateNetnsEgressPolicy } from "./netns-egress.ts";
import type { PrewarmAssetsOptions, PrewarmAssetsResult } from "./prewarm.ts";
import {
  computeRenderProfileDigest,
  detectHostCapacity,
  type FirecrackerBootStrategy,
  type FirecrackerLeaseProviderOptions,
  type ForkLeaseOptions,
  type HibernatedVmSnapshot,
  type HibernateLeaseOptions,
  MIB,
  MIN_FIRECRACKER_MEM_SIZE_MIB,
  type ResumeHibernatedLeaseOptions,
  type SandboxReadinessTrace,
} from "./provider-types.ts";
import { SnapshotStore } from "./snapshot-store.ts";
import { GUEST_INIT_PROTOCOL } from "./vsock-protocol.ts";
import { WarmPool } from "./warm-pool.ts";

export {
  computeRenderProfileDigest,
  detectHostCapacity,
  type FirecrackerBootStrategy,
  type FirecrackerLeaseProviderOptions,
  type ForkLeaseOptions,
  type ForkRefusalReason,
  ForkSecurityError,
  type HibernatedVmSnapshot,
  type HibernateLeaseOptions,
  HibernationError,
  type HibernationRefusalReason,
  MAX_FORK_COUNT,
  MIN_FIRECRACKER_MEM_SIZE_MIB,
  type ResumeHibernatedLeaseOptions,
  type SandboxReadinessTrace,
  type SlotOrigin,
  type SpawnVmmRequest,
  UnreapedVmmBootError,
  type VmmProcessHandle,
  type VmmSpawner,
} from "./provider-types.ts";
export { sharedMemoryForkParent } from "./snapshot-store.ts";
export {
  buildFirecrackerSpawnCommand,
  createRealFirecrackerSpawner,
  resolvePrctlMergeBinary,
} from "./vmm-spawner.ts";

const DEFAULT_HIBERNATION_TTL_MS = 60 * 60_000;
/** Measured idle PSS of a warm Chrome 159 microVM (768 MiB guest); a base-snapshot pool VM measures ~510 MiB. */
const MEASURED_WARM_VM_PSS_MIB = 625;

/** Host RAM / CPU come from `detectHostCapacity()`; per-lease memory from `memSizeMib` (see constructor). */
const FIRECRACKER_HOST_ADMISSION_DEFAULTS = {
  ramReserveFraction: 0.2,
  cpuReserveFraction: 0.3,
  maxConcurrentRefills: 2,
  perLeaseActiveCores: 0.45,
  perLeaseWarmCores: 0.01,
} satisfies HostAdmissionOptions;

export class FirecrackerLeaseProvider implements LeaseProvider, MemoryForkProvider {
  private readonly manifest: SignedCohortManifest;
  private readonly manifestPublicKeyPem: string;
  private readonly verifyManifestFilesOnDisk: boolean;
  private readonly expectedCpuTemplate?: string;
  private readonly bootStrategy: FirecrackerBootStrategy;
  private readonly memSizeMib: number;
  private readonly maxConcurrent: number;
  private readonly runtimeDir: string;
  private readonly ownsRuntimeDir: boolean;
  private readonly admission: HostAdmissionController;
  private readonly snapshots: SnapshotStore;
  private readonly vms: MicroVmHost;
  private readonly binder: LeaseBinder;
  private readonly forker: MemoryForker;

  private readonly custody: LeaseCustody<ActiveSandboxLease>;
  private readonly pool: WarmPool;
  private closing = false;
  private closed = false;
  #closePromise: Promise<void> | null = null;

  constructor(options: FirecrackerLeaseProviderOptions) {
    this.manifest = options.manifest;
    this.manifestPublicKeyPem = options.manifestPublicKeyPem;
    this.verifyManifestFilesOnDisk = options.verifyManifestFilesOnDisk ?? false;
    this.expectedCpuTemplate = options.expectedCpuTemplate;
    this.bootStrategy = options.bootStrategy ?? "cold_vm";
    const requestedMemSizeMib = options.memSizeMib ?? 2048;
    if (requestedMemSizeMib < MIN_FIRECRACKER_MEM_SIZE_MIB) {
      throw new RangeError(
        `Firecracker memSizeMib must be at least ${MIN_FIRECRACKER_MEM_SIZE_MIB} MiB (received ${requestedMemSizeMib} MiB; 512 MiB OOM-kills Chrome 159)`,
      );
    }
    this.memSizeMib = requestedMemSizeMib;
    if (
      this.bootStrategy === "base_snapshot" &&
      (options.egressTransport ?? "vsock_connect") !== "vsock_connect"
    ) {
      throw new RangeError('bootStrategy "base_snapshot" requires egressTransport "vsock_connect"');
    }
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 8);
    this.custody = new LeaseCustody<ActiveSandboxLease>(
      {
        fence: (record) => {
          // Fence a live netns session before awaiting control closures so an in-flight unseal() cannot commit.
          this.vms.sealNetnsPermanently(record.slot ?? record.preclaimedWarmSlot)?.catch(() => {});
        },
        release: (record) => this.retireVm(record),
      },
      options.controlTokenTtlMs,
    );

    if (options.runtimeDir) {
      this.runtimeDir = options.runtimeDir;
      mkdirSync(this.runtimeDir, { recursive: true });
      this.ownsRuntimeDir = false;
    } else {
      this.runtimeDir = mkdtempSync(join(tmpdir(), "belljar-fc-"));
      this.ownsRuntimeDir = true;
    }

    if (options.admission instanceof HostAdmissionController) {
      this.admission = options.admission;
    } else {
      // An active guest may dirty all of its RAM; an idle warm / pool VM is charged its measured PSS.
      this.admission = new HostAdmissionController({
        ...FIRECRACKER_HOST_ADMISSION_DEFAULTS,
        ...detectHostCapacity(),
        perLeaseActiveMemoryMiB: this.memSizeMib,
        perLeaseWarmMemoryMiB: Math.min(this.memSizeMib, MEASURED_WARM_VM_PSS_MIB),
        maxActiveSlots: this.maxConcurrent,
        ...options.admission,
      });
    }

    this.snapshots = new SnapshotStore(
      options.snapshotDir ?? join(this.runtimeDir, "snapshots"),
      options.forkSnapshotDir,
      (this.memSizeMib + 64) * MIB,
      options.hibernationKey ?? randomBytes(32),
    );
    const isClosing = () => this.closing || this.closed;
    this.vms = new MicroVmHost(options, {
      runtimeDir: this.runtimeDir,
      memSizeMib: this.memSizeMib,
      admission: this.admission,
      snapshots: this.snapshots,
      verifyCohort: () => this.verifyCohort(),
      isClosing,
    });
    this.pool = new WarmPool({
      vms: this.vms,
      admission: this.admission,
      manifest: this.manifest,
      bootStrategy: this.bootStrategy,
      size: Math.max(0, options.warmVmPoolSize ?? (this.bootStrategy === "warm_vm_pool" ? 2 : 0)),
      autoRefill: Boolean(options.autoRefill),
      prewarmPageCache: Boolean(options.prewarmPageCache),
      ...(options.prewarmOptions ? { prewarmOptions: options.prewarmOptions } : {}),
      verifyCohort: () => this.verifyCohort(),
      isClosing,
    });
    const binderDeps = {
      custody: this.custody,
      vms: this.vms,
      manifest: this.manifest,
      verifyCohort: (renderProfile?: RenderProfile) => this.verifyCohort(renderProfile),
      isClosing,
    };
    this.binder = new LeaseBinder(binderDeps);
    this.forker = new MemoryForker({
      ...binderDeps,
      binder: this.binder,
      admission: this.admission,
      snapshots: this.snapshots,
      maxConcurrent: this.maxConcurrent,
      memSizeMib: this.memSizeMib,
      hibernationTtlMs: options.hibernationTtlMs ?? DEFAULT_HIBERNATION_TTL_MS,
    });
  }

  get warmCount(): number {
    return this.pool.count;
  }

  get liveTrackedPids(): number[] {
    return [...this.vms.trackedVmmPids];
  }

  /** Snapshot directories still on disk (base, in-flight fork, hibernated, or held by a restored VM). */
  get liveSnapshotDirs(): string[] {
    return this.snapshots.liveDirs;
  }

  getAdmissionSnapshot(): HostAdmissionSnapshot {
    return this.admission.getAdmissionSnapshot();
  }

  stopRefill(): void {
    this.pool.stop();
  }

  /**
   * Prewarms cohort artifacts (`vmlinux`, `rootfs.ext4`, optional snapshot files) into
   * the host OS page cache using `MADV_POPULATE_READ` (via `prewarm-cache` when available)
   * or bounded chunked JS reads as fallback.
   */
  prewarm(options?: PrewarmAssetsOptions): Promise<PrewarmAssetsResult> {
    return this.pool.prewarm(options);
  }

  ensurePageCachePrewarmed(): Promise<PrewarmAssetsResult> {
    return this.pool.ensurePageCachePrewarmed();
  }

  /**
   * Single-flight background warm-pool replenishment.
   * Coalesces concurrent triggers and exits immediately when stopRefill() or close() is called.
   */
  scheduleWarmRefill(): void {
    this.pool.scheduleRefill();
  }

  warmup(count?: number): Promise<void> {
    return this.pool.warmup(count);
  }

  getLeaseStatus(leaseId: string): LeaseStatus | undefined {
    return this.custody.getLeaseStatus(leaseId);
  }

  evictRetiredLeases(olderThanMs?: number, maxRetained?: number): number {
    return this.custody.evictRetiredLeases(olderThanMs, maxRetained);
  }

  getCapacity(
    nodeId: string,
    bootId: string,
    state: "accepting" | "draining" | "unhealthy" = this.pool.stopped ? "draining" : "accepting",
  ): CapacityV1 {
    return capacityFromAdmission(this.admission.getAdmissionSnapshot(), {
      nodeId,
      bootId,
      state,
      engineDigest: this.manifest.payload.chromeDigest,
      isolation: "microvm_single_use",
      renderModes: this.vms.displayMode === "xvfb" ? ["xvfb"] : ["headless-new"],
      warmSlots: this.pool.count,
      maxConcurrent: this.maxConcurrent,
    });
  }

  getSandboxTrace(leaseId: string): SandboxReadinessTrace | undefined {
    return this.custody.leases.get(leaseId)?.sandboxTrace;
  }

  getEgressListenerStats(
    leaseId: string,
  ): { acceptedConnections: number; rejectedSealedConnections: number; bytesBridged: number } | null {
    const egress = this.custody.leases.get(leaseId)?.slot?.egress;
    return egress?.transport === "vsock_connect" ? egress.listener.stats : null;
  }

  verifyCohort(renderProfile?: RenderProfile): { manifestDigest: string; verifyMs: number } {
    const t0 = performance.now();
    const res = verifyCohortManifest(this.manifest, this.manifestPublicKeyPem, {
      verifyFilesOnDisk: this.verifyManifestFilesOnDisk,
      expectedGuestInitProtocol: GUEST_INIT_PROTOCOL,
      ...(this.expectedCpuTemplate ? { expectedCpuTemplate: this.expectedCpuTemplate } : {}),
      ...(renderProfile ? { expectedRenderProfileDigest: computeRenderProfileDigest(renderProfile) } : {}),
    });
    if (!res.valid) {
      throw new ManifestVerificationError(res.errors);
    }
    return {
      manifestDigest: res.manifestDigest,
      verifyMs: Math.max(0, Math.round(performance.now() - t0)),
    };
  }

  async acquire(spec: SessionSpec, requestId: string, deadlineMs: number): Promise<AcquireResult> {
    const window = this.custody.window(spec, requestId, deadlineMs, {
      closed: this.closed || this.closing,
      maxConcurrent: this.maxConcurrent,
    });
    if (!window.ok) return window.refusal;

    const leaseId = randomUUID();
    const warm = this.pool.peek();
    const adm = warm?.admissionSlotId
      ? this.admission.promoteWarmToActive(warm.admissionSlotId, leaseId)
      : this.admission.tryAdmitActive(leaseId);
    if (!adm.admitted) {
      return refuseAcquire(requestId, adm.reason ?? "host_capacity_refused", 250);
    }
    if (warm) {
      this.pool.take();
      warm.admissionSlotId = leaseId;
    }

    const result = this.custody.track(leaseId, {
      ...this.custody.newRecord(leaseId, spec, requestId, window),
      activeAdmissionId: leaseId,
      ...(warm ? { preclaimedWarmSlot: warm } : {}),
    });
    this.pool.scheduleRefill();
    return result;
  }

  async ready(lease: PendingLease): Promise<ReadyResult> {
    const record = this.custody.require(lease.leaseId);

    const readyStartPerf = performance.now();
    const queueMs = Math.max(0, Math.round(Date.now() - lease.acquiredAtMs));

    const allocStart = performance.now();
    let slot: MicroVmSlot | undefined;
    try {
      const { manifestDigest, verifyMs } = this.verifyCohort(record.spec.renderProfile);
      if (
        record.spec.engineDigest &&
        record.spec.engineDigest !== "external" &&
        record.spec.engineDigest !== this.manifest.payload.chromeDigest
      ) {
        throw new ManifestVerificationError([
          `requested engineDigest ${record.spec.engineDigest} does not match manifest chromeDigest ${this.manifest.payload.chromeDigest}`,
        ]);
      }

      if (this.vms.egressTransport === "netns_tap") {
        validateNetnsEgressPolicy(record.spec.egressPolicy, {
          allowIpOnlyDomainPolicy: this.vms.netnsTap?.allowIpOnlyDomainPolicy,
        });
      }

      record.machine.transition("allocated", lease.generation);

      const shiftedWarm = record.preclaimedWarmSlot ? undefined : this.pool.take();
      if (record.preclaimedWarmSlot) {
        slot = record.preclaimedWarmSlot;
        record.preclaimedWarmSlot = undefined;
      } else if (shiftedWarm) {
        slot = shiftedWarm;
        if (slot.admissionSlotId) {
          this.admission.releaseSlot(slot.admissionSlotId);
        }
        slot.admissionSlotId = lease.leaseId;
      } else {
        slot = await this.binder.bootFor(lease.leaseId, record, this.bootStrategy);
      }
      record.slot = slot;

      return await this.binder.bindAndIssueReady(lease, record, slot, {
        manifestDigest,
        verifyMs,
        queueMs,
        allocateMs: Math.round(performance.now() - allocStart),
        readyStartPerf,
      });
    } catch (error) {
      if (slot && !record.slot) {
        record.slot = slot;
      }
      // If ready() failed before ever touching/binding a preclaimed warm VM (e.g. manifest/engineDigest mismatch),
      // return the untouched sealed VM back to the warm pool so invalid requests cannot drain warm inventory.
      if (
        record.preclaimedWarmSlot &&
        !this.closed &&
        !this.closing &&
        record.machine.state === "pending" &&
        record.preclaimedWarmSlot.vmm.isAlive()
      ) {
        const untouched = record.preclaimedWarmSlot;
        const demoted = record.activeAdmissionId
          ? this.admission.demoteActiveToWarm(record.activeAdmissionId, untouched.id)
          : { admitted: false as const };
        if (demoted.admitted && demoted.slotId) {
          record.preclaimedWarmSlot = undefined;
          record.activeAdmissionId = undefined;
          untouched.admissionSlotId = demoted.slotId;
          this.pool.restore(untouched);
        }
      }
      await this.custody.retireFailedReady(
        lease.leaseId,
        record,
        () =>
          record.slot !== undefined ||
          record.preclaimedWarmSlot !== undefined ||
          record.unreapedCleanup !== undefined,
      );
      throw error;
    }
  }

  /**
   * Phase 0: eagerly builds the shared pre-Chrome base snapshot (`bootStrategy: "base_snapshot"`).
   * Every lease restores a private CoW clone of it and launches a brand-new Chrome inside.
   */
  prepareBaseSnapshot(): Promise<void> {
    return this.vms.ensureBaseSnapshot().then(() => {});
  }

  /**
   * Phase 1: clones a live lease (Chrome, page, cookies) into `count` same-principal leases.
   * Fails closed before pausing the source on: cross-tenant principal, `netns_tap`, bad count, a source
   * not ready/leased, wider egress policy, or insufficient capacity. All-or-nothing: if any clone fails,
   * every clone is ended.
   */
  async forkLease(leaseId: string, count: number, options: ForkLeaseOptions): Promise<ReadyLease[]> {
    const results = await this.forker.fork(leaseId, count, options);
    return results.map((r) => r.lease);
  }

  /** `MemoryForkProvider` hook for `@belljar/sdk` `session.fork()`. */
  async forkMemoryLease(lease: ReadyLease, count: number, spec: SessionSpec): Promise<ReadyResult[]> {
    return this.forker.fork(lease.leaseId, count, {
      principalId: spec.principalId,
      egressPolicy: spec.egressPolicy,
      deadlineMs: spec.deadlineMs,
    });
  }

  /**
   * Phase 2: snapshots a live lease into a private hibernation dir with an HMAC-authenticated manifest,
   * then retires the lease (VMM killed and reaped, admission released: 0 RAM while hibernated).
   */
  hibernateLease(leaseId: string, options: HibernateLeaseOptions): Promise<HibernatedVmSnapshot> {
    return this.forker.hibernate(leaseId, options);
  }

  /** A hibernated snapshot once its background compaction settled, with the allocated size after it. */
  getHibernatedSnapshot(snapshotId: string): Promise<HibernatedVmSnapshot | undefined> {
    return this.snapshots.compactedSnapshot(snapshotId);
  }

  /** `MemoryForkProvider` hook for `@belljar/sdk` `session.hibernate()`. */
  async hibernateMemoryLease(lease: ReadyLease, ttlMs: number): Promise<string> {
    const snap = await this.forker.hibernate(lease.leaseId, { principalId: lease.principalId, ttlMs });
    return snap.snapshotId;
  }

  /** `MemoryForkProvider` hook for `@belljar/sdk` `browser.resume()`. */
  resumeMemoryLease(snapshotRef: string, spec: SessionSpec, requestId: string): Promise<ReadyResult> {
    return this.forker.resume(snapshotRef, {
      principalId: spec.principalId,
      egressPolicy: spec.egressPolicy,
      deadlineMs: spec.deadlineMs,
      requestId,
    });
  }

  /**
   * Restores a hibernated snapshot into a fresh lease. Fails closed on unknown / expired snapshots, a wrong
   * principal, a wider egress policy, or a manifest / file mismatch. Single-use: the snapshot is consumed
   * once the lease is ready.
   */
  async resumeHibernatedLease(
    snapshotId: string,
    options: ResumeHibernatedLeaseOptions,
  ): Promise<ReadyLease> {
    return (await this.forker.resume(snapshotId, options)).lease;
  }

  deleteHibernatedSnapshot(snapshotId: string): boolean {
    return this.snapshots.deleteHibernated(snapshotId);
  }

  issueControlToken(
    leaseId: string,
    generation: number,
    options: IssueControlTokenOptions,
  ): ScopedControlToken {
    return this.custody.issueControlToken(leaseId, generation, options);
  }

  revokeControlToken(leaseId: string, tokenIdOrHash: string): boolean {
    return this.custody.revokeControlToken(leaseId, tokenIdOrHash);
  }

  openControl(
    lease: ReadyLease,
    capability: ControlCapability,
    options: ControlAttachOptions = {},
  ): Promise<BrowserControl> {
    return this.custody.attachControl(lease, capability, options, (record) => {
      if (!record.slot?.cdp || !record.slot.sessionId) {
        throw new Error(`Lease ${lease.leaseId} has no bound microVM control session`);
      }
      return { cdp: record.slot.cdp, sessionId: record.slot.sessionId, broker: record.slot.broker };
    });
  }

  /** Fences the lease and awaits the permanent kernel netns seal before resolving. */
  async revokeLease(leaseId: string, generation: number): Promise<void> {
    const record = this.custody.revoke(leaseId, generation);
    const slot = record?.slot ?? record?.preclaimedWarmSlot;
    if (!slot) return;
    if (slot.egress.transport === "vsock_connect") {
      slot.egress.listener.seal();
    }
    slot.broker.revoke();
    slot.cdp?.close();
    slot.controlSession.close();
    const sealTask = this.vms.sealNetnsPermanently(slot);
    if (!sealTask) return;
    try {
      await sealTask;
    } finally {
      if (slot.pendingSealPromise === sealTask) {
        slot.pendingSealPromise = undefined;
      }
    }
  }

  end(leaseId: string, generation: number, reason: RetirementReason): Promise<RetirementReceipt> {
    return this.custody.end(leaseId, generation, reason);
  }

  private async retireVm(record: ActiveSandboxLease): Promise<number | undefined> {
    let reapedPid: number | undefined;
    let slot = record.slot ?? record.preclaimedWarmSlot;
    if (!slot && record.bootPromise) {
      const pendingBoot = record.bootPromise;
      try {
        const booted = await pendingBoot;
        record.slot = booted;
        slot = booted;
      } catch {
        // Boot failed before producing a live VM slot; safe to release admission below.
      } finally {
        if (record.bootPromise === pendingBoot) {
          record.bootPromise = undefined;
        }
      }
    }
    if (!slot && record.slot) {
      slot = record.slot;
    }
    if (slot) {
      reapedPid = await this.vms.destroySlot(slot);
      // Clear slot references ONLY after destroySlot succeeds so failed teardown retries retain custody.
      if (record.slot === slot) record.slot = undefined;
      if (record.preclaimedWarmSlot === slot) record.preclaimedWarmSlot = undefined;
    } else if (record.unreapedCleanup) {
      reapedPid = await this.vms.destroyOrphan(record.unreapedCleanup);
      record.unreapedCleanup = undefined;
    }

    if (record.activeAdmissionId) {
      this.admission.releaseSlot(record.activeAdmissionId);
      record.activeAdmissionId = undefined;
    }
    this.pool.scheduleRefill();
    return reapedPid;
  }

  /**
   * Reconciles crash leftovers: `vm-*` working directories not owned by an active lease or warm VM slot,
   * `base-*` / `fork-*` / `hib-*` snapshot dirs this provider does not hold, and `/dev/shm` fork dirs of dead
   * processes. Call it at startup; it assumes this provider alone owns `runtimeDir`, `snapshotDir` and
   * `forkSnapshotDir`.
   */
  reconcileOrphans(): string[] {
    return [...this.vms.reconcileWorkDirs(), ...this.snapshots.reconcile()];
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.#closePromise) return this.#closePromise;
    this.closing = true;
    this.pool.stop();
    const run = this.performClose().then(
      () => {
        this.closed = true;
        if (this.#closePromise === run) {
          this.#closePromise = null;
        }
      },
      (error) => {
        if (this.#closePromise === run) {
          this.#closePromise = null;
        }
        throw error;
      },
    );
    this.#closePromise = run;
    return run;
  }

  private async performClose(): Promise<void> {
    const pendingRefills = this.pool.pending();
    const baseSnapshot = this.vms.pendingBaseSnapshot;
    if (baseSnapshot) pendingRefills.push(baseSnapshot);
    await Promise.allSettled(pendingRefills);

    const errors: unknown[] = [];
    const tasks = this.custody.endAll("pool_shutdown", errors);
    tasks.push(...this.pool.destroyAll(errors));
    for (const cleanup of [...this.vms.unreapedCleanups]) {
      tasks.push(
        this.vms.destroyOrphan(cleanup).then(
          () => {},
          (err) => {
            errors.push(err);
          },
        ),
      );
    }
    await Promise.all(tasks);
    await this.snapshots.releaseAll();

    try {
      if (errors.length > 0) {
        throw new IncompleteCloseError("FirecrackerLeaseProvider", errors);
      }
    } finally {
      this.snapshots.removeIdleForkRoot();
    }

    if (this.ownsRuntimeDir && !this.vms.hasActiveWorkDirs && existsSync(this.runtimeDir)) {
      try {
        rmSync(this.runtimeDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
