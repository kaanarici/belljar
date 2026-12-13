import { randomUUID } from "node:crypto";
import {
  type ActionReceipt,
  type BrowserControl,
  ControlAuthError,
  type ControlCapability,
  type ControlRole,
  createEmptyResourceByteMap,
  type EgressMeteringStats,
  type EgressPolicy,
  EgressRefusedError,
  type ExfilAttemptEvent,
  type FlightTrace,
  type FrameTargetInfo,
  formatEgressRefusedMessage,
  type JavaScriptDialogDecision,
  type JavaScriptDialogEvent,
  type JavaScriptDialogInfo,
  type JavaScriptDialogPolicy,
  type JavaScriptDialogType,
  type NavigateOptions,
  type NavigateResult,
  type NetworkReceipt,
  READ_ONLY_EGRESS_BLOCKED,
  READ_ONLY_EGRESS_METHODS,
  type ReadinessReceipt,
  type RenderProfile,
  type RequestHookDecision,
  type RequestHookHandler,
  type ResourceType,
  TabError,
  type TabInfo,
  type TerminalOutcome,
} from "@belljar/contracts";
import { CdpConnectionClosedError, CdpProtocolError, type QuietCdpClient } from "./cdp.ts";
import {
  BoundedRing,
  type HostEgressBroker,
  MAX_RECEIPTS_PER_LEASE,
  parseTargetUrl,
  redactHeaders,
  redactUrl,
  resolveAndValidateTarget,
  type SecretVault,
} from "./egress.ts";
import {
  applyChildTargetIdentity,
  applyCoherentIdentity,
  buildCoherentIdentity,
  type CoherentIdentity,
  installWorkerIdentityAutoAttach,
} from "./identity.ts";
import { buildReadOnlyProbeExpression, type ReadOnlyDomProbe } from "./read-only-probes.ts";
import { SharedScreencast } from "./screencast-hub.ts";

interface CdpTargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
  browserContextId?: string;
  openerId?: string;
}

interface TabIdentitySeed {
  userAgent: string;
  locale: string;
  timeZone: string;
}

const MAX_INFLIGHT_REQUESTS = 1000;
const REQUEST_HOOK_PATTERNS = [
  { urlPattern: "http://*", requestStage: "Request" },
  { urlPattern: "https://*", requestStage: "Request" },
] as const;
/**
 * Fetch never pauses WebSocket handshakes or frames, and Chrome (158) ignores both
 * `Network.setBlockedURLs` for WebSockets and a CSP added by `Fetch.continueResponse`. Per-URL offline
 * network conditions do refuse a handshake before it leaves the browser, so guarded sessions get ordered
 * rules (first match wins): pass-through for allowed socket origins, then offline for every other socket.
 */
const SOCKET_RULE = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 } as const;
const BLOCK_ALL_SOCKETS = [
  { ...SOCKET_RULE, urlPattern: "ws://*:*/*", offline: true },
  { ...SOCKET_RULE, urlPattern: "wss://*:*/*", offline: true },
] as const;
/**
 * Child targets of a read-only page. Dedicated workers' requests pause on the owning page's Fetch (and
 * worker targets have no Fetch domain); OOPIFs, shared workers, and service workers need their own.
 */
const READ_ONLY_CHILD_TARGET_TYPES = ["iframe", "worker", "shared_worker", "service_worker"] as const;
const READ_ONLY_CHILD_AUTO_ATTACH = {
  autoAttach: true,
  // Children stay paused until their own Fetch guard is armed; a failed arm leaves them paused (fail closed).
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: READ_ONLY_CHILD_TARGET_TYPES.map((type) => ({ type, exclude: false })),
};

/**
 * Cross-origin iframes and workers attach paused (`waitForDebuggerOnStart: true`) as flat child sessions:
 * Belljar pipelines native CDP identity overrides (and, when a vault is present, arms the secret tripwire)
 * before calling `Runtime.runIfWaitingForDebugger`, so neither a worker's first statement nor a frame's
 * first request ever observes unconfigured identity or slips past secret checks. Belljar still never calls
 * `Runtime.enable` in any page or frame main world.
 */
const FRAME_CHILD_TARGET_TYPES: ReadonlySet<string> = new Set(READ_ONLY_CHILD_TARGET_TYPES);
const FRAME_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: READ_ONLY_CHILD_TARGET_TYPES.map((type) => ({ type, exclude: false })),
};
/**
 * Shared and service workers are not children of a page target, so only a browser-level auto-attach holds
 * them before their first request. Filtered to those two types: pages and frames keep their own sessions.
 */
const BROWSER_WORKER_TARGET_TYPES: ReadonlySet<string> = new Set(["shared_worker", "service_worker"]);
const BROWSER_WORKER_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [...BROWSER_WORKER_TARGET_TYPES].map((type) => ({ type, exclude: false })),
};
const WORKER_NESTED_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: "worker", exclude: false }],
};
const MAX_DIALOG_EVENTS = 100;
const DIALOG_HANDLER_TIMEOUT_MS = 5_000;
const DIALOG_TYPES: ReadonlySet<string> = new Set<JavaScriptDialogType>([
  "alert",
  "confirm",
  "prompt",
  "beforeunload",
]);

interface FrameRecord {
  readonly frameIndex: number;
  /** An OOPIF target's id is its frame id. */
  readonly frameId: string;
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly url: string;
}

type Quad = readonly number[];

function quadRect(quad: Quad | undefined): { x: number; y: number; width: number; height: number } | null {
  if (!quad || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number);
  const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number);
  if (![...xs, ...ys].every(Number.isFinite)) return null;
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function defaultDialogDecision(
  type: JavaScriptDialogType,
  policy: "dismiss" | "accept",
): JavaScriptDialogDecision {
  // Dismissing `beforeunload` would cancel the navigation an agent asked for.
  return { accept: policy === "accept" || type === "beforeunload" };
}

/** Headers a request hook may never set: routing, proxy credentials, and framing. */
const HOOK_FORBIDDEN_HEADER =
  /^(?::.*|host|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*)$/i;

type FetchHeader = { name: string; value: string };

interface PausedRequest {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  postData?: string;
  hasPostData?: boolean;
  postDataEntries?: Array<{ bytes?: string }>;
}

function mergeHookHeaders(base: Record<string, string>, extra: Record<string, string>): FetchHeader[] {
  const merged = new Map<string, FetchHeader>();
  for (const [name, value] of Object.entries(base)) merged.set(name.toLowerCase(), { name, value });
  for (const [name, value] of Object.entries(extra)) {
    if (!HOOK_FORBIDDEN_HEADER.test(name)) merged.set(name.toLowerCase(), { name, value: String(value) });
  }
  return [...merged.values()];
}

interface TrackedCdpRequest {
  requestId: string;
  frameId?: string;
  method: string;
  url: string;
  origin: string;
  host: string;
  resourceType: ResourceType;
  startedAtMs: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  status?: number;
  contentType?: string;
}

function mapCdpResourceType(raw: unknown): ResourceType {
  const value = String(raw ?? "").toLowerCase();
  if (value === "document") return "document";
  if (value === "xhr") return "xhr";
  if (value === "fetch") return "fetch";
  if (value === "script") return "script";
  if (value === "stylesheet") return "stylesheet";
  if (value === "image") return "image";
  if (value === "font") return "font";
  if (value === "media") return "media";
  return "other";
}

function capitalizeResourceType(t: "image" | "media" | "font"): string {
  if (t === "image") return "Image";
  if (t === "media") return "Media";
  return "Font";
}

const GUARDED_READ_ONLY_CDP_METHODS = new Set<string>([
  "Browser.getVersion",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Page.captureScreenshot",
  "Page.startScreencast",
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "DOM.getDocument",
  "DOM.describeNode",
  "DOM.getOuterHTML",
  "DOM.getAttributes",
  "DOM.getBoxModel",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "CSS.getComputedStyleForNode",
  "CSS.getMatchedStylesForNode",
  "Network.getResponseBody",
  "Network.getRequestPostData",
  "Network.getCookies",
]);

const GUARDED_READ_ONLY_BROWSER_METHODS = new Set<string>([
  "Browser.getVersion",
  "Target.getTargets",
  "Target.getBrowserContexts",
]);

export interface GuardedCdpSendOptions {
  scope?: "session" | "browser";
  sessionId?: string;
  allowRawRuntimeEnable?: boolean;
}

export interface GuardedControlBridge {
  /** CDP session of the lease's active tab; follows `switchTab`/`openTab`. */
  readonly sessionId: string;
  readonly deadlineMs: number;
  readonly browserVersion: string;
  readonly userAgent: string;
  readonly isClosed: boolean;
  assertControlActive: () => void;
  assertControlMutation: (verb: string) => void;
  onClose: (listener: () => void) => () => void;
  /** Fires after the active tab (and therefore `sessionId`) changes. */
  onActiveTabChange: (listener: (previousSessionId: string) => void) => () => void;
  listTabs: () => Promise<TabInfo[]>;
  openTab: (url?: string) => Promise<TabInfo>;
  switchTab: (targetId: string) => Promise<TabInfo>;
  closeTab: (targetId: string) => Promise<void>;
  dispatchGuardedCdp: <T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: GuardedCdpSendOptions,
  ) => Promise<T>;
  subscribeGuardedEvents: (
    handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
    options?: {
      method?: string;
      sessionOnly?: boolean;
      onInactive?: () => void;
    },
  ) => () => void;
  runReadOnlyProbe: <T = unknown>(probe: ReadOnlyDomProbe) => Promise<T>;
  getLastMainDocumentStatus: () => number | undefined;
  getLastMainDocumentHeaders: () => Record<string, string> | undefined;
  readonly screencast: SharedScreencast;
}

const guardedBridgeRegistry = new WeakMap<BrowserControl, GuardedControlBridge>();

export function getGuardedControlBridge(control: BrowserControl): GuardedControlBridge | null {
  return guardedBridgeRegistry.get(control) ?? null;
}

export interface QuietBrowserControlOptions {
  leaseId: string;
  principalId: string;
  generation: number;
  capability: ControlCapability;
  role?: ControlRole;
  tokenId?: string;
  tokenHash?: string;
  deadlineMs: number;
  cdp: QuietCdpClient;
  sessionId: string;
  preEnabled?: boolean;
  initialMainFrameId?: string;
  broker: HostEgressBroker;
  egressPolicy: EgressPolicy;
  readiness: ReadinessReceipt;
  userAgent?: string;
  renderProfile?: RenderProfile;
  identity?: CoherentIdentity;
  assertActive: () => void;
  /** Fails any request that carries a vault secret to an origin outside that secret's scope. */
  secretVault?: SecretVault;
  onExfilAttempt?: (event: ExfilAttemptEvent) => void;
  /** How native JS dialogs are answered (default `dismiss`); see `JavaScriptDialogPolicy`. */
  dialogPolicy?: JavaScriptDialogPolicy;
}

export class QuietBrowserControl implements BrowserControl {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: ControlCapability;
  readonly role: ControlRole;
  readonly tokenId?: string;
  readonly tokenHash?: string;

  private readonly principalId: string;
  private readonly deadlineMs: number;
  #cdp: QuietCdpClient;
  private sessionId: string;
  /** Every tab session this control attached, keyed by targetId; all keep Fetch/Network custody. */
  private readonly tabSessions = new Map<string, string>();
  private readonly ownedSessions = new Set<string>();
  /** OOPIF and worker sessions auto-attached under a read-only policy; their requests run the same Fetch gate. */
  readonly #childSessions = new Set<string>();
  /** Dedicated and shared worker sessions tracked so nested workers also receive paused identity overrides. */
  readonly #workerSessions = new Set<string>();
  readonly #readOnly: boolean;
  private readonly activeTabListeners = new Set<(previousSessionId: string) => void>();
  private activeTargetId?: string;
  private browserContextId?: string;
  private identitySeed?: TabIdentitySeed;
  private readonly fetchPatterns: Array<Record<string, unknown>> = [];
  private readonly baseFetchPatterns: Array<Record<string, unknown>> = [];
  private readonly stripTypes: ReadonlySet<ResourceType>;
  private fetchInterceptorInstalled = false;
  private requestHook: RequestHookHandler | null = null;
  private readonly preEnabled: boolean;
  private readonly broker: HostEgressBroker;
  private readonly egressPolicy: EgressPolicy;
  private readonly readiness: ReadinessReceipt;
  private readonly userAgent: string;
  private readonly renderProfile?: RenderProfile;
  private readonly identity?: CoherentIdentity;
  private readonly assertActive: () => void;
  readonly #secretVault?: SecretVault;
  /** Socket rule set (JSON) last sent per CDP session, and its send, so unchanged rules are not resent. */
  readonly #socketRules = new Map<string, { readonly key: string; readonly armed: Promise<void> }>();
  /** Sessions whose Network domain is on. Chrome holds a repeat `Network.enable` while a request is paused. */
  readonly #networkEnabled = new Set<string>();
  readonly #onExfilAttempt?: (event: ExfilAttemptEvent) => void;
  #dialogPolicy: JavaScriptDialogPolicy;
  readonly #dialogEvents: JavaScriptDialogEvent[] = [];
  /** Cross-origin iframe sessions by CDP session id. */
  readonly #frames = new Map<string, FrameRecord>();
  #nextFrameIndex = 1;
  #screencast?: SharedScreencast;

  private readonly startedAtMs = Date.now();
  private readonly actions: ActionReceipt[] = [];
  private readonly cdpReceipts = new BoundedRing<NetworkReceipt>(MAX_RECEIPTS_PER_LEASE);
  private readonly cdpBytes: Record<ResourceType, number> = createEmptyResourceByteMap();
  private readonly inFlight = new Map<string, TrackedCdpRequest>();
  private inFlightOverflow = 0;
  private readonly unsubscribers: Array<() => void> = [];
  private readonly closeListeners = new Set<() => void>();
  private mainFrameId?: string;
  private lastMainDocumentStatus?: number;
  private lastMainDocumentHeaders?: Record<string, string>;
  private blockedNavRedirectReason?: string;
  private lastTerminalOutcome: TerminalOutcome = "ok";
  private closed = false;
  private closing = false;

  private constructor(options: QuietBrowserControlOptions) {
    this.leaseId = options.leaseId;
    this.principalId = options.principalId;
    this.generation = options.generation;
    this.capability = options.capability;
    this.role = options.role ?? "owner";
    this.tokenId = options.tokenId;
    this.tokenHash = options.tokenHash;
    this.deadlineMs = options.deadlineMs;
    this.#cdp = options.cdp;
    this.sessionId = options.sessionId;
    this.ownedSessions.add(options.sessionId);
    this.preEnabled = Boolean(options.preEnabled);
    this.mainFrameId = options.initialMainFrameId;
    this.broker = options.broker;
    this.egressPolicy = options.egressPolicy;
    this.stripTypes = new Set(options.egressPolicy.stripResourceTypes ?? []);
    this.#readOnly = options.egressPolicy.readOnly === true;
    this.readiness = options.readiness;
    this.userAgent = options.identity?.userAgent ?? options.userAgent ?? "";
    this.renderProfile = options.renderProfile;
    this.identity = options.identity;
    this.assertActive = options.assertActive;
    this.#secretVault = options.secretVault;
    this.#onExfilAttempt = options.onExfilAttempt;
    this.#dialogPolicy = options.dialogPolicy ?? "dismiss";
    guardedBridgeRegistry.set(this, this.createGuardedBridge());
  }

  static async attach(options: QuietBrowserControlOptions): Promise<QuietBrowserControl> {
    const control = new QuietBrowserControl(options);
    await control.initialize();
    return control;
  }

  private async initialize(): Promise<void> {
    this.installNetworkListeners();
    this.installFrameTracking();
    if (this.role === "owner" && this.capability !== "read") this.installDialogHandler();
    // Enable ONLY Page and Network; NEVER Runtime.enable!
    if (this.preEnabled) this.#networkEnabled.add(this.sessionId);
    const enableCalls: Promise<unknown>[] = this.preEnabled
      ? []
      : [this.#cdp.send("Page.enable", undefined, this.sessionId), this.ensureNetworkEnabled(this.sessionId)];

    for (const type of this.egressPolicy.stripResourceTypes ?? []) {
      this.baseFetchPatterns.push({
        resourceType: capitalizeResourceType(type),
        requestStage: "Request",
      });
    }
    if (this.#interceptsEveryRequest) this.baseFetchPatterns.push(...REQUEST_HOOK_PATTERNS);
    if (!this.egressPolicy.followOffsiteRedirects) {
      this.baseFetchPatterns.push({
        urlPattern: "https://*",
        requestStage: "Response",
      });
    }
    this.fetchPatterns.push(...this.baseFetchPatterns);
    if (this.fetchPatterns.length > 0) {
      this.installFetchInterceptor();
      enableCalls.push(this.#cdp.send("Fetch.enable", { patterns: this.fetchPatterns }, this.sessionId));
    }
    if (this.role === "owner" && (this.#interceptsEveryRequest || (this.identity && this.renderProfile))) {
      this.installBrowserWorkerGuard();
      enableCalls.push(
        this.#cdp.send("Target.setAutoAttach", BROWSER_WORKER_AUTO_ATTACH).then(
          () => {},
          () => {},
        ),
      );
    }
    if (this.#readOnly) {
      this.installReadOnlyChildGuard();
      enableCalls.push(this.armReadOnlyPage(this.sessionId));
    } else {
      if (this.#secretVault) enableCalls.push(this.armSocketGuard(this.sessionId));
      if (this.role === "owner") enableCalls.push(this.armFrameAutoAttach(this.sessionId));
    }

    if (!this.mainFrameId) {
      enableCalls.push(
        this.#cdp
          .getMainFrameId(this.sessionId)
          .then((frameId) => {
            if (!this.mainFrameId) {
              this.mainFrameId = frameId;
            }
          })
          .catch(() => {}),
      );
    }

    await Promise.all(enableCalls);
  }

  /**
   * Routes every http(s) request of every lease tab through `fn` (Belljar stays the only `Fetch` owner).
   * Egress policy and SSRF checks run first: a hook never sees, and so can never continue,
   * re-header, or fulfill, a request the policy refuses.
   */
  async setRequestHook(fn: RequestHookHandler | null): Promise<void> {
    this.ensureOpen();
    this.assertMutationAllowed("Fetch.enable");
    this.requestHook = fn;
    this.fetchPatterns.length = 0;
    this.fetchPatterns.push(
      ...this.baseFetchPatterns,
      ...(fn && !this.#interceptsEveryRequest ? REQUEST_HOOK_PATTERNS : []),
    );
    this.installFetchInterceptor();
    await Promise.all(
      [...this.ownedSessions].map((sid) =>
        this.fetchPatterns.length > 0
          ? this.#cdp.send("Fetch.enable", { patterns: this.fetchPatterns }, sid)
          : this.#cdp.send("Fetch.disable", undefined, sid),
      ),
    );
  }

  /** The vault tripwire and a read-only policy both need every http(s) request paused. */
  get #interceptsEveryRequest(): boolean {
    return this.#secretVault !== undefined || this.#readOnly;
  }

  /** Read-only, or secrets registered: WebSockets are limited and the Network domain must stay enabled. */
  get #socketGuardActive(): boolean {
    return this.#readOnly || (this.#secretVault?.size ?? 0) > 0;
  }

  private ensureNetworkEnabled(sid: string): Promise<void> {
    if (this.#networkEnabled.has(sid)) return Promise.resolve();
    return this.#cdp.send("Network.enable", { maxPostDataSize: 0 }, sid).then(() => {
      this.#networkEnabled.add(sid);
    });
  }

  /**
   * Socket rules for `sid`: none open when read-only; while secrets are registered, only origins every
   * secret allows. Sent only when they change, so a session with no secrets never gets a rule. Rules only
   * hold while the Network domain is enabled, so arming enables it (and the bridge refuses to disable it).
   */
  private async armSocketGuard(sid: string): Promise<void> {
    const allowed = this.#readOnly ? [] : (this.#secretVault?.sharedOrigins() ?? []);
    const rules = this.#socketGuardActive
      ? [
          ...allowed.map((origin) => ({ ...SOCKET_RULE, urlPattern: `${origin.replace(/^http/, "ws")}/*` })),
          ...BLOCK_ALL_SOCKETS,
        ]
      : [];
    const key = JSON.stringify(rules);
    const current = this.#socketRules.get(sid);
    if ((current?.key ?? "[]") === key) return current?.armed;
    const armed = this.ensureNetworkEnabled(sid)
      .then(() =>
        this.#cdp.send("Network.emulateNetworkConditionsByRule", { matchedNetworkConditions: rules }, sid),
      )
      .then(() => {});
    this.#socketRules.set(sid, { key, armed });
    // A failed send leaves the rules unknown, so the next caller retries (and fails closed if it fails).
    armed.catch(() => {
      if (this.#socketRules.get(sid)?.armed === armed) this.#socketRules.delete(sid);
    });
    return armed;
  }

  /**
   * Blocks WebSockets, bypasses service workers (so Fetch sees page requests), and holds new OOPIFs and
   * workers until they are guarded.
   */
  private async armReadOnlyPage(sid: string): Promise<void> {
    await Promise.all([
      this.armSocketGuard(sid),
      this.#cdp.send("Network.setBypassServiceWorker", { bypass: true }, sid),
      this.#cdp.send("Target.setAutoAttach", READ_ONLY_CHILD_AUTO_ATTACH, sid),
    ]);
  }

  private installReadOnlyChildGuard(): void {
    const childTypes: ReadonlySet<string> = new Set(READ_ONLY_CHILD_TARGET_TYPES);
    const offAttach = this.#cdp.on("Target.attachedToTarget", (params, parentSid) => {
      if (parentSid === undefined) return;
      if (
        !this.ownedSessions.has(parentSid) &&
        !this.#childSessions.has(parentSid) &&
        !this.#workerSessions.has(parentSid)
      ) {
        return;
      }
      const childSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
      const type = (params.targetInfo as { type?: unknown } | undefined)?.type;
      if (!childSid || typeof type !== "string" || !childTypes.has(type)) return;
      this.#childSessions.add(childSid);
      if (type === "worker") this.#workerSessions.add(childSid);
      if (this.identity && this.renderProfile) {
        applyChildTargetIdentity(this.#cdp, childSid, type, this.identity, this.renderProfile);
      }
      const guard: Array<Promise<unknown>> = [];
      // Dedicated workers' requests pause on the page's Fetch, but their sockets need their own rules.
      guard.push(this.armSocketGuard(childSid));
      if (type !== "worker") {
        guard.push(this.#cdp.send("Fetch.enable", { patterns: REQUEST_HOOK_PATTERNS }, childSid));
      }
      if (type === "iframe") {
        guard.push(this.#cdp.send("Target.setAutoAttach", READ_ONLY_CHILD_AUTO_ATTACH, childSid));
      } else if (type === "worker") {
        guard.push(
          this.#cdp.send("Target.setAutoAttach", WORKER_NESTED_AUTO_ATTACH, childSid).catch(() => {}),
        );
      }
      void Promise.all(guard).then(
        () => this.#cdp.send("Runtime.runIfWaitingForDebugger", undefined, childSid).catch(() => {}),
        () => {},
      );
    });
    const offDetach = this.#cdp.on("Target.detachedFromTarget", (params) => {
      if (typeof params.sessionId !== "string") return;
      this.#childSessions.delete(params.sessionId);
      this.#workerSessions.delete(params.sessionId);
      this.#socketRules.delete(params.sessionId);
      this.#networkEnabled.delete(params.sessionId);
    });
    this.unsubscribers.push(offAttach, offDetach);
  }

  /**
   * Arms the browser-level shared and service workers of this lease's context (Fetch and socket rules), then
   * releases them. A worker from another context stays paused for its own control (fail closed).
   */
  private installBrowserWorkerGuard(): void {
    const off = this.#cdp.on("Target.attachedToTarget", (params, parentSid) => {
      if (parentSid !== undefined) return;
      const info = params.targetInfo as { type?: unknown; browserContextId?: unknown } | undefined;
      const childSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
      if (!childSid || typeof info?.type !== "string" || !BROWSER_WORKER_TARGET_TYPES.has(info.type)) return;
      void this.ensureTabContext()
        .then(async (contextId) => {
          if (info.browserContextId !== contextId) return;
          this.#childSessions.add(childSid);
          if (info.type === "shared_worker") this.#workerSessions.add(childSid);
          if (this.identity && this.renderProfile) {
            applyChildTargetIdentity(
              this.#cdp,
              childSid,
              info.type as string,
              this.identity,
              this.renderProfile,
            );
          }
          if (this.#interceptsEveryRequest) {
            await Promise.all([
              this.armSocketGuard(childSid),
              this.#cdp.send("Fetch.enable", { patterns: this.fetchPatterns }, childSid),
            ]);
          }
          if (info.type === "shared_worker") {
            await this.#cdp.send("Target.setAutoAttach", WORKER_NESTED_AUTO_ATTACH, childSid).catch(() => {});
          }
          await this.#cdp.send("Runtime.runIfWaitingForDebugger", undefined, childSid);
        })
        .catch(() => {
          // Identity-only sessions must not strand a worker paused; with a vault or hooks, stay paused (fail closed).
          if (!this.#interceptsEveryRequest) {
            void this.#cdp.send("Runtime.runIfWaitingForDebugger", undefined, childSid).catch(() => {});
          }
        });
    });
    this.unsubscribers.push(off);
  }

  /** Best effort: a browser without flat iframe auto-attach just keeps cross-origin frames opaque. */
  private armFrameAutoAttach(sid: string): Promise<void> {
    return this.#cdp
      .send("Target.setAutoAttach", FRAME_AUTO_ATTACH, sid)
      .then(() => {})
      .catch(() => {});
  }

  /** Records out-of-process iframes under lease tabs (any policy) so snapshots and acts can reach them. */
  private installFrameTracking(): void {
    const offAttach = this.#cdp.on("Target.attachedToTarget", (params, parentSid) => {
      if (parentSid === undefined) return;
      if (
        !this.ownedSessions.has(parentSid) &&
        !this.#frames.has(parentSid) &&
        !this.#workerSessions.has(parentSid)
      ) {
        return;
      }
      const info = params.targetInfo as { type?: unknown; targetId?: unknown; url?: unknown } | undefined;
      const childSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
      const type = info?.type;
      if (!childSid || typeof type !== "string" || !FRAME_CHILD_TARGET_TYPES.has(type)) return;
      if (type === "worker") this.#workerSessions.add(childSid);
      if (type === "iframe" && typeof info?.targetId === "string") {
        this.#frames.set(childSid, {
          frameIndex: this.#nextFrameIndex++,
          frameId: info.targetId,
          sessionId: childSid,
          parentSessionId: parentSid,
          url: typeof info.url === "string" ? info.url : "",
        });
      }
      if (this.identity && this.renderProfile) {
        applyChildTargetIdentity(this.#cdp, childSid, type, this.identity, this.renderProfile);
      }
      if (this.#readOnly) return; // the read-only child guard arms (and releases) these sessions itself
      if (!this.#secretVault) {
        if (type === "iframe") {
          void this.armFrameAutoAttach(childSid).finally(() => {
            if (params.waitingForDebugger) {
              void this.#cdp.send("Runtime.runIfWaitingForDebugger", undefined, childSid).catch(() => {});
            }
          });
        } else if (type === "worker") {
          void this.#cdp
            .send("Target.setAutoAttach", WORKER_NESTED_AUTO_ATTACH, childSid)
            .catch(() => {})
            .finally(() => {
              if (params.waitingForDebugger) {
                void this.#cdp.send("Runtime.runIfWaitingForDebugger", undefined, childSid).catch(() => {});
              }
            });
        } else if (params.waitingForDebugger) {
          void this.#cdp.send("Runtime.runIfWaitingForDebugger", undefined, childSid).catch(() => {});
        }
        return;
      }
      // The child is paused (FRAME_AUTO_ATTACH): the tripwire must see its own requests from the first
      // one, not only its parent's. Dedicated workers' requests pause on the parent's Fetch, but their
      // sockets need their own rules. A failed arm leaves the child paused (fail closed).
      this.#childSessions.add(childSid);
      const arm: Array<Promise<unknown>> = [this.armSocketGuard(childSid)];
      if (type !== "worker") {
        arm.push(this.#cdp.send("Fetch.enable", { patterns: this.fetchPatterns }, childSid));
      }
      if (type === "iframe") arm.push(this.armFrameAutoAttach(childSid));
      else if (type === "worker") {
        arm.push(this.#cdp.send("Target.setAutoAttach", WORKER_NESTED_AUTO_ATTACH, childSid).catch(() => {}));
      }
      void Promise.all(arm).then(
        () => this.#cdp.send("Runtime.runIfWaitingForDebugger", undefined, childSid).catch(() => {}),
        () => {},
      );
    });
    const offDetach = this.#cdp.on("Target.detachedFromTarget", (params) => {
      if (typeof params.sessionId !== "string") return;
      this.#frames.delete(params.sessionId);
      this.#workerSessions.delete(params.sessionId);
      if (!this.#readOnly) {
        this.#childSessions.delete(params.sessionId);
        this.#socketRules.delete(params.sessionId);
        this.#networkEnabled.delete(params.sessionId);
      }
    });
    this.unsubscribers.push(offAttach, offDetach);
  }

  /** Answers every native JS dialog on a lease tab or frame so `alert`/`confirm`/`prompt` never hang an agent. */
  private installDialogHandler(): void {
    const off = this.#cdp.on("Page.javascriptDialogOpening", (params, sid) => {
      if (sid === undefined || (!this.ownedSessions.has(sid) && !this.#frames.has(sid))) return;
      void this.answerDialog(sid, params);
    });
    this.unsubscribers.push(off);
  }

  private async answerDialog(sid: string, params: Record<string, unknown>): Promise<void> {
    const rawType = String(params.type ?? "alert");
    const type: JavaScriptDialogType = DIALOG_TYPES.has(rawType)
      ? (rawType as JavaScriptDialogType)
      : "alert";
    const info: JavaScriptDialogInfo = {
      type,
      message: typeof params.message === "string" ? params.message : "",
      url: redactUrl(typeof params.url === "string" ? params.url : ""),
      ...(typeof params.defaultPrompt === "string" ? { defaultPrompt: params.defaultPrompt } : {}),
    };
    const policy = this.#dialogPolicy;
    let decision = defaultDialogDecision(type, policy === "accept" ? "accept" : "dismiss");
    if (typeof policy === "function") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const custom = await Promise.race([
          Promise.resolve().then(() => policy({ ...info })),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), DIALOG_HANDLER_TIMEOUT_MS);
          }),
        ]);
        if (custom && typeof custom.accept === "boolean") decision = custom;
      } catch {
        // a failing handler falls back to the default answer
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (this.closed) return;
    const promptText =
      decision.accept && type === "prompt" ? (decision.promptText ?? info.defaultPrompt ?? "") : undefined;
    try {
      await this.#cdp.send(
        "Page.handleJavaScriptDialog",
        { accept: decision.accept, ...(promptText !== undefined ? { promptText } : {}) },
        sid,
      );
    } catch {
      return; // already answered (another client, or the page navigated away)
    }
    this.#dialogEvents.push({
      ...info,
      handledAction: decision.accept ? "accepted" : "dismissed",
      timestampMs: Date.now(),
    });
    if (this.#dialogEvents.length > MAX_DIALOG_EVENTS) this.#dialogEvents.shift();
  }

  dialogEvents(): JavaScriptDialogEvent[] {
    return this.#dialogEvents.map((e) => ({ ...e }));
  }

  setDialogPolicy(policy: JavaScriptDialogPolicy): void {
    this.ensureOpen();
    this.assertMutationAllowed("setDialogPolicy");
    if (policy !== "dismiss" && policy !== "accept" && typeof policy !== "function") {
      throw new TypeError('dialog policy must be "dismiss", "accept", or a function');
    }
    this.#dialogPolicy = policy;
  }

  private frameByIndex(frameIndex: number): FrameRecord {
    for (const frame of this.#frames.values()) if (frame.frameIndex === frameIndex) return frame;
    throw new Error(`unknown cross-origin frame index ${frameIndex}`);
  }

  /** Border and content boxes of `frame`'s `<iframe>` in its parent's viewport (optionally scrolled into view). */
  private async frameOwnerBoxes(
    frame: FrameRecord,
    scroll: boolean,
  ): Promise<{ border: ReturnType<typeof quadRect>; content: ReturnType<typeof quadRect> }> {
    const owner = await this.#cdp.send<{ backendNodeId?: number }>(
      "DOM.getFrameOwner",
      { frameId: frame.frameId },
      frame.parentSessionId,
    );
    if (typeof owner.backendNodeId !== "number") throw new Error("frame owner not found");
    if (scroll) {
      await this.#cdp
        .send("DOM.scrollIntoViewIfNeeded", { backendNodeId: owner.backendNodeId }, frame.parentSessionId)
        .catch(() => {});
    }
    const box = await this.#cdp.send<{ model?: { border?: Quad; content?: Quad } }>(
      "DOM.getBoxModel",
      { backendNodeId: owner.backendNodeId },
      frame.parentSessionId,
    );
    return { border: quadRect(box.model?.border), content: quadRect(box.model?.content) };
  }

  /** The tab session a frame ultimately belongs to. */
  private frameTabSession(frame: FrameRecord): string {
    let sid = frame.parentSessionId;
    for (let depth = 0; depth < 16; depth++) {
      const parent = this.#frames.get(sid);
      if (!parent) return sid;
      sid = parent.parentSessionId;
    }
    return sid;
  }

  /** Cross-origin frames under the active tab. */
  async listFrameTargets(): Promise<FrameTargetInfo[]> {
    this.ensureOpen();
    const indexBySession = new Map([...this.#frames.values()].map((f) => [f.sessionId, f.frameIndex]));
    const active = [...this.#frames.values()].filter((f) => this.frameTabSession(f) === this.sessionId);
    return Promise.all(
      active.map(async (frame) => {
        const boxes = await this.frameOwnerBoxes(frame, false).catch(() => null);
        const parentFrameIndex = indexBySession.get(frame.parentSessionId);
        return {
          frameIndex: frame.frameIndex,
          url: redactUrl(frame.url),
          ...(parentFrameIndex !== undefined ? { parentFrameIndex } : {}),
          ...(boxes?.border ? { ownerRect: boxes.border } : {}),
        };
      }),
    );
  }

  async evaluateIsolatedInFrame<T = unknown>(frameIndex: number, expression: string): Promise<T> {
    this.ensureOpen();
    this.assertMutationAllowed("evaluateIsolated");
    const frame = this.frameByIndex(frameIndex);
    return this.#cdp.evaluateIsolated<T>(frame.sessionId, expression, frame.frameId);
  }

  async frameViewportOrigin(frameIndex: number): Promise<{ x: number; y: number }> {
    this.ensureOpen();
    const chain: FrameRecord[] = [];
    for (let frame: FrameRecord | undefined = this.frameByIndex(frameIndex); frame; ) {
      chain.unshift(frame);
      frame = this.#frames.get(frame.parentSessionId);
      if (chain.length > 8) throw new Error("cross-origin frame chain too deep");
    }
    let x = 0;
    let y = 0;
    for (const frame of chain) {
      const { content } = await this.frameOwnerBoxes(frame, true);
      if (!content) throw new Error(`cross-origin frame ${frame.frameIndex} has no layout box`);
      x += content.x;
      y += content.y;
    }
    return { x, y };
  }

  async setFileInputFiles(
    elementExpression: string,
    files: readonly string[],
    frameIndex?: number,
  ): Promise<boolean> {
    this.ensureOpen();
    this.assertMutationAllowed("DOM.setFileInputFiles");
    const frame = frameIndex === undefined ? undefined : this.frameByIndex(frameIndex);
    const sessionId = frame?.sessionId ?? this.sessionId;
    const frameId = frame?.frameId ?? this.mainFrameId ?? (await this.#cdp.getMainFrameId(sessionId));
    const evaluate = async () =>
      this.#cdp.send<{ result?: { objectId?: string; subtype?: string } }>(
        "Runtime.evaluate",
        {
          expression: elementExpression,
          contextId: await this.#cdp.getOrCreateIsolatedWorld(sessionId, frameId),
          returnByValue: false,
        },
        sessionId,
      );
    const evaluated = await evaluate().catch((error: unknown) => {
      // A navigation discards the cached isolated world; recreate it once.
      if (!(error instanceof CdpProtocolError && error.message.includes("Cannot find context"))) throw error;
      this.#cdp.clearIsolatedWorlds(sessionId);
      return evaluate();
    });
    const objectId = evaluated.result?.subtype === "node" ? evaluated.result.objectId : undefined;
    if (!objectId) return false;
    try {
      await this.#cdp.send("DOM.setFileInputFiles", { files: [...files], objectId }, sessionId);
      return true;
    } finally {
      void this.#cdp.send("Runtime.releaseObject", { objectId }, sessionId).catch(() => {});
    }
  }

  private async handleRequestStage(
    sid: string,
    requestId: string,
    req: PausedRequest | undefined,
    resourceType: ResourceType,
    networkId: string | undefined,
  ): Promise<void> {
    const rawUrl = req?.url ?? "";
    const parsed = rawUrl ? parseTargetUrl(rawUrl) : null;
    const refuse = (blockedReason: string, errorReason = "BlockedByClient"): void => {
      this.pushCdpReceipt({
        requestId,
        leaseId: this.leaseId,
        generation: this.generation,
        method: req?.method ?? "GET",
        url: redactUrl(rawUrl),
        origin: parsed?.origin ?? "",
        host: parsed?.hostname ?? "",
        resourceType,
        allowed: false,
        blockedReason,
        bytesSent: 0,
        bytesReceived: 0,
        startedAtMs: Date.now(),
        durationMs: 0,
        requestHeaders: redactHeaders(req?.headers ?? {}),
        responseHeaders: {},
      });
      this.resolvePaused(sid, requestId, "Fetch.failRequest", { errorReason });
    };
    // Secrets can be registered after a page loads: refresh this session's socket rules before it proceeds.
    if (this.#secretVault) await this.armSocketGuard(sid);
    const exfil = await this.inspectPausedRequest(sid, req, networkId);
    if (this.closed) return;
    if (exfil) {
      refuse(
        exfil.encoding === "unscannable" ? "exfiltration_unscannable_body" : "exfiltration_blocked",
        "AccessDenied",
      );
      try {
        this.#onExfilAttempt?.(exfil);
      } catch {
        // an observer failure must never reopen the request
      }
      return;
    }
    if (this.#readOnly && !READ_ONLY_EGRESS_METHODS.has((req?.method ?? "GET").toUpperCase())) {
      refuse(READ_ONLY_EGRESS_BLOCKED, "AccessDenied");
      return;
    }
    if (this.stripTypes.has(resourceType)) {
      if (resourceType === "image" || resourceType === "media" || resourceType === "font") {
        this.broker.recordExternalStripped(resourceType);
      }
      refuse("asset_stripped");
      return;
    }
    const hook = this.requestHook;
    if (!hook || !parsed) {
      this.resolvePaused(sid, requestId, "Fetch.continueRequest");
      return;
    }
    const validation = await resolveAndValidateTarget(
      parsed,
      this.egressPolicy,
      parsed.protocol === "https:",
    );
    if (!validation.allowed) {
      refuse(validation.reason);
      return;
    }
    let decision: RequestHookDecision;
    try {
      decision = await hook({
        url: rawUrl,
        method: req?.method ?? "GET",
        resourceType,
        headers: { ...req?.headers },
      });
    } catch {
      decision = { kind: "block", reason: "hook_error" };
    }
    if (this.closed) return;
    switch (decision.kind) {
      case "continue":
        this.resolvePaused(sid, requestId, "Fetch.continueRequest");
        return;
      case "block":
        refuse(decision.reason ? `hook_blocked: ${decision.reason}` : "hook_blocked");
        return;
      case "setHeaders":
        this.resolvePaused(sid, requestId, "Fetch.continueRequest", {
          headers: mergeHookHeaders(req?.headers ?? {}, decision.headers ?? {}),
        });
        return;
      case "fulfill": {
        if (!Number.isInteger(decision.status) || decision.status < 100 || decision.status > 599) {
          refuse("hook_invalid_fulfill_status");
          return;
        }
        const responseHeaders = Object.entries(decision.headers ?? {})
          .filter(([name]) => !HOOK_FORBIDDEN_HEADER.test(name))
          .map(([name, value]) => ({ name, value: String(value) }));
        const body =
          typeof decision.body === "string"
            ? Buffer.from(decision.body, "utf8")
            : decision.body instanceof Uint8Array
              ? Buffer.from(decision.body)
              : Buffer.alloc(0);
        this.resolvePaused(sid, requestId, "Fetch.fulfillRequest", {
          responseCode: decision.status,
          responseHeaders,
          body: body.toString("base64"),
        });
        return;
      }
      default:
        refuse("hook_invalid_decision");
    }
  }

  /**
   * Scans a paused request (URL, headers, and the whole body) for out-of-scope vault secrets. A body that
   * cannot be read in full (a file- or blob-backed entry, or a failed `getRequestPostData`) fails closed.
   */
  private async inspectPausedRequest(
    sid: string,
    req: PausedRequest | undefined,
    networkId: string | undefined,
  ): Promise<ExfilAttemptEvent | null> {
    const vault = this.#secretVault;
    if (!vault || vault.size === 0 || !req?.url) return null;
    const headersOnly = (): ExfilAttemptEvent | null =>
      vault.inspectOutbound({ url: req.url ?? "", ...(req.headers ? { headers: req.headers } : {}) }) ??
      vault.unscannableBody(req.url ?? "");
    const entries = req.postDataEntries ?? [];
    // An entry without inline bytes is file- or blob-backed: its contents never reach this scan.
    if (entries.some((e) => typeof e.bytes !== "string")) return headersOnly();
    let body: string | Uint8Array | undefined =
      entries.length > 0
        ? Buffer.concat(entries.map((e) => Buffer.from(e.bytes ?? "", "base64")))
        : req.postData;
    if (body === undefined && req.hasPostData) {
      const fetched = networkId
        ? await this.#cdp
            .send<{ postData?: string; base64Encoded?: boolean }>(
              "Network.getRequestPostData",
              { requestId: networkId },
              sid,
            )
            .catch(() => null)
        : null;
      if (typeof fetched?.postData !== "string") return headersOnly();
      body = fetched.base64Encoded ? Buffer.from(fetched.postData, "base64") : fetched.postData;
    }
    return vault.inspectOutbound({
      url: req.url,
      ...(req.headers ? { headers: req.headers } : {}),
      ...(body !== undefined ? { body } : {}),
    });
  }

  /** Resolves a paused request; if Chrome rejects the command, fail it rather than leave it hung. */
  private resolvePaused(
    sid: string,
    requestId: string,
    method: "Fetch.continueRequest" | "Fetch.continueResponse" | "Fetch.fulfillRequest" | "Fetch.failRequest",
    params: Record<string, unknown> = {},
  ): void {
    void this.#cdp.send(method, { requestId, ...params }, sid).catch((error: unknown) => {
      if (error instanceof CdpConnectionClosedError || method === "Fetch.failRequest") return;
      return this.#cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sid).catch(() => {});
    });
  }

  private installFetchInterceptor(): void {
    if (this.fetchInterceptorInstalled) return;
    this.fetchInterceptorInstalled = true;
    const blockOffsiteHttpsRedirects = !this.egressPolicy.followOffsiteRedirects;
    const off = this.#cdp.on("Fetch.requestPaused", (params, eventSid) => {
      if (eventSid === undefined) return;
      if (!this.ownedSessions.has(eventSid) && !this.#childSessions.has(eventSid)) return;
      const sid: string = eventSid;
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      if (!requestId) return;
      const req = params.request as PausedRequest | undefined;
      const rawUrl = req?.url ?? "";
      const safeUrl = redactUrl(rawUrl);
      const parsed = rawUrl ? parseTargetUrl(rawUrl) : null;
      const resourceType = mapCdpResourceType(params.resourceType);

      const isResponseStage =
        typeof params.responseStatusCode === "number" || typeof params.responseErrorReason === "string";

      if (!isResponseStage) {
        const networkId = typeof params.networkId === "string" ? params.networkId : undefined;
        this.handleRequestStage(sid, requestId, req, resourceType, networkId).catch(() => {
          this.resolvePaused(sid, requestId, "Fetch.failRequest", { errorReason: "BlockedByClient" });
        });
        return;
      }

      if (typeof params.responseErrorReason === "string") {
        void this.#cdp
          .send("Fetch.failRequest", { requestId, errorReason: params.responseErrorReason }, sid)
          .catch(() => {});
        return;
      }

      const status = typeof params.responseStatusCode === "number" ? params.responseStatusCode : 200;
      const isRedirect = status >= 300 && status < 400;
      if (blockOffsiteHttpsRedirects && isRedirect && rawUrl.startsWith("https:")) {
        const headerList = Array.isArray(params.responseHeaders)
          ? (params.responseHeaders as Array<{ name?: string; value?: string }>)
          : [];
        const responseHeadersMap: Record<string, string> = {};
        let locationValue: string | undefined;
        for (const h of headerList) {
          if (typeof h?.name !== "string" || typeof h?.value !== "string") continue;
          const lower = h.name.toLowerCase();
          responseHeadersMap[lower] = h.value;
          if (lower === "location") locationValue = h.value;
        }
        if (locationValue && parsed) {
          let redirectUrl: URL | null = null;
          try {
            redirectUrl = new URL(locationValue, rawUrl);
          } catch {
            redirectUrl = null;
          }
          const redirectTarget = redirectUrl ? parseTargetUrl(redirectUrl.toString()) : null;
          const blockReason = !redirectTarget
            ? "offsite_redirect_invalid"
            : redirectTarget.origin !== parsed.origin
              ? "offsite_redirect_blocked"
              : null;
          if (blockReason) {
            if (resourceType === "document" && sid === this.sessionId) {
              this.blockedNavRedirectReason = blockReason;
            }
            this.pushCdpReceipt({
              requestId,
              leaseId: this.leaseId,
              generation: this.generation,
              method: req?.method ?? "GET",
              url: safeUrl,
              origin: parsed.origin,
              host: parsed.hostname,
              resourceType,
              status: 403,
              allowed: false,
              blockedReason: blockReason,
              bytesSent: 0,
              bytesReceived: 0,
              startedAtMs: Date.now(),
              durationMs: 0,
              requestHeaders: redactHeaders(req?.headers ?? {}),
              responseHeaders: redactHeaders(responseHeadersMap),
            });
            void this.#cdp
              .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sid)
              .catch(() => {});
            return;
          }
        }
      }

      void this.#cdp.send("Fetch.continueResponse", { requestId }, sid).catch(() => {});
    });
    this.unsubscribers.push(off);
  }

  private installNetworkListeners(): void {
    const offFrameNav = this.#cdp.on("Page.frameNavigated", (params, sid) => {
      if (sid !== this.sessionId) return;
      const frame = params.frame as { id?: string; parentId?: string } | undefined;
      if (frame?.id && !frame.parentId) {
        this.mainFrameId = frame.id;
      }
    });
    const offReq = this.#cdp.on("Network.requestWillBeSent", (params, sid) => {
      if (sid === undefined || !this.ownedSessions.has(sid)) return;
      const requestId = String(params.requestId ?? "");
      const req = params.request as
        | { url?: string; method?: string; headers?: Record<string, string> }
        | undefined;
      if (!requestId || !req?.url) return;
      const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
      const parsed = parseTargetUrl(req.url);
      const safeUrl = redactUrl(req.url);
      const resourceType = mapCdpResourceType(params.type);

      if (!this.egressPolicy.followOffsiteRedirects && params.redirectResponse) {
        const redirectRes = params.redirectResponse as { url?: string } | undefined;
        const fromParsed = redirectRes?.url ? parseTargetUrl(redirectRes.url) : null;
        if (fromParsed && parsed && fromParsed.origin !== parsed.origin) {
          if (resourceType === "document" && sid === this.sessionId) {
            this.blockedNavRedirectReason = "offsite_redirect_blocked";
            void this.#cdp.send("Page.stopLoading", undefined, sid).catch(() => {});
          }
          this.pushCdpReceipt({
            requestId: `${requestId}-redirect`,
            leaseId: this.leaseId,
            generation: this.generation,
            method: req.method ?? "GET",
            url: redactUrl(redirectRes?.url ?? req.url),
            origin: fromParsed.origin,
            host: fromParsed.hostname,
            resourceType,
            status: 403,
            allowed: false,
            blockedReason: "offsite_redirect_blocked",
            bytesSent: 0,
            bytesReceived: 0,
            startedAtMs: Date.now(),
            durationMs: 0,
            requestHeaders: redactHeaders(req.headers ?? {}),
            responseHeaders: {},
          });
        }
      }

      if (this.inFlight.size >= MAX_INFLIGHT_REQUESTS && !this.inFlight.has(requestId)) {
        this.inFlightOverflow += 1;
        return;
      }
      this.inFlight.set(requestId, {
        requestId,
        ...(frameId ? { frameId } : {}),
        method: req.method ?? "GET",
        url: safeUrl,
        origin: parsed?.origin ?? "",
        host: parsed?.hostname ?? "",
        resourceType,
        startedAtMs: Date.now(),
        requestHeaders: redactHeaders(req.headers ?? {}),
        responseHeaders: {},
      });
    });
    const offRes = this.#cdp.on("Network.responseReceived", (params, sid) => {
      if (sid === undefined || !this.ownedSessions.has(sid)) return;
      const requestId = String(params.requestId ?? "");
      const tracked = this.inFlight.get(requestId);
      const res = params.response as
        | { status?: number; headers?: Record<string, string>; mimeType?: string }
        | undefined;
      if (!res) return;
      const frameId = typeof params.frameId === "string" ? params.frameId : tracked?.frameId;
      const resourceType = tracked?.resourceType ?? mapCdpResourceType(params.type);
      if (tracked) {
        tracked.status = res.status;
        tracked.responseHeaders = redactHeaders(res.headers ?? {});
        tracked.contentType = res.mimeType;
      }
      const isMainFrame =
        sid === this.sessionId && (!this.mainFrameId || !frameId || frameId === this.mainFrameId);
      if (resourceType === "document" && typeof res.status === "number" && isMainFrame) {
        this.lastMainDocumentStatus = res.status;
        this.lastMainDocumentHeaders = redactHeaders(res.headers ?? {});
      }
    });
    const offDone = this.#cdp.on("Network.loadingFinished", (params, sid) => {
      if (sid === undefined || !this.ownedSessions.has(sid)) return;
      const requestId = String(params.requestId ?? "");
      const tracked = this.inFlight.get(requestId);
      if (!tracked) return;
      this.inFlight.delete(requestId);
      const bytesReceived = typeof params.encodedDataLength === "number" ? params.encodedDataLength : 0;
      this.cdpBytes[tracked.resourceType] += bytesReceived;
      this.pushCdpReceipt({
        requestId,
        leaseId: this.leaseId,
        generation: this.generation,
        method: tracked.method,
        url: tracked.url,
        origin: tracked.origin,
        host: tracked.host,
        resourceType: tracked.resourceType,
        ...(tracked.status !== undefined ? { status: tracked.status } : {}),
        allowed: true,
        bytesSent: 0,
        bytesReceived,
        startedAtMs: tracked.startedAtMs,
        durationMs: Math.max(0, Date.now() - tracked.startedAtMs),
        requestHeaders: tracked.requestHeaders,
        responseHeaders: tracked.responseHeaders,
        ...(tracked.contentType
          ? { bodyMeta: { contentType: tracked.contentType, contentLength: bytesReceived } }
          : {}),
      });
    });
    const offFail = this.#cdp.on("Network.loadingFailed", (params, sid) => {
      if (sid === undefined || !this.ownedSessions.has(sid)) return;
      const requestId = String(params.requestId ?? "");
      const tracked = this.inFlight.get(requestId);
      if (!tracked) return;
      this.inFlight.delete(requestId);
      const errorText = typeof params.errorText === "string" ? params.errorText : "network_error";
      this.pushCdpReceipt({
        requestId,
        leaseId: this.leaseId,
        generation: this.generation,
        method: tracked.method,
        url: tracked.url,
        origin: tracked.origin,
        host: tracked.host,
        resourceType: tracked.resourceType,
        allowed: false,
        blockedReason: errorText,
        bytesSent: 0,
        bytesReceived: 0,
        startedAtMs: tracked.startedAtMs,
        durationMs: Math.max(0, Date.now() - tracked.startedAtMs),
        requestHeaders: tracked.requestHeaders,
        responseHeaders: tracked.responseHeaders,
      });
    });
    const offDetached = this.#cdp.on("Target.detachedFromTarget", (params) => {
      const detached = typeof params.sessionId === "string" ? params.sessionId : undefined;
      if (!detached || detached === this.sessionId || !this.ownedSessions.has(detached)) return;
      this.ownedSessions.delete(detached);
      for (const [targetId, sid] of this.tabSessions) {
        if (sid === detached) this.tabSessions.delete(targetId);
      }
    });

    this.unsubscribers.push(offFrameNav, offReq, offRes, offDone, offFail, offDetached);
  }

  getLastMainDocumentStatus(): number | undefined {
    return this.lastMainDocumentStatus;
  }

  getLastMainDocumentHeaders(): Record<string, string> | undefined {
    return this.lastMainDocumentHeaders ? { ...this.lastMainDocumentHeaders } : undefined;
  }

  get isClosed(): boolean {
    return this.closed || this.closing;
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      try {
        listener();
      } catch {}
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  assertControlActive(): void {
    this.ensureOpen();
  }

  assertControlMutation(verb: string): void {
    this.ensureOpen();
    this.assertMutationAllowed(verb);
  }

  private evalInternalReadOnly<T = unknown>(expression: string): Promise<T> {
    this.ensureOpen();
    return this.evalInMainFrame<T>(expression);
  }

  /** Isolated eval in the active tab's main frame, reusing the tracked frame id instead of a `Page.getFrameTree` per call. */
  private async evalInMainFrame<T>(expression: string): Promise<T> {
    const sessionId = this.sessionId;
    let frameId = this.mainFrameId;
    if (!frameId) {
      frameId = await this.#cdp.getMainFrameId(sessionId);
      if (this.sessionId === sessionId) this.mainFrameId ??= frameId;
    }
    try {
      return await this.#cdp.evaluateIsolated<T>(sessionId, expression, frameId);
    } catch (error) {
      // A stale frame id fails at world creation, before the expression runs, so re-resolving is safe.
      if (!(error instanceof CdpProtocolError && error.method === "Page.createIsolatedWorld")) throw error;
      if (this.sessionId === sessionId && this.mainFrameId === frameId) this.mainFrameId = undefined;
      return this.#cdp.evaluateIsolated<T>(sessionId, expression);
    }
  }

  private dispatchGuardedCdp<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options: GuardedCdpSendOptions = {},
  ): Promise<T> {
    this.ensureOpen();
    const isReadOnlyMethod = GUARDED_READ_ONLY_CDP_METHODS.has(method);
    if (!isReadOnlyMethod) {
      this.assertMutationAllowed(method);
    }

    const scope = options.scope ?? "session";
    if (scope === "browser") {
      if (
        (this.role === "observer" || this.capability === "read") &&
        !GUARDED_READ_ONLY_BROWSER_METHODS.has(method)
      ) {
        this.assertMutationAllowed(method);
      }
      return this.#cdp.send<T>(method, params);
    }

    if (
      (this.role === "observer" || this.capability === "read") &&
      options.sessionId !== undefined &&
      !this.ownedSessions.has(options.sessionId)
    ) {
      throw new ControlAuthError(
        this.role === "observer" ? "observer_mutation_forbidden" : "capability_exceeded",
        this.leaseId,
        "read-only/observer control cannot target another CDP session",
      );
    }

    const targetSessionId = options.sessionId ?? this.sessionId;
    // Disabling Network drops the socket rules (and they never apply while it is off): keep it enabled.
    if (method === "Network.disable") {
      // With a vault, secrets can arrive at any moment and their socket rules need the domain on.
      if (this.#socketGuardActive || this.#secretVault) {
        return this.ensureNetworkEnabled(targetSessionId).then(() => ({}) as T);
      }
      this.#networkEnabled.delete(targetSessionId);
    }
    const allowRawRuntimeEnable =
      this.role === "owner" && this.capability !== "read" && options.allowRawRuntimeEnable === true;

    const sent = this.#cdp.send<T>(method, params, {
      sessionId: targetSessionId,
      ...(allowRawRuntimeEnable ? { allowRawRuntimeEnable: true } : {}),
    });
    if (method !== "Network.enable") return sent;
    return sent.then((result) => {
      this.#networkEnabled.add(targetSessionId);
      return result;
    });
  }

  private subscribeGuardedEvents(
    handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
    options: {
      method?: string;
      sessionOnly?: boolean;
      onInactive?: () => void;
    } = {},
  ): () => void {
    this.ensureOpen();
    let active = true;
    let rawOff: () => void = () => {};
    const wrapped = (method: string, params: Record<string, unknown>, sid?: string): void => {
      if (!active) return;
      if (options.sessionOnly && sid !== this.sessionId) return;
      try {
        this.ensureOpen();
      } catch {
        unsubscribe();
        options.onInactive?.();
        return;
      }
      handler(method, params, sid);
    };
    if (options.method) {
      const eventMethod = options.method;
      rawOff = this.#cdp.on(eventMethod, (params, sid) => {
        wrapped(eventMethod, params, sid);
      });
    } else {
      rawOff = this.#cdp.onAnyEvent((method, params, sid) => {
        wrapped(method, params, sid);
      });
    }
    const unsubscribe = (): void => {
      if (!active) return;
      active = false;
      rawOff();
    };
    this.unsubscribers.push(unsubscribe);
    return unsubscribe;
  }

  private runReadOnlyProbe<T = unknown>(probe: ReadOnlyDomProbe): Promise<T> {
    this.ensureOpen();
    return this.evalInMainFrame<T>(buildReadOnlyProbeExpression(probe));
  }

  private createGuardedBridge(): GuardedControlBridge {
    const self = this;
    return {
      get sessionId(): string {
        return self.sessionId;
      },
      deadlineMs: this.deadlineMs,
      browserVersion: this.readiness.engineVersion,
      userAgent: this.userAgent,
      get isClosed(): boolean {
        return self.isClosed || self.#cdp.isClosed;
      },
      assertControlActive: () => this.assertControlActive(),
      assertControlMutation: (verb: string) => this.assertControlMutation(verb),
      onClose: (listener: () => void) => this.onClose(listener),
      onActiveTabChange: (listener) => {
        this.activeTabListeners.add(listener);
        return () => this.activeTabListeners.delete(listener);
      },
      listTabs: () => this.listTabs(),
      openTab: (url) => this.openTab(url),
      switchTab: (targetId) => this.switchTab(targetId),
      closeTab: (targetId) => this.closeTab(targetId),
      dispatchGuardedCdp: <T extends Record<string, unknown> = Record<string, unknown>>(
        method: string,
        params?: Record<string, unknown>,
        options?: GuardedCdpSendOptions,
      ) => this.dispatchGuardedCdp<T>(method, params, options),
      subscribeGuardedEvents: (handler, options) => this.subscribeGuardedEvents(handler, options),
      runReadOnlyProbe: <T = unknown>(probe: ReadOnlyDomProbe) => this.runReadOnlyProbe<T>(probe),
      getLastMainDocumentStatus: () => this.getLastMainDocumentStatus(),
      getLastMainDocumentHeaders: () => this.getLastMainDocumentHeaders(),
      get screencast(): SharedScreencast {
        self.#screencast ??= new SharedScreencast(this);
        return self.#screencast;
      },
    };
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error(`BrowserControl for lease ${this.leaseId} is closed`);
    }
    this.assertActive();
  }

  private assertMutationAllowed(verb: string): void {
    if (this.role === "observer") {
      throw new ControlAuthError(
        "observer_mutation_forbidden",
        this.leaseId,
        `observer role cannot execute mutating verb "${verb}"`,
      );
    }
    if (this.capability === "read") {
      throw new ControlAuthError(
        "capability_exceeded",
        this.leaseId,
        `read-only capability cannot execute mutating verb "${verb}"`,
      );
    }
  }

  async navigate(url: string, options: NavigateOptions = {}): Promise<NavigateResult> {
    this.ensureOpen();
    this.assertMutationAllowed("navigate");
    if (options.signal?.aborted) {
      throw Object.assign(new Error("navigation_aborted"), { code: "aborted" });
    }
    const actionId = randomUUID();
    const startedAtMs = Date.now();
    const startedPerf = performance.now();

    const parsed = parseTargetUrl(url);
    if (!parsed) {
      return this.recordNavFailure(actionId, url, startedAtMs, startedPerf, "egress_refused", "invalid_url");
    }

    const validation = await resolveAndValidateTarget(
      parsed,
      this.egressPolicy,
      parsed.protocol === "https:",
    );
    if (options.signal?.aborted) {
      throw Object.assign(new Error("navigation_aborted"), { code: "aborted" });
    }
    if (!validation.allowed) {
      return this.recordNavFailure(
        actionId,
        url,
        startedAtMs,
        startedPerf,
        "egress_refused",
        validation.reason,
      );
    }

    const remainingMs = Math.max(1, this.deadlineMs - Date.now());
    const timeoutMs = Math.min(options.timeoutMs ?? 15_000, remainingMs);
    const waitUntil = options.waitUntil ?? "load";
    const eventName =
      waitUntil === "domcontentloaded"
        ? "Page.domContentEventFired"
        : waitUntil === "load"
          ? "Page.loadEventFired"
          : null;

    this.lastMainDocumentStatus = undefined;
    this.blockedNavRedirectReason = undefined;
    const brokerReceiptOffset = this.broker.getReceipts().length;
    const eventAbort = new AbortController();
    const onExternalAbort = () => {
      eventAbort.abort();
    };
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (options.signal?.aborted) {
      eventAbort.abort();
    }
    const eventPromise = eventName
      ? this.#cdp.waitForEvent(
          eventName,
          (_params, sid) => sid === this.sessionId,
          timeoutMs,
          eventAbort.signal,
        )
      : null;
    eventPromise?.catch(() => {});

    let nav: { frameId: string; errorText?: string };
    try {
      nav = await this.#cdp.send<{ frameId: string; errorText?: string }>(
        "Page.navigate",
        { url },
        this.sessionId,
        { timeoutMs, ...(options.signal ? { signal: options.signal } : {}) },
      );
    } catch (error) {
      options.signal?.removeEventListener("abort", onExternalAbort);
      eventAbort.abort();
      if (options.signal?.aborted && !this.#cdp.isClosed && !this.closed) {
        await this.#cdp
          .send("Page.stopLoading", undefined, this.sessionId, { timeoutMs: 500 })
          .catch(() => {});
      }
      const msg = error instanceof Error ? error.message : String(error);
      return this.recordNavFailure(
        actionId,
        url,
        startedAtMs,
        startedPerf,
        "action_unknown_after_dispatch",
        options.signal?.aborted ? `navigation_aborted: ${msg}` : `control_broken_after_dispatch: ${msg}`,
      );
    }

    if (nav.frameId) {
      this.mainFrameId = nav.frameId;
    }

    if (nav.errorText) {
      options.signal?.removeEventListener("abort", onExternalAbort);
      eventAbort.abort();
      const blockedReason = this.blockedNavRedirectReason;
      if (blockedReason) {
        return this.recordNavFailure(
          actionId,
          url,
          startedAtMs,
          startedPerf,
          "egress_refused",
          blockedReason,
        );
      }

      const recentBrokerFailures = this.broker
        .getReceipts()
        .slice(brokerReceiptOffset)
        .filter((r) => !r.allowed && r.blockedReason);
      const upstreamProxyFailure = [...recentBrokerFailures]
        .reverse()
        .find((r) => r.blockedReason?.startsWith("upstream_proxy_"));
      const policyRefusal = [...recentBrokerFailures]
        .reverse()
        .find((r) => r.status === 403 || r.status === 413);

      if (upstreamProxyFailure?.blockedReason) {
        return this.recordNavFailure(
          actionId,
          url,
          startedAtMs,
          startedPerf,
          "action_failed",
          `upstream_proxy_failed: ${upstreamProxyFailure.blockedReason} (${nav.errorText})`,
        );
      }
      if (policyRefusal?.blockedReason) {
        return this.recordNavFailure(
          actionId,
          url,
          startedAtMs,
          startedPerf,
          "egress_refused",
          policyRefusal.blockedReason,
        );
      }
      if (
        this.broker.hasUpstreamProxy &&
        (nav.errorText.includes("TUNNEL_CONNECTION_FAILED") ||
          nav.errorText.includes("ERR_PROXY_CONNECTION_FAILED"))
      ) {
        return this.recordNavFailure(
          actionId,
          url,
          startedAtMs,
          startedPerf,
          "action_failed",
          `upstream_proxy_failed (${nav.errorText})`,
        );
      }
      const outcome: TerminalOutcome = nav.errorText.includes("ERR_BLOCKED_BY_CLIENT")
        ? "egress_refused"
        : "source_blocked";
      return this.recordNavFailure(actionId, url, startedAtMs, startedPerf, outcome, nav.errorText);
    }

    if (eventPromise) {
      try {
        await eventPromise;
      } catch (error) {
        if (options.signal?.aborted) {
          if (!this.#cdp.isClosed && !this.closed) {
            await this.#cdp
              .send("Page.stopLoading", undefined, this.sessionId, { timeoutMs: 500 })
              .catch(() => {});
          }
          const msg = error instanceof Error ? error.message : String(error);
          return this.recordNavFailure(
            actionId,
            url,
            startedAtMs,
            startedPerf,
            "action_unknown_after_dispatch",
            `navigation_aborted: ${msg}`,
          );
        }
        if (this.blockedNavRedirectReason) {
          return this.recordNavFailure(
            actionId,
            url,
            startedAtMs,
            startedPerf,
            "egress_refused",
            this.blockedNavRedirectReason,
          );
        }
        if (this.#cdp.isClosed || this.closed) {
          const msg = error instanceof Error ? error.message : String(error);
          return this.recordNavFailure(
            actionId,
            url,
            startedAtMs,
            startedPerf,
            "action_unknown_after_dispatch",
            `control_broken_after_dispatch: ${msg}`,
          );
        }
        throw error;
      } finally {
        options.signal?.removeEventListener("abort", onExternalAbort);
      }
    } else {
      options.signal?.removeEventListener("abort", onExternalAbort);
    }

    if (this.blockedNavRedirectReason) {
      return this.recordNavFailure(
        actionId,
        url,
        startedAtMs,
        startedPerf,
        "egress_refused",
        this.blockedNavRedirectReason,
      );
    }

    const finalUrl = await this.evalInternalReadOnly<string>("location.href");
    const finalParsed = parseTargetUrl(finalUrl);
    if (!this.egressPolicy.followOffsiteRedirects && finalParsed && finalParsed.origin !== parsed.origin) {
      return this.recordNavFailure(
        actionId,
        url,
        startedAtMs,
        startedPerf,
        "egress_refused",
        "offsite_redirect_blocked",
      );
    }
    const navMs = Math.round(performance.now() - startedPerf);
    const status = this.lastMainDocumentStatus;
    let outcome: TerminalOutcome = "ok";
    if (status === 403 || status === 429) {
      outcome = "source_blocked";
    }
    this.lastTerminalOutcome = outcome;

    const receipt: ActionReceipt = {
      actionId,
      leaseId: this.leaseId,
      generation: this.generation,
      verb: "navigate",
      startedAtMs,
      durationMs: navMs,
      outcome,
      url: redactUrl(finalUrl),
      ...(status !== undefined ? { httpStatus: status } : {}),
    };
    this.actions.push(receipt);

    return {
      receipt,
      url: finalUrl,
      finalUrl,
      ...(status !== undefined ? { status } : {}),
      navMs,
    };
  }

  private recordNavFailure(
    actionId: string,
    url: string,
    startedAtMs: number,
    startedPerf: number,
    outcome: TerminalOutcome,
    detail: string,
  ): NavigateResult {
    const navMs = Math.round(performance.now() - startedPerf);
    this.lastTerminalOutcome = outcome;
    const refused = outcome === "egress_refused";
    const receipt: ActionReceipt = {
      actionId,
      leaseId: this.leaseId,
      generation: this.generation,
      verb: "navigate",
      startedAtMs,
      durationMs: navMs,
      outcome,
      url: redactUrl(url),
      detail: refused ? formatEgressRefusedMessage(redactUrl(url), detail) : detail,
      ...(refused ? { refusalReason: detail } : {}),
    };
    this.actions.push(receipt);
    return { receipt, url, finalUrl: url, navMs };
  }

  async evaluateIsolated<T = unknown>(expression: string): Promise<T> {
    this.ensureOpen();
    this.assertMutationAllowed("evaluateIsolated");
    return this.evalInMainFrame<T>(expression);
  }

  async waitForSelector(selector: string, timeoutMs = 10_000): Promise<boolean> {
    this.ensureOpen();
    const deadline = Math.min(Date.now() + timeoutMs, this.deadlineMs);
    const expr = `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
    while (Date.now() <= deadline) {
      const found = await this.evalInternalReadOnly<boolean>(expr);
      if (found) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  async queryText(selector: string): Promise<string | null> {
    this.ensureOpen();
    const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.textContent : null; })()`;
    return this.evalInternalReadOnly<string | null>(expr);
  }

  /** Page targets in this lease's browser context; the attached one is `active`. */
  async listTabs(): Promise<TabInfo[]> {
    this.ensureOpen();
    const contextId = await this.ensureTabContext();
    const { targetInfos } = await this.#cdp.send<{ targetInfos: CdpTargetInfo[] }>("Target.getTargets");
    return targetInfos
      .filter((t) => t.type === "page" && t.browserContextId === contextId)
      .map((t) => this.toTabInfo(t));
  }

  /** Opens a tab in the lease context with full custody; `url` goes through egress-enforced `navigate`. */
  async openTab(url?: string): Promise<TabInfo> {
    this.ensureOpen();
    this.assertMutationAllowed("openTab");
    const browserContextId = await this.ensureTabContext();
    const previousTargetId = this.activeTargetId;
    const { targetId } = await this.#cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    });
    let tab = await this.switchTab(targetId);
    if (url !== undefined) {
      const nav = await this.navigate(url);
      if (nav.receipt.outcome === "egress_refused") {
        await this.closeTarget(targetId, previousTargetId);
        throw new EgressRefusedError(
          url,
          nav.receipt.refusalReason ?? "origin_not_allowed",
          nav.receipt.detail,
        );
      }
      tab = this.toTabInfo(await this.requireOwnedTarget(targetId));
    }
    return tab;
  }

  /** Makes an owned tab active; unknown or foreign targets fail closed with `TabError`. */
  async switchTab(targetId: string): Promise<TabInfo> {
    this.ensureOpen();
    this.assertMutationAllowed("switchTab");
    const info = await this.requireOwnedTarget(targetId);
    let sessionId = this.tabSessions.get(targetId);
    if (!sessionId) {
      const attached = await this.#cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      sessionId = attached.sessionId;
      this.ownedSessions.add(sessionId);
      this.tabSessions.set(targetId, sessionId);
      await this.prepareTabSession(sessionId);
    }
    await this.#cdp.send("Target.activateTarget", { targetId }).catch(() => {});
    this.ensureOpen();
    if (sessionId !== this.sessionId) {
      const previous = this.sessionId;
      this.sessionId = sessionId;
      this.mainFrameId = undefined;
      this.lastMainDocumentStatus = undefined;
      this.lastMainDocumentHeaders = undefined;
      for (const listener of [...this.activeTabListeners]) listener(previous);
    }
    this.activeTargetId = targetId;
    return this.toTabInfo(info);
  }

  /** Closes an owned tab; refuses the last one. Closing the active tab activates another. */
  async closeTab(targetId: string): Promise<void> {
    this.ensureOpen();
    this.assertMutationAllowed("closeTab");
    await this.closeTarget(targetId);
  }

  private async closeTarget(targetId: string, fallbackTargetId?: string): Promise<void> {
    await this.requireOwnedTarget(targetId);
    const others = (await this.listTabs()).filter((t) => t.targetId !== targetId);
    const next = others.find((t) => t.targetId === fallbackTargetId) ?? others[0];
    if (!next) throw new TabError("last_tab", "refusing to close the lease's last tab");
    if (targetId === this.activeTargetId) await this.switchTab(next.targetId);
    await this.#cdp.send("Target.closeTarget", { targetId });
    const sessionId = this.tabSessions.get(targetId);
    this.tabSessions.delete(targetId);
    if (sessionId) this.ownedSessions.delete(sessionId);
    // closeTarget acks before the target is gone; wait so tab lists and last-tab checks stay exact.
    for (let i = 0; i < 100; i++) {
      const gone = await this.#cdp.send("Target.getTargetInfo", { targetId }).then(
        () => false,
        () => true,
      );
      if (gone) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  private async ensureTabContext(): Promise<string> {
    if (this.browserContextId) return this.browserContextId;
    const { targetInfo } = await this.#cdp.send<{ targetInfo: CdpTargetInfo }>(
      "Target.getTargetInfo",
      undefined,
      this.sessionId,
    );
    if (!targetInfo.browserContextId) throw new TabError("tab_not_found", "lease browser context unknown");
    this.ensureOpen();
    this.activeTargetId ??= targetInfo.targetId;
    this.tabSessions.set(targetInfo.targetId, this.sessionId);
    this.browserContextId = targetInfo.browserContextId;
    return targetInfo.browserContextId;
  }

  private async requireOwnedTarget(targetId: string): Promise<CdpTargetInfo> {
    const contextId = await this.ensureTabContext();
    const info = await this.#cdp
      .send<{ targetInfo: CdpTargetInfo }>("Target.getTargetInfo", { targetId })
      .then((r) => r.targetInfo)
      .catch(() => undefined);
    if (info?.type !== "page" || info.browserContextId !== contextId) {
      throw new TabError("tab_not_found", `no tab ${targetId} in this lease`);
    }
    return info;
  }

  /** Same custody as the lease's first tab: Page/Network/Fetch (never Runtime.enable) plus full identity. */
  private async prepareTabSession(sessionId: string): Promise<void> {
    let profile: RenderProfile | undefined = this.renderProfile;
    let identity: CoherentIdentity | undefined = this.identity;
    if (!profile || !identity) {
      // Fallback when control was constructed without a provider profile: seed from the active tab.
      this.identitySeed ??= await this.#cdp
        .evaluateIsolated<TabIdentitySeed>(
          this.sessionId,
          "({ userAgent: navigator.userAgent, locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })",
        )
        .catch(() => undefined);
      const seed = this.identitySeed;
      profile = {
        mode: "headless-new" as const,
        ...(seed ? { locale: seed.locale, timeZone: seed.timeZone } : {}),
      };
      identity = seed
        ? buildCoherentIdentity(this.readiness.engineVersion, seed.userAgent, profile)
        : undefined;
    }
    const [, , , , workerOff] = await Promise.all([
      this.#cdp.send("Page.enable", undefined, sessionId),
      this.ensureNetworkEnabled(sessionId),
      this.fetchPatterns.length > 0
        ? this.#cdp.send("Fetch.enable", { patterns: this.fetchPatterns }, sessionId)
        : undefined,
      identity && profile ? applyCoherentIdentity(this.#cdp, sessionId, identity, profile) : undefined,
      identity && profile
        ? installWorkerIdentityAutoAttach(this.#cdp, sessionId, identity, profile)
        : undefined,
    ]);
    if (workerOff) this.unsubscribers.push(workerOff);
    // After the identity auto-attach above: the read-only settings must be the ones left in force.
    if (this.#readOnly) {
      await this.armReadOnlyPage(sessionId);
      return;
    }
    if (this.#secretVault) await this.armSocketGuard(sessionId);
    if (this.role === "owner") await this.armFrameAutoAttach(sessionId);
  }

  private toTabInfo(t: CdpTargetInfo): TabInfo {
    return {
      targetId: t.targetId,
      url: redactUrl(t.url),
      title: t.title,
      active: t.targetId === this.activeTargetId,
      ...(t.openerId ? { openerId: t.openerId } : {}),
    };
  }

  async screenshot(): Promise<Uint8Array> {
    this.ensureOpen();
    const result = await this.#cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png" },
      this.sessionId,
    );
    return new Uint8Array(Buffer.from(result.data, "base64"));
  }

  private pushCdpReceipt(receipt: NetworkReceipt): void {
    const vault = this.#secretVault;
    if (!vault || vault.size === 0) {
      this.cdpReceipts.push(receipt);
      return;
    }
    const scrub = (headers: Record<string, string>): Record<string, string> =>
      Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, vault.redact(v)]));
    this.cdpReceipts.push({
      ...receipt,
      url: vault.redact(receipt.url),
      requestHeaders: scrub(receipt.requestHeaders),
      responseHeaders: scrub(receipt.responseHeaders),
    });
  }

  get droppedReceipts(): number {
    return this.cdpReceipts.dropped + this.inFlightOverflow + this.broker.droppedReceipts;
  }

  networkReceipts(): NetworkReceipt[] {
    return [...this.cdpReceipts.toArray(), ...this.broker.getReceipts()];
  }

  bytesByResourceType(): Record<ResourceType, number> {
    if (this.broker.getTotalBytes() > 0) {
      return this.broker.getBytesByResourceType();
    }
    return { ...this.cdpBytes };
  }

  egressMeteringStats(): EgressMeteringStats {
    return {
      ...this.broker.getMeteringStats(),
      droppedReceipts: this.droppedReceipts,
    };
  }

  flightTrace(): FlightTrace {
    return {
      leaseId: this.leaseId,
      generation: this.generation,
      principalId: this.principalId,
      startedAtMs: this.startedAtMs,
      readiness: this.readiness,
      actions: [...this.actions],
      network: this.networkReceipts(),
      bytesByResourceType: this.bytesByResourceType(),
      terminalOutcome: this.lastTerminalOutcome,
    };
  }

  async close(): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true;
    if (this.#screencast) await this.#screencast.close().catch(() => {});
    this.closed = true;
    this.requestHook = null;
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
    this.inFlight.clear();
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
  }
}
