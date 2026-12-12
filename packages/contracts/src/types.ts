import type { JavaScriptDialogEvent, JavaScriptDialogPolicy } from "./dialogs.ts";
import { BelljarError } from "./errors.ts";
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

export type RenderMode = "headless-new" | "headed" | "xvfb";

export type ChromeGraphicsMode = "default" | "lavapipe";

export type ChromeDisplayMode = "headless" | "xvfb";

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

export type StrippableResourceType = "image" | "media" | "font";

export type ResourceType =
  | "document"
  | "xhr"
  | "fetch"
  | "script"
  | "stylesheet"
  | "image"
  | "font"
  | "media"
  | "tunnel"
  | "other";

export type RetirementReason =
  | "completed"
  | "client_ended"
  | "deadline_expired"
  | "egress_violation"
  | "engine_crash"
  | "pool_shutdown";

export interface ViewportSpec {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}

export interface ScreenSpec {
  width: number;
  height: number;
  workAreaLeft?: number;
  workAreaTop?: number;
  workAreaRight?: number;
  workAreaBottom?: number;
  colorDepth?: number;
}

export interface WindowPositionSpec {
  x: number;
  y: number;
}

export type PersonaPlatformId = "macos" | "windows" | "linux" | "android";

export const PERSONA_PRESET_NAMES = [
  "auto",
  "desktop",
  "macos-desktop",
  "windows-desktop",
  "linux-desktop",
  "mobile",
  "android-mobile",
] as const;

export type PersonaPresetName = (typeof PERSONA_PRESET_NAMES)[number];

export interface HumanizeOptions {
  /** Speed multiplier (1.0 = normal human pace, >1 faster, <1 slower; clamped to 0.25..4). Default: 1.0. */
  speed?: number;
  /** Optional deterministic PRNG seed for reproducible movement/cadence streams. */
  seed?: number;
  /** Curved mouse paths (Bezier + Fitts velocity + micro-jitter) and hover/click hold timing. Default: true. */
  pointer?: boolean;
  /** Variable keystroke hold and inter-key cadence with Shift overlap. Default: true. */
  keyboard?: boolean;
  /** Momentum-based wheel scroll steps. Default: true. */
  scroll?: boolean;
}

export interface StealthOptions {
  /** Coherent persona preset or detailed options (defaults to `"auto"`, host-matched and proxy-geo-matched). */
  persona?: PersonaPresetName | PersonaOptions;
  /** Realistic human pointer, wheel, and keyboard physics (defaults to `true` when `stealth` is enabled). */
  humanize?: boolean | HumanizeOptions;
}

/** Canonical session-level stealth option shape shared across SDK, daemon HTTP, CLI, MCP, and Firecracker. */
export interface SessionStealthOptions {
  persona?: PersonaPresetName | PersonaOptions;
  stealth?: boolean | StealthOptions;
  humanize?: boolean | HumanizeOptions;
}

/** Collapses `{ persona, stealth, humanize }` into effective `{ persona, humanize }` with explicit fields winning. */
export function normalizeSessionStealth(input: SessionStealthOptions): {
  persona?: PersonaPresetName | PersonaOptions;
  humanize?: boolean | HumanizeOptions;
} {
  const persona: PersonaPresetName | PersonaOptions | undefined =
    input.persona !== undefined
      ? input.persona
      : typeof input.stealth === "object" && input.stealth !== null
        ? (input.stealth.persona ?? "auto")
        : input.stealth === true
          ? "auto"
          : undefined;

  const humanize: boolean | HumanizeOptions | undefined =
    input.humanize !== undefined
      ? input.humanize
      : typeof input.stealth === "object" && input.stealth !== null
        ? (input.stealth.humanize ?? true)
        : input.stealth === true
          ? true
          : undefined;

  return {
    ...(persona !== undefined ? { persona } : {}),
    ...(humanize !== undefined ? { humanize } : {}),
  };
}

export interface PersonaPlatformSpec {
  os: PersonaPlatformId;
  navigatorPlatform: string;
  uaPlatform: string;
  platformVersion: string;
  architecture: string;
  bitness: string;
  model: string;
  mobile: boolean;
  /** Optional UA template where `{major}` is replaced with the Chrome major version. */
  userAgentTemplate?: string;
}

export interface PersonaOptions {
  /** Named preset: "auto"/"desktop" (matches host OS), "macos-desktop", "windows-desktop", "linux-desktop", "mobile"/"android-mobile". */
  preset?: PersonaPresetName;
  /** ISO country or regional geo code (e.g. "US", "US-NY", "GB", "DE", "JP"). Auto-inferred from upstreamProxy when omitted. */
  geo?: string;
  /** Deterministic seed for sticky geometry/hardware variant selection across sessions. */
  seed?: string | number;
  viewport?: ViewportSpec;
  screen?: ScreenSpec;
  windowPosition?: WindowPositionSpec;
  locale?: string;
  acceptLanguage?: string;
  timeZone?: string;
  hardwareConcurrency?: number;
  colorScheme?: "light" | "dark";
}

export interface PersonaCoherenceReport {
  /** True when the persona OS matches the host OS running Chrome. */
  readonly hostOsMatched: boolean;
  /** Expected WebGL renderer family for this persona (advisory; native GPU comes from the host or patched engine). */
  readonly expectedGpuClass: string;
  /** Expected deviceMemory tier in GiB (advisory; stock Chromium exposes no native CDP deviceMemory override). */
  readonly expectedDeviceMemoryGb: number;
  /** True when stock Chromium WorkerNavigator.platform matches the persona OS. */
  readonly workerPlatformCoherent: boolean;
  /** Honest warnings when a cross-OS persona is requested on stock Chromium without C++ engine patches. */
  readonly warnings: readonly string[];
}

export interface ResolvedPersona {
  readonly id: string;
  readonly preset: PersonaPresetName;
  readonly geo: string;
  readonly renderProfile: RenderProfile;
  readonly coherence: PersonaCoherenceReport;
}

export interface RenderProfile {
  mode: RenderMode;
  viewport?: ViewportSpec;
  screen?: ScreenSpec;
  windowPosition?: WindowPositionSpec;
  locale?: string;
  acceptLanguage?: string;
  timeZone?: string;
  /** Native CDP Emulation.setHardwareConcurrencyOverride value (1..128). */
  hardwareConcurrency?: number;
  /** Enables mobile device metrics, touch emulation, and mobile UA-CH metadata. */
  mobile?: boolean;
  /** Native navigator.maxTouchPoints via Emulation.setTouchEmulationEnabled. */
  maxTouchPoints?: number;
  /** Optional OS/platform identity applied natively via --user-agent and CDP Emulation.setUserAgentOverride. */
  platform?: PersonaPlatformSpec;
  /** Optional CSS prefers-color-scheme emulation. */
  colorScheme?: "light" | "dark";
}

export type EgressTier = "direct" | "isp" | "residential";

export interface UpstreamProxyConfig {
  url: string;
  tier: EgressTier;
  costUsdPerGb?: number;
  label?: string;
  /** Optional ISO country or region code of the proxy exit (e.g. "US", "US-NY", "DE", "GB", "JP") for automatic persona geo matching. */
  geo?: string;
  /** Optional IANA time zone override matching the proxy exit (e.g. "Europe/Berlin"). */
  timeZone?: string;
  /** Optional BCP-47 locale override matching the proxy exit (e.g. "de-DE"). */
  locale?: string;
  /**
   * Opt-in bounded exit geo probe through this upstream proxy when no explicit `geo`/`timeZone` or
   * username/label tag is present. Cached in memory with in-flight deduplication; fails open to `{}`.
   */
  probeGeo?: boolean;
  /** Timeout in milliseconds for `probeGeo` (default 3,000 ms, capped at 10,000 ms). */
  probeTimeoutMs?: number;
  allowUpstreamHostnameResolution?: boolean;
  /** Optional ordered fallback upstream proxies used automatically when the primary proxy refuses CONNECT (403/522/502). */
  fallbackProxies?: readonly UpstreamProxyConfig[];
}

export interface EgressMeteringStats {
  tier: EgressTier;
  egressLabel: string;
  costUsdPerGb: number;
  ingressBytes: number;
  egressBytes: number;
  totalBilledBytes: number;
  blockedRequests: number;
  strippedRequests: number;
  strippedBytesEstimate: number;
  estimatedTrafficCostUsd: number;
  estimatedSavedTrafficCostUsd: number;
  bytesByResourceType: Record<ResourceType, number>;
  /** Number of upstream proxy CONNECT failovers (e.g. residential CONNECT 403/522 -> ISP fallback). */
  proxyFailovers?: number;
  /** Redacted label of the fallback proxy exit used on failover (never a URL or IP). */
  failoverTargetLabel?: string;
  /** Sanitized triggering refusal reasons (e.g. `upstream_proxy_connect_403`, `upstream_proxy_connect_522`). */
  failoverReasons?: readonly string[];
  /** Number of oldest network receipts evicted after hitting the per-lease ring buffer cap. */
  droppedReceipts?: number;
}

export interface EgressPolicy {
  allowedOrigins?: string[];
  allowedHosts?: string[];
  /**
   * Allow any public HTTP/HTTPS origin while STILL strictly blocking private, loopback,
   * link-local, and cloud metadata (`169.254.169.254`) IP ranges before and after DNS resolution.
   */
  allowPublicInternet?: boolean;
  allowLoopbackOrigins?: string[];
  allowPrivateIps?: boolean;
  spkiPins?: string[];
  stripResourceTypes?: StrippableResourceType[];
  maxBytes?: number;
  followOffsiteRedirects?: boolean;
  /**
   * Refuse every request whose method is not GET, HEAD or OPTIONS, and every WebSocket upgrade.
   * Enforced by the egress broker and by the browser's request interception before any navigation.
   * Side-effecting GETs (`/logout`, `/unsubscribe?t=`) are NOT blocked.
   */
  readOnly?: boolean;
}

/** Request methods a `readOnly` egress policy lets through. */
export const READ_ONLY_EGRESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** Receipt/refusal reason recorded when a `readOnly` policy blocks a write or WebSocket. */
export const READ_ONLY_EGRESS_BLOCKED = "readonly_egress_blocked";

/** Returns `requested` with the parent's restrictions kept; throws if it would allow anything the parent refuses. */
export function narrowEgressPolicy(parent: EgressPolicy, requested?: EgressPolicy): EgressPolicy {
  if (!requested) return structuredClone(parent);
  const within = (child: readonly string[] | undefined, base: readonly string[] | undefined) =>
    (child ?? []).every((v) => base?.includes(v));
  const widened = (
    [
      ["allowPublicInternet", !requested.allowPublicInternet || Boolean(parent.allowPublicInternet)],
      ["allowPrivateIps", !requested.allowPrivateIps || Boolean(parent.allowPrivateIps)],
      ["followOffsiteRedirects", !requested.followOffsiteRedirects || Boolean(parent.followOffsiteRedirects)],
      ["readOnly", !parent.readOnly || requested.readOnly !== false],
      [
        "allowedOrigins",
        Boolean(parent.allowPublicInternet) || within(requested.allowedOrigins, parent.allowedOrigins),
      ],
      [
        "allowedHosts",
        Boolean(parent.allowPublicInternet) || within(requested.allowedHosts, parent.allowedHosts),
      ],
      ["allowLoopbackOrigins", within(requested.allowLoopbackOrigins, parent.allowLoopbackOrigins)],
      // Each pin makes Chrome skip certificate errors for that key, so a pin the parent lacks widens trust.
      ["spkiPins", within(requested.spkiPins, parent.spkiPins)],
    ] as const
  ).filter(([, ok]) => !ok);
  if (widened.length > 0) {
    throw new Error(
      `egressPolicy may only narrow the source policy (widens ${widened.map(([k]) => k).join(", ")})`,
    );
  }
  const maxBytes =
    parent.maxBytes === undefined
      ? requested.maxBytes
      : Math.min(parent.maxBytes, requested.maxBytes ?? parent.maxBytes);
  const strip = new Set([...(parent.stripResourceTypes ?? []), ...(requested.stripResourceTypes ?? [])]);
  const spkiPins = requested.spkiPins?.length ? requested.spkiPins : parent.spkiPins;
  return structuredClone({
    ...requested,
    ...(parent.readOnly || requested.readOnly ? { readOnly: true } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(strip.size > 0 ? { stripResourceTypes: [...strip] } : {}),
    ...(spkiPins?.length ? { spkiPins } : {}),
  });
}

export function formatEgressRefusedMessage(url: string, reason: string): string {
  let origin = url;
  try {
    origin = new URL(url).origin;
  } catch {
    // keep raw url when unparseable
  }
  if (reason === "origin_not_allowed") {
    return `${origin} is not in this session's allow list (origin_not_allowed); pass open({ allow: ["${origin}"] }) or open({ allow: ["*"] }) for public internet`;
  }
  if (reason === "ssrf_private_ip_blocked" || reason === "ssrf_non_loopback_resolved") {
    return `${url} was refused (${reason}): private, loopback, link-local, and cloud metadata IPs are blocked even with allow: ["*"]`;
  }
  return `${url} was refused by egress policy (${reason})`;
}

export class EgressRefusedError extends BelljarError {
  readonly code = "EGRESS_REFUSED";
  readonly outcome = "egress_refused" as const;
  readonly url: string;
  readonly reason: string;

  constructor(url: string, reason: string, detail?: string) {
    super(detail ?? formatEgressRefusedMessage(url, reason));
    this.name = "EgressRefusedError";
    this.url = url;
    this.reason = reason;
  }
}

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
  bytesByResourceType(): Record<ResourceType, number>;
  egressMeteringStats?(): EgressMeteringStats;
  getLastMainDocumentStatus?(): number | undefined;
  getLastMainDocumentHeaders?(): Record<string, string> | undefined;
  flightTrace(): FlightTrace;
  close(): Promise<void>;
  /** Native JS dialogs answered so far on any lease tab, oldest first (bounded). */
  dialogEvents?(): JavaScriptDialogEvent[];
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

export function createEmptyResourceByteMap(): Record<ResourceType, number> {
  return {
    document: 0,
    xhr: 0,
    fetch: 0,
    script: 0,
    stylesheet: 0,
    image: 0,
    font: 0,
    media: 0,
    tunnel: 0,
    other: 0,
  };
}
