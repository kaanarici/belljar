import type { EgressPolicy, ResourceType, UpstreamProxyConfig } from "./egress-policy.ts";
import { BelljarError } from "./errors.ts";
import type { RenderProfile, SessionStealthOptions } from "./render-profile.ts";

export { type EgressPolicy, narrowEgressPolicy } from "./egress-policy.ts";

export type LeaseState = "pending" | "allocated" | "rebinding" | "ready" | "leased" | "revoked" | "reaped";

export type TerminalOutcome =
  | "ok"
  | "action_failed"
  | "source_blocked"
  | "interactive_challenge"
  | "egress_refused"
  | "lease_expired"
  | "capacity_refused"
  | "action_unknown_after_dispatch"
  | "source_partial"
  | "not_authorized";

export type IsolationClass = "process_single_use" | "context_same_principal" | "microvm_single_use";

export type BootMode = "warm_pool" | "cold_spawn" | "same_principal_reuse";

export type ControlCapability = "read" | "interact" | "full";

export type ControlRole = "owner" | "observer";

export interface ScopedControlToken {
  readonly tokenId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly role: ControlRole;
  readonly capability: ControlCapability;
  readonly token: string;
  readonly tokenHash: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface ControlAttachOptions {
  token?: string;
  role?: ControlRole;
}

export interface IssueControlTokenOptions {
  role: ControlRole;
  capability?: ControlCapability;
  ttlMs?: number;
}

export type RetirementReason =
  | "completed"
  | "client_ended"
  | "deadline_expired"
  | "egress_violation"
  | "engine_crash"
  | "pool_shutdown";

export interface SessionSpec extends SessionStealthOptions {
  principalId: string;
  engineDigest: string;
  renderProfile: RenderProfile;
  egressPolicy: EgressPolicy;
  upstreamProxy?: UpstreamProxyConfig;
  deadlineMs: number;
  reusePrincipalSlot?: boolean;
  /** Pre-validated immutable local directories of confined MV3 extensions staged for this lease (local/host-only). */
  stagedExtensionDirs?: readonly string[];
}

export interface PendingLease {
  ok: true;
  leaseId: string;
  requestId: string;
  principalId: string;
  generation: number;
  state: "pending" | "allocated";
  acquiredAtMs: number;
  deadlineMs: number;
}

export interface CapacityRefused {
  ok: false;
  outcome: "capacity_refused";
  requestId: string;
  reason: string;
  retryAfterMs?: number;
}

export type AcquireResult = PendingLease | CapacityRefused;

export interface ReadinessPhases {
  queueMs: number;
  allocateMs: number;
  rebindMs: number;
  contextMs: number;
  totalReadyMs: number;
}

export interface ReadinessReceipt {
  leaseId: string;
  generation: number;
  bootMode: BootMode;
  isolationClass: IsolationClass;
  engineVersion: string;
  engineDigest: string;
  reboundAtMs: number;
  phases: ReadinessPhases;
}

export interface ReadyLease {
  leaseId: string;
  requestId: string;
  principalId: string;
  generation: number;
  state: "ready" | "leased";
  acquiredAtMs: number;
  readyAtMs: number;
  deadlineMs: number;
  controlTokenHash: string;
}

export interface ReadyResult {
  lease: ReadyLease;
  receipt: ReadinessReceipt;
  controlToken: ScopedControlToken;
}

export interface ActionReceipt {
  actionId: string;
  leaseId: string;
  generation: number;
  verb: string;
  startedAtMs: number;
  durationMs: number;
  outcome: TerminalOutcome;
  url?: string;
  httpStatus?: number;
  detail?: string;
  /** Raw egress refusal code (e.g. `origin_not_allowed`) when `outcome` is `egress_refused`. */
  refusalReason?: string;
}

export interface NetworkBodyMetadata {
  contentType?: string;
  contentLength?: number;
  sha256?: string;
}

export interface NetworkReceipt {
  requestId: string;
  leaseId: string;
  generation: number;
  method: string;
  url: string;
  origin: string;
  host: string;
  resourceType: ResourceType;
  status?: number;
  allowed: boolean;
  blockedReason?: string;
  bytesSent: number;
  bytesReceived: number;
  startedAtMs: number;
  durationMs: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  bodyMeta?: NetworkBodyMetadata;
}

export interface FlightTrace {
  leaseId: string;
  generation: number;
  principalId: string;
  startedAtMs: number;
  endedAtMs?: number;
  readiness?: ReadinessReceipt;
  actions: ActionReceipt[];
  network: NetworkReceipt[];
  bytesByResourceType: Record<ResourceType, number>;
  terminalOutcome: TerminalOutcome;
}

export interface RetirementReceipt {
  ok?: true;
  reaping?: boolean;
  leaseId: string;
  generation: number;
  reason: RetirementReason;
  outcome: TerminalOutcome;
  revokedAtMs: number;
  reapedAtMs: number;
  reapedPid?: number;
  idempotentReplay: boolean;
  trace?: FlightTrace;
}

export interface NavigateOptions {
  waitUntil?: "commit" | "domcontentloaded" | "load";
  timeoutMs?: number;
  /**
   * When true (default in SDK `session.goto`), throws `EgressRefusedError` if the navigation is
   * refused by the session egress policy. Pass `false` to inspect `result.receipt.outcome` directly.
   */
  throwOnRefusal?: boolean;
  /** Optional cancellation signal to abort an in-flight navigation. */
  signal?: AbortSignal;
}

export interface NavigateResult {
  receipt: ActionReceipt;
  url: string;
  finalUrl: string;
  status?: number;
  navMs: number;
}

/** An out-of-process iframe target; `frameIndex` is stable for the control's lifetime and names `@f<index>e<n>` refs. */
export interface FrameTargetInfo {
  frameIndex: number;
  url: string;
  /** Set when the frame is nested inside another cross-origin frame. */
  parentFrameIndex?: number;
  /** The `<iframe>` border box in its parent frame's viewport coordinates, when it could be measured. */
  ownerRect?: { x: number; y: number; width: number; height: number };
}

export class UnconfirmedProcessExitError extends BelljarError {
  readonly code = "UNCONFIRMED_PROCESS_EXIT";
  readonly pid: number;
  readonly component: string;

  constructor(component: string, pid: number, detail?: string) {
    super(detail ?? `${component} process (pid=${pid}) did not confirm exit after SIGTERM/SIGKILL`);
    this.name = "UnconfirmedProcessExitError";
    this.pid = pid;
    this.component = component;
  }
}

export class IncompleteCloseError extends BelljarError {
  readonly code = "INCOMPLETE_CLOSE";
  readonly component: string;
  readonly causes: readonly unknown[];

  constructor(component: string, causes: readonly unknown[], detail?: string) {
    super(
      detail ??
        `${component} close() failed to confirm teardown of ${causes.length} resource(s): ${causes
          .map((c) => (c instanceof Error ? c.message : String(c)))
          .join("; ")}`,
    );
    this.name = "IncompleteCloseError";
    this.component = component;
    this.causes = causes;
  }
}
