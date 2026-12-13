import type * as Contracts from "@belljar/contracts";
import { dialogEvents, installDialogHandler, setDialogPolicy } from "./control-dialogs.ts";
import { installFetchInterceptor } from "./control-fetch.ts";
import * as ControlFrames from "./control-frames.ts";
import { capitalizeResourceType, installNetworkListeners } from "./control-network.ts";
import { ControlState, type QuietBrowserControlOptions } from "./control-state.ts";
import { closeTab, listTabs, openTab, switchTab } from "./control-tabs.ts";
import { dispatchGuardedCdp, type GuardedCdpSendOptions, subscribeGuardedEvents } from "./guarded-cdp.ts";
import { navigate } from "./navigation.ts";
import { buildReadOnlyProbeExpression, type ReadOnlyDomProbe } from "./read-only-probes.ts";
import { SharedScreencast } from "./screencast-hub.ts";
import { BROWSER_WORKER_AUTO_ATTACH, REQUEST_HOOK_PATTERNS } from "./target-policy.ts";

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
  readonly #state: ControlState;
  private get sessionId() {
    return this.#state.sessionId;
  }
  private constructor(options: QuietBrowserControlOptions) {
    this.#state = new ControlState(options);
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
    installNetworkListeners(state);
    ControlFrames.installFrameTracking(state);
    if (this.role === "owner" && this.capability !== "read") installDialogHandler(state);
    // Enable ONLY Page and Network; NEVER Runtime.enable!
    if (state.preEnabled) state.networkEnabled.add(this.sessionId);
    const enableCalls: Promise<unknown>[] = state.preEnabled
      ? []
      : [
          state.cdp.send("Page.enable", undefined, this.sessionId),
          state.ensureNetworkEnabled(this.sessionId),
        ];

    for (const type of state.egressPolicy.stripResourceTypes ?? []) {
      state.baseFetchPatterns.push({
        resourceType: capitalizeResourceType(type),
        requestStage: "Request",
      });
    }
    if (state.interceptsEveryRequest) state.baseFetchPatterns.push(...REQUEST_HOOK_PATTERNS);
    if (!state.egressPolicy.followOffsiteRedirects) {
      state.baseFetchPatterns.push({
        urlPattern: "https://*",
        requestStage: "Response",
      });
    }
    state.fetchPatterns.push(...state.baseFetchPatterns);
    if (state.fetchPatterns.length > 0) {
      installFetchInterceptor(state);
      enableCalls.push(state.cdp.send("Fetch.enable", { patterns: state.fetchPatterns }, this.sessionId));
    }
    if (this.role === "owner" && (state.interceptsEveryRequest || (state.identity && state.renderProfile))) {
      ControlFrames.installBrowserWorkerGuard(state);
      enableCalls.push(
        state.cdp.send("Target.setAutoAttach", BROWSER_WORKER_AUTO_ATTACH).then(
          () => {},
          () => {},
        ),
      );
    }
    if (state.readOnly) {
      ControlFrames.installReadOnlyChildGuard(state);
      enableCalls.push(state.armReadOnlyPage(this.sessionId));
    } else {
      if (state.secretVault) enableCalls.push(state.armSocketGuard(this.sessionId));
      if (this.role === "owner") enableCalls.push(state.armFrameAutoAttach(this.sessionId));
    }

    if (!state.mainFrameId) {
      enableCalls.push(
        state.cdp
          .getMainFrameId(this.sessionId)
          .then((frameId) => {
            if (!state.mainFrameId) {
              state.mainFrameId = frameId;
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
  async setRequestHook(fn: Contracts.RequestHookHandler | null): Promise<void> {
    const state = this.#state;
    state.ensureOpen();
    state.assertMutationAllowed("Fetch.enable");
    state.requestHook = fn;
    state.fetchPatterns.length = 0;
    state.fetchPatterns.push(
      ...state.baseFetchPatterns,
      ...(fn && !state.interceptsEveryRequest ? REQUEST_HOOK_PATTERNS : []),
    );
    installFetchInterceptor(state);
    await Promise.all(
      [...state.ownedSessions].map((sid) =>
        state.fetchPatterns.length > 0
          ? state.cdp.send("Fetch.enable", { patterns: state.fetchPatterns }, sid)
          : state.cdp.send("Fetch.disable", undefined, sid),
      ),
    );
  }

  dialogEvents(): Contracts.JavaScriptDialogEvent[] {
    return dialogEvents(this.#state);
  }

  setDialogPolicy(policy: Contracts.JavaScriptDialogPolicy): void {
    setDialogPolicy(this.#state, policy);
  }

  /** Cross-origin frames under the active tab. */
  listFrameTargets(): Promise<Contracts.FrameTargetInfo[]> {
    return ControlFrames.listFrameTargets(this.#state);
  }

  evaluateIsolatedInFrame<T = unknown>(frameIndex: number, expression: string): Promise<T> {
    return ControlFrames.evaluateIsolatedInFrame<T>(this.#state, frameIndex, expression);
  }

  frameViewportOrigin(frameIndex: number): Promise<{ x: number; y: number }> {
    return ControlFrames.frameViewportOrigin(this.#state, frameIndex);
  }

  setFileInputFiles(
    elementExpression: string,
    files: readonly string[],
    frameIndex?: number,
  ): Promise<boolean> {
    return ControlFrames.setFileInputFiles(this.#state, elementExpression, files, frameIndex);
  }

  getLastMainDocumentStatus(): number | undefined {
    return this.#state.lastMainDocumentStatus;
  }

  getLastMainDocumentHeaders(): Record<string, string> | undefined {
    return this.#state.lastMainDocumentHeaders ? { ...this.#state.lastMainDocumentHeaders } : undefined;
  }

  get isClosed(): boolean {
    return this.#state.closed || this.#state.closing;
  }

  onClose(listener: () => void): () => void {
    if (this.#state.closed) {
      try {
        listener();
      } catch {}
      return () => {};
    }
    this.#state.closeListeners.add(listener);
    return () => {
      this.#state.closeListeners.delete(listener);
    };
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
    return this.#state.evalInMainFrame<T>(buildReadOnlyProbeExpression(probe));
  }

  private createGuardedBridge(): GuardedControlBridge {
    const state = this.#state;
    const self = this;
    return {
      get sessionId(): string {
        return self.sessionId;
      },
      deadlineMs: state.deadlineMs,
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
      dispatchGuardedCdp: <T extends Record<string, unknown> = Record<string, unknown>>(
        method: string,
        params?: Record<string, unknown>,
        options?: GuardedCdpSendOptions,
      ) => dispatchGuardedCdp<T>(state, method, params, options),
      subscribeGuardedEvents: (handler, options) => subscribeGuardedEvents(state, handler, options),
      runReadOnlyProbe: <T = unknown>(probe: ReadOnlyDomProbe) => this.runReadOnlyProbe<T>(probe),
      getLastMainDocumentStatus: () => this.getLastMainDocumentStatus(),
      getLastMainDocumentHeaders: () => this.getLastMainDocumentHeaders(),
      get screencast(): SharedScreencast {
        self.#screencast ??= new SharedScreencast(this);
        return self.#screencast;
      },
    };
  }

  navigate(url: string, options: Contracts.NavigateOptions = {}): Promise<Contracts.NavigateResult> {
    return navigate(this.#state, url, options);
  }

  async evaluateIsolated<T = unknown>(expression: string): Promise<T> {
    this.#state.ensureOpen();
    this.#state.assertMutationAllowed("evaluateIsolated");
    return this.#state.evalInMainFrame<T>(expression);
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
    return (
      this.#state.cdpReceipts.dropped + this.#state.inFlightOverflow + this.#state.broker.droppedReceipts
    );
  }

  networkReceipts(): Contracts.NetworkReceipt[] {
    return [...this.#state.cdpReceipts.toArray(), ...this.#state.broker.getReceipts()];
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
    const state = this.#state;
    if (state.closed || state.closing) return;
    state.closing = true;
    if (this.#screencast) await this.#screencast.close().catch(() => {});
    state.closed = true;
    state.requestHook = null;
    for (const off of state.unsubscribers) off();
    state.unsubscribers.length = 0;
    state.inFlight.clear();
    const listeners = [...state.closeListeners];
    state.closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
  }
}
