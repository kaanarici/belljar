// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { type HostAdmissionController, IncompleteCloseError } from "@belljar/contracts";
import { ExtensionValidationError } from "@belljar/contracts/extensions";
import {
  capacityFromAdmission,
  LeaseCustody,
  refuseAcquire,
  singleFlightTeardown,
} from "@belljar/engine/internal";
import { acquireHostLock, defaultHostLockDir, type HostLock } from "./host-lock.ts";
import { type HostReclaimAdapter, type HostReclaimReport, reclaimHost } from "./host-reclaim.ts";
import { type ActiveSandboxLease, LeaseBinder } from "./lease-binding.ts";
import { ManifestVerificationError, type SignedCohortManifest, verifyCohortManifest } from "./manifest.ts";
import { MicroVmHost, type MicroVmSlot } from "./microvm.ts";
import { validateNetnsEgressPolicy } from "./netns-egress.ts";
import type { PrewarmAssetsOptions, PrewarmAssetsResult } from "./prewarm.ts";
import * as Provider from "./provider-types.ts";
import { vmAdmission } from "./vm-admission.ts";
import type { VmCgroupConfig } from "./vm-cgroup.ts";
import { retireVm, sealRevokedSlot } from "./vm-retirement.ts";
import { GUEST_INIT_PROTOCOL } from "./vsock-transport.ts";
import { WarmPool } from "./warm-pool.ts";

export { defaultHostLockDir, HOST_LOCK_FILE, HostLockHeldError } from "./host-lock.ts";
export type { HostReclaimAdapter, HostReclaimReport } from "./host-reclaim.ts";
export {
  computeRenderProfileDigest,
  detectHostCapacity,
  type FirecrackerBootStrategy,
  type FirecrackerLeaseProviderOptions,
  MIN_FIRECRACKER_MEM_SIZE_MIB,
  type SandboxReadinessTrace,
  type SpawnVmmRequest,
  UnreapedVmmBootError,
  type VmmProcessHandle,
  type VmmSpawner,
} from "./provider-types.ts";
export type { VmCgroupConfig } from "./vm-cgroup.ts";
export { buildFirecrackerSpawnCommand, createRealFirecrackerSpawner } from "./vmm-spawner.ts";

export interface OrphanReconcileReport extends HostReclaimReport {
  /** `vm-*` work dirs and `base-*` snapshot dirs removed. */
  readonly dirs: string[];
}

export class FirecrackerLeaseProvider implements Contracts.LeaseProvider {
  private readonly manifest: SignedCohortManifest;
  private readonly manifestPublicKeyPem: string;
  private readonly verifyManifestFilesOnDisk: boolean;
  private readonly expectedCpuTemplate?: string;
  private readonly bootStrategy: Provider.FirecrackerBootStrategy;
  private readonly memSizeMib: number;
  private readonly maxConcurrent: number;
  private readonly runtimeDir: string;
  private readonly ownsRuntimeDir: boolean;
  private readonly hostLock?: HostLock;
  private readonly hostReclaimAdapter?: HostReclaimAdapter;
  private readonly vmCgroup?: VmCgroupConfig;
  private readonly admission: HostAdmissionController;
  private readonly vms: MicroVmHost;
  private readonly binder: LeaseBinder;

  private readonly custody: LeaseCustody<ActiveSandboxLease>;
  private readonly pool: WarmPool;
  private closing = false;
  readonly #shutdown: { destroyPromise?: Promise<void> } = {};

  constructor(options: Provider.FirecrackerLeaseProviderOptions) {
    this.manifest = options.manifest;
    this.manifestPublicKeyPem = options.manifestPublicKeyPem;
    this.verifyManifestFilesOnDisk = options.verifyManifestFilesOnDisk ?? false;
    this.expectedCpuTemplate = options.expectedCpuTemplate;
    this.bootStrategy = options.bootStrategy ?? "cold_vm";
    const requestedMemSizeMib = options.memSizeMib ?? 2048;
    if (requestedMemSizeMib < Provider.MIN_FIRECRACKER_MEM_SIZE_MIB) {
      throw new RangeError(
        `Firecracker memSizeMib must be at least ${Provider.MIN_FIRECRACKER_MEM_SIZE_MIB} MiB (received ${requestedMemSizeMib} MiB; 512 MiB OOM-kills Chrome 159)`,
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
        release: (record) => retireVm(record, this.vms, this.admission, this.pool),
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
    this.hostReclaimAdapter = options.hostReclaimAdapter;
    this.vmCgroup = options.vmCgroup;

    this.admission = vmAdmission(options, this.memSizeMib, this.maxConcurrent);
    const isClosing = () => this.closing;
    this.vms = new MicroVmHost(options, {
      runtimeDir: this.runtimeDir,
      memSizeMib: this.memSizeMib,
      admission: this.admission,
      snapshotDir: options.snapshotDir ?? join(this.runtimeDir, "snapshots"),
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
      ...(options.warmRefillQuietMs !== undefined ? { refillQuietMs: options.warmRefillQuietMs } : {}),
      prewarmPageCache: Boolean(options.prewarmPageCache),
      ...(options.prewarmOptions ? { prewarmOptions: options.prewarmOptions } : {}),
      verifyCohort: () => this.verifyCohort(),
      isClosing,
    });
    this.binder = new LeaseBinder({
      custody: this.custody,
      vms: this.vms,
      manifest: this.manifest,
      isClosing,
    });
    if (options.hostLock ?? options.egressTransport === "netns_tap") {
      this.hostLock = acquireHostLock(options.hostLockDir ?? defaultHostLockDir());
    }
  }

  get warmCount(): number {
    return this.pool.count;
  }

  get liveTrackedPids(): number[] {
    return [...this.vms.trackedVmmPids];
  }

  /** Snapshot directories still on disk (the base snapshot while it lives). */
  get liveSnapshotDirs(): string[] {
    return this.vms.snapshots.liveSnapshotDirs;
  }

  getAdmissionSnapshot(): Contracts.HostAdmissionSnapshot {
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

  getLeaseStatus(leaseId: string): Contracts.LeaseStatus | undefined {
    return this.custody.getLeaseStatus(leaseId);
  }

  evictRetiredLeases(olderThanMs?: number, maxRetained?: number): number {
    return this.custody.evictRetiredLeases(olderThanMs, maxRetained);
  }

  getCapacity(
    nodeId: string,
    bootId: string,
    state: "accepting" | "draining" | "unhealthy" = this.pool.stopped ? "draining" : "accepting",
  ): Contracts.CapacityV1 {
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

  getSandboxTrace(leaseId: string): Provider.SandboxReadinessTrace | undefined {
    return this.custody.leases.get(leaseId)?.sandboxTrace;
  }

  getEgressListenerStats(
    leaseId: string,
  ): { acceptedConnections: number; rejectedSealedConnections: number; bytesBridged: number } | null {
    const egress = this.custody.leases.get(leaseId)?.slot?.egress;
    return egress?.transport === "vsock_connect" ? egress.listener.stats : null;
  }

  verifyCohort(): { manifestDigest: string; verifyMs: number } {
    const t0 = performance.now();
    const res = verifyCohortManifest(this.manifest, this.manifestPublicKeyPem, {
      verifyFilesOnDisk: this.verifyManifestFilesOnDisk,
      expectedGuestInitProtocol: GUEST_INIT_PROTOCOL,
      ...(this.expectedCpuTemplate ? { expectedCpuTemplate: this.expectedCpuTemplate } : {}),
    });
    if (!res.valid) {
      throw new ManifestVerificationError(res.errors);
    }
    return {
      manifestDigest: res.manifestDigest,
      verifyMs: Math.max(0, Math.round(performance.now() - t0)),
    };
  }

  async acquire(
    spec: Contracts.SessionSpec,
    requestId: string,
    deadlineMs: number,
  ): Promise<Contracts.AcquireResult> {
    // Staged extension dirs live on the host filesystem; the microVM guest cannot load them, so refuse.
    if (spec.stagedExtensionDirs && spec.stagedExtensionDirs.length > 0) {
      throw new ExtensionValidationError("extensions_unsupported_on_firecracker");
    }
    const window = this.custody.window(spec, requestId, deadlineMs, {
      closed: this.closing,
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

  async ready(lease: Contracts.PendingLease): Promise<Contracts.ReadyResult> {
    const record = this.custody.require(lease.leaseId);

    const readyStartPerf = performance.now();
    const queueMs = Math.max(0, Math.round(Date.now() - lease.acquiredAtMs));

    const allocStart = performance.now();
    let slot: MicroVmSlot | undefined;
    try {
      const { manifestDigest, verifyMs } = this.verifyCohort();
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
   * Eagerly builds the shared pre-Chrome base snapshot (`bootStrategy: "base_snapshot"`).
   * Every lease restores a private CoW clone of it and launches a brand-new Chrome inside.
   */
  prepareBaseSnapshot(): Promise<void> {
    return this.vms.snapshots.ensureBaseSnapshot().then(() => {});
  }

  issueControlToken(
    leaseId: string,
    generation: number,
    options: Contracts.IssueControlTokenOptions,
  ): Contracts.ScopedControlToken {
    return this.custody.issueControlToken(leaseId, generation, options);
  }

  extendForReview(leaseId: string, generation: number, untilMs: number, maxTtlMs?: number): number {
    return this.custody.extendForReview(leaseId, generation, untilMs, maxTtlMs);
  }
  endsAt(leaseId: string) {
    return this.custody.endsAt(leaseId);
  }

  revokeControlToken(leaseId: string, tokenIdOrHash: string): boolean {
    return this.custody.revokeControlToken(leaseId, tokenIdOrHash);
  }

  openControl(
    lease: Contracts.ReadyLease,
    capability: Contracts.ControlCapability,
    options: Contracts.ControlAttachOptions = {},
  ): Promise<Contracts.BrowserControl> {
    return this.custody.attachControl(lease, capability, options, (record) => {
      if (!record.slot?.cdp || !record.slot.sessionId) {
        throw new Error(`Lease ${lease.leaseId} has no bound microVM control session`);
      }
      return {
        cdp: record.slot.cdp,
        sessionId: record.slot.sessionId,
        broker: record.slot.broker,
        renderProfile: record.spec.renderProfile,
        ...(record.identity ? { identity: record.identity } : {}),
      };
    });
  }

  /** Fences the lease and awaits the permanent kernel netns seal before resolving. */
  async revokeLease(leaseId: string, generation: number): Promise<void> {
    const record = this.custody.revoke(leaseId, generation);
    const slot = record?.slot ?? record?.preclaimedWarmSlot;
    return sealRevokedSlot(slot, this.vms);
  }

  end(
    leaseId: string,
    generation: number,
    reason: Contracts.RetirementReason,
  ): Promise<Contracts.RetirementReceipt> {
    return this.custody.end(leaseId, generation, reason);
  }

  /**
   * Crash reclaim, in order: leaked Firecracker VMMs under `runtimeDir`, then (only while holding the host
   * lock, on Linux or with an injected adapter) `belljar_host_*` nft tables, `pvh*` veths and `belljar-vm-*`
   * netns, then `vm-*` work dirs and `base-*` snapshot dirs. Live VMs and slots of this provider are kept.
   * Call it at startup; it assumes this provider alone owns `runtimeDir` and `snapshotDir`.
   */
  async reconcileOrphans(): Promise<OrphanReconcileReport> {
    const report = await reclaimHost({
      runtimeDir: this.runtimeDir,
      ownsWorkDir: (dir) => this.vms.ownsWorkDir(dir),
      ownsVmId: (vmId) => this.vms.ownsVmId(vmId),
      ownsSlot: (slot) => this.vms.ownsNetnsSlot(slot),
      network:
        this.hostLock?.held() === true &&
        (this.hostReclaimAdapter !== undefined || process.platform === "linux"),
      ...(this.vmCgroup && this.vmCgroup.enabled !== false ? { vmCgroup: this.vmCgroup } : {}),
      ...(this.hostReclaimAdapter ? { adapter: this.hostReclaimAdapter } : {}),
    });
    const preserveDirs = report.survivingWorkDirs.length > 0 ? new Set(report.survivingWorkDirs) : undefined;
    return {
      ...report,
      dirs: [...this.vms.reconcileWorkDirs(preserveDirs), ...this.vms.snapshots.reconcileSnapshotDirs()],
    };
  }

  close(): Promise<void> {
    return singleFlightTeardown(this.#shutdown, () => {
      this.closing = true;
      this.pool.stop();
      return this.performClose();
    });
  }

  private async performClose(): Promise<void> {
    const pendingRefills = this.pool.pending();
    const baseSnapshot = this.vms.snapshots.pendingBaseSnapshot;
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
    this.vms.snapshots.releaseBaseSnapshot();

    if (errors.length > 0) {
      throw new IncompleteCloseError("FirecrackerLeaseProvider", errors);
    }
    this.hostLock?.release();

    if (this.ownsRuntimeDir && !this.vms.hasActiveWorkDirs && existsSync(this.runtimeDir)) {
      try {
        rmSync(this.runtimeDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
