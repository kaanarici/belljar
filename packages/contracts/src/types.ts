// SPDX-License-Identifier: Apache-2.0
import type { JavaScriptDialogEvent, JavaScriptDialogPolicy } from "./dialogs.ts";
import type {
  EgressMeteringStats,
  EgressPolicy,
  ResourceType,
  UpstreamProxyConfig,
} from "./egress-policy.ts";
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
  | "idle_expired"
  | "egress_violation"
  | "engine_crash"
  | "pool_shutdown";

export interface SessionSpec extends SessionStealthOptions {
  principalId: string;
  engineDigest: string;
  renderProfile: RenderProfile;
  /** When false, `renderProfile` came from client defaults so remote daemons may resolve a persona freely. */
  explicitRenderProfile?: boolean;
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

/** How long every client waits for a page to load unless told otherwise. */
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;

export interface NavigateOptions {
  waitUntil?: "commit" | "domcontentloaded" | "load";
  /** Default 30 s. A page that takes longer returns `action_unknown_after_dispatch`, not an error. */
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

export interface BrowserControl {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: ControlCapability;
  readonly role: ControlRole;
  navigate(url: string, options?: NavigateOptions): Promise<NavigateResult>;
  evaluateIsolated<T = unknown>(expression: string): Promise<T>;
  waitForSelector(selector: string, timeoutMs?: number): Promise<boolean>;
  queryText(selector: string): Promise<string | null>;
  screenshot(): Promise<Uint8Array>;
  networkReceipts(): NetworkReceipt[];
  /** Monotonic cursor for `networkReceipts()` so callers detect ring evictions instead of slicing a full ring. */
  networkReceiptCursor?(): number;
  /** Slices receipts recorded at or after `since`, reporting how many were evicted before the oldest retained item. */
  sliceNetworkReceipts?(since: number): { receipts: NetworkReceipt[]; nextCursor: number; dropped: number };
  bytesByResourceType(): Record<ResourceType, number>;
  egressMeteringStats?(): EgressMeteringStats;
  getLastMainDocumentStatus?(): number | undefined;
  getLastMainDocumentHeaders?(): Record<string, string> | undefined;
  flightTrace(): FlightTrace;
  close(): Promise<void>;
  /** Native JS dialogs answered so far, oldest first (bounded): of every tab, or of one tab's CDP session. */
  dialogEvents?(tab?: string): JavaScriptDialogEvent[];
  setDialogPolicy?(policy: JavaScriptDialogPolicy): void;
  /** Cross-origin (out-of-process) iframes attached under the lease's tabs. */
  listFrameTargets?(): Promise<FrameTargetInfo[]>;
  /** Isolated-world eval inside a cross-origin iframe; never touches its main world. */
  evaluateIsolatedInFrame?<T = unknown>(frameIndex: number, expression: string): Promise<T>;
  /**
   * Scrolls the iframe (and its cross-origin ancestors) into view and returns its content-box origin in
   * top-level viewport coordinates, where input for that frame must be dispatched.
   */
  frameViewportOrigin?(frameIndex: number): Promise<{ x: number; y: number }>;
  /**
   * Sets the files of the `<input type=file>` the isolated `elementExpression` evaluates to (in the main
   * frame, or in `frameIndex`). Paths must already be confined by the caller.
   */
  setFileInputFiles?(
    elementExpression: string,
    files: readonly string[],
    frameIndex?: number,
  ): Promise<boolean>;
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

export interface LeaseProvider {
  acquire(spec: SessionSpec, requestId: string, deadlineMs: number): Promise<AcquireResult>;
  ready(lease: PendingLease): Promise<ReadyResult>;
  openControl(
    lease: ReadyLease,
    capability: ControlCapability,
    options?: ControlAttachOptions,
  ): Promise<BrowserControl>;
  issueControlToken?(
    leaseId: string,
    generation: number,
    options: IssueControlTokenOptions,
  ): ScopedControlToken;
  revokeControlToken?(leaseId: string, tokenIdOrHash: string): boolean;
  /**
   * Keeps the lease alive until `untilMs` so a person's review is not cut off; returns the lease's deadline.
   * Throws `ReviewTooLongError` when the lease would last longer than `maxTtlMs`, or `MAX_REVIEWED_SESSION_MS`, in total.
   */
  extendForReview?(leaseId: string, generation: number, untilMs: number, maxTtlMs?: number): number;
  /**
   * When the lease ends if nobody uses it from now on, and why: its deadline, or `SESSION_IDLE_MS` without use.
   * The past once it has ended. Use moves it later, so ask again when the time comes.
   */
  endsAt?(leaseId: string): { atMs: number; reason: RetirementReason } | undefined;
  /**
   * Revokes lease tokens, control handles, and egress broker/kernel gate binding
   * without releasing the admission slot or waiting for VM/process reap.
   * May return a Promise when kernel-level egress sealing must be confirmed before
   * acknowledging an async delete receipt.
   */
  revokeLease?(leaseId: string, generation: number): Promise<void> | void;
  end(leaseId: string, generation: number, reason: RetirementReason): Promise<RetirementReceipt>;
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
