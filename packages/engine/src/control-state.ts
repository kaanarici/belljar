import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { ControlAuthError, createEmptyResourceByteMap, TabError } from "@belljar/contracts";
import { CdpProtocolError, type QuietCdpClient } from "./cdp.ts";
import { MAX_RECEIPTS_PER_LEASE } from "./egress/broker-state.ts";
import { BoundedRing, type HostEgressBroker, type SecretVault } from "./egress.ts";
import type { CoherentIdentity } from "./identity.ts";
import * as TargetPolicy from "./target-policy.ts";

export interface CdpTargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
  browserContextId?: string;
  openerId?: string;
}

export interface TabIdentitySeed {
  userAgent: string;
  locale: string;
  timeZone: string;
}

export interface FrameRecord {
  readonly frameIndex: number;
  /** An OOPIF target's id is its frame id. */
  readonly frameId: string;
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly url: string;
}

interface TrackedCdpRequest {
  requestId: string;
  frameId?: string;
  method: string;
  url: string;
  origin: string;
  host: string;
  resourceType: Contracts.ResourceType;
  startedAtMs: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  status?: number;
  contentType?: string;
}

export interface QuietBrowserControlOptions {
  leaseId: string;
  principalId: string;
  generation: number;
  capability: Contracts.ControlCapability;
  role?: Contracts.ControlRole;
  tokenId?: string;
  tokenHash?: string;
  deadlineMs: number;
  cdp: QuietCdpClient;
  sessionId: string;
  preEnabled?: boolean;
  initialMainFrameId?: string;
  broker: HostEgressBroker;
  egressPolicy: Contracts.EgressPolicy;
  readiness: Contracts.ReadinessReceipt;
  userAgent?: string;
  renderProfile?: Contracts.RenderProfile;
  identity?: CoherentIdentity;
  assertActive: () => void;
  /** Fails any request that carries a vault secret to an origin outside that secret's scope. */
  secretVault?: SecretVault;
  onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  /** How native JS dialogs are answered (default `dismiss`); see `JavaScriptDialogPolicy`. */
  dialogPolicy?: Contracts.JavaScriptDialogPolicy;
}
export class ControlState {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: Contracts.ControlCapability;
  readonly role: Contracts.ControlRole;
  readonly tokenId?: string;
  readonly tokenHash?: string;

  readonly principalId: string;
  readonly deadlineMs: number;
  cdp: QuietCdpClient;
  sessionId: string;
  /** Every tab session this control attached, keyed by targetId; all keep Fetch/Network custody. */
  readonly tabSessions = new Map<string, string>();
  readonly ownedSessions = new Set<string>();
  /** OOPIF and worker sessions auto-attached under a read-only policy; their requests run the same Fetch gate. */
  readonly childSessions = new Set<string>();
  /** Dedicated and shared worker sessions tracked so nested workers also receive paused identity overrides. */
  readonly workerSessions = new Set<string>();
  readonly readOnly: boolean;
  readonly activeTabListeners = new Set<(previousSessionId: string) => void>();
  activeTargetId?: string;
  browserContextId?: string;
  identitySeed?: TabIdentitySeed;
  readonly fetchPatterns: Array<Record<string, unknown>> = [];
  readonly baseFetchPatterns: Array<Record<string, unknown>> = [];
  readonly stripTypes: ReadonlySet<Contracts.ResourceType>;
  fetchInterceptorInstalled = false;
  requestHook: Contracts.RequestHookHandler | null = null;
  readonly preEnabled: boolean;
  readonly broker: HostEgressBroker;
  readonly egressPolicy: Contracts.EgressPolicy;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly userAgent: string;
  readonly renderProfile?: Contracts.RenderProfile;
  readonly identity?: CoherentIdentity;
  readonly assertActive: () => void;
  readonly secretVault?: SecretVault;
  /** Socket rule set (JSON) last sent per CDP session, and its send, so unchanged rules are not resent. */
  readonly socketRules = new Map<string, { readonly key: string; readonly armed: Promise<void> }>();
  /** Sessions whose Network domain is on. Chrome holds a repeat `Network.enable` while a request is paused. */
  readonly networkEnabled = new Set<string>();
  readonly onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  dialogPolicy: Contracts.JavaScriptDialogPolicy;
  readonly dialogEvents: Contracts.JavaScriptDialogEvent[] = [];
  /** Cross-origin iframe sessions by CDP session id. */
  readonly frames = new Map<string, FrameRecord>();
  nextFrameIndex = 1;

  readonly startedAtMs = Date.now();
  readonly actions: Contracts.ActionReceipt[] = [];
  readonly cdpReceipts = new BoundedRing<Contracts.NetworkReceipt>(MAX_RECEIPTS_PER_LEASE);
  readonly cdpBytes: Record<Contracts.ResourceType, number> = createEmptyResourceByteMap();
  readonly inFlight = new Map<string, TrackedCdpRequest>();
  inFlightOverflow = 0;
  readonly unsubscribers: Array<() => void> = [];
  readonly closeListeners = new Set<() => void>();
  mainFrameId?: string;
  lastMainDocumentStatus?: number;
  lastMainDocumentHeaders?: Record<string, string>;
  blockedNavRedirectReason?: string;
  lastTerminalOutcome: Contracts.TerminalOutcome = "ok";
  closed = false;
  closing = false;

  constructor(options: QuietBrowserControlOptions) {
    this.leaseId = options.leaseId;
    this.principalId = options.principalId;
    this.generation = options.generation;
    this.capability = options.capability;
    this.role = options.role ?? "owner";
    this.tokenId = options.tokenId;
    this.tokenHash = options.tokenHash;
    this.deadlineMs = options.deadlineMs;
    this.cdp = options.cdp;
    this.sessionId = options.sessionId;
    this.ownedSessions.add(options.sessionId);
    this.preEnabled = Boolean(options.preEnabled);
    this.mainFrameId = options.initialMainFrameId;
    this.broker = options.broker;
    this.egressPolicy = options.egressPolicy;
    this.stripTypes = new Set(options.egressPolicy.stripResourceTypes ?? []);
    this.readOnly = options.egressPolicy.readOnly === true;
    this.readiness = options.readiness;
    this.userAgent = options.identity?.userAgent ?? options.userAgent ?? "";
    this.renderProfile = options.renderProfile;
    this.identity = options.identity;
    this.assertActive = options.assertActive;
    this.secretVault = options.secretVault;
    this.onExfilAttempt = options.onExfilAttempt;
    this.dialogPolicy = options.dialogPolicy ?? "dismiss";
  }

  /** The vault tripwire and a read-only policy both need every http(s) request paused. */
  get interceptsEveryRequest(): boolean {
    return this.secretVault !== undefined || this.readOnly;
  }

  /** Read-only, or secrets registered: WebSockets are limited and the Network domain must stay enabled. */
  get socketGuardActive(): boolean {
    return this.readOnly || (this.secretVault?.size ?? 0) > 0;
  }

  ensureNetworkEnabled(sid: string): Promise<void> {
    if (this.networkEnabled.has(sid)) return Promise.resolve();
    return this.cdp.send("Network.enable", { maxPostDataSize: 0 }, sid).then(() => {
      this.networkEnabled.add(sid);
    });
  }

  /**
   * Socket rules for `sid`: none open when read-only; while secrets are registered, only origins every
   * secret allows. Sent only when they change, so a session with no secrets never gets a rule. Rules only
   * hold while the Network domain is enabled, so arming enables it (and the bridge refuses to disable it).
   */
  async armSocketGuard(sid: string): Promise<void> {
    const allowed = this.readOnly ? [] : (this.secretVault?.sharedOrigins() ?? []);
    const rules = this.socketGuardActive
      ? [
          ...allowed.map((origin) => ({
            ...TargetPolicy.SOCKET_RULE,
            urlPattern: `${origin.replace(/^http/, "ws")}/*`,
          })),
          ...TargetPolicy.BLOCK_ALL_SOCKETS,
        ]
      : [];
    const key = JSON.stringify(rules);
    const current = this.socketRules.get(sid);
    if ((current?.key ?? "[]") === key) return current?.armed;
    const armed = this.ensureNetworkEnabled(sid)
      .then(() =>
        this.cdp.send("Network.emulateNetworkConditionsByRule", { matchedNetworkConditions: rules }, sid),
      )
      .then(() => {});
    this.socketRules.set(sid, { key, armed });
    // A failed send leaves the rules unknown, so the next caller retries (and fails closed if it fails).
    armed.catch(() => {
      if (this.socketRules.get(sid)?.armed === armed) this.socketRules.delete(sid);
    });
    return armed;
  }

  /**
   * Blocks WebSockets, bypasses service workers (so Fetch sees page requests), and holds new OOPIFs and
   * workers until they are guarded.
   */
  async armReadOnlyPage(sid: string): Promise<void> {
    await Promise.all([
      this.armSocketGuard(sid),
      this.cdp.send("Network.setBypassServiceWorker", { bypass: true }, sid),
      this.cdp.send("Target.setAutoAttach", TargetPolicy.READ_ONLY_CHILD_AUTO_ATTACH, sid),
    ]);
  }

  /** Best effort: a browser without flat iframe auto-attach just keeps cross-origin frames opaque. */
  armFrameAutoAttach(sid: string): Promise<void> {
    return this.cdp
      .send("Target.setAutoAttach", TargetPolicy.FRAME_AUTO_ATTACH, sid)
      .then(() => {})
      .catch(() => debuglog("belljar")("control-state: Frame auto-attach unavailable"));
  }

  evalInternalReadOnly<T = unknown>(expression: string): Promise<T> {
    this.ensureOpen();
    return this.evalInMainFrame<T>(expression);
  }

  /** Isolated eval in the active tab's main frame, reusing the tracked frame id instead of a `Page.getFrameTree` per call. */
  async evalInMainFrame<T>(expression: string): Promise<T> {
    const sessionId = this.sessionId;
    let frameId = this.mainFrameId;
    if (!frameId) {
      frameId = await this.cdp.getMainFrameId(sessionId);
      if (this.sessionId === sessionId) this.mainFrameId ??= frameId;
    }
    try {
      return await this.cdp.evaluateIsolated<T>(sessionId, expression, frameId);
    } catch (error) {
      // A stale frame id fails at world creation, before the expression runs, so re-resolving is safe.
      if (!(error instanceof CdpProtocolError && error.method === "Page.createIsolatedWorld")) throw error;
      if (this.sessionId === sessionId && this.mainFrameId === frameId) this.mainFrameId = undefined;
      return this.cdp.evaluateIsolated<T>(sessionId, expression);
    }
  }

  ensureOpen(): void {
    if (this.closed) {
      throw new Error(`BrowserControl for lease ${this.leaseId} is closed`);
    }
    this.assertActive();
  }

  assertMutationAllowed(verb: string): void {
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

  async ensureTabContext(): Promise<string> {
    if (this.browserContextId) return this.browserContextId;
    const { targetInfo } = await this.cdp.send<{ targetInfo: CdpTargetInfo }>(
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

  pushCdpReceipt(receipt: Contracts.NetworkReceipt): void {
    const vault = this.secretVault;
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
}
