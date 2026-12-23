import type { SnapshotCatalogResult, WatchCatalogResult } from "./catalog.ts";
import type { JavaScriptDialogEvent, JavaScriptDialogWirePolicy } from "./dialogs.ts";
import type { EgressMeteringStats, EgressPolicy, ResourceType } from "./egress-policy.ts";
import { BelljarError } from "./errors.ts";
import type { SnapshotCatalogInput, WatchCatalogInput } from "./generated/catalog-types.ts";
import { MAX_PDF_BYTES, type PdfOptions, type PdfResult } from "./pdf-types.ts";
import type * as Render from "./render-profile.ts";
import type * as Runtime from "./runtime.ts";
import type * as SessionState from "./session-state.ts";
import type { EngineSlotInfo } from "./sticky-fingerprint.ts";
import type * as Types from "./types.ts";

/** The longest a session may last, on every client and server. An operator can set less with `maxTtlMs`. */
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
  DEFAULT_CREATE_WAIT_MS: 250,
  MAX_CREATE_WAIT_MS: 1_000,
  MAX_GET_WAIT_MS: 2_000,
  MIN_TTL_MS: 1_000,
  MAX_TTL_MS,
  /** A session nobody has used for this long ends, however much of its time is left. */
  SESSION_IDLE_MS: 30 * 60_000,
  /** How long a person has to review a page unless told otherwise. */
  DEFAULT_REVIEW_MS: 5 * 60_000,
  /**
   * How long reviews may keep a session: a minute past `MAX_TTL_MS`, so a review of that length fits a session
   * that just opened. An operator's lower session limit holds for reviews too, exactly.
   */
  MAX_REVIEWED_SESSION_MS: MAX_TTL_MS + 60_000,
  DEFAULT_DEDUP_HORIZON_MS: 24 * 60 * 60_000,
  SCRIPT_MAX_CODE_BYTES: 256 * 1024,
  SCRIPT_DEFAULT_TIMEOUT_MS: 15_000,
  SCRIPT_MAX_TIMEOUT_MS: 30_000,
  SCRIPT_DEFAULT_MAX_OPS: 50,
  SCRIPT_MAX_OPS: 100,
  SCRIPT_MAX_LOGS: 100,
  SCRIPT_MAX_RESULT_BYTES: 256 * 1024,
  /** One streamed `application/octet-stream` upload (daemon, FleetRouter, SDK, CLI and MCP). */
  MAX_UPLOAD_BYTES: 100 * 1024 * 1024,
  /** One legacy JSON `{ filename, contentBase64 }` upload, before base64. */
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

export const HTTP_V1_ROUTES = {
  livez: "/livez",
  readyz: "/readyz",
  metrics: "/metrics",
  adminDrain: "/v1/admin/drain",
  audit: "/v1/audit",
  auditExport: "/v1/audit/export",
  version: "/v1/version",
  health: "/v1/health",
  capacity: "/v1/capacity",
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
} as const;

export type WireErrorCode =
  | "unauthenticated"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "unknown_op"
  | "bad_request"
  | "invalid_argument"
  | "version_unsupported"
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
  | "unsupported_remote_operation"
  | "egress_refused"
  | "internal_error"
  | "service_unavailable";

export interface WireErrorBody {
  error: {
    code: WireErrorCode;
    reason?: string;
    /** The same in words, when there is more to say. */
    message?: string;
    retryable?: boolean;
    retryAfterMs?: number;
    requestId: string;
    traceId?: string;
  };
}

export type CreateLeaseEgress = Pick<
  EgressPolicy,
  | "allowedOrigins"
  | "allowPublicInternet"
  | "followOffsiteRedirects"
  | "stripResourceTypes"
  | "maxBytes"
  | "readOnly"
> & {
  allowLoopbackOrigins?: string[];
};

export interface CreateLease extends Render.SessionStealthOptions {
  labels?: Record<string, string>;
  ttlMs: number;
  engineDigest?: string;
  /** Optional custom engine slot label (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`) for FleetRouter/daemon affinity. */
  engineLabel?: string;
  renderProfile?: Render.RenderProfile;
  /** Chrome's built-in PDF viewer (default true). False downloads direct PDF navigations while keeping the daemon's default render profile. */
  enablePdfViewer?: boolean;
  egress?: CreateLeaseEgress;
  /** Persistent cross-run workspace to mount (`[a-z0-9][a-z0-9._-]{0,63}`). */
  workspaceId?: string;
  /** Uploaded confined MV3 extension IDs to load for this session (max 8). */
  extensionIds?: readonly string[];
}

export type ReadyWire = Omit<Types.ReadyLease, "controlTokenHash">;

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

export interface TabInfo {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
  openerId?: string;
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
    lease: ReadyWire;
    receipt: Types.ReadinessReceipt;
    persona?: Render.ResolvedPersona;
    humanize?: boolean | Render.HumanizeOptions;
  };
  owner?: GrantWire;
  retirement?: Types.RetirementReceipt;
  failureCode?: string;
}

export interface CreateReply {
  handle: string;
  /** Boot epoch of the daemon serving this lease (lets routers sign handles without stale poll cache). */
  bootId?: string;
  acquired: Types.PendingLease;
  status: LeaseStatus;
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
  | { op: "revoke"; grantId: string };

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
  networkEnabled: boolean;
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

export type SnapshotWire = SnapshotCatalogResult;

export interface ControlStateView {
  networkReceipts: Types.NetworkReceipt[];
  bytesByResourceType: Record<ResourceType, number>;
  egressMeteringStats?: EgressMeteringStats;
  lastMainDocumentStatus?: number;
  flightTrace: Types.FlightTrace;
  apiExchanges?: SessionState.CapturedApiExchange[];
  truncated?: boolean;
}

/** Evidence list lengths a client already holds; lets the daemon reply with only the new tail. */
export interface ControlStateCursor {
  actions: number;
  networkReceipts: number;
  flightNetwork: number;
  apiExchanges: number;
}

/** Evidence appended since `base`; clients splice it onto a view whose lengths equal `base`. */
export interface ControlStateDelta {
  base: ControlStateCursor;
  actions: Types.ActionReceipt[];
  networkReceipts: Types.NetworkReceipt[];
  flightNetwork: Types.NetworkReceipt[];
  apiExchanges?: SessionState.CapturedApiExchange[];
  bytesByResourceType: Record<ResourceType, number>;
  egressMeteringStats?: EgressMeteringStats;
  lastMainDocumentStatus?: number;
  terminalOutcome: Types.TerminalOutcome;
  truncated?: boolean;
}

export type Rpc<Args, Result> = { args: Args; result: Result };

export interface OpMap {
  goto: Rpc<{ url: string; options?: Types.NavigateOptions }, Types.NavigateResult>;
  snapshot: Rpc<SnapshotCatalogInput, SnapshotCatalogResult>;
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
  controlTrace: Rpc<Record<string, never>, ControlStateView>;
  tabList: Rpc<Record<string, never>, TabInfo[]>;
  tabOpen: Rpc<{ url?: string }, TabInfo>;
  tabSwitch: Rpc<{ targetId: string }, TabInfo>;
  tabClose: Rpc<{ targetId: string }, null>;
  dialogs: Rpc<Record<string, never>, JavaScriptDialogEvent[]>;
  setDialogPolicy: Rpc<{ policy: JavaScriptDialogWirePolicy }, null>;
}

export type OpName = keyof OpMap;

export type OpRequest<K extends OpName = OpName> = {
  [P in K]: { op: P; args: OpMap[P]["args"]; stateCursor?: ControlStateCursor };
}[K];

export interface OpReply<K extends OpName = OpName> {
  value: OpMap[K]["result"];
  meta: SessionMetaDelta;
  stateView?: ControlStateView;
  stateDelta?: ControlStateDelta;
}

export type NodeLifecycleState = "healthy" | "not_ready" | "draining" | "shutting_down";

export interface CapacityV1 {
  nodeId: string;
  bootId: string;
  sampledAtMs: number;
  state: "accepting" | "draining" | "unhealthy";
  lifecycleState?: NodeLifecycleState;
  outstandingWork?: number;
  engineDigest: string;
  /** Advertised engine slot descriptor (stock Chrome vs custom/patched Chromium). */
  engine?: EngineSlotInfo;
  isolation: Types.IsolationClass;
  renderModes: readonly Render.RenderMode[];
  warmSlots: number;
  activeSlots: number;
  reapingSlots?: number;
  maxActiveSlots: number;
  freeMemoryMiB: number;
  freeCores: number;
  coldCost: { memoryMiB: number; cores: number };
  warmPromotionCost: { memoryMiB: number; cores: number };
  egressCapabilities?: { readonly readOnly: boolean; readonly allowLoopbackOrigins?: boolean };
}

export interface HostBackend {
  provider: Types.LeaseProvider;
  status(leaseId: string): LeaseStatus | undefined;
  capacity(): CapacityV1;
  stopRefill(): void;
  evictRetired?(olderThanMs?: number, maxRetained?: number): number;
  close(): Promise<void>;
}

export type HealthState = "starting" | "accepting" | "draining" | "unhealthy";

export interface HealthReply {
  state: HealthState;
}

export type DecodeResult<T> = { ok: true; value: T } | { ok: false; reason: string; message?: string };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function checkAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  const unknown = Object.keys(obj).find((key) => !allowed.has(key));
  return unknown === undefined ? null : `unknown_field:${unknown}`;
}

export const fail = (reason: string, message?: string): DecodeResult<never> => ({
  ok: false,
  reason,
  ...(message ? { message } : {}),
});
export const isIntIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
export const isNumIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
export const isNonEmptyStr = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;
export const isPrintableAscii = (value: unknown, maxLen: number): value is string =>
  typeof value === "string" && value.length <= maxLen && /^[\x20-\x7e]*$/.test(value);

export function isStringArray(v: unknown, maxLen = 256): v is string[] {
  return Array.isArray(v) && v.length <= maxLen && v.every((item) => isNonEmptyStr(item, 2048));
}
