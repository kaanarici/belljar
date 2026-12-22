import type { StickyProfileFingerprint } from "./sticky-fingerprint.ts";
import type { TerminalOutcome } from "./types.ts";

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
  /** Headers to replay with: standard ones, plus short constant ones the page's own code sent. */
  replayHeaders: Record<string, string>;
  /**
   * Names of headers the page sent that are left out because the value was a credential, looked like one,
   * or changed between calls. A replay that is refused probably needs one of these. Absent when none.
   */
  omittedHeaders?: string[];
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

/** Who may write to a lease: SDK automation, a raw CDP driver, or a person in an interactive live view. */
export type WriterKind = "automation" | "driver" | "human";

/** How a driver's or person's control interval ended when the session took control back. */
export interface IntervalSummary {
  writer: WriterKind;
  writes: number;
  /** `none`: nothing sent. `returned`: its owner closed it. `held`: writes with no explanation, reviewed on return. */
  outcome: "none" | "returned" | "held";
}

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

export interface PortableIndexedDbEntry {
  key?: unknown;
  value: unknown;
}

export interface PortableIndexedDbIndex {
  name: string;
  keyPath: string | string[];
  unique?: boolean;
  multiEntry?: boolean;
}

export interface PortableIndexedDbStore {
  name: string;
  keyPath?: string | string[] | null;
  autoIncrement?: boolean;
  indexes?: PortableIndexedDbIndex[];
  entries: PortableIndexedDbEntry[];
}

export interface PortableIndexedDbDatabase {
  name: string;
  version: number;
  stores: PortableIndexedDbStore[];
}

export interface PortableSessionState {
  origin: string;
  url: string;
  exportedAtMs: number;
  cookies: SessionCookieState[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
  indexedDb?: PortableIndexedDbDatabase[];
}

export interface HandoffEvent {
  state: HandoffState;
  reason?: HandoffReason;
  atMs: number;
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
    }
  | {
      type: "navigate";
      action: "back" | "forward" | "reload";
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
  /** Tab (CDP targetId) whose compositor produced this frame. */
  tabId?: string;
}

/** One tab's span in a recording; video for the tab holds its last frame until `endOffsetMs`. */
export interface RecordingTabTimeline {
  tabId: string;
  frameCount: number;
  firstOffsetMs: number;
  /** Tab close, else recording stop (absent while recording). */
  endOffsetMs?: number;
  closed?: boolean;
}

export interface RecordingVideoOptions {
  /** One tab's video; omit for the whole session across tabs. */
  tabId?: string;
}

/** An on-demand H.264 MP4 cut from recorded frames; offsets are from the recording's `startedAtMs`. */
export interface RecordingVideoExport {
  recordingId: string;
  tabId?: string;
  path: string;
  bytes: number;
  codec: "h264";
  startOffsetMs: number;
  endOffsetMs: number;
  durationMs: number;
  frameCount: number;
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
  tabs?: RecordingTabTimeline[];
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
  indexedDb?: PortableIndexedDbDatabase[];
}

export interface ProfileBundleData {
  cookies: SessionCookieState[];
  origins: ProfileOriginStorage[];
  /** Coherent persona & hardware/render fingerprint encrypted inside the profile bundle. */
  fingerprint?: StickyProfileFingerprint;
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
