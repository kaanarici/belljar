import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type ChromeDisplayMode,
  type ChromeGraphicsMode,
  UnconfirmedProcessExitError,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import { HostEgressBroker } from "@belljar/engine";
import { singleFlightTeardown } from "@belljar/engine/internal";
import { FirecrackerUdsClient } from "./firecracker-client.ts";
import { type SignedCohortManifest, verifyVersion } from "./manifest.ts";
import type * as MicrovmTypes from "./microvm-types.ts";
import * as NetnsEgress from "./netns-egress.ts";
import * as Provider from "./provider-types.ts";
import * as VcpuAffinity from "./vcpu-affinity.ts";
import { createVmCgroupPlacer } from "./vm-cgroup.ts";
import { reapDirs, VmSnapshots } from "./vm-snapshots.ts";
import { createRealFirecrackerSpawner } from "./vmm-spawner.ts";
import { connectVsockControl, type VsockControlSession, VsockEgressListener } from "./vsock-protocol.ts";

/**
 * Relative vsock UDS name. Firecracker stores `uds_path` literally in the snapshot and resolves it against
 * the VMM cwd (the per-VM workDir), so N clones restored from one snapshot never collide.
 */
const VSOCK_UDS_NAME = "vsock.sock";
const DEFAULT_BOOT_ARGS = "console=ttyS0 reboot=k panic=1 root=/dev/vda ro init=/init pci=off loglevel=5";

export type {
  BootOptions,
  MicroVmHostContext,
  MicroVmSlot,
  OrphanedVmCleanup,
  SlotEgress,
  SnapshotFiles,
} from "./microvm-types.ts";
/**
 * Boots, snapshots and tears down Firecracker microVMs, and keeps custody of every VMM pid, working dir
 * and unconfirmed-exit orphan until it is reaped.
 */
export class MicroVmHost {
  readonly egressTransport: NetnsEgress.FirecrackerEgressTransport;
  readonly netnsTap?: NetnsEgress.NetnsTapConfig;
  readonly displayMode?: ChromeDisplayMode;
  readonly trackedVmmPids = new Set<number>();
  readonly unreapedCleanups = new Set<MicrovmTypes.OrphanedVmCleanup>();
  private readonly activeWorkDirs = new Set<string>();
  private readonly netnsSlotAllocator = new NetnsEgress.NetnsSlotAllocator();
  private readonly manifest: SignedCohortManifest;
  private readonly spawnVmm: Provider.VmmSpawner;
  private readonly vcpuCount: number;
  private readonly guestCid: number;
  private readonly bootArgs: string;
  private readonly warmChrome: boolean;
  private readonly graphicsMode?: ChromeGraphicsMode;
  private readonly upstreamProxy?: UpstreamProxyConfig;
  private readonly vcpuAffinity?: VcpuAffinity.VcpuAffinityConfig;
  private readonly vcpuAffinityHook?: VcpuAffinity.VcpuAffinityHook;

  readonly snapshots: VmSnapshots;
  constructor(
    options: Provider.FirecrackerLeaseProviderOptions,
    private readonly ctx: MicrovmTypes.MicroVmHostContext,
  ) {
    this.snapshots = new VmSnapshots(ctx, this);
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
      this.vcpuAffinityHook = options.vcpuAffinity.hook ?? VcpuAffinity.createLinuxTasksetAffinityHook();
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
  activateCpu(slot: MicrovmTypes.MicroVmSlot): void {
    slot.vmm.cgroup?.activate(this.vcpuCount);
  }

  /** Moves a VMM into a vCPU affinity phase; returns the phase when affinity is enabled. */
  async applyAffinity(
    vmId: string,
    pid: number,
    phase: VcpuAffinity.VcpuAffinityPhase,
  ): Promise<VcpuAffinity.VcpuAffinityPhase | undefined> {
    if (!this.vcpuAffinityHook) return undefined;
    const cpus = phase === "pinned_steady" ? this.vcpuAffinity?.steadyCpus : this.vcpuAffinity?.burstCpus;
    await this.vcpuAffinityHook({ vmId, pid, phase, ...(cpus ? { cpus } : {}) });
    return phase;
  }

  private bootArgsFor(
    strategy: Provider.FirecrackerBootStrategy,
    netnsSession: NetnsEgress.NetnsTapSessionLike | undefined,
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

  private async startEgress(
    vsockUdsPath: string,
    broker: HostEgressBroker,
  ): Promise<MicrovmTypes.SlotEgress> {
    if (this.egressTransport !== "netns_tap") {
      // The vsock egress bridge exists only for vsock_connect; netns_tap guests egress through their TAP.
      return {
        transport: "vsock_connect",
        listener: await VsockEgressListener.start(vsockUdsPath, broker.port),
      };
    }
    return {
      transport: "netns_tap",
      session: await NetnsEgress.NetnsTapSession.create({
        allocator: this.netnsSlotAllocator,
        config: this.netnsTap,
        startSealed: true,
      }),
    };
  }

  /** Boots (or restores from the base snapshot) a sealed, unbound microVM. On failure every resource is reaped or handed to custody. */
  async boot(
    strategy: Provider.FirecrackerBootStrategy,
    deadlineMs: number,
    options: MicrovmTypes.BootOptions = {},
  ): Promise<MicrovmTypes.MicroVmSlot> {
    const snapshotRef = strategy === "base_snapshot" ? await this.snapshots.ensureBaseSnapshot() : undefined;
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

    let egress: MicrovmTypes.SlotEgress | undefined;
    let vmm: Provider.VmmProcessHandle | undefined;
    let controlSession: VsockControlSession | undefined;

    try {
      try {
        egress = await this.startEgress(vsockUdsPath, broker);
      } catch (createErr) {
        if (createErr instanceof NetnsEgress.NetnsTeardownError && createErr.session) {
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
        if (spawnError instanceof Provider.UnreapedVmmBootError) {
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
      const versionInfo = await verifyVersion(this.manifest, fcClient);

      const tCfg = performance.now();
      await this.configureGuest(snapshotRef, fcClient, strategy, netnsSession, options);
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
        options.onUnreaped ??
        ((cleanup: MicrovmTypes.OrphanedVmCleanup) => this.unreapedCleanups.add(cleanup));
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
          error instanceof Provider.UnreapedVmmBootError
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
      if (snapshotRef) this.snapshots.releaseSnapshot(snapshotRef);
      if (netnsSealError !== undefined && netnsSession && !netnsSession.destroyed) {
        throw netnsSealError;
      }
      throw error;
    }
  }

  private async configureGuest(
    snapshotRef: MicrovmTypes.SnapshotFiles | undefined,
    fcClient: FirecrackerUdsClient,
    strategy: Provider.FirecrackerBootStrategy,
    netnsSession: NetnsEgress.NetnsTapSessionLike | undefined,
    options: MicrovmTypes.BootOptions,
  ) {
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
  }

  /**
   * Fail-closed teardown order: seal egress, revoke the broker, close control channels, confirm VMM exit,
   * and only then destroy the netns / close listeners. Any failure before release keeps custody for retry.
   */
  private async teardown(
    vm: MicrovmTypes.VmTeardownParts,
    sealNetns: (session: NetnsEgress.NetnsTapSessionLike) => void | Promise<void>,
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
    if (vm.snapshotRef) this.snapshots.releaseSnapshot(vm.snapshotRef);
    return pid;
  }

  destroyOrphan(entry: MicrovmTypes.OrphanedVmCleanup): Promise<number | undefined> {
    return singleFlightTeardown(entry, async () => {
      const pid = await this.teardown(entry, (session) => session.seal());
      if (entry.admissionSlotId) {
        this.ctx.admission.releaseSlot(entry.admissionSlotId);
      }
      this.unreapedCleanups.delete(entry);
      return pid;
    });
  }

  destroySlot(slot: MicrovmTypes.MicroVmSlot): Promise<number | undefined> {
    return singleFlightTeardown(slot, () =>
      this.teardown({ ...slot, workDir: slot.vmm.workDir }, (session) => {
        const pendingSeal = slot.pendingSealPromise;
        slot.pendingSealPromise = undefined;
        return pendingSeal ?? session.seal({ permanent: true });
      }),
    );
  }

  /** Keeps custody of a slot whose teardown failed, so `close()` retries it. */
  retainSlot(slot: MicrovmTypes.MicroVmSlot, admissionSlotId?: string): MicrovmTypes.OrphanedVmCleanup {
    const orphan: MicrovmTypes.OrphanedVmCleanup = {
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
  sealNetnsPermanently(slot: MicrovmTypes.MicroVmSlot | undefined): Promise<void> | undefined {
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

  reconcileWorkDirs(preserveDirs?: ReadonlySet<string>) {
    const preserved = preserveDirs ? new Set(Array.from(preserveDirs, (dir) => resolve(dir))) : undefined;
    return reapDirs(
      this.ctx.runtimeDir,
      "vm-",
      (path) => this.activeWorkDirs.has(path) || !!preserved?.has(resolve(path)),
    );
  }
}
