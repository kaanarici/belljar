// SPDX-License-Identifier: Apache-2.0

import { createHmac, timingSafeEqual } from "node:crypto";
import { BelljarError } from "./errors.ts";
import type {
  ActionRequestExpectation,
  ActionStep,
  ActOptions,
  ActReceipt,
  BatchActionReceipt,
  BatchRunOptions,
  EvidenceReceiptPayload,
  ExportedApiSpec,
  HandoffDetection,
  HandoffEvent,
  HandoffInputEvent,
  HandoffReason,
  HandoffState,
  PageSnapshot,
  PortableSessionState,
  ReturnSnapshotMode,
  SnapshotOptions,
} from "./runtime.ts";
import {
  type ControlCapability,
  type EgressPolicy,
  type FlightTrace,
  type HumanizeOptions,
  type IsolationClass,
  type LeaseProvider,
  type LeaseState,
  type NavigateOptions,
  type NavigateResult,
  type NetworkReceipt,
  PERSONA_PRESET_NAMES,
  type PendingLease,
  type PersonaOptions,
  type PersonaPlatformId,
  type PersonaPlatformSpec,
  type PersonaPresetName,
  type ReadinessReceipt,
  type ReadyLease,
  type RenderMode,
  type RenderProfile,
  type ResolvedPersona,
  type ResourceType,
  type RetirementReason,
  type RetirementReceipt,
  type ScreenSpec,
  type SessionStealthOptions,
  type StealthOptions,
  type StrippableResourceType,
  type ViewportSpec,
  type WindowPositionSpec,
} from "./types.ts";

export const WIRE_LIMITS = {
  MAX_JSON_INPUT_BYTES: 1024 * 1024,
  MAX_JSON_OUTPUT_BYTES: 8 * 1024 * 1024,
  MAX_CDP_FRAME_BYTES: 8 * 1024 * 1024,
  MAX_CDP_IN_FLIGHT: 64,
  MAX_CDP_BUFFERED_BYTES: 8 * 1024 * 1024,
  MAX_BATCH_STEPS: 64,
  MAX_QUEUED_OPS_PER_LEASE: 8,
  DEFAULT_CREATE_WAIT_MS: 250,
  MAX_CREATE_WAIT_MS: 1_000,
  MAX_GET_WAIT_MS: 2_000,
  MIN_TTL_MS: 1_000,
  MAX_TTL_MS: 30 * 60_000,
  DEFAULT_DEDUP_HORIZON_MS: 24 * 60 * 60_000,
  SCRIPT_MAX_CODE_BYTES: 256 * 1024,
  SCRIPT_DEFAULT_TIMEOUT_MS: 15_000,
  SCRIPT_MAX_TIMEOUT_MS: 30_000,
  SCRIPT_DEFAULT_MAX_OPS: 50,
  SCRIPT_MAX_OPS: 100,
  SCRIPT_MAX_LOGS: 100,
  SCRIPT_MAX_RESULT_BYTES: 256 * 1024,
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
  health: "/v1/health",
  capacity: "/v1/capacity",
  leases: "/v1/leases",
  lease: (id: string) => `/v1/leases/${encodeURIComponent(id)}`,
  leaseControl: (id: string) => `/v1/leases/${encodeURIComponent(id)}/control`,
  leaseOps: (id: string) => `/v1/leases/${encodeURIComponent(id)}/ops`,
  leaseCdpBase: (id: string) => `/v1/leases/${encodeURIComponent(id)}/cdp`,
  leaseCdpVersion: (id: string) => `/v1/leases/${encodeURIComponent(id)}/cdp/json/version`,
  leaseCdpList: (id: string) => `/v1/leases/${encodeURIComponent(id)}/cdp/json/list`,
  leaseCdpWs: (id: string) => `/v1/leases/${encodeURIComponent(id)}/cdp/ws`,
  leaseLive: (id: string) => `/v1/leases/${encodeURIComponent(id)}/live`,
  leaseLiveStream: (id: string) => `/v1/leases/${encodeURIComponent(id)}/live/stream`,
  leaseLiveFrame: (id: string) => `/v1/leases/${encodeURIComponent(id)}/live/frame`,
  leaseLiveInput: (id: string) => `/v1/leases/${encodeURIComponent(id)}/live/input`,
} as const;

export type WireErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "bad_request"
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
    retryAfterMs?: number;
    requestId: string;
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

export interface CreateLease extends SessionStealthOptions {
  ttlMs: number;
  engineDigest?: string;
  renderProfile?: RenderProfile;
  egress?: CreateLeaseEgress;
}

export type ReadyWire = Omit<ReadyLease, "controlTokenHash">;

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
  capability: ControlCapability;
  expiresAtMs: number;
}

export interface LeaseStatus {
  leaseId: string;
  generation: number;
  state: LeaseState;
  deadlineMs: number;
  ready?: {
    lease: ReadyWire;
    receipt: ReadinessReceipt;
    persona?: ResolvedPersona;
    humanize?: boolean | HumanizeOptions;
  };
  owner?: GrantWire;
  retirement?: RetirementReceipt;
  failureCode?: string;
}

export interface CreateReply {
  handle: string;
  /** Boot epoch of the daemon serving this lease (lets routers sign handles without stale poll cache). */
  bootId?: string;
  acquired: PendingLease;
  status: LeaseStatus;
}

export type CdpCompatibilityMode = "quiet" | "playwright";

export type ControlRequest =
  | { op: "attach"; capability: ControlCapability }
  | {
      op: "issue";
      scope: "cdp_owner";
      ttlMs?: number;
      compatibility?: CdpCompatibilityMode;
    }
  | { op: "issue"; scope: "cdp_observer"; ttlMs?: number }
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
}

export interface ControlIssueReply {
  grant: GrantWire;
  endpoint: ControlEndpoint;
}

export interface SessionMetaDelta {
  seq: number;
  latestSnapshotId: number;
  humanInteractionSeq: number;
  handoffState: HandoffState;
  networkEnabled: boolean;
  recentHandoffEvents?: readonly HandoffEvent[];
}

export interface ReceiptPrepareOptions {
  includeRecording?: boolean;
  settleTimeoutMs?: number;
}

export type PreparedReceiptEvidence = Omit<
  EvidenceReceiptPayload,
  "receiptId" | "issuedAt" | "manifestDigest" | "records" | "recordsManifestSha256"
>;

export interface HandoffPauseResult {
  state: HandoffState;
}

export type SnapshotWire = Omit<PageSnapshot, "find" | "findAll">;

export interface ControlStateView {
  networkReceipts: NetworkReceipt[];
  bytesByResourceType: Record<ResourceType, number>;
  lastMainDocumentStatus?: number;
  flightTrace: FlightTrace;
}

export type Rpc<Args, Result> = { args: Args; result: Result };

export interface OpMap {
  goto: Rpc<{ url: string; options?: NavigateOptions }, NavigateResult>;
  snapshot: Rpc<SnapshotOptions, SnapshotWire>;
  act: Rpc<{ step: ActionStep; options?: ActOptions }, ActReceipt>;
  run: Rpc<{ steps: readonly ActionStep[]; options?: BatchRunOptions }, BatchActionReceipt>;
  exportApiSpec: Rpc<Record<string, never>, ExportedApiSpec>;
  prepareReceipt: Rpc<ReceiptPrepareOptions, PreparedReceiptEvidence>;
  handoffDetect: Rpc<Record<string, never>, HandoffDetection>;
  handoffPause: Rpc<{ reason?: HandoffReason }, HandoffPauseResult>;
  handoffResume: Rpc<{ updatedState?: PortableSessionState }, { state: HandoffState }>;
  handoffExport: Rpc<Record<string, never>, PortableSessionState>;
  handoffImport: Rpc<{ state: PortableSessionState }, null>;
  controlEvaluateIsolated: Rpc<{ expression: string }, unknown>;
  controlWaitForSelector: Rpc<{ selector: string; timeoutMs?: number }, boolean>;
  controlQueryText: Rpc<{ selector: string }, string | null>;
  controlScreenshot: Rpc<Record<string, never>, { base64: string }>;
  controlTrace: Rpc<Record<string, never>, ControlStateView>;
  tabList: Rpc<Record<string, never>, TabInfo[]>;
  tabOpen: Rpc<{ url?: string }, TabInfo>;
  tabSwitch: Rpc<{ targetId: string }, TabInfo>;
  tabClose: Rpc<{ targetId: string }, null>;
}

export type OpName = keyof OpMap;

export type OpRequest<K extends OpName = OpName> = {
  [P in K]: { op: P; args: OpMap[P]["args"] };
}[K];

export interface OpReply<K extends OpName = OpName> {
  value: OpMap[K]["result"];
  meta: SessionMetaDelta;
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
  isolation: IsolationClass;
  renderModes: readonly RenderMode[];
  warmSlots: number;
  activeSlots: number;
  reapingSlots?: number;
  maxActiveSlots: number;
  freeMemoryMiB: number;
  freeCores: number;
  coldCost: { memoryMiB: number; cores: number };
  warmPromotionCost: { memoryMiB: number; cores: number };
}

export interface HostBackend {
  provider: LeaseProvider;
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

export type DecodeResult<T> = { ok: true; value: T } | { ok: false; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return `unknown_field:${key}`;
    }
  }
  return null;
}

const VALID_RENDER_MODES = new Set<string>(["headless-new", "headed", "xvfb"]);
const VALID_STRIP_TYPES = new Set<string>(["image", "media", "font"]);
const VALID_CAPABILITIES = new Set<string>(["read", "interact", "full"]);
const VALID_HANDOFF_REASONS = new Set<string>([
  "interactive_challenge",
  "auth_required",
  "security_block",
  "manual",
]);
const VALID_RETIREMENT_REASONS = new Set<string>([
  "completed",
  "client_ended",
  "engine_crash",
  "pool_shutdown",
]);
const VALID_OP_NAMES = new Set<string>([
  "goto",
  "snapshot",
  "act",
  "run",
  "exportApiSpec",
  "prepareReceipt",
  "handoffDetect",
  "handoffPause",
  "handoffResume",
  "handoffExport",
  "handoffImport",
  "controlEvaluateIsolated",
  "controlWaitForSelector",
  "controlQueryText",
  "controlScreenshot",
  "controlTrace",
  "tabList",
  "tabOpen",
  "tabSwitch",
  "tabClose",
]);

const CREATE_LEASE_KEYS = new Set([
  "ttlMs",
  "engineDigest",
  "renderProfile",
  "egress",
  "persona",
  "stealth",
  "humanize",
]);
const RENDER_PROFILE_KEYS = new Set([
  "mode",
  "viewport",
  "screen",
  "windowPosition",
  "locale",
  "acceptLanguage",
  "timeZone",
  "hardwareConcurrency",
  "mobile",
  "maxTouchPoints",
  "platform",
  "colorScheme",
]);
const VIEWPORT_KEYS = new Set(["width", "height", "deviceScaleFactor"]);
const SCREEN_KEYS = new Set([
  "width",
  "height",
  "workAreaLeft",
  "workAreaTop",
  "workAreaRight",
  "workAreaBottom",
  "colorDepth",
]);
const WINDOW_POSITION_KEYS = new Set(["x", "y"]);
const PERSONA_PLATFORM_KEYS = new Set([
  "os",
  "navigatorPlatform",
  "uaPlatform",
  "platformVersion",
  "architecture",
  "bitness",
  "model",
  "mobile",
  "userAgentTemplate",
]);
const PERSONA_OPTIONS_KEYS = new Set([
  "preset",
  "geo",
  "seed",
  "viewport",
  "screen",
  "windowPosition",
  "locale",
  "acceptLanguage",
  "timeZone",
  "hardwareConcurrency",
  "colorScheme",
]);
const STEALTH_OPTIONS_KEYS = new Set(["persona", "humanize"]);
const VALID_PERSONA_PRESETS = new Set<string>(PERSONA_PRESET_NAMES);
const VALID_PERSONA_OS = new Set<string>(["macos", "windows", "linux", "android"]);
const VALID_COLOR_SCHEMES = new Set<string>(["light", "dark"]);
const HUMANIZE_KEYS = new Set(["speed", "seed", "pointer", "keyboard", "scroll"]);
const EGRESS_KEYS = new Set([
  "allowedOrigins",
  "allowPublicInternet",
  "allowLoopbackOrigins",
  "followOffsiteRedirects",
  "stripResourceTypes",
  "maxBytes",
  "readOnly",
]);

function isStringArray(v: unknown, maxLen = 256): v is string[] {
  return (
    Array.isArray(v) &&
    v.length <= maxLen &&
    v.every((item) => typeof item === "string" && item.length > 0 && item.length <= 2048)
  );
}

function decodeViewport(raw: unknown): DecodeResult<ViewportSpec> {
  if (!isPlainObject(raw)) return { ok: false, reason: "invalid_viewport" };
  const vpUnknown = checkAllowedKeys(raw, VIEWPORT_KEYS);
  if (vpUnknown) return { ok: false, reason: `viewport.${vpUnknown}` };
  const { width, height, deviceScaleFactor } = raw;
  if (
    typeof width !== "number" ||
    !Number.isInteger(width) ||
    width < 100 ||
    width > 7680 ||
    typeof height !== "number" ||
    !Number.isInteger(height) ||
    height < 100 ||
    height > 4320
  ) {
    return { ok: false, reason: "invalid_viewport_dimensions" };
  }
  if (
    deviceScaleFactor !== undefined &&
    (typeof deviceScaleFactor !== "number" ||
      !Number.isFinite(deviceScaleFactor) ||
      deviceScaleFactor <= 0 ||
      deviceScaleFactor > 4)
  ) {
    return { ok: false, reason: "invalid_deviceScaleFactor" };
  }
  return {
    ok: true,
    value: {
      width,
      height,
      ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
    },
  };
}

function decodeScreen(raw: unknown): DecodeResult<ScreenSpec> {
  if (!isPlainObject(raw)) return { ok: false, reason: "invalid_screen" };
  const scrUnknown = checkAllowedKeys(raw, SCREEN_KEYS);
  if (scrUnknown) return { ok: false, reason: `screen.${scrUnknown}` };
  const { width, height, workAreaLeft, workAreaTop, workAreaRight, workAreaBottom, colorDepth } = raw;
  if (
    typeof width !== "number" ||
    !Number.isInteger(width) ||
    width < 100 ||
    width > 7680 ||
    typeof height !== "number" ||
    !Number.isInteger(height) ||
    height < 100 ||
    height > 4320
  ) {
    return { ok: false, reason: "invalid_screen_dimensions" };
  }
  const screenSpec: ScreenSpec = { width, height };
  for (const [key, inset] of [
    ["workAreaLeft", workAreaLeft],
    ["workAreaTop", workAreaTop],
    ["workAreaRight", workAreaRight],
    ["workAreaBottom", workAreaBottom],
  ] as const) {
    if (inset !== undefined) {
      if (typeof inset !== "number" || !Number.isInteger(inset) || inset < 0 || inset > 1000) {
        return { ok: false, reason: `invalid_${key}` };
      }
      screenSpec[key] = inset;
    }
  }
  if (colorDepth !== undefined) {
    if (
      typeof colorDepth !== "number" ||
      !Number.isInteger(colorDepth) ||
      colorDepth < 8 ||
      colorDepth > 48
    ) {
      return { ok: false, reason: "invalid_colorDepth" };
    }
    screenSpec.colorDepth = colorDepth;
  }
  return { ok: true, value: screenSpec };
}

function decodeWindowPosition(raw: unknown): DecodeResult<WindowPositionSpec> {
  if (!isPlainObject(raw)) return { ok: false, reason: "invalid_windowPosition" };
  const wpUnknown = checkAllowedKeys(raw, WINDOW_POSITION_KEYS);
  if (wpUnknown) return { ok: false, reason: `windowPosition.${wpUnknown}` };
  const { x, y } = raw;
  if (
    typeof x !== "number" ||
    !Number.isInteger(x) ||
    x < 0 ||
    x > 7680 ||
    typeof y !== "number" ||
    !Number.isInteger(y) ||
    y < 0 ||
    y > 4320
  ) {
    return { ok: false, reason: "invalid_windowPosition" };
  }
  return { ok: true, value: { x, y } };
}

export function decodeHumanizeInput(raw: unknown): DecodeResult<boolean | HumanizeOptions> {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (!isPlainObject(raw)) return { ok: false, reason: "invalid_humanize" };
  const unknown = checkAllowedKeys(raw, HUMANIZE_KEYS);
  if (unknown) return { ok: false, reason: `humanize.${unknown}` };
  const out: HumanizeOptions = {};
  if (raw.speed !== undefined) {
    if (typeof raw.speed !== "number" || !Number.isFinite(raw.speed) || raw.speed < 0.25 || raw.speed > 4) {
      return { ok: false, reason: "invalid_humanize_speed" };
    }
    out.speed = raw.speed;
  }
  if (raw.seed !== undefined) {
    if (typeof raw.seed !== "number" || !Number.isFinite(raw.seed)) {
      return { ok: false, reason: "invalid_humanize_seed" };
    }
    out.seed = raw.seed;
  }
  for (const flag of ["pointer", "keyboard", "scroll"] as const) {
    if (raw[flag] !== undefined) {
      if (typeof raw[flag] !== "boolean") return { ok: false, reason: `invalid_humanize_${flag}` };
      out[flag] = raw[flag];
    }
  }
  return { ok: true, value: out };
}

export function decodePersonaInput(raw: unknown): DecodeResult<PersonaPresetName | PersonaOptions> {
  if (typeof raw === "string") {
    if (!VALID_PERSONA_PRESETS.has(raw)) return { ok: false, reason: "invalid_persona_preset" };
    return { ok: true, value: raw as PersonaPresetName };
  }
  if (!isPlainObject(raw)) return { ok: false, reason: "invalid_persona" };
  const unknown = checkAllowedKeys(raw, PERSONA_OPTIONS_KEYS);
  if (unknown) return { ok: false, reason: `persona.${unknown}` };
  const out: PersonaOptions = {};
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !VALID_PERSONA_PRESETS.has(raw.preset)) {
      return { ok: false, reason: "invalid_persona_preset" };
    }
    out.preset = raw.preset as PersonaPresetName;
  }
  if (raw.geo !== undefined) {
    if (typeof raw.geo !== "string" || raw.geo.trim().length === 0 || raw.geo.length > 32) {
      return { ok: false, reason: "invalid_persona_geo" };
    }
    out.geo = raw.geo.trim();
  }
  if (raw.seed !== undefined) {
    if (
      (typeof raw.seed !== "string" || raw.seed.length === 0 || raw.seed.length > 128) &&
      (typeof raw.seed !== "number" || !Number.isFinite(raw.seed))
    ) {
      return { ok: false, reason: "invalid_persona_seed" };
    }
    out.seed = raw.seed;
  }
  if (raw.viewport !== undefined) {
    const vp = decodeViewport(raw.viewport);
    if (!vp.ok) return vp;
    out.viewport = vp.value;
  }
  if (raw.screen !== undefined) {
    const scr = decodeScreen(raw.screen);
    if (!scr.ok) return scr;
    out.screen = scr.value;
  }
  if (raw.windowPosition !== undefined) {
    const wp = decodeWindowPosition(raw.windowPosition);
    if (!wp.ok) return wp;
    out.windowPosition = wp.value;
  }
  for (const field of ["locale", "acceptLanguage", "timeZone"] as const) {
    const val = raw[field];
    if (val !== undefined) {
      if (typeof val !== "string" || val.length === 0 || val.length > 128) {
        return { ok: false, reason: `invalid_${field}` };
      }
      out[field] = val;
    }
  }
  if (raw.hardwareConcurrency !== undefined) {
    const hc = raw.hardwareConcurrency;
    if (typeof hc !== "number" || !Number.isInteger(hc) || hc < 1 || hc > 128) {
      return { ok: false, reason: "invalid_hardwareConcurrency" };
    }
    out.hardwareConcurrency = hc;
  }
  if (raw.colorScheme !== undefined) {
    if (typeof raw.colorScheme !== "string" || !VALID_COLOR_SCHEMES.has(raw.colorScheme)) {
      return { ok: false, reason: "invalid_colorScheme" };
    }
    out.colorScheme = raw.colorScheme as "light" | "dark";
  }
  return { ok: true, value: out };
}

export function decodeStealthInput(raw: unknown): DecodeResult<boolean | StealthOptions> {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (!isPlainObject(raw)) return { ok: false, reason: "invalid_stealth" };
  const unknown = checkAllowedKeys(raw, STEALTH_OPTIONS_KEYS);
  if (unknown) return { ok: false, reason: `stealth.${unknown}` };
  const out: StealthOptions = {};
  if (raw.persona !== undefined) {
    const p = decodePersonaInput(raw.persona);
    if (!p.ok) return p;
    out.persona = p.value;
  }
  if (raw.humanize !== undefined) {
    const h = decodeHumanizeInput(raw.humanize);
    if (!h.ok) return h;
    out.humanize = h.value;
  }
  return { ok: true, value: out };
}

export function decodeCreateLease(raw: unknown): DecodeResult<CreateLease> {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "body_must_be_object" };
  }
  const unknownKey = checkAllowedKeys(raw, CREATE_LEASE_KEYS);
  if (unknownKey) return { ok: false, reason: unknownKey };

  if (
    typeof raw.ttlMs !== "number" ||
    !Number.isFinite(raw.ttlMs) ||
    raw.ttlMs < WIRE_LIMITS.MIN_TTL_MS ||
    raw.ttlMs > WIRE_LIMITS.MAX_TTL_MS
  ) {
    return { ok: false, reason: "invalid_ttlMs" };
  }

  const out: CreateLease = { ttlMs: Math.floor(raw.ttlMs) };

  if (raw.engineDigest !== undefined) {
    if (
      typeof raw.engineDigest !== "string" ||
      raw.engineDigest.length === 0 ||
      raw.engineDigest.length > 256
    ) {
      return { ok: false, reason: "invalid_engineDigest" };
    }
    out.engineDigest = raw.engineDigest;
  }

  if (raw.renderProfile !== undefined) {
    if (!isPlainObject(raw.renderProfile)) {
      return { ok: false, reason: "invalid_renderProfile" };
    }
    const rpUnknown = checkAllowedKeys(raw.renderProfile, RENDER_PROFILE_KEYS);
    if (rpUnknown) return { ok: false, reason: `renderProfile.${rpUnknown}` };
    if (typeof raw.renderProfile.mode !== "string" || !VALID_RENDER_MODES.has(raw.renderProfile.mode)) {
      return { ok: false, reason: "invalid_renderProfile_mode" };
    }
    const rp: RenderProfile = { mode: raw.renderProfile.mode as RenderMode };
    if (raw.renderProfile.viewport !== undefined) {
      const vp = decodeViewport(raw.renderProfile.viewport);
      if (!vp.ok) return vp;
      rp.viewport = vp.value;
    }
    for (const field of ["locale", "acceptLanguage", "timeZone"] as const) {
      const val = raw.renderProfile[field];
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0 || val.length > 128) {
          return { ok: false, reason: `invalid_${field}` };
        }
        rp[field] = val;
      }
    }
    if (raw.renderProfile.screen !== undefined) {
      const scr = decodeScreen(raw.renderProfile.screen);
      if (!scr.ok) return scr;
      rp.screen = scr.value;
    }
    if (raw.renderProfile.windowPosition !== undefined) {
      const wp = decodeWindowPosition(raw.renderProfile.windowPosition);
      if (!wp.ok) return wp;
      rp.windowPosition = wp.value;
    }
    if (raw.renderProfile.hardwareConcurrency !== undefined) {
      const hc = raw.renderProfile.hardwareConcurrency;
      if (typeof hc !== "number" || !Number.isInteger(hc) || hc < 1 || hc > 128) {
        return { ok: false, reason: "invalid_hardwareConcurrency" };
      }
      rp.hardwareConcurrency = hc;
    }
    if (raw.renderProfile.mobile !== undefined) {
      if (typeof raw.renderProfile.mobile !== "boolean") {
        return { ok: false, reason: "invalid_mobile" };
      }
      rp.mobile = raw.renderProfile.mobile;
    }
    if (raw.renderProfile.maxTouchPoints !== undefined) {
      const mtp = raw.renderProfile.maxTouchPoints;
      if (typeof mtp !== "number" || !Number.isInteger(mtp) || mtp < 0 || mtp > 20) {
        return { ok: false, reason: "invalid_maxTouchPoints" };
      }
      rp.maxTouchPoints = mtp;
    }
    if (raw.renderProfile.colorScheme !== undefined) {
      if (
        typeof raw.renderProfile.colorScheme !== "string" ||
        !VALID_COLOR_SCHEMES.has(raw.renderProfile.colorScheme)
      ) {
        return { ok: false, reason: "invalid_colorScheme" };
      }
      rp.colorScheme = raw.renderProfile.colorScheme as "light" | "dark";
    }
    if (raw.renderProfile.platform !== undefined) {
      if (!isPlainObject(raw.renderProfile.platform)) {
        return { ok: false, reason: "invalid_platform" };
      }
      const plUnknown = checkAllowedKeys(raw.renderProfile.platform, PERSONA_PLATFORM_KEYS);
      if (plUnknown) return { ok: false, reason: `platform.${plUnknown}` };
      const pl = raw.renderProfile.platform;
      if (
        typeof pl.os !== "string" ||
        !VALID_PERSONA_OS.has(pl.os) ||
        typeof pl.navigatorPlatform !== "string" ||
        pl.navigatorPlatform.length > 64 ||
        typeof pl.uaPlatform !== "string" ||
        pl.uaPlatform.length > 64 ||
        typeof pl.platformVersion !== "string" ||
        pl.platformVersion.length > 64 ||
        typeof pl.architecture !== "string" ||
        pl.architecture.length > 32 ||
        typeof pl.bitness !== "string" ||
        pl.bitness.length > 16 ||
        typeof pl.model !== "string" ||
        pl.model.length > 64 ||
        typeof pl.mobile !== "boolean"
      ) {
        return { ok: false, reason: "invalid_platform" };
      }
      if (
        pl.userAgentTemplate !== undefined &&
        (typeof pl.userAgentTemplate !== "string" ||
          pl.userAgentTemplate.length === 0 ||
          pl.userAgentTemplate.length > 512)
      ) {
        return { ok: false, reason: "invalid_userAgentTemplate" };
      }
      const platformSpec: PersonaPlatformSpec = {
        os: pl.os as PersonaPlatformId,
        navigatorPlatform: pl.navigatorPlatform,
        uaPlatform: pl.uaPlatform,
        platformVersion: pl.platformVersion,
        architecture: pl.architecture,
        bitness: pl.bitness,
        model: pl.model,
        mobile: pl.mobile,
        ...(pl.userAgentTemplate !== undefined ? { userAgentTemplate: pl.userAgentTemplate } : {}),
      };
      rp.platform = platformSpec;
    }
    out.renderProfile = rp;
  }

  if (raw.persona !== undefined) {
    const p = decodePersonaInput(raw.persona);
    if (!p.ok) return p;
    out.persona = p.value;
  }
  if (raw.stealth !== undefined) {
    const s = decodeStealthInput(raw.stealth);
    if (!s.ok) return s;
    out.stealth = s.value;
  }
  if (raw.humanize !== undefined) {
    const h = decodeHumanizeInput(raw.humanize);
    if (!h.ok) return h;
    out.humanize = h.value;
  }

  if (raw.egress !== undefined) {
    if (!isPlainObject(raw.egress)) {
      return { ok: false, reason: "invalid_egress" };
    }
    const egUnknown = checkAllowedKeys(raw.egress, EGRESS_KEYS);
    if (egUnknown) return { ok: false, reason: `egress.${egUnknown}` };

    const egress: CreateLeaseEgress = {};
    if (raw.egress.allowedOrigins !== undefined) {
      if (!isStringArray(raw.egress.allowedOrigins)) {
        return { ok: false, reason: "invalid_allowedOrigins" };
      }
      egress.allowedOrigins = [...raw.egress.allowedOrigins];
    }
    if (raw.egress.allowLoopbackOrigins !== undefined) {
      if (!isStringArray(raw.egress.allowLoopbackOrigins)) {
        return { ok: false, reason: "invalid_allowLoopbackOrigins" };
      }
      egress.allowLoopbackOrigins = [...raw.egress.allowLoopbackOrigins];
    }
    if (raw.egress.allowPublicInternet !== undefined) {
      if (typeof raw.egress.allowPublicInternet !== "boolean") {
        return { ok: false, reason: "invalid_allowPublicInternet" };
      }
      egress.allowPublicInternet = raw.egress.allowPublicInternet;
    }
    if (raw.egress.followOffsiteRedirects !== undefined) {
      if (typeof raw.egress.followOffsiteRedirects !== "boolean") {
        return { ok: false, reason: "invalid_followOffsiteRedirects" };
      }
      egress.followOffsiteRedirects = raw.egress.followOffsiteRedirects;
    }
    if (raw.egress.stripResourceTypes !== undefined) {
      if (
        !Array.isArray(raw.egress.stripResourceTypes) ||
        !raw.egress.stripResourceTypes.every((t) => typeof t === "string" && VALID_STRIP_TYPES.has(t))
      ) {
        return { ok: false, reason: "invalid_stripResourceTypes" };
      }
      egress.stripResourceTypes = [...(raw.egress.stripResourceTypes as StrippableResourceType[])];
    }
    if (raw.egress.maxBytes !== undefined) {
      if (
        typeof raw.egress.maxBytes !== "number" ||
        !Number.isFinite(raw.egress.maxBytes) ||
        raw.egress.maxBytes <= 0
      ) {
        return { ok: false, reason: "invalid_maxBytes" };
      }
      egress.maxBytes = Math.floor(raw.egress.maxBytes);
    }
    if (raw.egress.readOnly !== undefined) {
      if (typeof raw.egress.readOnly !== "boolean") {
        return { ok: false, reason: "invalid_readOnly" };
      }
      egress.readOnly = raw.egress.readOnly;
    }
    out.egress = egress;
  }

  return { ok: true, value: out };
}

const ATTACH_KEYS = new Set(["op", "capability"]);
const ISSUE_KEYS = new Set(["op", "scope", "ttlMs", "compatibility", "mode", "fps"]);
const REVOKE_KEYS = new Set(["op", "grantId"]);
const VALID_CDP_COMPATIBILITY = new Set<CdpCompatibilityMode>(["quiet", "playwright"]);

export function decodeControlRequest(raw: unknown): DecodeResult<ControlRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "body_must_be_object" };
  }
  const op = raw.op;
  if (op === "attach") {
    const unknown = checkAllowedKeys(raw, ATTACH_KEYS);
    if (unknown) return { ok: false, reason: unknown };
    if (typeof raw.capability !== "string" || !VALID_CAPABILITIES.has(raw.capability)) {
      return { ok: false, reason: "invalid_capability" };
    }
    return { ok: true, value: { op: "attach", capability: raw.capability as ControlCapability } };
  }
  if (op === "issue") {
    const unknown = checkAllowedKeys(raw, ISSUE_KEYS);
    if (unknown) return { ok: false, reason: unknown };
    const scope = raw.scope;
    if (
      raw.ttlMs !== undefined &&
      (typeof raw.ttlMs !== "number" || !Number.isFinite(raw.ttlMs) || raw.ttlMs < 1_000)
    ) {
      return { ok: false, reason: "invalid_ttlMs" };
    }
    if (scope !== "cdp_owner" && raw.compatibility !== undefined) {
      return { ok: false, reason: "compatibility_requires_cdp_owner" };
    }
    if (scope !== "live_view" && (raw.mode !== undefined || raw.fps !== undefined)) {
      return { ok: false, reason: "mode_requires_live_view" };
    }
    if (scope === "cdp_owner") {
      if (
        raw.compatibility !== undefined &&
        (typeof raw.compatibility !== "string" ||
          !VALID_CDP_COMPATIBILITY.has(raw.compatibility as CdpCompatibilityMode))
      ) {
        return { ok: false, reason: "invalid_compatibility" };
      }
      return {
        ok: true,
        value: {
          op: "issue",
          scope,
          ...(raw.ttlMs !== undefined ? { ttlMs: Math.floor(raw.ttlMs) } : {}),
          ...(raw.compatibility !== undefined
            ? { compatibility: raw.compatibility as CdpCompatibilityMode }
            : {}),
        },
      };
    }
    if (scope === "live_view") {
      if (raw.mode !== undefined && raw.mode !== "watch" && raw.mode !== "interactive") {
        return { ok: false, reason: "invalid_mode" };
      }
      if (
        raw.fps !== undefined &&
        (typeof raw.fps !== "number" || !Number.isFinite(raw.fps) || raw.fps < 1 || raw.fps > 60)
      ) {
        return { ok: false, reason: "invalid_fps" };
      }
      return {
        ok: true,
        value: {
          op: "issue",
          scope,
          ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
          ...(raw.ttlMs !== undefined ? { ttlMs: Math.floor(raw.ttlMs) } : {}),
          ...(raw.fps !== undefined ? { fps: Math.floor(raw.fps) } : {}),
        },
      };
    }
    if (scope === "cdp_observer") {
      return {
        ok: true,
        value: {
          op: "issue",
          scope,
          ...(raw.ttlMs !== undefined ? { ttlMs: Math.floor(raw.ttlMs) } : {}),
        },
      };
    }
    return { ok: false, reason: "invalid_scope" };
  }
  if (op === "revoke") {
    const unknown = checkAllowedKeys(raw, REVOKE_KEYS);
    if (unknown) return { ok: false, reason: unknown };
    if (typeof raw.grantId !== "string" || raw.grantId.length === 0 || raw.grantId.length > 256) {
      return { ok: false, reason: "invalid_grantId" };
    }
    return { ok: true, value: { op: "revoke", grantId: raw.grantId } };
  }
  return { ok: false, reason: "invalid_control_op" };
}

const VALID_RETURN_SNAPSHOT_MODES = new Set<ReturnSnapshotMode>(["none", "diff", "full"]);

export const MAX_EXPECT_PATH_PATTERN_CHARS = 500;

/** The `expect.request` path as a `RegExp` (local `path`, or wire `pathPattern`), or null if none/invalid. */
export function expectationPathRegExp(req: ActionRequestExpectation): RegExp | null {
  if (req.path instanceof RegExp) return req.path;
  if (req.pathPattern === undefined || req.pathPattern.length > MAX_EXPECT_PATH_PATTERN_CHARS) return null;
  try {
    return new RegExp(req.pathPattern, req.pathFlags);
  } catch {
    return null;
  }
}

/** `JSON.stringify` replacer: JSON turns a `RegExp` into `{}`, so send `path` patterns as `pathPattern`/`pathFlags`. */
export function wireJsonReplacer(_key: string, value: unknown): unknown {
  if (!isPlainObject(value) || !(value.path instanceof RegExp)) return value;
  const { path, ...rest } = value;
  return { ...rest, pathPattern: path.source, pathFlags: path.flags };
}

function checkWireExpectation(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) return "invalid_expect";
  const req = raw.request;
  if (req === undefined) return null;
  if (!isPlainObject(req)) return "invalid_expect_request";
  if (req.path !== undefined && typeof req.path !== "string") return "invalid_expect_path";
  if (req.pathFlags !== undefined && typeof req.pathFlags !== "string") return "invalid_expect_path_pattern";
  if (req.pathPattern === undefined)
    return req.pathFlags === undefined ? null : "invalid_expect_path_pattern";
  if (typeof req.pathPattern !== "string") return "invalid_expect_path_pattern";
  const flags = typeof req.pathFlags === "string" ? { pathFlags: req.pathFlags } : {};
  return expectationPathRegExp({ pathPattern: req.pathPattern, ...flags })
    ? null
    : "invalid_expect_path_pattern";
}

function checkStepsAndOptionsExpectations(steps: readonly unknown[], options: unknown): string | null {
  for (const step of steps) {
    const bad = isPlainObject(step) ? checkWireExpectation(step.expect) : null;
    if (bad) return bad;
  }
  return isPlainObject(options) ? checkWireExpectation(options.expect) : null;
}

function checkWireHumanize(raw: unknown): string | null {
  if (raw === undefined) return null;
  const decoded = decodeHumanizeInput(raw);
  return decoded.ok ? null : decoded.reason;
}

const OP_REQUEST_KEYS = new Set(["op", "args"]);

export function decodeOpRequest(raw: unknown): DecodeResult<OpRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "body_must_be_object" };
  }
  const unknown = checkAllowedKeys(raw, OP_REQUEST_KEYS);
  if (unknown) return { ok: false, reason: unknown };
  if (typeof raw.op !== "string" || !VALID_OP_NAMES.has(raw.op)) {
    return { ok: false, reason: "unknown_op" };
  }
  const args = raw.args;
  if (!isPlainObject(args)) {
    return { ok: false, reason: "args_must_be_object" };
  }

  switch (raw.op as OpName) {
    case "goto":
      if (typeof args.url !== "string" || args.url.length === 0 || args.url.length > 8192) {
        return { ok: false, reason: "invalid_goto_url" };
      }
      break;
    case "snapshot":
      break;
    case "act":
      if (!isPlainObject(args.step) || typeof args.step.op !== "string") {
        return { ok: false, reason: "invalid_act_step" };
      }
      if (isPlainObject(args.options) && args.options.returnSnapshot !== undefined) {
        if (
          typeof args.options.returnSnapshot !== "string" ||
          !VALID_RETURN_SNAPSHOT_MODES.has(args.options.returnSnapshot as ReturnSnapshotMode)
        ) {
          return { ok: false, reason: "invalid_returnSnapshot" };
        }
      }
      if (isPlainObject(args.options)) {
        const badHumanize = checkWireHumanize(args.options.humanize);
        if (badHumanize) return { ok: false, reason: badHumanize };
      }
      break;
    case "run":
      if (!Array.isArray(args.steps) || args.steps.length === 0) {
        return { ok: false, reason: "invalid_run_steps" };
      }
      if (args.steps.length > WIRE_LIMITS.MAX_BATCH_STEPS) {
        return { ok: false, reason: "batch_steps_limit_exceeded" };
      }
      if (isPlainObject(args.options) && args.options.returnSnapshot !== undefined) {
        if (
          typeof args.options.returnSnapshot !== "string" ||
          !VALID_RETURN_SNAPSHOT_MODES.has(args.options.returnSnapshot as ReturnSnapshotMode)
        ) {
          return { ok: false, reason: "invalid_returnSnapshot" };
        }
      }
      if (isPlainObject(args.options)) {
        const badHumanize = checkWireHumanize(args.options.humanize);
        if (badHumanize) return { ok: false, reason: badHumanize };
      }
      break;
    case "exportApiSpec":
    case "handoffDetect":
    case "handoffExport":
    case "controlScreenshot":
    case "controlTrace":
    case "tabList":
      if (Object.keys(args).length > 0) {
        return { ok: false, reason: `unknown_field:${Object.keys(args)[0]}` };
      }
      break;
    case "prepareReceipt": {
      const unknownArg = checkAllowedKeys(args, new Set(["includeRecording", "settleTimeoutMs"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      break;
    }
    case "handoffPause": {
      const unknownArg = checkAllowedKeys(args, new Set(["reason"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      if (
        args.reason !== undefined &&
        (typeof args.reason !== "string" || !VALID_HANDOFF_REASONS.has(args.reason))
      ) {
        return { ok: false, reason: "invalid_handoff_reason" };
      }
      break;
    }
    case "handoffResume": {
      const unknownArg = checkAllowedKeys(args, new Set(["updatedState"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      break;
    }
    case "handoffImport": {
      const unknownArg = checkAllowedKeys(args, new Set(["state"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      if (!isPlainObject(args.state)) return { ok: false, reason: "invalid_handoff_state" };
      break;
    }
    case "controlEvaluateIsolated": {
      const unknownArg = checkAllowedKeys(args, new Set(["expression"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      if (typeof args.expression !== "string" || args.expression.length === 0) {
        return { ok: false, reason: "invalid_expression" };
      }
      break;
    }
    case "controlWaitForSelector": {
      const unknownArg = checkAllowedKeys(args, new Set(["selector", "timeoutMs"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      if (typeof args.selector !== "string" || args.selector.length === 0) {
        return { ok: false, reason: "invalid_selector" };
      }
      break;
    }
    case "tabOpen": {
      const unknownArg = checkAllowedKeys(args, new Set(["url"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      if (args.url !== undefined && (typeof args.url !== "string" || args.url.length > 8192)) {
        return { ok: false, reason: "invalid_tab_url" };
      }
      break;
    }
    case "tabSwitch":
    case "tabClose": {
      const unknownArg = checkAllowedKeys(args, new Set(["targetId"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      if (typeof args.targetId !== "string" || args.targetId.length === 0 || args.targetId.length > 256) {
        return { ok: false, reason: "invalid_targetId" };
      }
      break;
    }
    case "controlQueryText": {
      const unknownArg = checkAllowedKeys(args, new Set(["selector"]));
      if (unknownArg) return { ok: false, reason: unknownArg };
      if (typeof args.selector !== "string" || args.selector.length === 0) {
        return { ok: false, reason: "invalid_selector" };
      }
      break;
    }
  }
  const steps =
    raw.op === "act" ? [args.step] : raw.op === "run" && Array.isArray(args.steps) ? args.steps : [];
  const badExpect = steps.length > 0 ? checkStepsAndOptionsExpectations(steps, args.options) : null;
  if (badExpect) return { ok: false, reason: badExpect };

  return { ok: true, value: raw as unknown as OpRequest };
}

const MAX_LIVE_COORD = 16_384;
const MAX_LIVE_SCROLL = 10_000;
const isLiveCoord = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_LIVE_COORD;
const isLiveScroll = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_LIVE_SCROLL;

/** Validates one live-view input event (the `HandoffInputEvent` wire shape). */
export function decodeLiveViewInput(raw: unknown): DecodeResult<HandoffInputEvent> {
  if (!isPlainObject(raw)) return { ok: false, reason: "body_must_be_object" };
  switch (raw.type) {
    case "click": {
      const button = raw.button ?? "left";
      const clickCount = raw.clickCount ?? 1;
      if (!isLiveCoord(raw.x) || !isLiveCoord(raw.y)) return { ok: false, reason: "invalid_coordinates" };
      if (button !== "left" && button !== "right" && button !== "middle") {
        return { ok: false, reason: "invalid_mouse_button" };
      }
      if (clickCount !== 1 && clickCount !== 2 && clickCount !== 3) {
        return { ok: false, reason: "invalid_click_count" };
      }
      return {
        ok: true,
        value: { type: "click", x: Math.round(raw.x), y: Math.round(raw.y), button, clickCount },
      };
    }
    case "move":
      if (!isLiveCoord(raw.x) || !isLiveCoord(raw.y)) return { ok: false, reason: "invalid_coordinates" };
      return { ok: true, value: { type: "move", x: Math.round(raw.x), y: Math.round(raw.y) } };
    case "scroll": {
      const deltaX = raw.deltaX ?? 0;
      if (!isLiveScroll(raw.deltaY) || !isLiveScroll(deltaX)) return { ok: false, reason: "invalid_scroll" };
      if ((raw.x !== undefined && !isLiveCoord(raw.x)) || (raw.y !== undefined && !isLiveCoord(raw.y))) {
        return { ok: false, reason: "invalid_coordinates" };
      }
      return {
        ok: true,
        value: {
          type: "scroll",
          deltaX,
          deltaY: raw.deltaY,
          ...(raw.x !== undefined ? { x: Math.round(raw.x) } : {}),
          ...(raw.y !== undefined ? { y: Math.round(raw.y) } : {}),
        },
      };
    }
    case "type":
      if (typeof raw.text !== "string" || raw.text.length === 0 || raw.text.length > 4096) {
        return { ok: false, reason: "invalid_text" };
      }
      return { ok: true, value: { type: "type", text: raw.text } };
    case "key":
      if (typeof raw.key !== "string" || raw.key.length === 0 || raw.key.length > 32) {
        return { ok: false, reason: "invalid_key" };
      }
      return { ok: true, value: { type: "key", key: raw.key } };
    case "navigate":
      if (raw.action !== "back" && raw.action !== "forward" && raw.action !== "reload") {
        return { ok: false, reason: "invalid_navigate_action" };
      }
      return { ok: true, value: { type: "navigate", action: raw.action } };
    default:
      return { ok: false, reason: "invalid_input_type" };
  }
}

export function decodeRetirementReason(raw: string | null | undefined): DecodeResult<RetirementReason> {
  if (!raw) return { ok: true, value: "client_ended" };
  if (VALID_RETIREMENT_REASONS.has(raw)) {
    return { ok: true, value: raw as RetirementReason };
  }
  return { ok: false, reason: "invalid_retirement_reason" };
}

export function formatGenerationEtag(generation: number): string {
  return `"g${generation}"`;
}

export function parseIfMatchGeneration(header: string | null | undefined): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  const match = trimmed.match(/^"g(\d+)"$/);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function canonicalWireJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      items.push(
        item === undefined || typeof item === "function" || typeof item === "symbol"
          ? "null"
          : canonicalWireJson(item),
      );
    }
    return `[${items.join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => {
      const v = obj[k];
      return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
    })
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalWireJson(obj[k])}`).join(",")}}`;
}

export function sanitizeRetirementReceipt(receipt: RetirementReceipt): RetirementReceipt {
  return {
    ...(receipt.ok ? { ok: true } : {}),
    ...(receipt.reaping !== undefined ? { reaping: receipt.reaping } : {}),
    leaseId: receipt.leaseId,
    generation: receipt.generation,
    reason: receipt.reason,
    outcome: receipt.outcome,
    revokedAtMs: receipt.revokedAtMs,
    reapedAtMs: receipt.reapedAtMs,
    idempotentReplay: receipt.idempotentReplay,
  };
}

export const ROUTER_PRINCIPAL_HEADER = "x-belljar-principal";
const ROUTER_PRINCIPAL_VERSION = "p1";
const ROUTER_PRINCIPAL_TTL_MS = 60_000;
const ROUTER_PRINCIPAL_CLOCK_SKEW_MS = 30_000;

export interface RouterPrincipalAssertion {
  readonly principalId: string;
  readonly credentialId: string;
  readonly capabilityCeiling?: ControlCapability;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export function signRouterPrincipalAssertion(
  serviceToken: string,
  params: {
    principalId: string;
    credentialId: string;
    capabilityCeiling?: ControlCapability;
    nowMs?: number;
    ttlMs?: number;
  },
): string {
  const now = Math.floor(params.nowMs ?? Date.now());
  const ttl = Math.max(1_000, Math.min(300_000, Math.floor(params.ttlMs ?? ROUTER_PRINCIPAL_TTL_MS)));
  const payload = Buffer.from(
    JSON.stringify({
      p: params.principalId,
      k: params.credentialId,
      ...(params.capabilityCeiling ? { c: params.capabilityCeiling } : {}),
      iat: now,
      exp: now + ttl,
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${ROUTER_PRINCIPAL_VERSION}.${payload}`;
  const sig = createHmac("sha256", serviceToken).update(signingInput, "utf8").digest("base64url");
  return `${signingInput}.${sig}`;
}

export function verifyRouterPrincipalAssertion(
  serviceToken: string,
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): RouterPrincipalAssertion | null {
  if (!headerValue || headerValue.length > 2048) return null;
  const parts = headerValue.trim().split(".");
  if (parts.length !== 3) return null;
  const [version, encodedPayload, encodedSig] = parts;
  if (version !== ROUTER_PRINCIPAL_VERSION || !encodedPayload || !encodedSig) return null;

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(encodedSig, "base64url");
  } catch {
    return null;
  }
  const expectedSig = createHmac("sha256", serviceToken)
    .update(`${version}.${encodedPayload}`, "utf8")
    .digest();
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (
    typeof parsed.p !== "string" ||
    parsed.p.length === 0 ||
    parsed.p.length > 256 ||
    typeof parsed.k !== "string" ||
    parsed.k.length === 0 ||
    parsed.k.length > 256 ||
    typeof parsed.iat !== "number" ||
    !Number.isFinite(parsed.iat) ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp)
  ) {
    return null;
  }
  if (parsed.c !== undefined && (typeof parsed.c !== "string" || !VALID_CAPABILITIES.has(parsed.c))) {
    return null;
  }
  if (parsed.exp < parsed.iat || nowMs > parsed.exp || parsed.iat > nowMs + ROUTER_PRINCIPAL_CLOCK_SKEW_MS) {
    return null;
  }
  return {
    principalId: parsed.p,
    credentialId: parsed.k,
    ...(parsed.c ? { capabilityCeiling: parsed.c as ControlCapability } : {}),
    issuedAtMs: parsed.iat,
    expiresAtMs: parsed.exp,
  };
}
