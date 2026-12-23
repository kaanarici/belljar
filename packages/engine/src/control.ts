import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { dialogEvents, installDialogHandler, setDialogPolicy } from "./control-dialogs.ts";
import { installFetchInterceptor } from "./control-fetch.ts";
import * as ControlFrames from "./control-frames.ts";
import { installNetworkListeners } from "./control-network.ts";
import { printPdf } from "./control-pdf.ts";
import { ControlState, type QuietBrowserControlOptions } from "./control-state.ts";
import {
  adoptOpenedTab,
  closeEarlierPopups,
  closeTab,
  listTabs,
  openTab,
  switchTab,
} from "./control-tabs.ts";
import { dispatchGuardedCdp, type GuardedCdpSendOptions, subscribeGuardedEvents } from "./guarded-cdp.ts";
import { callIsolatedModule } from "./isolated-lib.ts";
import { leaseUse } from "./lease-use.ts";
import { navigate } from "./navigation.ts";
import type { ReadOnlyDomProbe } from "./read-only-probes.ts";
import { SharedScreencast } from "./screencast-hub.ts";
import { BROWSER_AUTO_ATTACH, EXTENSION_AUTO_ATTACH } from "./target-policy.ts";
import { WriterGate } from "./writer-gate.ts";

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
  listTabs: () => Promise<Contracts.TabInfo[]>;
  openTab: (url?: string) => Promise<Contracts.TabInfo>;
  switchTab: (targetId: string) => Promise<Contracts.TabInfo>;
  closeTab: (targetId: string) => Promise<void>;
  /** `Page.printToPDF` of the active tab, bounded by `MAX_PDF_BYTES`; a read, so any role may print. */
  printPdf: (options?: Contracts.PdfOptions) => Promise<Contracts.PdfResult>;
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
  /**
   * Calls `op(args)` on a module installed once per isolated world (`frameId` defaults to the main frame).
   * Read-only controls may only run `"dom"` read-only probes and read-only-scope snapshots.
   */
  callIsolatedModule: <T = unknown>(
    moduleKey: string,
    moduleSource: string,
    op: string,
    args?: unknown,
    frameId?: string,
  ) => Promise<T>;
  getLastMainDocumentStatus: () => number | undefined;
  getLastMainDocumentHeaders: () => Record<string, string> | undefined;
  readonly screencast: SharedScreencast;
  /** The lease's single write authority, shared by SDK automation, raw drivers and live human input. */
  readonly writers: WriterGate;
}

const guardedBridgeRegistry = new WeakMap<Contracts.BrowserControl, GuardedControlBridge>();

export function getGuardedControlBridge(control: Contracts.BrowserControl): GuardedControlBridge | null {
  return guardedBridgeRegistry.get(control) ?? null;
}

export class QuietBrowserControl implements Contracts.BrowserControl {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: Contracts.ControlCapability;
  readonly role: Contracts.ControlRole;
  readonly tokenId?: string;
  readonly tokenHash?: string;
  #screencast?: SharedScreencast;
  readonly #writers = new WriterGate();
  /** Broker receipts evicted before this control attached; they never reached `cdpReceipts`. */
  #brokerDroppedBeforeAttach = 0;
  /** Request-stage Fetch, socket rules and worker custody are on every session (from attach, or a late secret). */
  #secretGuardsArmed = false;
  #browserWorkerGuard = false;
  #takePreAttachedExtensionTargets?: QuietBrowserControlOptions["takePreAttachedExtensionTargets"];
  readonly #state: ControlState;
  private get sessionId() {
    return this.#state.sessionId;
  }
  private constructor(options: QuietBrowserControlOptions) {
    this.#state = new ControlState(options);
    this.#takePreAttachedExtensionTargets = options.takePreAttachedExtensionTargets;
    this.leaseId = this.#state.leaseId;
    this.generation = this.#state.generation;
    this.capability = this.#state.capability;
    this.role = this.#state.role;
    this.tokenId = this.#state.tokenId;
    this.tokenHash = this.#state.tokenHash;
    guardedBridgeRegistry.set(this, this.createGuardedBridge());
  }

  static async attach(options: QuietBrowserControlOptions): Promise<QuietBrowserControl> {
    const control = new QuietBrowserControl(options);
    await control.initialize();
    return control;
  }

  private async initialize(): Promise<void> {
    const state = this.#state;
    const sid = state.sessionId;
    this.#brokerDroppedBeforeAttach = state.broker.droppedReceipts ?? 0;
    this.#secretGuardsArmed = state.interceptsEveryRequest;
    const vault = state.secretVault;
    if (vault) {
      state.addUnsubscriber(
        vault.onRegister(() => {
          this.armSecretGuards().catch(() => debuglog("belljar")("control: Secret guards failed to arm"));
        }),
      );
    }
    installNetworkListeners(state);
    ControlFrames.installChildTargets(state);
    if (this.role === "owner" && this.capability !== "read") installDialogHandler(state);
    // Enable ONLY Page and Network; NEVER Runtime.enable!
    if (state.preEnabled) state.networkEnabled.add(sid);
    const enableCalls: Promise<unknown>[] = state.preEnabled
      ? []
      : [state.cdp.send("Page.enable", undefined, sid), state.ensureNetworkEnabled(sid)];
    if (state.fetchPatterns.length > 0) {
      installFetchInterceptor(state);
      enableCalls.push(state.cdp.send("Fetch.enable", { patterns: state.fetchPatterns }, sid));
    }
    if (state.fetchPatterns.length > 0 || (state.identity && state.renderProfile) || state.hasExtensions) {
      enableCalls.push(this.guardBrowser().then(() => this.closeEarlier()));
    }
    if (state.readOnly) {
      enableCalls.push(state.armReadOnlyPage(sid));
    } else {
      if (state.socketGuardActive) enableCalls.push(state.armSocketGuard(sid));
      if (this.role === "owner") enableCalls.push(state.armFrameAutoAttach(sid));
    }
    enableCalls.push(state.mainFrame().catch(() => debuglog("belljar")("control: Main frame unavailable")));
    await Promise.all(enableCalls);
  }

  /**
   * Owner only: holds the context's new tabs and browser-level workers (and extension targets) until armed. Comes
   * before Fetch on a tab's own session, which renews the tab's connections: they then have the browser's rules too.
   */
  private async guardBrowser(): Promise<void> {
    if (this.role !== "owner") return;
    await this.#state.armWorkerFetch();
    if (!this.#browserWorkerGuard) await this.attachBrowserWorkers();
  }

  /** While requests are guarded, resolves once nothing is left that began earlier and cannot be put under the rules. */
  private async closeEarlier(): Promise<void> {
    const state = this.#state;
    if (this.role !== "owner" || !state.guardsRequests || state.earlierClosed) return;
    await ControlFrames.closeEarlierWorkers(state);
    await closeEarlierPopups(state);
    state.earlierClosed = true;
  }

  private async attachBrowserWorkers(): Promise<void> {
    this.#browserWorkerGuard = true;
    const preAttached = this.#takePreAttachedExtensionTargets?.() ?? [];
    this.#takePreAttachedExtensionTargets = undefined;
    ControlFrames.installBrowserGuard(
      this.#state,
      (sid, tab, waiting) => adoptOpenedTab(this.#state, sid, tab, waiting),
      preAttached,
    );
    const params = this.#state.hasExtensions ? EXTENSION_AUTO_ATTACH : BROWSER_AUTO_ATTACH;
    await this.#state.cdp
      .send("Target.setAutoAttach", params)
      .catch(() => debuglog("belljar")("control: Browser worker auto-attach unavailable"));
    if (this.#state.hasExtensions && this.#state.pendingChildArms.size > 0) {
      await Promise.all([...this.#state.pendingChildArms]);
    }
  }

  /**
   * A secret registered after attach: patterns switch at once (so tabs and children attached from now on
   * pause every request), then every live session is armed. Runs are serialized, and CDP-sending ops await
   * `secretGuardsPending`, so none runs before the guards hold. A failed run is retried by the next op.
   */
  private armSecretGuards(): Promise<void> {
    const state = this.#state;
    if (state.closed || state.closing || !state.interceptsEveryRequest) return Promise.resolve();
    state.refreshFetchPatterns();
    installFetchInterceptor(state);
    const arm = () => this.armSecretSessions();
    const pending: Promise<void> = (state.secretGuardsPending ?? Promise.resolve())
      .then(arm, arm)
      .finally(() => {
        if (state.secretGuardsPending === pending) state.secretGuardsPending = null;
      });
    state.secretGuardsPending = pending;
    return pending;
  }

  /** First run: Fetch on every session plus worker auto-attach. Every run refreshes Network and socket rules. */
  private async armSecretSessions(): Promise<void> {
    const state = this.#state;
    if (state.closed) return;
    const firstArm = !this.#secretGuardsArmed;
    const patterns = state.fetchPatterns;
    const arm = (sid: string) =>
      Promise.all([
        state.ensureNetworkEnabled(sid).then(() => state.armSocketGuard(sid)),
        firstArm && !state.heldSessions.has(sid)
          ? state.cdp.send("Fetch.enable", { patterns }, sid)
          : undefined,
      ]);
    // A child (OOPIF or worker) can detach mid-arm or not speak Fetch; only tab sessions must arm.
    const child = (sid: string) =>
      arm(sid).catch(() => debuglog("belljar")("control: Child secret guard failed"));
    // Sent first, and Chrome takes them in order.
    const browser = firstArm ? this.guardBrowser() : undefined;
    await Promise.all([
      browser,
      ...[...state.ownedSessions].map((sid) => arm(sid).catch(this.unlessClosed(sid))),
      ...[...state.childSessions].map(child),
    ]);
    await this.closeEarlier();
    if (state.pendingChildArms.size > 0) await Promise.all([...state.pendingChildArms]);
    this.#secretGuardsArmed = true;
  }

  /** A tab may close itself at any moment, which is no failure to guard it. */
  private unlessClosed(sid: string): (error: unknown) => void {
    return (error) => {
      if (this.#state.isOpen(sid)) throw error;
    };
  }

  /** Guards a late secret still needs before a CDP-sending op; null (no await) when they already hold. */
  private secretGuardsReady(): Promise<void> | null {
    const state = this.#state;
    if (state.secretGuardsPending) return state.secretGuardsPending;
    return !this.#secretGuardsArmed && state.interceptsEveryRequest ? this.armSecretGuards() : null;
  }

  /** Resolves once Fetch and socket guards hold for every secret registered so far. */
  ensureSecretGuardsArmed(): Promise<void> {
    return this.secretGuardsReady() ?? Promise.resolve();
  }

  private afterSecretGuards<T>(run: () => Promise<T>): Promise<T> {
    const ready = this.secretGuardsReady();
    return ready ? ready.then(run) : run();
  }

  /**
   * Routes every http(s) request of every lease tab through `fn` (Belljar stays the only `Fetch` owner).
   * Egress policy and SSRF checks run first: a hook never sees, and so can never continue,
   * re-header, or fulfill, a request the policy refuses.
   */
  async setRequestHook(fn: Contracts.RequestHookHandler | null): Promise<void> {
    const state = this.#state;
    state.ensureOpen();
    state.assertMutationAllowed("Fetch.enable");
    const ready = this.secretGuardsReady();
    if (ready) await ready;
    state.ensureOpen();
    state.setRequestHook(fn);
    installFetchInterceptor(state);
    const patterns = state.fetchPatterns;
    const toggleFetch = (sid: string) =>
      patterns.length > 0
        ? state.cdp.send("Fetch.enable", { patterns }, sid)
        : state.cdp.send("Fetch.disable", undefined, sid);
    const browser = patterns.length > 0 || this.#browserWorkerGuard ? this.guardBrowser() : undefined;
    await Promise.all([
      browser,
      ...[...state.ownedSessions].map((sid) => toggleFetch(sid).catch(this.unlessClosed(sid))),
      ...[...state.childSessions]
        .filter((sid) => !state.heldSessions.has(sid))
        .map((sid) =>
          toggleFetch(sid).catch(() => debuglog("belljar")("control: Child Fetch toggle failed")),
        ),
    ]);
    await this.closeEarlier();
  }

  dialogEvents(tab?: string): Contracts.JavaScriptDialogEvent[] {
    return dialogEvents(this.#state, tab);
  }

  setDialogPolicy(policy: Contracts.JavaScriptDialogPolicy): void {
    setDialogPolicy(this.#state, policy);
  }

  /** Cross-origin frames under the active tab. */
  listFrameTargets(): Promise<Contracts.FrameTargetInfo[]> {
    return this.afterSecretGuards(() => ControlFrames.listFrameTargets(this.#state));
  }

  evaluateIsolatedInFrame<T = unknown>(frameIndex: number, expression: string): Promise<T> {
    return this.afterSecretGuards(() =>
      ControlFrames.evaluateIsolatedInFrame<T>(this.#state, frameIndex, expression),
    );
  }

  frameViewportOrigin(frameIndex: number): Promise<{ x: number; y: number }> {
    return this.afterSecretGuards(() => ControlFrames.frameViewportOrigin(this.#state, frameIndex));
  }

  setFileInputFiles(
    elementExpression: string,
    files: readonly string[],
    frameIndex?: number,
  ): Promise<boolean> {
    return this.afterSecretGuards(() =>
      ControlFrames.setFileInputFiles(this.#state, elementExpression, files, frameIndex),
    );
  }

  getLastMainDocumentStatus(): number | undefined {
    return this.#state.lastMainDocumentStatus;
  }

  getLastMainDocumentHeaders(): Record<string, string> | undefined {
    const headers = this.#state.lastMainDocumentHeaders;
    return headers ? { ...headers } : undefined;
  }

  get isClosed(): boolean {
    return this.#state.closed || this.#state.closing;
  }

  onClose(listener: () => void): () => void {
    return this.#state.onClose(listener);
  }

  assertControlActive(): void {
    this.#state.ensureOpen();
  }

  assertControlMutation(verb: string): void {
    this.#state.ensureOpen();
    this.#state.assertMutationAllowed(verb);
  }

  private runReadOnlyProbe<T = unknown>(probe: ReadOnlyDomProbe): Promise<T> {
    this.#state.ensureOpen();
    return this.callIsolatedModule<T>("dom", "", "readOnlyProbe", probe);
  }

  private callIsolatedModule<T>(key: string, source: string, op: string, args?: unknown, frameId?: string) {
    const state = this.#state;
    const scope = (args as { scope?: { refs?: unknown } } | undefined)?.scope;
    const readOnly = op === "readOnlyProbe" || (op === "snapshot" && scope?.refs === "read_only");
    if (key === "dom" && readOnly) this.assertControlActive();
    else this.assertControlMutation("evaluateIsolated");
    const call = (sid: string, fid?: string) =>
      callIsolatedModule<T>(state.cdp, sid, key, source, op, args, fid);
    return this.afterSecretGuards(() =>
      frameId === undefined ? state.inMainFrame(call) : call(state.sessionId, frameId),
    );
  }

  /** The lease now ends later (see `LeaseCustody.extendForReview`). */
  setDeadline(deadlineMs: number): void {
    this.#state.deadlineMs = deadlineMs;
  }

  private createGuardedBridge(): GuardedControlBridge {
    const state = this.#state;
    const self = this;
    return {
      get sessionId(): string {
        return self.sessionId;
      },
      get deadlineMs(): number {
        return state.deadlineMs;
      },
      browserVersion: state.readiness.engineVersion,
      userAgent: state.userAgent,
      get isClosed(): boolean {
        return self.isClosed || self.#state.cdp.isClosed;
      },
      assertControlActive: () => this.assertControlActive(),
      assertControlMutation: (verb: string) => this.assertControlMutation(verb),
      onClose: (listener: () => void) => this.onClose(listener),
      onActiveTabChange: (listener) => {
        state.activeTabListeners.add(listener);
        return () => state.activeTabListeners.delete(listener);
      },
      listTabs: () => this.listTabs(),
      openTab: (url) => this.openTab(url),
      switchTab: (targetId) => this.switchTab(targetId),
      closeTab: (targetId) => this.closeTab(targetId),
      printPdf: (options) => printPdf(state, options),
      dispatchGuardedCdp: <T extends Record<string, unknown> = Record<string, unknown>>(
        method: string,
        params?: Record<string, unknown>,
        options?: GuardedCdpSendOptions,
      ) => this.afterSecretGuards(() => dispatchGuardedCdp<T>(state, method, params, options)),
      subscribeGuardedEvents: (handler, options) => subscribeGuardedEvents(state, handler, options),
      runReadOnlyProbe: <T = unknown>(probe: ReadOnlyDomProbe) => this.runReadOnlyProbe<T>(probe),
      callIsolatedModule: <T = unknown>(
        moduleKey: string,
        moduleSource: string,
        op: string,
        args?: unknown,
        frameId?: string,
      ) => this.callIsolatedModule<T>(moduleKey, moduleSource, op, args, frameId),
      getLastMainDocumentStatus: () => this.getLastMainDocumentStatus(),
      getLastMainDocumentHeaders: () => this.getLastMainDocumentHeaders(),
      get screencast(): SharedScreencast {
        self.#screencast ??= new SharedScreencast(this, { onViewer: () => leaseUse(self).hold() });
        return self.#screencast;
      },
      writers: this.#writers,
    };
  }

  navigate(url: string, options: Contracts.NavigateOptions = {}): Promise<Contracts.NavigateResult> {
    return this.afterSecretGuards(() => navigate(this.#state, url, options));
  }

  async evaluateIsolated<T = unknown>(expression: string): Promise<T> {
    this.#state.ensureOpen();
    this.#state.assertMutationAllowed("evaluateIsolated");
    const state = this.#state;
    return this.afterSecretGuards(() =>
      state.inMainFrame((sid, frameId) => state.cdp.evaluateIsolated<T>(sid, expression, frameId)),
    );
  }

  async waitForSelector(selector: string, timeoutMs = 10_000): Promise<boolean> {
    this.#state.ensureOpen();
    const deadline = Math.min(Date.now() + timeoutMs, this.#state.deadlineMs);
    const expr = `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
    while (Date.now() <= deadline) {
      const found = await this.#state.evalInternalReadOnly<boolean>(expr);
      if (found) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  async queryText(selector: string): Promise<string | null> {
    this.#state.ensureOpen();
    const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.textContent : null; })()`;
    return this.#state.evalInternalReadOnly<string | null>(expr);
  }

  /** Page targets in this lease's browser context; the attached one is `active`. */
  listTabs(): Promise<Contracts.TabInfo[]> {
    return listTabs(this.#state);
  }

  /** Opens a tab in the lease context with full custody; `url` goes through egress-enforced `navigate`. */
  openTab(url?: string): Promise<Contracts.TabInfo> {
    return openTab(this.#state, url);
  }

  /** Makes an owned tab active; unknown or foreign targets fail closed with `TabError`. */
  switchTab(targetId: string): Promise<Contracts.TabInfo> {
    return switchTab(this.#state, targetId);
  }

  /** Closes an owned tab; refuses the last one. Closing the active tab activates another. */
  closeTab(targetId: string): Promise<void> {
    return closeTab(this.#state, targetId);
  }

  async screenshot(): Promise<Uint8Array> {
    this.#state.ensureOpen();
    const result = await this.#state.cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png" },
      this.sessionId,
    );
    return new Uint8Array(Buffer.from(result.data, "base64"));
  }

  get droppedReceipts(): number {
    return this.#state.cdpReceipts.dropped + this.#state.inFlightOverflow + this.#brokerDroppedBeforeAttach;
  }

  /** CDP and broker receipts in arrival order; append-only, so held indexes keep their objects. */
  networkReceipts(): Contracts.NetworkReceipt[] {
    return this.#state.cdpReceipts.toArray();
  }

  networkReceiptCursor(): number {
    return this.#state.cdpReceipts.total;
  }

  sliceNetworkReceipts(since: number): {
    receipts: Contracts.NetworkReceipt[];
    nextCursor: number;
    dropped: number;
  } {
    const { items, nextCursor, dropped } = this.#state.cdpReceipts.sliceSince(since);
    return { receipts: items, nextCursor, dropped };
  }

  bytesByResourceType(): Record<Contracts.ResourceType, number> {
    if (this.#state.broker.getTotalBytes() > 0) {
      return this.#state.broker.getBytesByResourceType();
    }
    return { ...this.#state.cdpBytes };
  }

  egressMeteringStats(): Contracts.EgressMeteringStats {
    return {
      ...this.#state.broker.getMeteringStats(),
      droppedReceipts: this.droppedReceipts,
    };
  }

  flightTrace(): Contracts.FlightTrace {
    const state = this.#state;
    return {
      leaseId: this.leaseId,
      generation: this.generation,
      principalId: state.principalId,
      startedAtMs: state.startedAtMs,
      readiness: state.readiness,
      actions: [...state.actions],
      network: this.networkReceipts(),
      bytesByResourceType: this.bytesByResourceType(),
      terminalOutcome: state.lastTerminalOutcome,
    };
  }

  async close(): Promise<void> {
    if (!this.#state.beginClose()) return;
    await this.#screencast?.close().catch(() => debuglog("belljar")("control: Screencast close failed"));
    await this.#state.releaseWorkerFetch();
    this.#state.finishClose();
  }
}
