import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { ControlAuthError, createEmptyResourceByteMap, TabError } from "@belljar/contracts";
import { CdpProtocolError, type QuietCdpClient } from "./cdp.ts";
import { MAX_RECEIPTS_PER_LEASE } from "./egress/broker-state.ts";
import { type SecretVaultLike, scrubHeaderValues } from "./egress/vault-compose.ts";
import { BoundedRing, type HostEgressBroker, redactHeaders } from "./egress.ts";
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
  /** In-process frames only: the nearest tracked cross-origin ancestor frame whose document holds this frame. */
  readonly parentFrameId?: string;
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

/** The active tab at one moment. Async work commits tab state only while its ticket still holds. */
export interface TabTicket {
  readonly sessionId: string;
  readonly epoch: number;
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
  secretVault?: SecretVaultLike;
  onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  /** How native JS dialogs are answered (default `dismiss`); see `JavaScriptDialogPolicy`. */
  dialogPolicy?: Contracts.JavaScriptDialogPolicy;
  hasExtensions?: boolean;
  takePreAttachedExtensionTargets?: () => Array<{
    readonly sessionId: string;
    readonly targetInfo: Record<string, unknown>;
    readonly waitingForDebugger?: boolean;
  }>;
}

type FetchPattern = Readonly<Record<string, unknown>>;

export interface HeldWorker {
  /** The session its requests are known by. */
  readonly sessionId: string;
  /** The address of a page's service worker. */
  readonly script?: string;
}

/** Lease control state: owns active tab, main-document facts, and open/closing/closed lifecycle. */
export class ControlState {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: Contracts.ControlCapability;
  readonly role: Contracts.ControlRole;
  readonly tokenId?: string;
  readonly tokenHash?: string;
  readonly principalId: string;
  deadlineMs: number;
  readonly cdp: QuietCdpClient;
  /** Every tab session this control attached, keyed by targetId; all keep Fetch/Network custody. */
  readonly tabSessions = new Map<string, string>();
  /** Whether requests are guarded and nothing that began before that is left outside the rules. */
  earlierClosed = false;
  /** Tabs opened by a page before that which have loaded no page of their own yet, by session. */
  readonly blankPopups = new Map<string, string>();
  /** The active tab's session once it is gone. */
  #activeEnded: string | undefined;
  /** Tabs being put under this lease's rules, by target id; settles once each has everything a tab gets. */
  readonly openingTabs = new Map<string, Promise<unknown>>();
  readonly ownedSessions = new Set<string>();
  /** OOPIF and worker sessions auto-attached under lease tabs; guarded ones run the same Fetch gate. */
  readonly childSessions = new Set<string>();
  readonly workerSessions = new Set<string>();
  /** Whether Fetch is on for the browser's own session. See `armWorkerFetch`. */
  browserFetch: boolean;
  /** Requests of `heldWorkers` paused there and not answered yet. */
  readonly pausedOnBrowser = new Set<string>();
  /** Shared and service workers held at their start, by target id. Never forgotten: a request may outlive its worker. */
  readonly heldWorkers = new Map<string, HeldWorker>();
  /** Their sessions, whose requests pause on the browser's own session instead. */
  readonly heldSessions = new Set<string>();
  /** Sessions of the workers that began before Fetch was on for the browser, by target id. */
  readonly earlyWorkers = new Map<string, string[]>();
  /** Service workers of pages that were let run, so may start again without loading their script. */
  readonly runnableScripts = new Set<string>();
  readonly pendingChildArms = new Set<Promise<void>>();
  readonly readOnly: boolean;
  readonly hasExtensions: boolean;
  readonly activeTabListeners = new Set<(previousSessionId: string) => void>();
  identitySeed?: TabIdentitySeed;
  readonly baseFetchPatterns: FetchPattern[] = [];
  readonly stripTypes: ReadonlySet<Contracts.ResourceType>;
  fetchInterceptorInstalled = false;
  readonly preEnabled: boolean;
  readonly broker: HostEgressBroker;
  readonly egressPolicy: Contracts.EgressPolicy;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly userAgent: string;
  readonly renderProfile?: Contracts.RenderProfile;
  readonly identity?: CoherentIdentity;
  readonly assertActive: () => void;
  readonly secretVault?: SecretVaultLike;
  /** Socket rule set (JSON) last sent per CDP session, and its send, so unchanged rules are not resent. */
  readonly socketRules = new Map<string, { readonly key: string; readonly armed: Promise<void> }>();
  /** Sessions whose Network domain is on. Chrome holds a repeat `Network.enable` while a request is paused. */
  readonly networkEnabled = new Set<string>();
  readonly onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  dialogPolicy: Contracts.JavaScriptDialogPolicy;
  readonly dialogEvents: (Contracts.JavaScriptDialogEvent & { tab: string })[] = [];
  /** Cross-origin frames: OOPIFs keyed by CDP session id, in-process frames by `sessionId::frameId`. */
  readonly frames = new Map<string, FrameRecord>();
  nextFrameIndex = 1;
  readonly startedAtMs = Date.now();
  readonly actions: Contracts.ActionReceipt[] = [];
  readonly cdpReceipts = new BoundedRing<Contracts.NetworkReceipt>(MAX_RECEIPTS_PER_LEASE * 2);
  readonly cdpBytes: Record<Contracts.ResourceType, number> = createEmptyResourceByteMap();
  readonly inFlight = new Map<string, TrackedCdpRequest>();
  inFlightOverflow = 0;
  /** Guards for a secret registered after attach, while they arm; CDP-sending ops await it first. */
  secretGuardsPending: Promise<void> | null = null;

  #sessionId: string;
  #epoch = 0;
  #switchSeq = 0;
  #activationQueue: Promise<unknown> = Promise.resolve();
  #activeTargetId?: string;
  #browserContextId?: string;
  #fetchPatterns: readonly FetchPattern[] = [];
  #requestHook: Contracts.RequestHookHandler | null = null;
  #mainFrameId?: string;
  #lastMainDocumentStatus?: number;
  #lastMainDocumentHeaders?: Record<string, string>;
  #blockedNavRedirectReason?: string;
  readonly #redirectedTo = new Set<string>();
  #lastTerminalOutcome: Contracts.TerminalOutcome = "ok";
  #closing = false;
  #closed = false;
  readonly #unsubscribers: Array<() => void> = [];
  readonly #closeListeners = new Set<() => void>();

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
    this.#sessionId = options.sessionId;
    this.ownedSessions.add(options.sessionId);
    this.preEnabled = Boolean(options.preEnabled);
    this.#mainFrameId = options.initialMainFrameId;
    this.broker = options.broker;
    this.egressPolicy = options.egressPolicy;
    this.stripTypes = new Set(options.egressPolicy.stripResourceTypes ?? []);
    this.readOnly = options.egressPolicy.readOnly === true;
    this.hasExtensions = options.hasExtensions === true;
    // `bindSlot` turns it on before any extension worker starts.
    this.browserFetch = this.hasExtensions;
    this.readiness = options.readiness;
    this.userAgent = options.identity?.userAgent ?? options.userAgent ?? "";
    this.renderProfile = options.renderProfile;
    this.identity = options.identity;
    this.assertActive = options.assertActive;
    this.secretVault = options.secretVault;
    this.onExfilAttempt = options.onExfilAttempt;
    this.dialogPolicy = options.dialogPolicy ?? "dismiss";
    for (const type of this.stripTypes) {
      const resourceType = type.charAt(0).toUpperCase() + type.slice(1);
      this.baseFetchPatterns.push({ resourceType, requestStage: "Request" });
    }
    if (options.egressPolicy.followOffsiteRedirects === false) {
      this.baseFetchPatterns.push({ urlPattern: "https://*", requestStage: "Response" });
    }
    this.refreshFetchPatterns();
  }

  get sessionId(): string {
    return this.#sessionId;
  }
  get activeTargetId(): string | undefined {
    return this.#activeTargetId;
  }
  get mainFrameId(): string | undefined {
    return this.#mainFrameId;
  }
  get lastMainDocumentStatus(): number | undefined {
    return this.#lastMainDocumentStatus;
  }
  get lastMainDocumentHeaders(): Readonly<Record<string, string>> | undefined {
    return this.#lastMainDocumentHeaders;
  }
  get lastTerminalOutcome(): Contracts.TerminalOutcome {
    return this.#lastTerminalOutcome;
  }
  get fetchPatterns(): readonly FetchPattern[] {
    return this.#fetchPatterns;
  }
  get requestHook(): Contracts.RequestHookHandler | null {
    return this.#requestHook;
  }
  get closed(): boolean {
    return this.#closed;
  }
  get closing(): boolean {
    return this.#closing;
  }

  /** Read-only or secrets registered (an empty vault is neither): every http(s) request pauses. */
  get interceptsEveryRequest(): boolean {
    return (this.secretVault?.size ?? 0) > 0 || this.readOnly;
  }
  /** Same condition: WebSockets are limited and the Network domain must stay enabled. */
  get socketGuardActive(): boolean {
    return this.interceptsEveryRequest;
  }

  ticket(): TabTicket {
    return { sessionId: this.#sessionId, epoch: this.#epoch };
  }
  isCurrent(ticket: TabTicket): boolean {
    return ticket.epoch === this.#epoch && ticket.sessionId === this.#sessionId;
  }

  /** Starts a tab switch; only the most recently started one may send `Target.activateTarget`. */
  beginTabSwitch(): number {
    return ++this.#switchSeq;
  }

  /** True while `switchSeq` is the newest switch; throws once close began. */
  isCurrentSwitch(switchSeq: number): boolean {
    if (this.#closing || this.#closed) throw new Error(`BrowserControl for lease ${this.leaseId} is closed`);
    return switchSeq === this.#switchSeq;
  }

  adoptTab(targetId: string, sessionId: string): void {
    this.ownedSessions.add(sessionId);
    this.tabSessions.set(targetId, sessionId);
  }

  /** Runs `activate` after every earlier one settles, unless `switchSeq` was superseded or close began. */
  activateInOrder(switchSeq: number, activate: () => Promise<void>): Promise<void> {
    const gated = () => (this.isCurrentSwitch(switchSeq) ? activate() : Promise.resolve());
    const run = this.#activationQueue.then(gated, gated);
    this.#activationQueue = run;
    return run;
  }

  /** Sole active-tab writer: commits an acked activation of a still-attached tab; resets tab facts. */
  activateTab(targetId: string, sessionId: string): void {
    if (this.#closing || this.#closed) throw new Error(`BrowserControl for lease ${this.leaseId} is closed`);
    const attached = this.ownedSessions.has(sessionId) && this.tabSessions.get(targetId) === sessionId;
    if (!attached) throw new TabError("tab_not_found", `tab ${targetId} detached before activation`);
    this.#activeTargetId = targetId;
    if (sessionId === this.#sessionId) return;
    const previous = this.#sessionId;
    this.#sessionId = sessionId;
    this.#epoch += 1;
    this.#mainFrameId = undefined;
    this.#lastMainDocumentStatus = undefined;
    this.#lastMainDocumentHeaders = undefined;
    this.#blockedNavRedirectReason = undefined;
    for (const listener of [...this.activeTabListeners]) listener(previous);
  }

  /** Forgets a detached tab or child session. The active tab's session is never dropped. */
  detachSession(sessionId: string): void {
    if (sessionId === this.#sessionId) {
      this.#activeEnded = sessionId;
      return;
    }
    for (const [targetId, sid] of this.tabSessions) if (sid === sessionId) this.tabSessions.delete(targetId);
    for (const set of [this.ownedSessions, this.childSessions, this.workerSessions, this.networkEnabled]) {
      set.delete(sessionId);
    }
    for (const [key, frame] of this.frames)
      if (key === sessionId || frame.sessionId === sessionId) this.frames.delete(key);
    this.socketRules.delete(sessionId);
    this.blankPopups.delete(sessionId);
  }

  /** Whether `sessionId` is a tab's and the tab is still there. */
  isOpen(sessionId: string): boolean {
    return this.ownedSessions.has(sessionId) && this.#activeEnded !== sessionId;
  }

  /** Clears the active tab's last document and blocked redirect, and pins the navigation to this tab. */
  beginNavigation(): TabTicket {
    this.#lastMainDocumentStatus = undefined;
    this.#blockedNavRedirectReason = undefined;
    this.#redirectedTo.clear();
    return this.ticket();
  }

  setMainFrame(frameId: string, at: TabTicket): void {
    if (this.isCurrent(at)) this.#mainFrameId = frameId;
  }

  /** A main-frame document response on `sessionId`; ignored unless that is still the active tab. */
  recordMainDocument(
    sessionId: string,
    frameId: string | undefined,
    status: number,
    headers: Record<string, string>,
  ): void {
    if (sessionId !== this.#sessionId || (this.#mainFrameId && frameId && frameId !== this.#mainFrameId))
      return;
    this.#lastMainDocumentStatus = status;
    this.#lastMainDocumentHeaders = scrubHeaderValues(redactHeaders(headers), this.secretVault);
  }

  /** Records a refused document redirect on the active tab; returns false for any other session. */
  recordBlockedNavRedirect(sessionId: string, reason: string): boolean {
    if (sessionId !== this.#sessionId) return false;
    this.#blockedNavRedirectReason = reason;
    return true;
  }

  /** Notes where a document on the active tab was redirected. Chrome follows 20 redirects at most. */
  recordNavRedirect(sessionId: string, origin: string): void {
    if (sessionId === this.#sessionId && this.#redirectedTo.size < 20) this.#redirectedTo.add(origin);
  }

  /** The origins documents were redirected to since this navigation began. */
  redirectedTo(at: TabTicket): ReadonlySet<string> {
    return this.isCurrent(at) ? this.#redirectedTo : new Set();
  }

  blockedRedirectFor(at: TabTicket): string | undefined {
    return this.isCurrent(at) ? this.#blockedNavRedirectReason : undefined;
  }

  recordTerminalOutcome(receipt: Contracts.ActionReceipt): void {
    this.#lastTerminalOutcome = receipt.outcome;
    // Half at a time: a server that sent these to a client can then still answer with only what is new.
    if (this.actions.length >= 2 * MAX_RECEIPTS_PER_LEASE) this.actions.splice(0, MAX_RECEIPTS_PER_LEASE);
    this.actions.push(receipt);
  }

  setRequestHook(fn: Contracts.RequestHookHandler | null): void {
    this.#requestHook = fn;
    this.refreshFetchPatterns();
  }

  /** Adds the request-stage patterns to the base set once every request must pause (sticky), keeping any hook. */
  refreshFetchPatterns(): readonly FetchPattern[] {
    const all = TargetPolicy.REQUEST_HOOK_PATTERNS;
    const armed = () => this.baseFetchPatterns.includes(all[0]);
    if (this.interceptsEveryRequest && !armed()) this.baseFetchPatterns.push(...all);
    this.#fetchPatterns = [...this.baseFetchPatterns, ...(this.#requestHook && !armed() ? all : [])];
    return this.#fetchPatterns;
  }

  /** Registers teardown work; once closed, it runs at once so nothing outlives the control. */
  addUnsubscriber(...offs: Array<() => void>): void {
    if (this.#closed) for (const off of offs) off();
    else this.#unsubscribers.push(...offs);
  }

  onClose(listener: () => void): () => void {
    if (!this.#closed) {
      this.#closeListeners.add(listener);
      return () => this.#closeListeners.delete(listener);
    }
    try {
      listener();
    } catch (error) {
      debuglog("belljar")(`control-state: close listener failed: ${String(error)}`);
    }
    return () => {};
  }

  /** Returns false when close already began. From here on no tab switch can commit. */
  beginClose(): boolean {
    if (this.#closing || this.#closed) return false;
    this.#closing = true;
    return true;
  }

  finishClose(): void {
    this.#closed = true;
    this.#requestHook = null;
    for (const off of this.#unsubscribers.splice(0)) off();
    this.inFlight.clear();
    const listeners = [...this.#closeListeners];
    this.#closeListeners.clear();
    for (const listener of listeners) this.onClose(listener);
  }

  ensureNetworkEnabled(sid: string): Promise<void> {
    if (this.networkEnabled.has(sid)) return Promise.resolve();
    return this.cdp.send("Network.enable", { maxPostDataSize: 0 }, sid).then(() => {
      this.networkEnabled.add(sid);
    });
  }

  /** A secret, a request hook or read-only mode: no request may leave before Belljar has seen it. */
  get guardsRequests(): boolean {
    return this.interceptsEveryRequest || this.#requestHook !== null;
  }

  /**
   * Chrome reads the pause rules of a shared or service worker's own session when it sets the worker's connections up,
   * which may be before Belljar can send any: its first requests then go straight out. The rules of the browser's own
   * session hold for every connection made once it is on. So it is turned on before such a worker can start. It also
   * catches what a closing tab leaves behind, whose own rules end with it. It ends with this control: see
   * `releaseWorkerFetch`.
   */
  async armWorkerFetch(): Promise<void> {
    if (!this.browserFetch && !this.guardsRequests) return;
    const patterns = this.guardsRequests || this.heldWorkers.size > 0 ? this.fetchPatterns : [];
    await this.cdp.send("Fetch.enable", {
      patterns: patterns.length > 0 ? patterns : TargetPolicy.NO_REQUESTS,
    });
    this.browserFetch = true;
  }

  /** Closes the held workers and fails what they still have paused, so the pause outlives neither. */
  async releaseWorkerFetch(): Promise<void> {
    if (!this.browserFetch || this.role !== "owner") return;
    const quietly = (method: string, params?: Record<string, unknown>) =>
      this.cdp
        .send(method, params, { timeoutMs: 2_000 })
        .catch(() => debuglog("belljar")(`control-state: ${method} failed while closing`));
    await Promise.all(
      [...this.heldWorkers.keys()].map((targetId) => quietly("Target.closeTarget", { targetId })),
    );
    await Promise.all(
      [...this.pausedOnBrowser].map((requestId) =>
        quietly("Fetch.failRequest", { requestId, errorReason: "Aborted" }),
      ),
    );
    await quietly("Fetch.disable");
    this.browserFetch = false;
  }

  /** Socket rules for `sid` (Network enabled while active); sent only on change. */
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

  /** Blocks WebSockets, bypasses service workers so Fetch sees page requests, holds new OOPIFs/workers. */
  async armReadOnlyPage(sid: string): Promise<void> {
    await Promise.all([
      this.armSocketGuard(sid),
      this.cdp.send("Network.setBypassServiceWorker", { bypass: true }, sid),
      this.cdp.send("Target.setAutoAttach", TargetPolicy.CHILD_AUTO_ATTACH, sid),
    ]);
  }

  /** Best effort: a browser without flat iframe auto-attach just keeps cross-origin frames opaque. */
  armFrameAutoAttach(sid: string): Promise<void> {
    return this.cdp
      .send("Target.setAutoAttach", TargetPolicy.CHILD_AUTO_ATTACH, sid)
      .then(() => {})
      .catch(() => debuglog("belljar")("control-state: Frame auto-attach unavailable"));
  }

  /** The active tab's main frame id, resolved once; an answer for a tab no longer active is not kept. */
  async mainFrame(): Promise<string> {
    if (this.#mainFrameId) return this.#mainFrameId;
    const at = this.ticket();
    const frameId = await this.cdp.getMainFrameId(at.sessionId);
    if (this.isCurrent(at)) this.#mainFrameId ??= frameId;
    return frameId;
  }

  evalInternalReadOnly<T = unknown>(expression: string): Promise<T> {
    this.ensureOpen();
    return this.inMainFrame((sid, frameId) => this.cdp.evaluateIsolated<T>(sid, expression, frameId));
  }

  /** Runs `fn` in the active tab's main frame, reusing the tracked frame id instead of a `Page.getFrameTree` per call. */
  async inMainFrame<T>(fn: (sessionId: string, frameId?: string) => Promise<T>): Promise<T> {
    const at = this.ticket();
    const frameId = await this.mainFrame();
    try {
      return await fn(at.sessionId, frameId);
    } catch (error) {
      // A stale frame id fails at world creation, before the expression runs, so re-resolving is safe.
      if (!(error instanceof CdpProtocolError && error.method === "Page.createIsolatedWorld")) throw error;
      if (this.isCurrent(at) && this.#mainFrameId === frameId) this.#mainFrameId = undefined;
      return fn(at.sessionId);
    }
  }

  ensureOpen(): void {
    if (this.#closed) throw new Error(`BrowserControl for lease ${this.leaseId} is closed`);
    this.assertActive();
  }

  assertMutationAllowed(verb: string): void {
    const observer = this.role === "observer";
    if (!observer && this.capability !== "read") return;
    const [code, who] = observer
      ? (["observer_mutation_forbidden", "observer role"] as const)
      : (["capability_exceeded", "read-only capability"] as const);
    throw new ControlAuthError(code, this.leaseId, `${who} cannot execute mutating verb "${verb}"`);
  }

  async ensureTabContext(): Promise<string> {
    if (this.#browserContextId) return this.#browserContextId;
    const sessionId = this.#sessionId;
    const { targetInfo } = await this.cdp.send<{ targetInfo: CdpTargetInfo }>(
      "Target.getTargetInfo",
      undefined,
      sessionId,
    );
    if (!targetInfo.browserContextId) throw new TabError("tab_not_found", "lease browser context unknown");
    this.ensureOpen();
    this.#activeTargetId ??= targetInfo.targetId;
    this.tabSessions.set(targetInfo.targetId, sessionId);
    this.#browserContextId = targetInfo.browserContextId;
    return targetInfo.browserContextId;
  }
}
