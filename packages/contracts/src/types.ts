import type { ResourceType } from "./egress-policy.ts";

export { type EgressPolicy, narrowEgressPolicy } from "./egress-policy.ts";

export type LeaseState = "pending" | "allocated" | "rebinding" | "leased" | "revoked" | "reaped";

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

export type IsolationClass = "process_single_use" | "microvm_single_use";

export type BootMode = "warm_pool" | "cold_spawn";

export type ControlCapability = "read" | "interact" | "full";

export type ControlRole = "owner" | "observer";

export type RetirementReason =
  | "completed"
  | "client_ended"
  | "deadline_expired"
  | "idle_expired"
  | "engine_crash"
  | "host_memory_exhausted"
  | "pool_shutdown";

export interface PendingLease {
  ok: true;
  leaseId: string;
  requestId: string;
  principalId: string;
  generation: number;
  state: "pending";
  acquiredAtMs: number;
  deadlineMs: number;
}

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
  state: "leased";
  acquiredAtMs: number;
  readyAtMs: number;
  deadlineMs: number;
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

/** How long a page gets to load, whoever asks for it. */
export const NAVIGATION_TIMEOUT_MS = 30_000;

export interface NavigateOptions {
  waitUntil?: "commit" | "domcontentloaded" | "load";
  /** 30 s unless given. A page that takes longer is `action_unknown_after_dispatch`, not an error. */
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
  /** The page is there and can be used, but it had not finished loading when the time was up. */
  isLoading?: true;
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
