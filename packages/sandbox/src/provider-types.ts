import { availableParallelism, totalmem } from "node:os";
import type * as Contracts from "@belljar/contracts";
import type { HostReclaimAdapter } from "./host-reclaim.ts";
import { canonicalizeJson, type SignedCohortManifest, sha256Hex } from "./manifest.ts";
import type { FirecrackerEgressTransport, NetnsTapConfig } from "./netns-egress.ts";
import type { PrewarmAssetsOptions } from "./prewarm.ts";
import type { VcpuAffinityConfig, VcpuAffinityPhase } from "./vcpu-affinity.ts";
import type { VmCgroup, VmCgroupConfig } from "./vm-cgroup.ts";

export type FirecrackerBootStrategy = "cold_vm" | "warm_vm_pool" | "base_snapshot";

export const MIB = 1024 * 1024;

export type Settled = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

export function settle(promise: Promise<unknown>): Promise<Settled> {
  return promise.then(
    () => ({ ok: true }),
    (error: unknown) => ({ ok: false, error }),
  );
}

/** Real host RAM and CPUs: admission must never assume a bigger host than the one it runs on. */
export function detectHostCapacity(): { hostMemoryMiB: number; hostPhysicalCores: number } {
  return {
    hostMemoryMiB: Math.max(1, Math.floor(totalmem() / MIB)),
    hostPhysicalCores: Math.max(1, availableParallelism()),
  };
}

/**
 * Empirical minimum guest RAM floor for Chrome 159 inside a NIC-less Firecracker microVM
 * (512 MiB OOM-kills Chrome under tmpfs `/dev/shm` + `/tmp` + desktop fontconfig; 768 MiB passes).
 */
export const MIN_FIRECRACKER_MEM_SIZE_MIB = 768;

export interface VmmProcessHandle {
  readonly id: string;
  readonly pid: number;
  readonly apiSocketPath: string;
  readonly vsockUdsPath: string;
  readonly workDir: string;
  isAlive(): boolean;
  killAndReap(): Promise<{ exited: boolean } | undefined>;
  /** Per-VM cgroup v2 confinement, when placement succeeded. */
  readonly cgroup?: VmCgroup;
}

export interface SpawnVmmRequest {
  readonly id: string;
  readonly apiSocketPath: string;
  readonly vsockUdsPath: string;
  /** Firecracker must run with this cwd: the vsock `uds_path` is relative to it. */
  readonly workDir: string;
  readonly bootStrategy: FirecrackerBootStrategy;
  /** Optional Linux network namespace to spawn Firecracker inside (`netns_tap` mode). */
  readonly netnsName?: string;
}

export type VmmSpawner = (req: SpawnVmmRequest) => Promise<VmmProcessHandle>;

export class UnreapedVmmBootError extends Error {
  readonly code = "UNREAPED_VMM_BOOT";
  readonly vmm: VmmProcessHandle;
  override readonly cause: unknown;

  constructor(vmm: VmmProcessHandle, cause: unknown) {
    super(
      `Firecracker VMM (pid=${vmm.pid}) did not confirm exit after startup failure: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "UnreapedVmmBootError";
    this.vmm = vmm;
    this.cause = cause;
  }
}

export interface SandboxReadinessTrace {
  readonly leaseId: string;
  readonly generation: number;
  readonly bootStrategy: FirecrackerBootStrategy;
  readonly manifestDigest: string;
  readonly firecrackerVersion: string;
  readonly runtimeInstanceId: string;
  readonly vmgenidForkCount: number;
  readonly crngReseeded: boolean;
  readonly nicCount: number;
  readonly chromePageCacheWarm: boolean;
  readonly chromePrewarmed: boolean;
  readonly preattachedTargetReused?: boolean;
  readonly vsockControlPath: string;
  /** Host UDS of the vsock egress bridge; absent in `netns_tap` mode, which never starts it. */
  readonly vsockEgressPath?: string;
  readonly vmmPid: number;
  readonly egressTransport?: FirecrackerEgressTransport;
  readonly netnsName?: string;
  readonly tapName?: string;
  readonly guestIp?: string;
  readonly gatewayIp?: string;
  readonly vcpuAffinityPhase?: VcpuAffinityPhase;
  /** Guest wall clock matches the host after BIND (absent for guests that predate clock sync). */
  readonly clockSynced?: boolean;
  readonly clockSkewMs?: number;
  /** Guest-measured Chrome launch (at PREWARM for warm-pool VMs, else at BIND) and PREWARM preattach. */
  readonly guestChromeLaunchMs?: number;
  readonly guestPreattachMs?: number;
  readonly phasesMs: {
    manifestVerifyMs: number;
    vmmSpawnMs: number;
    vmmConfigOrLoadMs: number;
    vsockReadyMs: number;
    rebindMs: number;
  };
}

export interface FirecrackerLeaseProviderOptions {
  manifest: SignedCohortManifest;
  manifestPublicKeyPem: string;
  verifyManifestFilesOnDisk?: boolean;
  expectedCpuTemplate?: string;
  bootStrategy?: FirecrackerBootStrategy;
  firecrackerBinaryPath?: string;
  vcpuCount?: number;
  /**
   * Guest memory size in MiB (default: 2048). Minimum supported floor is `768` MiB
   * (`MIN_FIRECRACKER_MEM_SIZE_MIB`); 512 MiB OOM-kills Chrome 159 inside the guest.
   */
  memSizeMib?: number;
  guestCid?: number;
  bootArgs?: string;
  /**
   * Warm pool size (default 2 for `warm_vm_pool`, else 0). With `base_snapshot`, pool VMs are restored from
   * the shared pre-Chrome snapshot, then reseeded and given a fresh sealed Chrome on about:blank (`PREWARM`).
   */
  warmVmPoolSize?: number;
  /** Opt-in warm-idle-chrome: pre-launch single-use idle Chrome on about:blank in warm_vm_pool before BIND while egress stays sealed. */
  warmChrome?: boolean;
  /** Automatically trigger single-flight background warm-pool refill on acquire() / end() (cleanly cancelled by stopRefill() / close()). */
  autoRefill?: boolean;
  /**
   * Prewarm kernel + rootfs (+ snapshot) into the host page cache on first warmup, using
   * `MADV_POPULATE_READ` via the native `prewarm-cache` helper when available.
   */
  prewarmPageCache?: boolean;
  /** Optional tuning for `prewarm()` / `prewarmPageCache`. */
  prewarmOptions?: PrewarmAssetsOptions;
  /**
   * Guest egress transport (default: `"vsock_connect"`, strictly `nicCount === 0`).
   * Opt-in `"netns_tap"` attaches a single virtio-net TAP inside an isolated per-VM Linux `netns`
   * guarded by `nftables` SSRF/allowlist rules + host DNS policy proxy to unlock native HTTP/3 + QUIC.
   */
  egressTransport?: FirecrackerEgressTransport;
  /** Configuration for opt-in `egressTransport: "netns_tap"`. */
  netnsTap?: NetnsTapConfig;
  graphicsMode?: Contracts.ChromeGraphicsMode;
  displayMode?: Contracts.ChromeDisplayMode;
  maxConcurrent?: number;
  controlTokenTtlMs?: number;
  runtimeDir?: string;
  spawnVmm?: VmmSpawner;
  vcpuAffinity?: VcpuAffinityConfig;
  admission?: Contracts.HostAdmissionController | Contracts.HostAdmissionOptions;
  upstreamProxy?: Contracts.UpstreamProxyConfig;
  /** Directory for the shared base snapshot (default `<runtimeDir>/snapshots`, mode 0700). */
  snapshotDir?: string;
  /** Opt-in per-VM cgroup v2 confinement for the built-in spawner (no-op when unprivileged or off Linux). */
  vmCgroup?: VmCgroupConfig;
  /**
   * Single-daemon kernel `flock(2)` lock (default: on for `netns_tap`, whose 10.200.0.0/16 slots are
   * host-global). Held in `hostLockDir` (defaults to a stable host-wide path independent of `runtimeDir`).
   */
  hostLock?: boolean;
  /** Directory holding `belljar-host.lock` (default: `/run/belljar` on Linux when writable, else `<tmpdir>/belljar-host`). */
  hostLockDir?: string;
  /** Quiet delay before a background warm-pool refill boots VMs (default 2000 ms). */
  warmRefillQuietMs?: number;
  /** Injected system adapter for `reconcileOrphans()` (default: `/proc`, `ip`, `nft`). */
  hostReclaimAdapter?: HostReclaimAdapter;
}

export function computeRenderProfileDigest(profile: Contracts.RenderProfile): string {
  return sha256Hex(
    canonicalizeJson({
      mode: profile.mode,
      viewport: profile.viewport ?? { width: 1280, height: 720 },
      locale: profile.locale ?? "en-US",
      acceptLanguage: profile.acceptLanguage ?? null,
      timeZone: profile.timeZone ?? null,
      ...(profile.screen ? { screen: profile.screen } : {}),
      ...(profile.windowPosition ? { windowPosition: profile.windowPosition } : {}),
      ...(profile.hardwareConcurrency !== undefined
        ? { hardwareConcurrency: profile.hardwareConcurrency }
        : {}),
      ...(profile.mobile !== undefined ? { mobile: profile.mobile } : {}),
      ...(profile.maxTouchPoints !== undefined ? { maxTouchPoints: profile.maxTouchPoints } : {}),
      ...(profile.platform ? { platform: profile.platform } : {}),
      ...(profile.colorScheme ? { colorScheme: profile.colorScheme } : {}),
      ...(profile.enablePdfViewer === false ? { enablePdfViewer: false } : {}),
    }),
  );
}
