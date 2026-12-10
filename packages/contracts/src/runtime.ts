import type { HookAuditEntry } from "./hook-audit.ts";
import type {
  ActionReceipt,
  EgressPolicy,
  NetworkReceipt,
  ReadyLease,
  ReadyResult,
  SessionSpec,
  TerminalOutcome,
} from "./types.ts";

export interface SnapshotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapshotNode {
  ref: string;
  role: string;
  tag: string;
  name?: string;
  signature?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  shadowDepth?: number;
  framePath?: string[];
  rect?: SnapshotRect;
}

export interface WebMcpJsonSchema {
  type: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  description?: string;
  properties?: Record<string, WebMcpJsonSchema>;
  required?: string[];
  items?: WebMcpJsonSchema;
  enum?: string[];
  default?: unknown;
  nullable?: boolean;
}

export interface WebMcpToolDescriptor {
  name: string;
  description: string;
  inputSchema: WebMcpJsonSchema;
  source: "declarative_form" | "model_context" | "exported_api";
  formRef?: string;
  action?: string;
  method?: string;
  readOnlyHint?: boolean;
}

export interface SnapshotNodeQuery {
  role?: string;
  name?: string | RegExp;
  tag?: string;
}

export interface PageSnapshot {
  snapshotId: number;
  url: string;
  title: string;
  tree: string;
  nodes: Record<string, SnapshotNode>;
  nodeCount: number;
  interactiveCount: number;
  diffMode: "full" | "diff";
  estimatedTokens: number;
  savedTokens: number;
  webMcpTools: WebMcpToolDescriptor[];
  snapshotMs: number;
  capturedAtMs: number;
  find(query: SnapshotNodeQuery): SnapshotNode | undefined;
  findAll(query: SnapshotNodeQuery): SnapshotNode[];
}

export interface SnapshotOptions {
  maxNodes?: number;
  maxTextLength?: number;
  includeText?: boolean;
  diff?: boolean;
  query?: string;
  resetDiff?: boolean;
  /** Optional token cap; trims low-priority static nodes while preserving interactive `@eN` refs. */
  budgetTokens?: number;
  signal?: AbortSignal;
}

export interface ExtractFieldSpec {
  selector: string;
  attr?: string;
  all?: boolean;
}

export type ActionEffect = "confirmed" | "partial" | "unverifiable" | "suspected_noop" | "refused";

export type ActionRefusalReason =
  | "stale_snapshot"
  | "ambiguous_ref"
  | "node_detached"
  | "target_not_found"
  | "target_disabled"
  | "target_invisible"
  | "target_unstable"
  | "target_occluded"
  | "human_activity_yield"
  | "idempotency_conflict"
  | "idempotency_ledger_full"
  | "unsupported_op"
  | "expect_unmet"
  | "server_rejected"
  | "hook_denied"
  | "controller_busy"
  | "secret_origin_refused"
  /** An `upload` file is outside every allowed upload root, traverses with `..`, or is not a regular file. */
  | "upload_path_refused";

/** Viewport CSS pixel coordinates of the top-level page; dispatched as-is, with no element resolution. */
export interface ActionPointTarget {
  x: number;
  y: number;
  ref?: never;
}

/**
 * A semantic target resolved against the session's latest snapshot: exactly one interactive node must
 * match (`target_not_found` when none, `ambiguous_ref` when several). `name` matches case-insensitively,
 * as a substring unless `exact` is set.
 */
export interface ActionQueryTarget {
  role?: string;
  name?: string;
  exact?: boolean;
  ref?: never;
}

export type ActionTarget = string | SnapshotNode | ActionPointTarget | ActionQueryTarget;

export interface ActionRequestExpectation {
  method?: string;
  /** Substring of, or pattern tested against, the request path plus query. */
  path?: string | RegExp;
  /** Wire form of a `RegExp` path (remote sessions send this; max 500 chars). */
  pathPattern?: string;
  pathFlags?: string;
  origin?: string;
  /** Status class or exact code. Defaults to any status below 400. */
  status?: "2xx" | "3xx" | "4xx" | "5xx" | number;
}

/** Postcondition that must be observed within `settleMaxMs` before an action counts as confirmed. */
export interface ActionExpectation {
  request?: ActionRequestExpectation;
  urlContains?: string;
  textContains?: string;
}

export interface ObservedActionRequest {
  method: string;
  url: string;
  status: number;
}

export interface ActionEvidence {
  valueReadback?: string;
  checkedFlipped?: boolean;
  urlChanged?: boolean;
  domMutated?: boolean;
  focusChanged?: boolean;
  requestMatched?: ObservedActionRequest;
  serverRejected?: ObservedActionRequest;
  expectMiss?: {
    expected: string;
    closestRequest?: { method: string; url: string; status?: number };
  };
  reason?: string;
}

/**
 * Literal text, or `secret`: the name of a vault secret resolved to plaintext only for the page's
 * current origin at dispatch time. Receipts never carry the plaintext.
 */
export type SecretOrLiteral<K extends "value" | "text"> =
  | ({ [P in K]: string } & { secret?: undefined })
  | ({ [P in K]?: undefined } & { secret: string });

export type ActionStep =
  | { op: "goto"; url: string; waitUntil?: "commit" | "domcontentloaded" | "load"; timeoutMs?: number }
  | {
      op: "click";
      target: ActionTarget;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    }
  | {
      op: "hover";
      target: ActionTarget;
      snapshotId?: number;
      timeoutMs?: number;
    }
  | { op: "back" | "forward"; timeoutMs?: number }
  | {
      op: "upload";
      target: ActionTarget;
      /** Absolute paths inside an allowed upload root; `..` segments are refused. */
      files: string[];
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    }
  | ({
      op: "fill";
      target: ActionTarget;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    } & SecretOrLiteral<"value">)
  | ({
      op: "type";
      target: ActionTarget;
      delayMs?: number;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    } & SecretOrLiteral<"text">)
  | {
      op: "press";
      key: string;
      target?: ActionTarget;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    }
  | {
      op: "select";
      target: ActionTarget;
      value: string;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    }
  | {
      op: "scroll";
      target?: ActionTarget;
      y?: number;
      deltaY?: number;
      snapshotId?: number;
      timeoutMs?: number;
    }
  | {
      op: "waitFor";
      selector?: string;
      text?: string;
      networkIdle?: boolean;
      idleMs?: number;
      timeoutMs?: number;
    }
  | { op: "extract"; selector?: string; schema?: Record<string, ExtractFieldSpec>; all?: boolean }
  | { op: "eval"; fn: string };

export interface StepReceipt {
  index: number;
  op: ActionStep["op"];
  target?: string;
  durationMs: number;
  settledMs?: number;
  ok: boolean;
  outcome?: TerminalOutcome;
  effect?: ActionEffect;
  evidence?: ActionEvidence;
  rerenderSurvived?: boolean;
  value?: unknown;
  error?: string;
}

export type ReturnSnapshotMode = "none" | "diff" | "full";

export interface ScriptOptions {
  /** Execution timeout in milliseconds (default: 15_000, max: 30_000). */
  timeoutMs?: number;
  /** Maximum number of page operations allowed in one script (default: 50, max: 100). */
  maxOps?: number;
  /** Maximum log entries captured (default: 100, max: 100). */
  maxLogs?: number;
  /** Maximum serialized result size in bytes (default: 262_144 = 256 KiB). */
  maxResultBytes?: number;
}

export type ScriptErrorCode =
  | "sandbox_violation"
  | "max_ops_exceeded"
  | "timeout"
  | "result_too_large"
  | "capability_denied"
  | "lease_closed"
  | "runtime_error";

export interface ScriptResult<T = unknown> {
  ok: boolean;
  value?: T;
  error?: string;
  errorCode?: ScriptErrorCode;
  logs: string[];
  opsExecuted: number;
  durationMs: number;
}

export interface ActOptions {
  snapshotId?: number;
  settle?: boolean;
  settleQuietMs?: number;
  settleMaxMs?: number;
  checkHandoff?: boolean;
  expectedHumanInteractionSeq?: number;
  idempotencyKey?: string;
  throwOnRefusal?: boolean;
  /** Postcondition for mutating ops; a step-level `expect` takes precedence. */
  expect?: ActionExpectation;
  /**
   * Speculatively push a post-settle snapshot (`"diff"` Myers diff or `"full"`) inline
   * inside the action receipt, eliminating a separate `snapshot()` round trip.
   */
  returnSnapshot?: ReturnSnapshotMode;
  returnSnapshotOptions?: Omit<SnapshotOptions, "diff">;
  signal?: AbortSignal;
}

export interface ActReceipt {
  actionId: string;
  leaseId: string;
  generation: number;
  op: ActionStep["op"];
  target?: string;
  snapshotId?: number;
  durationMs: number;
  settledMs?: number;
  ok: boolean;
  outcome: TerminalOutcome;
  effect: ActionEffect;
  evidence: ActionEvidence;
  rerenderSurvived?: boolean;
  idempotencyKey?: string;
  idempotentReplay?: boolean;
  url: string;
  title: string;
  value?: unknown;
  error?: string;
  handoff?: HandoffDetection;
  snapshot?: PageSnapshot;
  /** Session hook decisions that shaped this action (`session.use()`). */
  hooks?: HookAuditEntry[];
}

export interface BatchRunOptions {
  snapshotId?: number;
  settle?: boolean;
  settleQuietMs?: number;
  settleMaxMs?: number;
  stopOnError?: boolean;
  checkHandoff?: boolean;
  expectedHumanInteractionSeq?: number;
  idempotencyKey?: string;
  throwOnRefusal?: boolean;
  /**
   * Speculatively push a post-settle snapshot (`"diff"` Myers diff or `"full"`) inline
   * inside the batch receipt, eliminating a separate `snapshot()` round trip.
   */
  returnSnapshot?: ReturnSnapshotMode;
  returnSnapshotOptions?: Omit<SnapshotOptions, "diff">;
  signal?: AbortSignal;
}

export interface BatchActionReceipt extends ActionReceipt {
  verb: "batch";
  ok: boolean;
  url: string;
  totalMs: number;
  title: string;
  effect?: ActionEffect;
  evidence?: ActionEvidence;
  idempotencyKey?: string;
  idempotentReplay?: boolean;
  steps: StepReceipt[];
  networkReceipts: NetworkReceipt[];
  apiExchanges: CapturedApiExchange[];
  extracted?: Record<string, unknown>;
  handoff?: HandoffDetection;
  snapshot?: PageSnapshot;
  hooks?: HookAuditEntry[];
}

export interface CapturedApiExchange {
  requestId: string;
  method: string;
  url: string;
  origin: string;
  pathname: string;
  queryParams: Record<string, string>;
  status: number;
  contentType: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestBody?: unknown;
  responseBody?: unknown;
  responseBytes: number;
  durationMs: number;
  authRequired: boolean;
  capturedAtMs: number;
}

export interface JsonSchemaSummary {
  type: "object" | "array" | "string" | "number" | "boolean" | "null" | "mixed";
  properties?: Record<string, JsonSchemaSummary>;
  required?: string[];
  items?: JsonSchemaSummary;
  nullable?: boolean;
}

export interface ExportedApiEndpoint {
  id: string;
  method: string;
  urlTemplate: string;
  origin: string;
  sampleUrl: string;
  pathParams: string[];
  queryParams: Record<string, string>;
  bodySchema?: JsonSchemaSummary;
  responseSchema: JsonSchemaSummary;
  contentType: string;
  authRequired: boolean;
  statusCodes: number[];
  sampleCount: number;
  replayHeaders: Record<string, string>;
}

export interface ExportedApiSpec {
  version: "1.0";
  generatedAt: string;
  sourceUrl: string;
  endpoints: ExportedApiEndpoint[];
  redactedFields: string[];
  toWebMcpTools?: () => WebMcpToolDescriptor[];
}

export type HandoffReason = "interactive_challenge" | "auth_required" | "security_block" | "manual";

export type HandoffKind =
  | "cloudflare_challenge"
  | "datadome_challenge"
  | "challenge"
  | "hcaptcha"
  | "recaptcha"
  | "challenge_interstitial"
  | "http_security_block"
  | "rate_limited"
  | "auth_required";

export type HandoffState = "active" | "paused_for_human" | "resumed";

export interface HandoffDetection {
  needed: boolean;
  kind?: HandoffKind;
  reason?: HandoffReason;
  outcome?: Extract<TerminalOutcome, "interactive_challenge" | "source_blocked">;
  signal?: string;
  url: string;
}

export interface SessionCookieState {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface PortableSessionState {
  origin: string;
  url: string;
  exportedAtMs: number;
  cookies: SessionCookieState[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

export interface HandoffEvent {
  state: HandoffState;
  reason?: HandoffReason;
  atMs: number;
  url: string;
  cookieCount: number;
  localStorageKeys: number;
  sessionStorageKeys: number;
}

export type HandoffEndpointStatus = "paused" | "resumed" | "cancelled" | "expired";

export type HandoffInputEvent =
  | {
      type: "click";
      x: number;
      y: number;
      button?: "left" | "right" | "middle";
      clickCount?: number;
    }
  | {
      type: "move";
      x: number;
      y: number;
    }
  | {
      type: "scroll";
      x?: number;
      y?: number;
      deltaX?: number;
      deltaY: number;
    }
  | {
      type: "type";
      text: string;
    }
  | {
      type: "key";
      key: string;
    };

export interface HandoffStatusSnapshot {
  handoffId: string;
  leaseId: string;
  status: HandoffEndpointStatus;
  reason: HandoffReason;
  redactedUrl: string;
  expiresAtMs: number;
  humanInteractionSeq: number;
  viewport: { width: number; height: number };
  profileSaveAvailable: boolean;
}

export interface HandoffResolution {
  handoffId: string;
  leaseId: string;
  status: Exclude<HandoffEndpointStatus, "paused">;
  reason: HandoffReason;
  redactedUrl: string;
  resolvedAtMs: number;
  profileSaved: boolean;
  profileMetadata?: EncryptedProfileMetadata;
}

export interface DownloadReceipt {
  guid: string;
  url: string;
  suggestedFilename: string;
  filePath: string;
  totalBytes: number;
  receivedBytes: number;
  sha256: string;
  state: "completed" | "canceled";
  durationMs: number;
}

export interface ScreencastRecordingOptions {
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
  maxFrames?: number;
  maxBytes?: number;
}

export interface ScreencastFrameMetadata {
  index: number;
  capturedAtMs: number;
  offsetMs: number;
  byteLength: number;
  sha256: string;
  deviceWidth: number;
  deviceHeight: number;
  filePath: string;
}

export interface RecordingManifest {
  recordingId: string;
  leaseId: string;
  generation: number;
  format: "jpeg";
  headless: true;
  startedAtMs: number;
  stoppedAtMs?: number;
  frameCount: number;
  totalBytes: number;
  maxFrames: number;
  maxBytes: number;
  cappedBy?: "max_frames" | "max_bytes";
  tempDir: string;
  exportedDir?: string;
  manifestSha256: string;
  frames: ScreencastFrameMetadata[];
}

export interface ReceiptBackingFailure {
  method: string;
  url: string;
  status?: number;
  reason: string;
}

export interface ReceiptNetworkEntry {
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  allowed: boolean;
  blockedReason?: string;
  bytesReceived: number;
}

export interface SignedRecordEntry {
  recordId: string;
  sha256: string;
  data: unknown;
}

export interface EvidenceReceiptPayload {
  schemaVersion: "1.0";
  receiptId: string;
  issuedAt: string;
  leaseId: string;
  generation: number;
  principalId: string;
  engineVersion: string;
  engineDigest: string;
  manifestDigest?: string;
  sourceUrl: string;
  finalOrigin: string;
  documentStatus?: number;
  outcome: TerminalOutcome;
  certifiedClean: boolean;
  backingFailures: ReceiptBackingFailure[];
  redactionVersion: "1.0";
  redactedFields: string[];
  networkReceipts: ReceiptNetworkEntry[];
  records: SignedRecordEntry[];
  recordsManifestSha256: string;
  recording?: {
    recordingId: string;
    frameCount: number;
    totalBytes: number;
    manifestSha256: string;
  };
}

export interface SignedEvidenceReceipt {
  payload: EvidenceReceiptPayload;
  payloadSha256: string;
  keyId: string;
  algorithm: "Ed25519";
  signature: string;
}

export interface ReceiptVerificationResult {
  valid: boolean;
  errors: string[];
}

export interface ProfileOriginStorage {
  origin: string;
  localStorage: Record<string, string>;
  sessionStorage?: Record<string, string>;
}

export interface ProfileBundleData {
  cookies: SessionCookieState[];
  origins: ProfileOriginStorage[];
  savedAtMs: number;
}

export interface EncryptedProfileMetadata {
  readonly principalId: string;
  readonly profileId: string;
  readonly version: number;
  readonly keyId: string;
  readonly algorithm: "aes-256-gcm";
  readonly allowedOrigins: readonly string[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly expiresAtMs?: number;
  readonly revokedAtMs?: number;
}

export interface EncryptedProfileRecord extends EncryptedProfileMetadata {
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
}

export interface ScopedLiveViewToken {
  readonly tokenId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly scope: "live_view_read_only";
  readonly token: string;
  readonly tokenHash: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

function matchesSnapshotNode(node: SnapshotNode, query: SnapshotNodeQuery): boolean {
  if (query.role !== undefined && node.role.toLowerCase() !== query.role.toLowerCase()) {
    return false;
  }
  if (query.tag !== undefined && node.tag.toLowerCase() !== query.tag.toLowerCase()) {
    return false;
  }
  if (query.name !== undefined) {
    const label = node.name ?? "";
    if (query.name instanceof RegExp) {
      if (!query.name.test(label)) return false;
    } else if (!label.toLowerCase().includes(query.name.toLowerCase())) {
      return false;
    }
  }
  return true;
}

export function attachSnapshotHelpers<T extends Omit<PageSnapshot, "find" | "findAll">>(
  base: T,
): T & Pick<PageSnapshot, "find" | "findAll"> {
  const findAll = (query: SnapshotNodeQuery): SnapshotNode[] => {
    const out: SnapshotNode[] = [];
    for (const node of Object.values(base.nodes)) {
      if (matchesSnapshotNode(node, query)) {
        out.push(node);
      }
    }
    return out;
  };
  const find = (query: SnapshotNodeQuery): SnapshotNode | undefined => {
    const matches = findAll(query);
    if (matches.length <= 1 || typeof query.name !== "string") {
      return matches[0];
    }
    const targetName = query.name.trim().toLowerCase();
    const exact = matches.find((n) => (n.name ?? "").trim().toLowerCase() === targetName);
    return exact ?? matches[0];
  };
  Object.defineProperties(base, {
    find: { value: find, enumerable: false, configurable: true, writable: false },
    findAll: { value: findAll, enumerable: false, configurable: true, writable: false },
  });
  return base as T & Pick<PageSnapshot, "find" | "findAll">;
}

/** Fork backend: `memory` clones a whole microVM; `state` replays cookies, storage, and tabs into fresh sessions. */
export type ForkMode = "memory" | "state";

export interface ForkSessionOptions {
  /** Must be no wider than the parent's policy; defaults to the parent's policy. */
  egressPolicy?: EgressPolicy;
  ttlMs?: number;
  count?: number;
}

export interface ForkSessionMetadata {
  forkMode: ForkMode;
  parentLeaseId: string;
  forkedAtMs: number;
}

export const HIBERNATION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const HIBERNATION_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface HibernateSessionOptions {
  /** Handle lifetime; defaults to 24 hours, at most 7 days. */
  ttlMs?: number;
  /** 32-byte sealing key; defaults to the browser's `hibernationKey`. */
  secretKey?: Uint8Array;
}

/**
 * Hibernated session, sealed into the AES-256-GCM `token`; every other field is bound to it as
 * authenticated data.
 *
 * - `kind: "state"`: cookies, storage, tab URLs, and egress policy live only inside the token. Any
 *   process holding the same `hibernationKey` can resume it, and it can be resumed repeatedly until it
 *   expires (each resume is a new copy of the session).
 * - `kind: "memory"`: the token references a Firecracker VM snapshot (full guest memory, unencrypted
 *   `mem.bin`) kept on the originating host by the provider that created it. Only that provider, in
 *   that process, can resume it, once; elsewhere resume fails with `snapshot_not_found`.
 */
export interface HibernatedSessionHandle {
  readonly version: 1;
  readonly kind: "state" | "memory";
  readonly principalId: string;
  /** Origin and path of the active page (query and fragment stay encrypted). */
  readonly url: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly token: string;
}

export interface ResumeSessionOptions {
  /** When set, must equal the handle's principal. */
  principalId?: string;
  /** Must be no wider than the hibernated session's policy. */
  egressPolicy?: EgressPolicy;
  ttlMs?: number;
  secretKey?: Uint8Array;
}

/** Optional lease-provider extension for microVM memory snapshots (e.g. Firecracker). */
export interface MemoryForkProvider {
  /** Clones a live lease into `count` new ready leases owned by `spec.principalId`. */
  forkMemoryLease(lease: ReadyLease, count: number, spec: SessionSpec): Promise<ReadyResult[]>;
  /** Snapshots a live lease and returns an opaque snapshot reference; the caller also closes its session handle. */
  hibernateMemoryLease?(lease: ReadyLease, ttlMs: number): Promise<string>;
  /** Restores a snapshot from `hibernateMemoryLease` as a new ready lease. */
  resumeMemoryLease?(snapshotRef: string, spec: SessionSpec, requestId: string): Promise<ReadyResult>;
}
