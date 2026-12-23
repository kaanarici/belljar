// SPDX-License-Identifier: Apache-2.0
import type { JavaScriptDialogEvent, JavaScriptDialogWirePolicy } from "./dialogs.ts";
import type { EgressMeteringStats, EgressPolicy, ResourceType } from "./egress-policy.ts";
import { BelljarError } from "./errors.ts";
import type { SnapshotCatalogInput, WatchCatalogInput, WatchCatalogResult } from "./page-ops.ts";
import { type LeaseDownloadEntry, MAX_PDF_BYTES, type PdfOptions, type PdfResult } from "./pdf-types.ts";
import type * as Render from "./render-profile.ts";
import type * as Runtime from "./runtime.ts";
import type * as SessionState from "./session-state.ts";
import type * as Types from "./types.ts";

/** The longest a session may last, for every client and server. An API key's `maxTtlMs` can be less. */
const MAX_TTL_MS = 24 * 60 * 60_000;

export const WIRE_LIMITS = {
  MAX_JSON_INPUT_BYTES: 1024 * 1024,
  MAX_JSON_OUTPUT_BYTES: 8 * 1024 * 1024,
  MAX_CDP_FRAME_BYTES: 8 * 1024 * 1024,
  MAX_CDP_IN_FLIGHT: 64,
  /** Hard per-socket outbound ceiling; two max frames, so a full-speed reader never trips it. */
  MAX_CDP_BUFFERED_BYTES: 16 * 1024 * 1024,
  /** Above this many unsent bytes the daemon stops dispatching a socket's queued commands. */
  MAX_CDP_PACE_BUFFERED_BYTES: 1024 * 1024,
  /** The router pauses upstream reads when less than one max frame fits in this budget. */
  MAX_ROUTER_WS_BUFFERED_BYTES: 9 * 1024 * 1024,
  MAX_WS_STALL_MS: 1_500,
  MAX_LIVE_VIEW_BUFFERED_BYTES: 256 * 1024,
  MAX_LIVE_VIEW_STALL_MS: 1_500,
  STREAM_CHUNK_BYTES: 64 * 1024,
  MAX_BATCH_STEPS: 64,
  MAX_QUEUED_OPS_PER_LEASE: 8,
  /** Sessions one `POST /v1/lease-ends` may ask about. */
  MAX_LEASE_ENDS: 1_000,
  DEFAULT_CREATE_WAIT_MS: 250,
  MAX_CREATE_WAIT_MS: 1_000,
  MAX_GET_WAIT_MS: 2_000,
  MIN_TTL_MS: 1_000,
  MAX_TTL_MS,
  /** A session that nobody has used for this long ends, however much of its time is left. */
  SESSION_IDLE_MS: 30 * 60_000,
  /** How long a person gets for a review. */
  DEFAULT_REVIEW_MS: 5 * 60_000,
  /** A session a review keeps alive may last this long, so that one of `MAX_TTL_MS` fits into a new session. */
  MAX_REVIEWED_SESSION_MS: MAX_TTL_MS + 60_000,
  DEFAULT_DEDUP_HORIZON_MS: 24 * 60 * 60_000,
  /** One streamed `application/octet-stream` upload (daemon, FleetRouter, SDK, CLI and MCP). */
  MAX_UPLOAD_BYTES: 100 * 1024 * 1024,
  /** One JSON `{ filename, contentBase64 }` upload, before base64. */
  MAX_JSON_UPLOAD_BYTES: 10 * 1024 * 1024,
  /** Per-lease upload quota so one full-capability holder cannot fill the host disk. */
  MAX_LEASE_UPLOAD_TOTAL_BYTES: 250 * 1024 * 1024,
  MAX_LEASE_UPLOAD_FILES: 16,
  MAX_PDF_BYTES,
} as const;

export const WS_CLOSE_CODES = {
  SHUTDOWN: 1012,
  BACKPRESSURE: 1013,
  SCOPE_OR_REVOKED: 4403,
  LEASE_ENDED: 4410,
} as const;

/** Names one request for an operation, so that its caller can call it off: `DELETE /v1/leases/:id/ops/:attempt`. */
export const ATTEMPT_HEADER = "x-belljar-attempt";
/** Names the run whose log an action is written to. */
export const EFFECT_RUN_HEADER = "x-belljar-effect-run";

export const HTTP_V1_ROUTES = {
  livez: "/livez",
  readyz: "/readyz",
  metrics: "/metrics",
  adminDrain: "/v1/admin/drain",
  audit: "/v1/audit",
  version: "/v1/version",
  health: "/v1/health",
  capacity: "/v1/capacity",
  leaseEnds: "/v1/lease-ends",
  fetch: "/v1/fetch",
  leases: "/v1/leases",
  lease: (id: string) => `/v1/leases/${encodeURIComponent(id)}`,
  leaseControl: (id: string) => `/v1/leases/${encodeURIComponent(id)}/control`,
  leaseOps: (id: string) => `/v1/leases/${encodeURIComponent(id)}/ops`,
  leaseProxy: (id: string) => `/v1/leases/${encodeURIComponent(id)}/proxy`,
  leaseSecrets: (id: string) => `/v1/leases/${encodeURIComponent(id)}/secrets`,
  leaseSecret: (id: string, name: string) =>
    `/v1/leases/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`,
  leaseCdpBase: (id: string) => `/v1/leases/${encodeURIComponent(id)}/cdp`,
  leaseCdpVersion: (id: string) => `/v1/leases/${encodeURIComponent(id)}/cdp/json/version`,
  leaseCdpList: (id: string) => `/v1/leases/${encodeURIComponent(id)}/cdp/json/list`,
  leaseCdpWs: (id: string) => `/v1/leases/${encodeURIComponent(id)}/cdp/ws`,
  leaseLive: (id: string) => `/v1/leases/${encodeURIComponent(id)}/live`,
  leaseLiveStream: (id: string) => `/v1/leases/${encodeURIComponent(id)}/live/stream`,
  leaseLiveFrame: (id: string) => `/v1/leases/${encodeURIComponent(id)}/live/frame`,
  leaseLiveInput: (id: string) => `/v1/leases/${encodeURIComponent(id)}/live/input`,
  leaseDownloads: (id: string) => `/v1/leases/${encodeURIComponent(id)}/downloads`,
  leaseDownload: (id: string, filename: string) =>
    `/v1/leases/${encodeURIComponent(id)}/downloads/${encodeURIComponent(filename)}`,
  workspaces: "/v1/workspaces",
  workspace: (id: string) => `/v1/workspaces/${encodeURIComponent(id)}`,
  workspaceFiles: (id: string) => `/v1/workspaces/${encodeURIComponent(id)}/files`,
  workspaceFile: (id: string, filename: string) =>
    `/v1/workspaces/${encodeURIComponent(id)}/files/${encodeURIComponent(filename)}`,
  extensions: "/v1/extensions",
  extension: (id: string) => `/v1/extensions/${encodeURIComponent(id)}`,
  graduatedReads: "/v1/graduated-reads",
  graduatedReadRun: "/v1/graduated-reads/run",
  graduatedRead: (planId: string) => `/v1/graduated-reads/${encodeURIComponent(planId)}`,
  graduatedReadExecute: (planId: string) => `/v1/graduated-reads/${encodeURIComponent(planId)}/execute`,
} as const;

/** What `GET /v1/version` answers. */
export const PROTOCOL_VERSION = { version: "1.1", minClient: "1.0" } as const;

export type WireErrorCode =
  | "unauthenticated"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "unknown_op"
  | "bad_request"
  | "invalid_argument"
  | "unsupported_media_type"
  | "payload_too_large"
  | "precondition_required"
  | "stale_generation"
  | "idempotency_conflict"
  | "lease_not_ready"
  | "owner_conflict"
  | "lease_expired"
  | "lease_lost"
  | "capacity_refused"
  | "operation_busy"
  | "host_draining"
  | "owner_unreachable"
  | "placement_unknown"
  | "action_unknown_after_dispatch"
  | "action_cancelled"
  | "unsupported_remote_operation"
  | "egress_refused"
  | "internal_error"
  | "service_unavailable"
  | "quota_exceeded"
  | "fetch_failed"
  | "graduated_read_not_found"
  | "graduated_read_conflict"
  | "graduated_read_quarantined"
  | "graduated_read_upstream_failed";

export interface WireErrorBody {
  error: {
    code: WireErrorCode;
    reason?: string;
    /** For people, where the reason alone says too little. */
    message?: string;
    retryable?: boolean;
    retryAfterMs?: number;
    requestId: string;
  };
}

export type CreateLeaseEgress = Pick<
  EgressPolicy,
  | "allowedOrigins"
  | "allowLoopbackOrigins"
  | "allowPublicInternet"
  | "followOffsiteRedirects"
  | "stripResourceTypes"
  | "maxBytes"
  | "readOnly"
>;

export interface CreateLease extends Render.SessionStealthOptions {
  labels?: Record<string, string>;
  ttlMs: number;
  engineDigest?: string;
  renderProfile?: Render.RenderProfile;
  /** Chrome's built-in PDF viewer (default true). False downloads direct PDF navigations while keeping the daemon's default render profile. */
  enablePdfViewer?: boolean;
  egress?: CreateLeaseEgress;
  /** A saved login: its cookies and storage are there before the first page. The first time, it is empty. */
  profileId?: string;
  /**
   * A copy of this session of yours, by handle: it guards and may fill the same secrets before its first page.
   * Refused when that session is over. It runs on the same server, because secrets do not travel.
   */
  secretsOf?: string;
  /** Persistent cross-run workspace to mount (`[a-z0-9][a-z0-9._-]{0,63}`). */
  workspaceId?: string;
  /** Uploaded confined MV3 extension IDs to load for this session (max 8). */
  extensionIds?: readonly string[];
}

export type GrantScope = "owner_bootstrap" | "session" | "cdp_owner" | "cdp_observer" | "live_view";

/** `watch` streams frames only; `interactive` also forwards pointer/keyboard input. */
export type LiveViewMode = "watch" | "interactive";

export type TabErrorReason = "tab_not_found" | "last_tab";

/** Unknown/foreign `targetId`, or an attempt to close the lease's last remaining tab. */
export class TabError extends BelljarError {
  readonly code = "TAB_ERROR" as const;
  readonly reason: TabErrorReason;

  constructor(reason: TabErrorReason, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "TabError";
    this.reason = reason;
  }
}

export interface GrantWire {
  grantId: string;
  token: string;
  generation: number;
  scope: GrantScope;
  capability: Types.ControlCapability;
  expiresAtMs: number;
}

export interface LeaseSummaryV1 {
  leaseId: string;
  handle: string;
  state: "starting" | "active";
  createdAtMs: number;
  expiresAtMs: number;
  labels: Record<string, string>;
  generation: number;
}

export interface ListLeasesReplyV1 {
  leases: LeaseSummaryV1[];
}

export interface LeaseStatus {
  labels?: Record<string, string>;
  attachedCapability?: Types.ControlCapability;
  leaseId: string;
  generation: number;
  state: Types.LeaseState;
  deadlineMs: number;
  ready?: {
    lease: Types.ReadyLease;
    receipt: Types.ReadinessReceipt;
    persona?: Render.ResolvedPersona;
    humanize?: boolean | Render.HumanizeOptions;
  };
  owner?: GrantWire;
  /** What the session may reach. */
  egress?: EgressPolicy;
  /** The saved login it was opened with. Version 0 has never been saved. */
  profile?: SessionState.OpenedProfile;
  retirement?: Types.RetirementReceipt;
  failureCode?: string;
  /** While its browser waits for its turn to start: how long that may take. */
  startsInMs?: number;
}

export interface CreateReply {
  handle: string;
  /** Boot epoch of the daemon serving this lease (lets routers sign handles without stale poll cache). */
  bootId?: string;
  acquired: Types.PendingLease;
  status: LeaseStatus;
  /** `placeOf` the server whose own browser it is. When nobody listens there any more, the session has ended. */
  endsWith?: string;
}

export type CdpDiscoveryRoute = "version" | "list";

/**
 * Classifies a CDP discovery path with optional single trailing slash (Playwright requests `/json/version/`).
 * Use `prefix = "/cdp"` for lease-scoped daemon/router routes, or `""` for local bridge root routes.
 */
export function matchCdpDiscoveryPath(pathname: string, prefix: "" | "/cdp" = ""): CdpDiscoveryRoute | null {
  const trimmed = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (trimmed === `${prefix}/json/version`) return "version";
  if (trimmed === `${prefix}/json/list` || trimmed === `${prefix}/json`) return "list";
  return null;
}

export type CdpCompatibilityMode = "quiet" | "playwright";

export interface LoopbackCdpTicket {
  token: string;
  expiresAtMs: number;
  discoveryUrl: string;
  wsUrl: string;
}

export type ControlRequest =
  | { op: "attach"; capability: Types.ControlCapability }
  | {
      op: "issue";
      scope: "cdp_owner";
      ttlMs?: number;
      compatibility?: CdpCompatibilityMode;
      extensions?: readonly string[];
      ticketTtlMs?: number;
    }
  | { op: "issue"; scope: "cdp_observer"; ttlMs?: number; ticketTtlMs?: number }
  | { op: "issue"; scope: "live_view"; mode?: LiveViewMode; ttlMs?: number; fps?: number }
  /** With `takeBack`, a driver that had it gives control back to the session, which looks at the page again. */
  | { op: "revoke"; grantId: string; takeBack?: boolean };

export type ControlEndpoint =
  | {
      scope: "cdp_owner" | "cdp_observer";
      cdpBasePath: string;
      discoveryPath: string;
      wsPath: string;
    }
  | {
      scope: "live_view";
      mode: LiveViewMode;
      /** Absolute viewer URL on the serving origin; append `#token=<grant token>` to embed. */
      url: string;
      livePath: string;
      streamPath: string;
      framePath: string;
      inputPath: string;
    };

export interface ControlAttachReply {
  grant: GrantWire;
  meta: SessionMetaDelta;
  /** True when the hosting backend wires a per-lease secret vault + exfiltration tripwire. */
  secretsSupported?: boolean;
}

export interface ControlIssueReply {
  grant: GrantWire;
  endpoint: ControlEndpoint;
  ticket?: LoopbackCdpTicket;
}

export interface SessionMetaDelta {
  seq: number;
  latestSnapshotId: number;
  humanInteractionSeq: number;
  handoffState: SessionState.HandoffState;
  /** Writer turn: changes whenever anyone else writes, the session pauses or takes control back. */
  turn?: number;
  /** Who holds the current interval, when a driver or person has control. */
  writer?: SessionState.WriterKind;
  recentHandoffEvents?: readonly SessionState.HandoffEvent[];
}

export interface ReceiptPrepareOptions {
  includeRecording?: boolean;
  settleTimeoutMs?: number;
}

export type PreparedReceiptEvidence = Omit<
  SessionState.EvidenceReceiptPayload,
  "receiptId" | "issuedAt" | "manifestDigest" | "records" | "recordsManifestSha256"
>;

export interface HandoffPauseResult {
  state: SessionState.HandoffState;
}

export interface HandoffResumeResult {
  state: SessionState.HandoffState;
  turn?: number;
  interval?: SessionState.IntervalSummary;
  /** Fresh owner snapshot of the page control came back on; refs from before the handoff are stale. */
  snapshot?: SnapshotWire;
}

export type SnapshotWire = Runtime.SnapshotCatalogResult;

/** How many entries of each list a client has seen. */
export interface EvidenceCursor {
  actions: number;
  network: number;
  exchanges: number;
}

/** What a session did since a cursor. Each list ends at `next`, so a client can tell what it already has. */
export interface SessionEvidence {
  next: EvidenceCursor;
  actions: Types.ActionReceipt[];
  network: Types.NetworkReceipt[];
  exchanges: SessionState.CapturedApiExchange[];
  bytesByResourceType: Record<ResourceType, number>;
  egressMeteringStats?: EgressMeteringStats;
  lastMainDocumentStatus?: number;
  terminalOutcome: Types.TerminalOutcome;
  /** There was too much to send, so the oldest entries were left out. */
  truncated?: boolean;
}

export type Rpc<Args, Result> = { args: Args; result: Result };

export interface OpMap {
  goto: Rpc<{ url: string; options?: Types.NavigateOptions }, Types.NavigateResult>;
  snapshot: Rpc<SnapshotCatalogInput, Runtime.SnapshotCatalogResult>;
  watch: Rpc<WatchCatalogInput, WatchCatalogResult>;
  act: Rpc<{ step: Runtime.ActionStep; options?: Runtime.ActOptions }, Runtime.ActReceipt>;
  run: Rpc<
    { steps: readonly Runtime.ActionStep[]; options?: Runtime.BatchRunOptions },
    Runtime.BatchActionReceipt
  >;
  exportApiSpec: Rpc<Record<string, never>, SessionState.ExportedApiSpec>;
  prepareReceipt: Rpc<ReceiptPrepareOptions, PreparedReceiptEvidence>;
  handoffDetect: Rpc<Record<string, never>, SessionState.HandoffDetection>;
  handoffPause: Rpc<{ reason?: SessionState.HandoffReason; review?: boolean }, HandoffPauseResult>;
  handoffResume: Rpc<
    { updatedState?: SessionState.PortableSessionState; reviewed?: boolean },
    HandoffResumeResult
  >;
  /** Priority stop: fences every writer at once, even while paused; nothing resumes until `handoffResume`. */
  handoffStop: Rpc<Record<string, never>, { state: SessionState.HandoffState; turn: number }>;
  handoffCancel: Rpc<Record<string, never>, { state: SessionState.HandoffState }>;
  handoffExport: Rpc<Record<string, never>, SessionState.PortableSessionState>;
  handoffImport: Rpc<{ state: SessionState.PortableSessionState }, null>;
  controlEvaluateIsolated: Rpc<{ expression: string }, unknown>;
  controlWaitForSelector: Rpc<{ selector: string; timeoutMs?: number }, boolean>;
  controlQueryText: Rpc<{ selector: string }, string | null>;
  controlScreenshot: Rpc<Record<string, never>, { base64: string }>;
  controlPdf: Rpc<PdfOptions, PdfResult>;
  /** The next finished download that no earlier call returned. */
  waitForDownload: Rpc<{ timeoutMs?: number }, LeaseDownloadEntry>;
  controlTrace: Rpc<Record<string, never>, SessionEvidence>;
  tabList: Rpc<Record<string, never>, Runtime.TabInfo[]>;
  tabOpen: Rpc<{ url?: string }, Runtime.TabInfo>;
  tabSwitch: Rpc<{ targetId: string }, Runtime.TabInfo>;
  tabClose: Rpc<{ targetId: string }, null>;
  dialogs: Rpc<Record<string, never>, JavaScriptDialogEvent[]>;
  setDialogPolicy: Rpc<{ policy: JavaScriptDialogWirePolicy }, null>;
}

export type OpName = keyof OpMap;

export type OpRequest<K extends OpName = OpName> = {
  /** With `since`, the reply says what happened from there on. */
  [P in K]: { op: P; args: OpMap[P]["args"]; since?: EvidenceCursor };
}[K];

export interface OpReply<K extends OpName = OpName> {
  value: OpMap[K]["result"];
  meta: SessionMetaDelta;
  evidence?: SessionEvidence;
}

/** What calling off an operation found: one that had not begun never will. */
export interface CallOffReply {
  begun: boolean;
}

/** What `POST /v1/lease-ends` says of a session that is over. */
export interface LeaseEnd {
  leaseId: string;
  event: "lease.ended" | "lease.lost";
  reason: string;
}

export type NodeLifecycleState = "healthy" | "not_ready" | "draining" | "shutting_down";

/** Why a daemon has no room for one more session. */
export const ADMISSION_REFUSALS = [
  "host_memory_ceiling",
  "host_cpu_ceiling",
  "too_many_starting",
  "max_active_slots_reached",
] as const;
export type AdmissionRefusal = (typeof ADMISSION_REFUSALS)[number];

export interface CapacityV1 {
  nodeId: string;
  bootId: string;
  sampledAtMs: number;
  state: "accepting" | "draining" | "unhealthy";
  lifecycleState?: NodeLifecycleState;
  outstandingWork?: number;
  engineDigest: string;
  isolation: Types.IsolationClass;
  renderModes: readonly Render.RenderMode[];
  warmSlots: number;
  activeSlots: number;
  reapingSlots?: number;
  /** Browsers that are being started, or wait for their turn to. */
  startingSlots: number;
  /** The set limit, or how many there would be if as many came as there is room for now. */
  maxActiveSlots: number;
  /** Why the next session would be refused, and when to ask again. Absent while there is room. */
  refusing?: AdmissionRefusal;
  retryAfterMs?: number;
  /** In MiB. The next session needs `perSession` out of `available` less `reserve` and `growth`. */
  memory?: {
    totalMiB: number;
    availableMiB: number;
    /** Kept free for the system, and for sessions that grow. */
    reserveMiB: number;
    /** What sessions use, and what they are expected to come to use besides. */
    sessionsMiB: number;
    growthMiB: number;
    /** What one session here is expected to use. */
    perSessionMiB: number;
  };
  /** The part of the time in which work waited for a processor. */
  cpuPressure?: number;
}
