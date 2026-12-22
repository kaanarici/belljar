// SPDX-License-Identifier: Apache-2.0
import type { CdpGateway } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import { sanitizeRetirementReceipt, WS_CLOSE_CODES } from "@belljar/contracts";
import type { RegisterLeaseSecretRequest } from "@belljar/contracts/secrets";
import type { PinnedProxyHostMap, SecretRegistrationTx, SecretVaultLike } from "@belljar/engine";
import {
  type LoadedProfile,
  ProfileAuthError,
  ProfileRefusedError,
  ProfileStoreError,
  ProfileVersionConflictError,
  type RuntimeSession,
} from "@belljar/runtime";
import type { DaemonAudit } from "./audit-wiring.ts";
import type { DaemonAuthStore, GrantEvictionReason } from "./auth.ts";
import { admissionLabels, type DaemonJournal } from "./journal.ts";
import { DaemonHttpError, type LeaseOpLane } from "./ops.ts";

/** One in-flight teardown. `started` is the provisional receipt for async reaps (=== `confirmed` for sync). */
export interface Teardown {
  readonly started: Promise<Contracts.RetirementReceipt>;
  readonly confirmed: Promise<Contracts.RetirementReceipt>;
}

export type LeaseState =
  | { kind: "active"; teardown?: Teardown }
  | { kind: "reaping"; teardown: Teardown; provisional?: Contracts.RetirementReceipt }
  | { kind: "reaped"; receipt: Contracts.RetirementReceipt }
  | { kind: "reap_failed"; error: string; teardown?: Teardown };

export type ManagedLeaseReapState = LeaseState["kind"];

export function teardownOf(state: LeaseState): Teardown | undefined {
  return state.kind === "reaped" ? undefined : state.teardown;
}

export interface DrainResult {
  ok: boolean;
  timedOut: boolean;
  unreapedCount: number;
}

export interface ManagedLease {
  labels?: Record<string, string>;
  readonly leaseId: string;
  readonly principalId: string;
  readonly credentialId: string;
  readonly creatorKeyVersion: number;
  readonly capabilityCeiling: Contracts.ControlCapability;
  /** The longest this lease may last, however often a review extends it. */
  readonly maxTtlMs: number;
  readonly acquired: Contracts.PendingLease;
  readonly persona?: Contracts.ResolvedPersona;
  /** Resolved render profile the lease launched with (captured into sticky profile fingerprints). */
  readonly renderProfile: Contracts.RenderProfile;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  readyLease?: Contracts.ReadyLease;
  readiness?: Contracts.ReadinessReceipt;
  control?: Contracts.BrowserControl;
  runtime?: RuntimeSession;
  /** Isolated 0700 per-lease directory: CDP/runtime downloads at the top level, uploads in `uploads/`. */
  downloadDir?: string;
  /** Decrypted profile restored into the runtime before the lease reports ready. */
  pendingProfile?: LoadedProfile;
  /** Persistent workspace whose files are staged into `uploads/` before the lease reports ready. */
  readonly workspaceId?: string;
  /** Idempotent remover for temporary unpacked MV3 extension dirs staged for this lease. */
  stagedExtensionCleanup?: () => void;
  /** Validated extension ids mounted on this lease (audited once `ready()` succeeds). */
  readonly extensionIds?: readonly string[];
  ownerBootstrapGrantId?: string;
  attachedSessionGrantId?: string;
  attachedCapability?: Contracts.ControlCapability;
  readonly issuedByIdempotency: Map<string, { argsHash: string; reply: Contracts.ControlIssueReply }>;
  readonly cdpGateways: Map<string, CdpGateway>;
  readonly cdpGatewayInFlight: Map<string, Promise<CdpGateway>>;
  /** Interactive links still open, by grant: each counts as use until it expires or is revoked. */
  readonly reviews: Map<string, () => void>;
  /** Per live-view grant frame cap (fps); absent means uncapped. */
  readonly liveViewFps: Map<string, number>;
  readonly opLane: LeaseOpLane;
  readonly waiters: Set<() => void>;
  readyPromise?: Promise<void>;
  readySettled: boolean;
  failureCode?: string;
  state: LeaseState;
}

export interface DaemonMetricsSnapshot {
  readonly nodeState: Contracts.NodeLifecycleState;
  readonly activeLeases: number;
  readonly reapingLeases: number;
  readonly reapFailedLeases: number;
  readonly outstandingWork: number;
  readonly createsAccepted: number;
  readonly createsReplayed: number;
  readonly createsRefused: number;
  readonly createsErrored: number;
  readonly admissionRefusalsByReason: Readonly<Record<string, number>>;
  readonly egressBytesTotal: number;
}

/** Per-lease secret vault custody; absent on backends whose egress path has no tripwire (fails closed). */
export interface DaemonLeaseSecretsBackend {
  getVault(leaseId: string): SecretVaultLike | undefined;
  register(
    leaseId: string,
    generation: number,
    request: RegisterLeaseSecretRequest,
    principalId: string,
  ): Contracts.SecretHandle;
  registerWithRestore?(
    leaseId: string,
    generation: number,
    request: RegisterLeaseSecretRequest,
    principalId: string,
  ): SecretRegistrationTx;
  list(leaseId: string, generation: number): Contracts.SecretHandle[];
  delete(leaseId: string, generation: number, name: string): boolean;
  /** Disables fill/inject/register synchronously before revoke while keeping redaction active for trace archival. */
  seal?(leaseId: string): void;
  clear(leaseId: string): void;
}

/** A host backend that may expose its admission controller so capacity can report real host sizing. */
export interface DaemonHostBackend extends Contracts.HostBackend {
  admissionSnapshot?(): Contracts.HostAdmissionSnapshot;
  /** Swaps a live lease's upstream exit (`null` resets to direct); absent on backends that cannot rotate. */
  rotateLeaseProxy?(
    leaseId: string,
    generation: number,
    nextProxy: Contracts.UpstreamProxyConfig | null,
    options?: { closeActiveConnections?: boolean; pinnedProxyHosts?: PinnedProxyHostMap },
  ): Contracts.RotateProxyReply;
  leaseSecrets?: DaemonLeaseSecretsBackend;
}

/** Host sizing behind admission: physical RAM/cores and the ceilings left after the reserve. */
export interface DaemonHostCapacity {
  memoryMiB: number;
  physicalCores: number;
  usableMemoryMiB: number;
  usableCores: number;
}

export type DaemonCapacity = Contracts.CapacityV1 & { host?: DaemonHostCapacity };

export interface LeaseProfileRequest {
  profileId: string;
  allowedOrigins?: string[];
}

export function isConfirmedRetirementReceipt(receipt: Contracts.RetirementReceipt | undefined): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  const rawOk = (receipt as { ok?: unknown }).ok;
  return rawOk !== false && receipt.reaping !== true;
}

export function provisionalReceipt(
  leaseId: string,
  generation: number,
  reason: Contracts.RetirementReason,
): Contracts.RetirementReceipt {
  const nowMs = Date.now();
  return {
    ok: true,
    reaping: true,
    leaseId,
    generation,
    reason,
    outcome:
      reason === "deadline_expired" || reason === "idle_expired"
        ? "lease_expired"
        : reason === "egress_violation"
          ? "egress_refused"
          : "ok",
    revokedAtMs: nowMs,
    reapedAtMs: nowMs,
    idempotentReplay: false,
  };
}

/** Maps a failed grant verification onto the daemon's wire error codes. */
export function grantHttpError(
  status: 401 | 403 | 410,
  reason: string,
  extra?: { principalId?: string; credentialId?: string },
): DaemonHttpError {
  const code = status === 410 ? "lease_expired" : status === 403 ? "forbidden" : "unauthorized";
  return new DaemonHttpError(status, code, reason, undefined, { retryable: false, ...extra });
}

function profileRefusal(
  status: number,
  code: Contracts.WireErrorCode,
  reason: string,
  detail: string,
): DaemonHttpError {
  const name = `profile_${reason}`;
  return new DaemonHttpError(status, code, name, undefined, undefined, `${code}: ${name}: ${detail}`);
}

export function profileHttpError(error: unknown): DaemonHttpError {
  if (error instanceof ProfileVersionConflictError) {
    return new DaemonHttpError(409, "stale_generation", "profile_version_conflict");
  }
  if (error instanceof ProfileAuthError) {
    return new DaemonHttpError(403, "forbidden", `profile_${error.reason}`);
  }
  if (error instanceof ProfileRefusedError)
    return profileRefusal(400, "bad_request", error.reason, error.message);
  if (error instanceof DaemonHttpError) return error;
  // The host's fault, not the caller's: tell the caller which, and whoever runs the host what to do about it.
  console.error(`belljar-daemon: ${error instanceof Error ? error.message : String(error)}`);
  if (!(error instanceof ProfileStoreError))
    return new DaemonHttpError(500, "internal_error", "profile_failed");
  if (error.reason === "busy") return new DaemonHttpError(503, "service_unavailable", "profile_busy", 1_000);
  return error.reason === "other_server"
    ? profileRefusal(
        500,
        "internal_error",
        error.reason,
        "This session was opened by a server that kept its logins elsewhere. Open a new session.",
      )
    : new DaemonHttpError(500, "internal_error", `profile_${error.reason}`);
}

export function isLeaseEndedOrEnding(managed: ManagedLease): boolean {
  return managed.state.kind !== "active" || managed.state.teardown !== undefined;
}

export function wakeWaiters(managed: ManagedLease): void {
  for (const fn of [...managed.waiters]) {
    managed.waiters.delete(fn);
    fn();
  }
}

export async function waitForReadinessOrChange(
  managed: ManagedLease,
  waitMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (waitMs <= 0 || managed.readySettled || managed.state.kind !== "active" || signal?.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      managed.waiters.delete(finish);
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    managed.waiters.add(finish);
    const timer = setTimeout(finish, waitMs);
    timer.unref?.();
    if (signal) {
      signal.addEventListener("abort", finish, { once: true });
    }
  });
}

export function sumLeaseEgressBytes(control: Contracts.BrowserControl | undefined): number {
  if (!control) return 0;
  let total = 0;
  for (const val of Object.values(control.bytesByResourceType())) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      total += val;
    }
  }
  return total;
}

/** Closes every live and in-flight CDP gateway on the lease with one WS close code. */
export function closeCdpGateways(managed: ManagedLease, code: number, reason: string): void {
  for (const gw of managed.cdpGateways.values()) {
    gw.close(code, reason);
  }
  managed.cdpGateways.clear();
  for (const inFlightGw of managed.cdpGatewayInFlight.values()) {
    void inFlightGw.then((created) => created.close(code, reason)).catch(() => {});
  }
  managed.cdpGatewayInFlight.clear();
}

/** Releases all per-grant runtime resources and metadata maps for one evicted grant on a lease. */
export function evictLeaseGrant(
  managed: ManagedLease,
  grantId: string,
  reason: GrantEvictionReason,
  compacted = false,
): void {
  const closeCode = reason === "expired" ? WS_CLOSE_CODES.LEASE_ENDED : WS_CLOSE_CODES.SCOPE_OR_REVOKED;
  const closeReason = reason === "expired" ? "grant_expired" : "grant_revoked";
  managed.runtime?.removeLiveViewers(grantId);
  managed.liveViewFps.delete(grantId);
  managed.reviews.get(grantId)?.();
  managed.reviews.delete(grantId);
  const gw = managed.cdpGateways.get(grantId);
  if (gw) {
    managed.cdpGateways.delete(grantId);
    gw.close(closeCode, closeReason);
  }
  const inFlightGw = managed.cdpGatewayInFlight.get(grantId);
  if (inFlightGw) {
    managed.cdpGatewayInFlight.delete(grantId);
    void inFlightGw
      .then((created) => {
        managed.cdpGateways.delete(grantId);
        created.close(closeCode, closeReason);
      })
      .catch(() => {});
  }
  if (compacted) {
    for (const [idemKey, entry] of managed.issuedByIdempotency) {
      if (entry.reply.grant.grantId === grantId) {
        managed.issuedByIdempotency.delete(idemKey);
      }
    }
  }
}

/** Prunes per-grant maps on a live lease for grants that have expired, been revoked, or been compacted. */
export function pruneExpiredLeaseGrants(
  managed: ManagedLease,
  auth: DaemonAuthStore,
  nowMs = Date.now(),
): number {
  const stale = new Map<string, { reason: GrantEvictionReason; compacted: boolean }>();
  const inspect = (grantId: string): void => {
    if (stale.has(grantId)) return;
    const rec = auth.getGrant(grantId);
    if (!rec) {
      stale.set(grantId, { reason: "expired", compacted: true });
    } else if (rec.revoked) {
      stale.set(grantId, { reason: "revoked", compacted: false });
    } else if (nowMs > rec.expiresAtMs) {
      stale.set(grantId, { reason: "expired", compacted: false });
    }
  };
  for (const grantId of managed.liveViewFps.keys()) inspect(grantId);
  for (const grantId of managed.reviews.keys()) inspect(grantId);
  for (const grantId of managed.cdpGateways.keys()) inspect(grantId);
  for (const grantId of managed.cdpGatewayInFlight.keys()) inspect(grantId);
  for (const [idemKey, entry] of managed.issuedByIdempotency) {
    if (!auth.getGrant(entry.reply.grant.grantId)) {
      managed.issuedByIdempotency.delete(idemKey);
    }
  }
  for (const [grantId, info] of stale) {
    evictLeaseGrant(managed, grantId, info.reason, info.compacted);
  }
  return stale.size;
}

/** Shared lease table plus the host collaborators every lease module reads through. */
export class LeaseContext {
  readonly leases = new Map<string, ManagedLease>();
  nodeState: Contracts.NodeLifecycleState = "healthy";
  draining = false;
  journalClosed = false;
  drainPromise: Promise<DrainResult> | null = null;
  retiredEgressBytes = 0;
  /** Archives downloads at lease close and backs `workspaceId` mounts. */
  artifactStore?: Contracts.ArtifactStore;
  /** The node's audit log; absent only when a caller builds the manager without one. */
  audit?: DaemonAudit;
  /** Called once per admitted lease (a session owner records which lease it holds). */
  onAdmitted?: (leaseId: string) => void;
  onRetired?: (leaseId: string) => void;

  admit(managed: ManagedLease): void {
    const labels = admissionLabels.getStore();
    if (labels) managed.labels = labels;
    this.leases.set(managed.leaseId, managed);
    this.onAdmitted?.(managed.leaseId);
  }

  constructor(
    readonly backend: DaemonHostBackend,
    readonly auth: DaemonAuthStore,
    readonly journal: DaemonJournal,
    readonly bootId: string,
  ) {
    auth.onGrantEvicted((grantId, leaseId, reason, compacted) => {
      const managed = this.leases.get(leaseId);
      if (managed) {
        evictLeaseGrant(managed, grantId, reason, compacted);
      }
    });
  }

  /** Why new creates are refused right now, or null while the node is healthy and not draining. */
  admissionClosedReason(): "host_not_ready" | "host_draining" | null {
    if (!this.draining && this.nodeState === "healthy") return null;
    return this.nodeState === "not_ready" ? "host_not_ready" : "host_draining";
  }

  /** Live generation: backend status first, then the ready lease, then the acquired lease. */
  generationOf(managed: ManagedLease): number {
    return (
      this.backend.status(managed.leaseId)?.generation ??
      managed.readyLease?.generation ??
      managed.acquired.generation
    );
  }

  /** Marks the lease reaped with a sanitized confirmed receipt and journals the retirement. */
  retire(managed: ManagedLease, receipt: Contracts.RetirementReceipt): Contracts.RetirementReceipt {
    const confirmed: Contracts.RetirementReceipt = {
      ...sanitizeRetirementReceipt(receipt),
      ok: true,
      reaping: false,
    };
    managed.state = { kind: "reaped", receipt: confirmed };
    managed.liveViewFps.clear();
    managed.issuedByIdempotency.clear();
    if (!this.journalClosed) {
      this.journal.markRetired(managed.leaseId, confirmed);
    }
    this.onRetired?.(managed.leaseId);
    return confirmed;
  }

  buildLeaseStatus(
    managed: ManagedLease,
    options: { includeOwner?: boolean; callerKeyId?: string } = {},
  ): Contracts.LeaseStatus {
    const backendStatus = this.backend.status(managed.leaseId);
    const generation =
      backendStatus?.generation ?? managed.readyLease?.generation ?? managed.acquired.generation;
    const state =
      managed.state.kind === "reaped"
        ? "reaped"
        : managed.state.kind === "reaping" || managed.state.kind === "reap_failed"
          ? "revoked"
          : managed.readySettled && !managed.failureCode && managed.runtime
            ? (backendStatus?.state ?? "ready")
            : managed.failureCode
              ? (backendStatus?.state ?? "reaped")
              : backendStatus?.state === "ready" || backendStatus?.state === "leased"
                ? "rebinding"
                : (backendStatus?.state ?? managed.acquired.state);

    const status: Contracts.LeaseStatus = {
      ...(managed.labels ? { labels: managed.labels } : {}),
      leaseId: managed.leaseId,
      generation,
      state,
      deadlineMs: managed.acquired.deadlineMs,
    };

    if (
      managed.readySettled &&
      managed.readyLease &&
      managed.readiness &&
      managed.runtime &&
      managed.state.kind === "active"
    ) {
      const { controlTokenHash: _drop, ...readyWire } = managed.readyLease;
      status.ready = {
        lease: { ...readyWire, state: state === "leased" ? "leased" : "ready" },
        receipt: managed.readiness,
        ...(managed.persona ? { persona: managed.persona } : {}),
        ...(managed.humanize !== undefined ? { humanize: managed.humanize } : {}),
      };
      if (
        options.includeOwner &&
        options.callerKeyId === managed.credentialId &&
        managed.ownerBootstrapGrantId
      ) {
        const ownerGrant = this.auth.replayGrant(managed.ownerBootstrapGrantId);
        if (ownerGrant) {
          status.owner = ownerGrant;
          if (managed.attachedCapability) status.attachedCapability = managed.attachedCapability;
        }
      }
    }

    if (managed.state.kind === "reaped") {
      status.retirement = sanitizeRetirementReceipt(managed.state.receipt);
    }
    if (managed.failureCode) {
      status.failureCode = managed.failureCode;
    } else if (managed.state.kind === "reap_failed") {
      status.failureCode = "reap_failed";
    }

    return status;
  }
}
