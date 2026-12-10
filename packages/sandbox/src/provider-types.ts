import { availableParallelism, totalmem } from "node:os";
import type {
  ChromeDisplayMode,
  ChromeGraphicsMode,
  EgressPolicy,
  HostAdmissionController,
  HostAdmissionOptions,
  RenderProfile,
  UpstreamProxyConfig,
} from "@belljar/contracts";
import { canonicalizeJson, type SignedCohortManifest, sha256Hex } from "./manifest.ts";
import type { FirecrackerEgressTransport, NetnsTapConfig } from "./netns-egress.ts";
import type { PrewarmAssetsOptions } from "./prewarm.ts";
import type { VcpuAffinityConfig, VcpuAffinityPhase } from "./vcpu-affinity.ts";

export type FirecrackerBootStrategy = "cold_vm" | "warm_vm_pool" | "base_snapshot";

/** How a slot came to life: a boot strategy, or a restore of a live same-principal snapshot. */
export type SlotOrigin = FirecrackerBootStrategy | "live_fork" | "hibernation_resume";

export const MAX_FORK_COUNT = 16;
export const MIB = 1024 * 1024;

export type ForkRefusalReason =
  | "provider_closed"
  | "fork_requires_vsock_connect"
  | "source_not_ready"
  | "cross_tenant_fork_forbidden"
  | "invalid_fork_count"
  | "source_busy"
  | "host_capacity_refused";

/** Fail-closed refusal of `forkLease()`; live Chrome memory and RNG state never cross principals. */
export class ForkSecurityError extends Error {
  readonly code = "FORK_REFUSED";
  readonly reason: ForkRefusalReason;

  constructor(reason: ForkRefusalReason, detail?: string) {
    super(`forkLease refused (${reason})${detail ? `: ${detail}` : ""}`);
    this.name = "ForkSecurityError";
    this.reason = reason;
  }
}

export type HibernationRefusalReason =
  | "provider_closed"
  | "hibernate_requires_vsock_connect"
  | "source_not_ready"
  | "principal_mismatch"
  | "source_busy"
  | "snapshot_not_found"
  | "snapshot_expired"
  | "snapshot_integrity_failed"
  | "host_capacity_refused";

export class HibernationError extends Error {
  readonly code = "HIBERNATION_REFUSED";
  readonly reason: HibernationRefusalReason;

  constructor(reason: HibernationRefusalReason, detail?: string) {
    super(`hibernation refused (${reason})${detail ? `: ${detail}` : ""}`);
    this.name = "HibernationError";
    this.reason = reason;
  }
}

export interface ForkLeaseOptions {
  /** Must equal the source lease principal; forks are same-principal only. */
  readonly principalId: string;
  /** Egress policy for every clone (default: the source lease policy). */
  readonly egressPolicy?: EgressPolicy;
  readonly deadlineMs?: number;
  readonly requestId?: string;
}

export interface HibernateLeaseOptions {
  readonly principalId: string;
  readonly ttlMs?: number;
}

export interface ResumeHibernatedLeaseOptions {
  readonly principalId: string;
  /** Optional narrower egress policy; throws if it would widen the hibernated lease's policy. */
  readonly egressPolicy?: EgressPolicy;
  readonly deadlineMs?: number;
  readonly requestId?: string;
}

export interface HibernatedVmSnapshot {
  readonly snapshotId: string;
  readonly principalId: string;
  readonly sourceLeaseId: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly memSizeMib: number;
  /**
   * Disk blocks actually allocated for `mem.bin` (its apparent size stays `memSizeMib` MiB). All-zero pages
   * are hole-punched in the background after the VMM exits; `getHibernatedSnapshot()` reports the result.
   */
  readonly memAllocatedBytes: number;
}

/** The live page a fork / hibernation snapshot carries into the restored VM. */
export interface RestoredPage {
  /** The owner control's active tab session at snapshot time (not necessarily the lease's first tab). */
  readonly sessionId: string;
  /** That tab's target, re-attached on restore if its session is gone. */
  readonly targetId: string;
  /** Every tab session that may hold `Fetch` interception, released on restore. */
  readonly sessionIds: readonly string[];
  /** First CDP message id the restored client may use: above every id the source issued. */
  readonly cdpMessageIdFloor: number;
}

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
}

export interface SpawnVmmRequest {
  readonly id: string;
  readonly apiSocketPath: string;
  readonly vsockUdsPath: string;
  /** Firecracker must run with this cwd: the vsock `uds_path` is relative to it. */
  readonly workDir: string;
  readonly bootStrategy: SlotOrigin;
  readonly enableMemoryMerge?: boolean;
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
  readonly bootStrategy: SlotOrigin;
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
  readonly memoryMergeEnabled?: boolean;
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
  prctlMergeBinaryPath?: string;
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
  graphicsMode?: ChromeGraphicsMode;
  displayMode?: ChromeDisplayMode;
  /**
   * Opt-in Linux 6.4+ `prctl(PR_SET_MEMORY_MERGE, 1)` pre-exec wrapper for KSM page deduplication
   * (default: `false`). Requires the compiled `host/prctl-merge` helper; spawns fail closed without it. Measured on 8 concurrent Chrome 159 microVMs (768 MiB each, Linux 6.8):
   * reduces idle per-VM PSS from 625 MiB to 208 MiB (-66.9%, 3.01x density), at a copy-on-write
   * wake-up latency cost of 88 ms -> 446 ms p50 `ready` (and cross-VM KSM timing considerations).
   */
  enableMemoryMerge?: boolean;
  maxConcurrent?: number;
  controlTokenTtlMs?: number;
  runtimeDir?: string;
  spawnVmm?: VmmSpawner;
  vcpuAffinity?: VcpuAffinityConfig;
  admission?: HostAdmissionController | HostAdmissionOptions;
  upstreamProxy?: UpstreamProxyConfig;
  /**
   * Directory for base / fork / hibernation snapshots (default `<runtimeDir>/snapshots`, mode 0700).
   * Each `mem.bin` is `memSizeMib` large; put it on tmpfs or fast local NVMe. One provider owns it:
   * `reconcileOrphans()` deletes every `base-` / `fork-` / `hib-` entry this provider does not hold.
   */
  snapshotDir?: string;
  /**
   * Directory for fork snapshots (mode 0700). Default: a per-provider `/dev/shm/belljar-fork-<pid>-*` dir on
   * Linux while shared memory has room for one more `mem.bin`, else `snapshotDir`. Hibernations always use
   * `snapshotDir`: they outlive forks.
   */
  forkSnapshotDir?: string;
  /**
   * Boots guests with `init_on_free=1`: freed guest pages are zeroed, so hibernation compaction can drop them.
   * `hibernateLease` then also asks the guest to drop its clean page cache first (best-effort; older guests
   * ignore it), so cached Chrome libraries and fonts become zero pages too. Off by default: zeroing on every
   * free costs guest CPU, and a resumed lease re-reads what was dropped.
   */
  zeroFreedGuestPages?: boolean;
  /** HMAC key authenticating hibernation manifests (default: 32 random bytes per provider). */
  hibernationKey?: Uint8Array;
  hibernationTtlMs?: number;
}

export function computeRenderProfileDigest(profile: RenderProfile): string {
  return sha256Hex(
    canonicalizeJson({
      mode: profile.mode,
      viewport: profile.viewport ?? { width: 1280, height: 720 },
      locale: profile.locale ?? "en-US",
      acceptLanguage: profile.acceptLanguage ?? null,
      timeZone: profile.timeZone ?? null,
    }),
  );
}
