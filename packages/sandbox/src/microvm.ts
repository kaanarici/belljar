// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type ChromeDisplayMode,
  type ChromeGraphicsMode,
  type HostAdmissionController,
  UnconfirmedProcessExitError,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import { HostEgressBroker, type QuietCdpClient } from "@belljar/engine";
import { singleFlightTeardown } from "@belljar/engine/internal";
import { FirecrackerUdsClient, supportsSnapshotFileSyncFlag } from "./firecracker-client.ts";
import { ManifestVerificationError, type SignedCohortManifest } from "./manifest.ts";
import {
  type FirecrackerEgressTransport,
  NetnsSlotAllocator,
  type NetnsTapConfig,
  NetnsTapSession,
  type NetnsTapSessionLike,
  NetnsTeardownError,
} from "./netns-egress.ts";
import {
  type FirecrackerBootStrategy,
  type FirecrackerLeaseProviderOptions,
  UnreapedVmmBootError,
  type VmmProcessHandle,
  type VmmSpawner,
} from "./provider-types.ts";
import {
  createLinuxTasksetAffinityHook,
  type VcpuAffinityConfig,
  type VcpuAffinityHook,
  type VcpuAffinityPhase,
} from "./vcpu-affinity.ts";
import { createVmCgroupPlacer } from "./vm-cgroup.ts";
import { createRealFirecrackerSpawner } from "./vmm-spawner.ts";
import {
  connectVsockControl,
  type GuestBoundReceipt,
  type GuestPrewarmedReceipt,
  type VsockControlSession,
  VsockEgressListener,
} from "./vsock-protocol.ts";

/**
 * Relative vsock UDS name. Firecracker stores `uds_path` literally in the snapshot and resolves it against
 * the VMM cwd (the per-VM workDir), so N clones restored from one snapshot never collide.
 */
const VSOCK_UDS_NAME = "vsock.sock";
const DEFAULT_BOOT_ARGS = "console=ttyS0 reboot=k panic=1 root=/dev/vda ro init=/init pci=off loglevel=5";

export function listDir(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

/** The shared base snapshot (`vmstate.bin` + `mem.bin`); unlinked when its last holder lets go. */
export interface SnapshotFiles {
  readonly dir: string;
  readonly statePath: string;
  readonly memPath: string;
  /** Holders: the host plus every live VM restored from these files. */
  refs: number;
}

/** Guest egress path: exactly one of the vsock bridge or the per-VM netns TAP exists per slot. */
export type SlotEgress =
  | { readonly transport: "vsock_connect"; readonly listener: VsockEgressListener }
  | { readonly transport: "netns_tap"; readonly session: NetnsTapSessionLike };

interface VmTeardownParts {
  readonly vmm?: VmmProcessHandle;
  readonly workDir: string;
  readonly broker: HostEgressBroker;
  readonly egress?: SlotEgress;
  readonly controlSession?: VsockControlSession;
  readonly cdp?: QuietCdpClient;
  readonly snapshotRef?: SnapshotFiles;
}

export interface MicroVmSlot {
  readonly id: string;
  readonly vmm: VmmProcessHandle;
  readonly fcClient: FirecrackerUdsClient;
  readonly broker: HostEgressBroker;
  readonly egress: SlotEgress;
  controlSession: VsockControlSession;
  readonly bootStrategy: FirecrackerBootStrategy;
  readonly firecrackerVersion: string;
  readonly snapshotRef?: SnapshotFiles;
  readonly vmmSpawnMs: number;
  readonly vmmConfigOrLoadMs: number;
  readonly vsockReadyMs: number;
  admissionSlotId?: string;
  vcpuAffinityPhase?: VcpuAffinityPhase;
  cdp?: QuietCdpClient;
  sessionId?: string;
  bound?: GuestBoundReceipt;
  pendingSealPromise?: Promise<void>;
  destroyPromise?: Promise<number | undefined>;
  /** A base-snapshot pool VM whose sealed Chrome was launched by `PREWARM`. */
  prewarmed?: GuestPrewarmedReceipt;
}

export interface OrphanedVmCleanup extends VmTeardownParts {
  readonly id: string;
  readonly admissionSlotId?: string;
  destroyPromise?: Promise<number | undefined>;
}

export interface BootOptions {
  readonly admissionSlotId?: string;
  /** Receives custody of a VM whose exit could not be confirmed (default: the host keeps it for `close()`). */
  readonly onUnreaped?: (cleanup: OrphanedVmCleanup) => void;
  readonly extraBootArgs?: string;
  /** Warm-pool refill: the VMM runs at `cpu.weight=1` until a lease binds it. */
  readonly warmPool?: boolean;
}

/** Provider state a host needs but does not own. */
export interface MicroVmHostContext {
  readonly runtimeDir: string;
  readonly memSizeMib: number;
  readonly admission: HostAdmissionController;
  readonly snapshotDir: string;
  /** Throws unless the signed cohort manifest verifies. */
  readonly verifyCohort: () => void;
  readonly isClosing: () => boolean;
}

/**
 * Boots, snapshots and tears down Firecracker microVMs, and keeps custody of every VMM pid, working dir
 * and unconfirmed-exit orphan until it is reaped.
 */
export class MicroVmHost {
  readonly egressTransport: FirecrackerEgressTransport;
  readonly netnsTap?: NetnsTapConfig;
  readonly displayMode?: ChromeDisplayMode;
  readonly trackedVmmPids = new Set<number>();
  readonly unreapedCleanups = new Set<OrphanedVmCleanup>();
  private readonly activeWorkDirs = new Set<string>();
  private readonly netnsSlotAllocator = new NetnsSlotAllocator();
  private readonly manifest: SignedCohortManifest;
  private readonly spawnVmm: VmmSpawner;
  private readonly vcpuCount: number;
  private readonly guestCid: number;
  private readonly bootArgs: string;
  private readonly warmChrome: boolean;
  private readonly graphicsMode?: ChromeGraphicsMode;
  private readonly upstreamProxy?: UpstreamProxyConfig;
  private readonly vcpuAffinity?: VcpuAffinityConfig;
  private readonly vcpuAffinityHook?: VcpuAffinityHook;
  private baseSnapshotPromise: Promise<SnapshotFiles> | null = null;
  private baseSnapshot: SnapshotFiles | null = null;

  constructor(
    options: FirecrackerLeaseProviderOptions,
    private readonly ctx: MicroVmHostContext,
  ) {
    this.manifest = options.manifest;
    this.egressTransport = options.egressTransport ?? "vsock_connect";
    this.netnsTap = options.netnsTap;
    this.displayMode = options.displayMode;
    this.graphicsMode = options.graphicsMode;
    this.vcpuCount = options.vcpuCount ?? 2;
    this.guestCid = options.guestCid ?? 3;
    this.bootArgs = options.bootArgs ?? DEFAULT_BOOT_ARGS;
    this.warmChrome = Boolean(options.warmChrome);
    this.upstreamProxy = options.upstreamProxy;
    this.spawnVmm =
      options.spawnVmm ??
      createRealFirecrackerSpawner(
        options.firecrackerBinaryPath ?? "firecracker",
        undefined,
        options.vmCgroup && options.vmCgroup.enabled !== false
          ? createVmCgroupPlacer(options.vmCgroup)
          : undefined,
      );
    this.vcpuAffinity = options.vcpuAffinity;
    if (options.vcpuAffinity && options.vcpuAffinity.enabled !== false) {
      this.vcpuAffinityHook = options.vcpuAffinity.hook ?? createLinuxTasksetAffinityHook();
    }
  }

  get hasActiveWorkDirs(): boolean {
    return this.activeWorkDirs.size > 0;
  }

  ownsWorkDir(workDir: string): boolean {
    return this.activeWorkDirs.has(workDir);
  }

  ownsNetnsSlot(slot: number): boolean {
    return this.netnsSlotAllocator.isInUse(slot);
  }

  /** Bound lease: restore normal CPU weight and apply the deferred `cpu.max` cap. */
  activateCpu(slot: MicroVmSlot): void {
    slot.vmm.cgroup?.activate(this.vcpuCount);
  }

  get pendingBaseSnapshot(): Promise<SnapshotFiles> | null {
    return this.baseSnapshotPromise;
  }

  /** Snapshot directories still on disk (the base snapshot while it lives). */
  get liveSnapshotDirs(): string[] {
    return this.baseSnapshot ? [this.baseSnapshot.dir] : [];
  }

  /** Moves a VMM into a vCPU affinity phase; returns the phase when affinity is enabled. */
  async applyAffinity(
    vmId: string,
    pid: number,
    phase: VcpuAffinityPhase,
  ): Promise<VcpuAffinityPhase | undefined> {
    if (!this.vcpuAffinityHook) return undefined;
    const cpus = phase === "pinned_steady" ? this.vcpuAffinity?.steadyCpus : this.vcpuAffinity?.burstCpus;
    await this.vcpuAffinityHook({ vmId, pid, phase, ...(cpus ? { cpus } : {}) });
    return phase;
  }

  private bootArgsFor(
    strategy: FirecrackerBootStrategy,
    netnsSession: NetnsTapSessionLike | undefined,
    extraBootArgs: string | undefined,
  ): string {
    let args = this.bootArgs;
    const flag = (on: boolean, env: string, param: string) => {
      if (on && !args.includes(`${env}=`) && !args.includes(`${param}=`)) args = `${args} ${env}=1`;
    };
    flag(this.warmChrome && strategy === "warm_vm_pool", "BELLJAR_WARM_CHROME", "belljar.warm_chrome");
    flag(this.graphicsMode === "lavapipe", "BELLJAR_GPU_LAVAPIPE", "belljar.gpu_lavapipe");
    flag(this.displayMode === "xvfb", "BELLJAR_XVFB", "belljar.xvfb");
    if (netnsSession) {
      args = `${args} belljar.netns_tap=1 belljar.guest_ip=${netnsSession.subnet.guestIp} belljar.gw_ip=${netnsSession.subnet.gatewayIp} belljar.mtu=${netnsSession.mtu}`;
    }
    if (extraBootArgs?.includes("belljar.snapshot_capable=1")) {
      args = args
        .replace(/\b(?:BELLJAR_WARM_CHROME|belljar\.warm_chrome)=\S+/g, "")
        .replace(/\s+/g, " ")
        .trim();
    }
    return extraBootArgs ? `${args} ${extraBootArgs}` : args;
  }

  private async startEgress(vsockUdsPath: string, broker: HostEgressBroker): Promise<SlotEgress> {
    if (this.egressTransport !== "netns_tap") {
      // The vsock egress bridge exists only for vsock_connect; netns_tap guests egress through their TAP.
      return {
        transport: "vsock_connect",
        listener: await VsockEgressListener.start(vsockUdsPath, broker.port),
      };
    }
    return {
      transport: "netns_tap",
      session: await NetnsTapSession.create({
        allocator: this.netnsSlotAllocator,
        config: this.netnsTap,
        startSealed: true,
      }),
    };
  }

  /** Boots (or restores from the base snapshot) a sealed, unbound microVM. On failure every resource is reaped or handed to custody. */
  async boot(
    strategy: FirecrackerBootStrategy,
    deadlineMs: number,
    options: BootOptions = {},
  ): Promise<MicroVmSlot> {
    const snapshotRef = strategy === "base_snapshot" ? await this.ensureBaseSnapshot() : undefined;
    const id = `vm-${randomUUID().slice(0, 12)}`;
    const workDir = join(this.ctx.runtimeDir, id);
    mkdirSync(workDir, { recursive: true });
    this.activeWorkDirs.add(workDir);

    const apiSocketPath = join(workDir, "api.sock");
    const vsockUdsPath = join(workDir, VSOCK_UDS_NAME);
    if (snapshotRef) snapshotRef.refs += 1;

    const broker = await HostEgressBroker.start(
      this.upstreamProxy ? { upstreamProxy: this.upstreamProxy } : undefined,
    );

    let egress: SlotEgress | undefined;
    let vmm: VmmProcessHandle | undefined;
    let controlSession: VsockControlSession | undefined;

    try {
      try {
        egress = await this.startEgress(vsockUdsPath, broker);
      } catch (createErr) {
        if (createErr instanceof NetnsTeardownError && createErr.session) {
          egress = { transport: "netns_tap", session: createErr.session };
        }
        throw createErr;
      }
      const netnsSession = egress.transport === "netns_tap" ? egress.session : undefined;

      const tSpawn = performance.now();
      try {
        vmm = await this.spawnVmm({
          id,
          apiSocketPath,
          vsockUdsPath,
          workDir,
          bootStrategy: strategy,
          ...(netnsSession?.runVmmInNetns ? { netnsName: netnsSession.netnsName } : {}),
        });
      } catch (spawnError) {
        if (spawnError instanceof UnreapedVmmBootError) {
          vmm = spawnError.vmm;
          this.trackedVmmPids.add(vmm.pid);
        }
        throw spawnError;
      }
      this.trackedVmmPids.add(vmm.pid);
      if (options.warmPool) vmm.cgroup?.warmup();
      const vmmSpawnMs = Math.max(1, Math.round(performance.now() - tSpawn));
      const vcpuAffinityPhase = await this.applyAffinity(id, vmm.pid, "unpinned_burst");

      const fcClient = new FirecrackerUdsClient(apiSocketPath);
      const versionInfo = await fcClient.getVersion();
      const expectedVersion = this.manifest.payload.firecrackerVersion;
      if (
        expectedVersion &&
        versionInfo.firecracker_version !== expectedVersion &&
        `v${versionInfo.firecracker_version}` !== expectedVersion
      ) {
        throw new ManifestVerificationError([
          `live VMM firecracker_version mismatch (expected ${expectedVersion}, got ${versionInfo.firecracker_version})`,
        ]);
      }

      const tCfg = performance.now();
      if (snapshotRef) {
        await fcClient.loadSnapshot({
          snapshot_path: snapshotRef.statePath,
          mem_backend: { backend_type: "File", backend_path: snapshotRef.memPath },
          resume_vm: true,
        });
      } else {
        await fcClient.putMachineConfig({
          vcpu_count: this.vcpuCount,
          mem_size_mib: this.ctx.memSizeMib,
          smt: false,
        });
        await fcClient.putBootSource({
          kernel_image_path: this.manifest.payload.kernelPath,
          boot_args: this.bootArgsFor(strategy, netnsSession, options.extraBootArgs),
        });
        await fcClient.putDrive("root", {
          drive_id: "root",
          path_on_host: this.manifest.payload.rootfsPath,
          is_root_device: true,
          is_read_only: true,
        });
        if (netnsSession) {
          await fcClient.putNetworkInterface("eth0", {
            iface_id: "eth0",
            host_dev_name: netnsSession.tapName,
            guest_mac: netnsSession.guestMac,
          });
        }
        await fcClient.putVsock({
          guest_cid: this.guestCid,
          uds_path: VSOCK_UDS_NAME,
        });
        await fcClient.startInstance();
      }
      const vmmConfigOrLoadMs = Math.max(1, Math.round(performance.now() - tCfg));

      const liveVmm = vmm;
      controlSession = await connectVsockControl(vsockUdsPath, {
        deadlineMs,
        isVmmAlive: () => liveVmm.isAlive(),
        expectedNicCount: netnsSession ? 1 : 0,
      });

      return {
        id,
        vmm,
        fcClient,
        broker,
        egress,
        controlSession,
        bootStrategy: strategy,
        firecrackerVersion: versionInfo.firecracker_version,
        vmmSpawnMs,
        vmmConfigOrLoadMs,
        vsockReadyMs: controlSession.handshakeMs,
        ...(snapshotRef ? { snapshotRef } : {}),
        ...(vcpuAffinityPhase ? { vcpuAffinityPhase } : {}),
      };
    } catch (error) {
      controlSession?.close();
      const netnsSession = egress?.transport === "netns_tap" ? egress.session : undefined;
      let netnsSealError: unknown;
      if (netnsSession) {
        try {
          await netnsSession.seal();
        } catch (sealErr) {
          netnsSealError = sealErr;
        }
      } else if (egress?.transport === "vsock_connect") {
        egress.listener.seal();
      }
      broker.revoke();
      const retain =
        options.onUnreaped ?? ((cleanup: OrphanedVmCleanup) => this.unreapedCleanups.add(cleanup));
      const orphanParts = {
        id,
        workDir,
        broker,
        ...(egress ? { egress } : {}),
        ...(controlSession ? { controlSession } : {}),
        ...(snapshotRef ? { snapshotRef } : {}),
        ...(options.admissionSlotId ? { admissionSlotId: options.admissionSlotId } : {}),
      };
      if (vmm) {
        const confirmedExit =
          error instanceof UnreapedVmmBootError
            ? !vmm.isAlive()
            : ((await vmm.killAndReap().catch(() => ({ exited: false })))?.exited ?? !vmm.isAlive());
        if (!confirmedExit) {
          retain({ ...orphanParts, vmm });
          throw new UnconfirmedProcessExitError(
            "firecracker",
            vmm.pid,
            `firecracker process (pid=${vmm.pid}) did not confirm exit during startup cleanup after: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        this.trackedVmmPids.delete(vmm.pid);
      }
      if (netnsSession) {
        try {
          await netnsSession.destroy();
        } catch (destroyErr) {
          retain(orphanParts);
          throw destroyErr;
        }
      } else if (egress?.transport === "vsock_connect") {
        await egress.listener.close();
      }
      await broker.close();
      this.cleanupWorkDir(workDir);
      if (snapshotRef) this.releaseSnapshot(snapshotRef);
      if (netnsSealError !== undefined && netnsSession && !netnsSession.destroyed) {
        throw netnsSealError;
      }
      throw error;
    }
  }

  /**
   * Fail-closed teardown order: seal egress, revoke the broker, close control channels, confirm VMM exit,
   * and only then destroy the netns / close listeners. Any failure before release keeps custody for retry.
   */
  private async teardown(
    vm: VmTeardownParts,
    sealNetns: (session: NetnsTapSessionLike) => void | Promise<void>,
  ): Promise<number | undefined> {
    let sealError: unknown;
    if (vm.egress?.transport === "netns_tap") {
      if (!vm.egress.session.destroyed) {
        try {
          await sealNetns(vm.egress.session);
        } catch (err) {
          sealError = err;
        }
      }
    } else {
      vm.egress?.listener.seal();
    }
    vm.broker.revoke();
    vm.cdp?.close();
    vm.controlSession?.close();
    let pid: number | undefined;
    if (vm.vmm) {
      pid = vm.vmm.pid;
      const res = await vm.vmm.killAndReap();
      if (!(res ? res.exited : !vm.vmm.isAlive())) {
        throw new UnconfirmedProcessExitError("firecracker", pid);
      }
      this.trackedVmmPids.delete(pid);
    }
    if (sealError !== undefined) {
      throw sealError;
    }
    if (vm.egress?.transport === "netns_tap") {
      await vm.egress.session.destroy();
    } else {
      await vm.egress?.listener.close();
    }
    await vm.broker.close();
    this.cleanupWorkDir(vm.workDir);
    if (vm.snapshotRef) this.releaseSnapshot(vm.snapshotRef);
    return pid;
  }

  destroyOrphan(entry: OrphanedVmCleanup): Promise<number | undefined> {
    return singleFlightTeardown(entry, async () => {
      const pid = await this.teardown(entry, (session) => session.seal());
      if (entry.admissionSlotId) {
        this.ctx.admission.releaseSlot(entry.admissionSlotId);
      }
      this.unreapedCleanups.delete(entry);
      return pid;
    });
  }

  destroySlot(slot: MicroVmSlot): Promise<number | undefined> {
    return singleFlightTeardown(slot, () =>
      this.teardown({ ...slot, workDir: slot.vmm.workDir }, (session) => {
        const pendingSeal = slot.pendingSealPromise;
        slot.pendingSealPromise = undefined;
        return pendingSeal ?? session.seal({ permanent: true });
      }),
    );
  }

  /** Keeps custody of a slot whose teardown failed, so `close()` retries it. */
  retainSlot(slot: MicroVmSlot, admissionSlotId?: string): OrphanedVmCleanup {
    const orphan: OrphanedVmCleanup = {
      id: slot.id,
      vmm: slot.vmm,
      workDir: slot.vmm.workDir,
      broker: slot.broker,
      egress: slot.egress,
      controlSession: slot.controlSession,
      ...(slot.snapshotRef ? { snapshotRef: slot.snapshotRef } : {}),
      ...(admissionSlotId ? { admissionSlotId } : {}),
    };
    this.unreapedCleanups.add(orphan);
    return orphan;
  }

  /** Starts a permanent netns seal and records it so a concurrent teardown awaits the same kernel fence. */
  sealNetnsPermanently(slot: MicroVmSlot | undefined): Promise<void> | undefined {
    if (slot?.egress.transport !== "netns_tap" || slot.egress.session.destroyed) return undefined;
    const sealTask = Promise.resolve(slot.egress.session.seal({ permanent: true }));
    slot.pendingSealPromise = sealTask;
    return sealTask;
  }

  private cleanupWorkDir(workDir: string): void {
    this.activeWorkDirs.delete(workDir);
    if (existsSync(workDir)) {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  /** True if a live VM of this host owns `vmId` (`vm-*`). */
  ownsVmId(vmId: string): boolean {
    return (
      this.activeWorkDirs.has(join(this.ctx.runtimeDir, vmId)) ||
      this.activeWorkDirs.has(resolve(this.ctx.runtimeDir, vmId))
    );
  }

  /** Deletes `vm-*` working dirs no live VM owns (preserving any dirs with surviving VMMs). */
  reconcileWorkDirs(preserveDirs?: ReadonlySet<string>): string[] {
    const preserved = preserveDirs ? new Set(Array.from(preserveDirs, (dir) => resolve(dir))) : undefined;
    const reaped: string[] = [];
    for (const entry of listDir(this.ctx.runtimeDir)) {
      const fullPath = join(this.ctx.runtimeDir, entry);
      if (
        !entry.startsWith("vm-") ||
        this.activeWorkDirs.has(fullPath) ||
        preserved?.has(resolve(fullPath))
      ) {
        continue;
      }
      try {
        rmSync(fullPath, { recursive: true, force: true });
        reaped.push(fullPath);
      } catch {
        // ignore
      }
    }
    return reaped;
  }

  /**
   * Builds (once) the shared pre-Chrome base snapshot. Every `base_snapshot` lease restores a private CoW
   * clone of it and launches a brand-new Chrome inside.
   */
  ensureBaseSnapshot(): Promise<SnapshotFiles> {
    if (!this.baseSnapshotPromise) {
      const run = this.createBaseSnapshot();
      this.baseSnapshotPromise = run;
      run.catch(() => {
        if (this.baseSnapshotPromise === run) this.baseSnapshotPromise = null;
      });
    }
    return this.baseSnapshotPromise;
  }

  private async createBaseSnapshot(): Promise<SnapshotFiles> {
    this.ctx.verifyCohort();
    const { admission } = this.ctx;
    const admissionId = `base-template-${randomUUID()}`;
    // A Chrome-less template costs a refill slot, not an active lease slot.
    const adm = admission.tryAdmitWarmRefill(admissionId);
    if (!adm.admitted) {
      throw new Error(`base snapshot template refused by host admission (${adm.reason ?? "unknown"})`);
    }
    let custodyRetained = false;
    try {
      const template = await this.boot("cold_vm", Date.now() + 30_000, {
        admissionSlotId: admissionId,
        extraBootArgs: "belljar.snapshot_capable=1",
        onUnreaped: (cleanup) => {
          custodyRetained = true;
          this.unreapedCleanups.add(cleanup);
        },
      });
      // Base snapshots must capture a Chrome-less guest so every tenant starts fresh Chrome after CRNG reseed.
      if (template.controlSession.ready.chromePrewarmed) {
        template.controlSession.close();
        await this.destroySlot(template);
        throw new Error("base_template_chrome_prewarmed: refusing base snapshot with pre-launched Chrome");
      }
      // GUEST_READY proved PID 1 is listening; disconnect so the snapshot captures it idle in accept().
      template.controlSession.close();
      let files: SnapshotFiles | undefined;
      let snapshotError: unknown;
      try {
        files = await this.captureBaseSnapshot(template);
      } catch (error) {
        snapshotError = error;
      }
      try {
        await this.destroySlot(template);
      } catch (destroyError) {
        custodyRetained = true;
        this.retainSlot(template, admissionId);
        if (files) this.releaseSnapshot(files);
        throw destroyError;
      }
      if (!files) throw snapshotError;
      if (this.ctx.isClosing()) {
        this.releaseSnapshot(files);
        throw new Error("FirecrackerLeaseProvider closed while building the base snapshot");
      }
      this.baseSnapshot = files;
      return files;
    } finally {
      if (!custodyRetained) admission.releaseSlot(admissionId);
    }
  }

  /** Pauses the template and writes a Full snapshot into a private 0700 dir (files 0600); the VM stays paused. */
  private async captureBaseSnapshot(vm: MicroVmSlot): Promise<SnapshotFiles> {
    const root = this.ctx.snapshotDir;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const dir = join(root, `base-${vm.id}`);
    const files: SnapshotFiles = {
      dir,
      statePath: join(dir, "vmstate.bin"),
      memPath: join(dir, "mem.bin"),
      refs: 1,
    };
    try {
      mkdirSync(dir, { mode: 0o700 });
      await vm.fcClient.pauseVm();
      // The base snapshot never outlives this provider: skip the fsync.
      await vm.fcClient.createSnapshot({
        snapshot_type: "Full",
        snapshot_path: files.statePath,
        mem_file_path: files.memPath,
        ...(supportsSnapshotFileSyncFlag(vm.firecrackerVersion) ? { sync_snapshot_files: false } : {}),
      });
      chmodSync(files.statePath, 0o600);
      chmodSync(files.memPath, 0o600);
      return files;
    } catch (error) {
      this.releaseSnapshot(files);
      throw error;
    }
  }

  private releaseSnapshot(files: SnapshotFiles): void {
    files.refs -= 1;
    if (files.refs > 0) return;
    if (this.baseSnapshot === files) this.baseSnapshot = null;
    rmSync(files.dir, { recursive: true, force: true });
  }

  /** Drops the host's reference to the base snapshot; restored VMs keep it until they are destroyed. */
  releaseBaseSnapshot(): void {
    if (this.baseSnapshot) this.releaseSnapshot(this.baseSnapshot);
  }

  /** Deletes `base-*` snapshot dirs this host does not hold; returns what it removed. */
  reconcileSnapshotDirs(): string[] {
    const reaped: string[] = [];
    const held = this.baseSnapshot?.dir;
    for (const entry of listDir(this.ctx.snapshotDir)) {
      const fullPath = join(this.ctx.snapshotDir, entry);
      if (!entry.startsWith("base-") || fullPath === held) continue;
      try {
        rmSync(fullPath, { recursive: true, force: true });
        reaped.push(fullPath);
      } catch {
        // ignore
      }
    }
    return reaped;
  }
}
