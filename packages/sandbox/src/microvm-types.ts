import type { HostAdmissionController } from "@belljar/contracts";
import type { HostEgressBroker, QuietCdpClient } from "@belljar/engine";
import type { FirecrackerUdsClient } from "./firecracker-client.ts";
import type { NetnsTapSessionLike } from "./netns-egress.ts";
import type { FirecrackerBootStrategy, VmmProcessHandle } from "./provider-types.ts";
import type { VcpuAffinityPhase } from "./vcpu-affinity.ts";
import type {
  GuestBoundReceipt,
  GuestPrewarmedReceipt,
  VsockControlSession,
  VsockEgressListener,
} from "./vsock-protocol.ts";

/**
 * Relative vsock UDS name. Firecracker stores `uds_path` literally in the snapshot and resolves it against
 * the VMM cwd (the per-VM workDir), so N clones restored from one snapshot never collide.
 */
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

export interface VmTeardownParts {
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
