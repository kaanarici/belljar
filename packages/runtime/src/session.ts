import {
  type ActionStep,
  type ActOptions,
  type ActReceipt,
  attachSnapshotHelpers,
  type BatchActionReceipt,
  type BatchRunOptions,
  type BrowserControl,
  type CapturedApiExchange,
  type DownloadReceipt,
  type EgressMeteringStats,
  type ExportedApiSpec,
  type FlightTrace,
  type HandoffDetection,
  type HandoffInputEvent,
  type HumanizeOptions,
  type JavaScriptDialogEvent,
  type JavaScriptDialogPolicy,
  type NavigateOptions,
  type NavigateResult,
  type NetworkReceipt,
  type PageSnapshot,
  type PreparedReceiptEvidence,
  type ProfileBundleData,
  type ProfileOriginStorage,
  type ReceiptPrepareOptions,
  type RecordingManifest,
  type ScreencastRecordingOptions,
  type ScriptOptions,
  type ScriptResult,
  type SecretResolver,
  type SessionCookieState,
  type SignedEvidenceReceipt,
  type SnapshotOptions,
  type TabInfo,
  type TerminalOutcome,
} from "@belljar/contracts";
import {
  buildSnapshotExpression,
  getGuardedControlBridge,
  type ScreencastFrame,
  ScreencastHub,
} from "@belljar/engine/internal";
import { exportApiSpec } from "./api-exporter.ts";
import { type CdpSessionBridge, extractCdpBridge } from "./cdp-bridge.ts";
import { redactSecrets } from "./executor/batch.ts";
import type { FusedSnapshotSlot } from "./executor/target.ts";
import {
  createPointerState,
  type ExecutorContext,
  executeAction,
  executeBatch,
  IdempotencyLedger,
} from "./executor.ts";
import { buildRestoreIndexedDbScript, HandoffController } from "./handoff.ts";
import { dispatchHumanInput, LiveScreencast, type LiveViewerHandle } from "./live-view.ts";

type GuardedControlBridge = NonNullable<ReturnType<typeof getGuardedControlBridge>>;
type ScreencastSink = Parameters<ScreencastHub["addSink"]>[0];

import { NetworkCapture } from "./network-capture.ts";
import { normalizeAllowedOrigins } from "./profiles.ts";
import { prepareReceiptEvidence, signPreparedReceiptEvidence } from "./receipts.ts";
import { HeadlessScreencastRecorder } from "./recorder.ts";
import { refusedActReceipt, refusedBatchReceipt } from "./refusals.ts";
import { executeSandboxedScript } from "./script.ts";
import { assertSnapshotBudget, captureSnapshot, SnapshotTracker } from "./snapshot.ts";
import { type SignedTrace, TraceRecorder } from "./trace.ts";
import { type WatchEvent, type WatchOptions, watchSession } from "./watch.ts";

export interface RuntimeSessionOptions {
  secretVault?: SecretResolver;
  /** Principal this session acts for; principal-scoped secrets resolve only for it. */
  principalId?: string;
  /**
   * Directories `upload` steps may read files from (symlinks resolved). The session's download directory,
   * once enabled, is always allowed; with neither, every upload is refused.
   */
  uploadRoots?: readonly string[];
  /** Enables realistic human pointer, scroll, and keyboard physics across act() and run(). */
  humanize?: boolean | HumanizeOptions;
}

export interface SessionTraceOptions {
  traceId?: string;
  /** Extra redactor, applied after the session's secret vault (which always runs). */
  redact?: (text: string) => string;
  /**
   * Also record JSON GETs the page sent with cookies or auth (their bodies land in the trace). They replay
   * only through `runCompiledWorkflow({ includeSessionCookies, cookieOrigins })` inside a live session.
   */
  recordCredentialedGets?: boolean;
}

export interface SessionTraceHandle {
  readonly recorder: TraceRecorder;
  /** Ends recording, captures settled read-only JSON GETs, and signs (ephemeral key when none is given). */
  stop(privateKeyPem?: string): Promise<SignedTrace>;
}

/**
 * JSON GETs are the only exchanges `compileTrace` can graduate to direct HTTP replay; credentialed ones only
 * when the recording opted in (they replay only with the live session's cookies).
 */
function isReplayableExchange(exchange: CapturedApiExchange, credentialed: boolean): boolean {
  return (
    exchange.method.toUpperCase() === "GET" &&
    (credentialed || !exchange.authRequired) &&
    /json/i.test(exchange.contentType)
  );
}

export interface IssueReceiptOptions {
  records: readonly unknown[];
  privateKeyPem: string;
  keyId?: string;
  manifestDigest?: string;
  requireClean?: boolean;
  includeRecording?: boolean;
  settleTimeoutMs?: number;
}

export class RuntimeSession {
  readonly control: BrowserControl;
  private readonly bridge: CdpSessionBridge | null;
  private readonly capture: NetworkCapture;
  private readonly snapshotTracker = new SnapshotTracker();
  private readonly idempotencyLedger = new IdempotencyLedger();
  private readonly handoffCtrl: HandoffController;
  private readonly recorder: HeadlessScreencastRecorder;
  private readonly unsubscribeControlClose: () => void;
  private readonly profileCleanups: Array<() => void> = [];
  private readonly live: LiveScreencast;
  private readonly secretVault?: SecretResolver;
  private readonly principalId?: string;
  private readonly uploadRoots: readonly string[];
  private readonly humanize?: boolean | HumanizeOptions;
  private readonly pointerState = createPointerState();
  /** The last snapshot handed out; `{ role, name }` targets resolve against it. */
  private latestSnapshot?: PageSnapshot;
  private _humanInteractionSeq = 0;
  private lastUrl = "";
  private lastStatus?: number;
  private closed = false;
  private tracing?: { recorder: TraceRecorder; exchangeCursor: number; credentialed: boolean };

  constructor(control: BrowserControl, options: RuntimeSessionOptions = {}) {
    this.control = control;
    this.secretVault = options.secretVault;
    this.principalId = options.principalId;
    this.uploadRoots = [...(options.uploadRoots ?? [])];
    this.humanize = options.humanize;
    this.bridge = extractCdpBridge(control);
    const allowNetworkToggle = control.role !== "observer" && control.capability !== "read";
    this.capture = new NetworkCapture(this.bridge, { allowNetworkToggle });
    this.handoffCtrl = new HandoffController(control, this.bridge);
    this.recorder = new HeadlessScreencastRecorder(this.bridge, control.leaseId, control.generation);
    this.live = new LiveScreencast(
      () => new ScreencastHub({ handle: this.tabBridge(), quality: 60, canBroadcast: () => !this.closed }),
    );
    this.unsubscribeControlClose = this.bridge
      ? this.bridge.onControlClose(() => {
          this.closed = true;
          void this.live.close();
          this.recorder.cleanupSync();
          this.capture.close();
        })
      : () => {};
  }

  get humanInteractionSeq(): number {
    return this._humanInteractionSeq;
  }

  get latestSnapshotId(): number {
    return this.snapshotTracker.latestSnapshotId;
  }

  get isNetworkDomainEnabled(): boolean {
    return this.capture.isNetworkDomainEnabled;
  }

  recordHumanInteraction(seq?: number): number {
    this._humanInteractionSeq =
      seq !== undefined ? Math.max(this._humanInteractionSeq + 1, seq) : this._humanInteractionSeq + 1;
    return this._humanInteractionSeq;
  }

  private createExecutorContext(fusedSnapshot?: FusedSnapshotSlot): ExecutorContext {
    return {
      ...(fusedSnapshot ? { fusedSnapshot } : {}),
      getLatestSnapshotId: () => this.snapshotTracker.latestSnapshotId,
      getHumanInteractionSeq: () => this._humanInteractionSeq,
      onNavigation: () => {
        this.snapshotTracker.resetBaselines();
      },
      idempotencyLedger: this.idempotencyLedger,
      getLatestSnapshot: () =>
        this.latestSnapshot?.snapshotId === this.snapshotTracker.latestSnapshotId
          ? this.latestSnapshot
          : undefined,
      uploadRoots: [
        ...this.uploadRoots,
        ...(this.capture.downloadDirectory ? [this.capture.downloadDirectory] : []),
      ],
      ...(this.secretVault ? { secretVault: this.secretVault } : {}),
      ...(this.principalId !== undefined ? { principalId: this.principalId } : {}),
      ...(this.humanize !== undefined ? { humanize: this.humanize } : {}),
      pointerState: this.pointerState,
    };
  }

  get downloadDirectory(): string | null {
    return this.capture.downloadDirectory;
  }

  get recordingDirectory(): string | null {
    return this.recorder.tempDirectory;
  }

  async enableDownloads(): Promise<string | null> {
    await this.capture.ensureNetworkEnabled();
    return this.capture.enableDownloads();
  }

  /**
   * Records `goto`, `snapshot` and `act` (with each target's role and name) plus anonymous JSON GETs into
   * a signed trace: `const t = session.startTraceRecording(); ...; compileTrace(parseAndVerifyTrace((await
   * t.stop(key)).ndjson, publicKey))`. `run()` and tab switches refuse while recording, so a trace never
   * silently misses a step.
   */
  startTraceRecording(options: SessionTraceOptions = {}): SessionTraceHandle {
    if (this.closed) throw new Error("Runtime session is closed");
    if (this.tracing) throw new Error("A trace recording is already active on this session");
    const vault = this.secretVault;
    const extra = options.redact;
    const recorder = new TraceRecorder({
      principalId: this.principalId ?? this.control.flightTrace().principalId,
      startUrl: this.lastUrl || "about:blank",
      ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
      redact: (text) => {
        const vaulted = vault ? vault.redact(text) : text;
        return extra ? extra(vaulted) : vaulted;
      },
    });
    const tracing = {
      recorder,
      exchangeCursor: this.capture.getExchangeCount(),
      credentialed: options.recordCredentialedGets === true,
    };
    this.tracing = tracing;
    return {
      recorder,
      stop: async (privateKeyPem) => {
        if (this.tracing !== tracing) throw new Error("Trace recording already stopped");
        await this.capture.waitForInFlightApiRequests(2_000);
        this.traceExchanges();
        this.tracing = undefined;
        return recorder.finalize(privateKeyPem);
      },
    };
  }

  /** Records exchanges captured since the last call, after the step that caused them. */
  private traceExchanges(): void {
    const tracing = this.tracing;
    if (!tracing) return;
    const fresh = this.capture.getApiExchanges(tracing.exchangeCursor);
    tracing.exchangeCursor += fresh.length;
    for (const exchange of fresh) {
      if (!isReplayableExchange(exchange, tracing.credentialed)) continue;
      tracing.recorder.recordHttp({ ...exchange, ...(exchange.authRequired ? { credentialed: true } : {}) });
    }
  }

  private assertNotTracing(op: string): void {
    if (this.tracing) throw new Error(`${op}() is not recorded into traces; stop the trace recording first`);
  }

  async goto(url: string, options?: NavigateOptions): Promise<NavigateResult> {
    using _input = this.handoffCtrl.beginInput();
    this.traceExchanges();
    if (options?.signal?.aborted) {
      throw Object.assign(new Error("navigation_aborted"), { code: "aborted" });
    }
    await this.capture.ensureNetworkEnabled();
    if (options?.signal?.aborted) {
      throw Object.assign(new Error("navigation_aborted"), { code: "aborted" });
    }
    const res = await this.control.navigate(url, options);
    this.lastUrl = res.finalUrl;
    this.lastStatus = res.status;
    this.snapshotTracker.resetBaselines();
    if (!options?.signal?.aborted) {
      await this.capture.flushPendingBodies(200);
    }
    this.tracing?.recorder.recordNavigate({ url, finalUrl: res.finalUrl, status: res.status });
    return res;
  }

  tabs(): Promise<TabInfo[]> {
    return this.tabBridge().listTabs();
  }

  async openTab(url?: string): Promise<TabInfo> {
    using _input = this.handoffCtrl.beginInput();
    this.assertNotTracing("openTab");
    return this.onActiveTab(await this.tabBridge().openTab(url));
  }

  async switchTab(targetId: string): Promise<TabInfo> {
    using _input = this.handoffCtrl.beginInput();
    this.assertNotTracing("switchTab");
    return this.onActiveTab(await this.tabBridge().switchTab(targetId));
  }

  async closeTab(targetId: string): Promise<void> {
    using _input = this.handoffCtrl.beginInput();
    this.assertNotTracing("closeTab");
    await this.tabBridge().closeTab(targetId);
    this.snapshotTracker.resetBaselines();
    this.lastUrl = "";
  }

  private tabBridge(): GuardedControlBridge {
    const handle = getGuardedControlBridge(this.control);
    if (!handle) throw new Error("Tabs require a CDP-backed browser control");
    return handle;
  }

  private onActiveTab(tab: TabInfo): TabInfo {
    this.snapshotTracker.resetBaselines();
    this.lastUrl = tab.url;
    this.lastStatus = this.control.getLastMainDocumentStatus?.();
    return tab;
  }

  /** Forwards live-view input to the active tab and bumps `humanInteractionSeq`. */
  async dispatchHumanInput(event: HandoffInputEvent): Promise<number> {
    await dispatchHumanInput(this.control, event);
    return this.recordHumanInteraction();
  }

  /**
   * Adds a live-view viewer to the session's shared screencast, which follows the active tab, runs only
   * while viewers are attached, and refuses past `MAX_LIVE_VIEWERS` (`LiveViewerLimitError`).
   */
  async addLiveViewer(
    sink: ScreencastSink,
    options: { ttlMs: number; tokenId: string; minFrameIntervalMs?: number },
  ): Promise<LiveViewerHandle> {
    if (this.closed) throw new Error("Runtime session is closed");
    return this.live.addSink(sink, options.ttlMs, {
      tokenId: options.tokenId,
      ...(options.minFrameIntervalMs !== undefined ? { minFrameIntervalMs: options.minFrameIntervalMs } : {}),
    });
  }

  /** Live-view viewers attached and whether the CDP screencast is running for them. */
  get liveViewStatus(): { viewers: number; streaming: boolean } {
    return { viewers: this.live.activeViewers, streaming: this.live.streaming };
  }

  async liveFrame(): Promise<ScreencastFrame | null> {
    if (this.closed) throw new Error("Runtime session is closed");
    return this.live.frame();
  }

  removeLiveViewers(tokenId?: string): void {
    this.live.removeViewersMatching((meta) => tokenId === undefined || meta.tokenId === tokenId);
  }

  async snapshot(options?: SnapshotOptions): Promise<PageSnapshot> {
    if (options?.signal?.aborted) {
      throw Object.assign(new Error("snapshot_aborted"), { code: "aborted" });
    }
    this.traceExchanges();
    const snap = await captureSnapshot(this.control, options, this.bridge, this.snapshotTracker);
    this.lastUrl = snap.url;
    return this.recordedSnapshot(snap);
  }

  /** The `Cookie` header the browser would send to `url` (httpOnly included), for credentialed replay. */
  async cookieHeader(url: string): Promise<string | undefined> {
    if (!this.bridge) return undefined;
    const { cookies } = await this.bridge.send<{ cookies?: Array<{ name: string; value: string }> }>(
      "Network.getCookies",
      { urls: [url] },
    );
    const header = (cookies ?? []).map((c) => `${c.name}=${c.value}`).join("; ");
    return header || undefined;
  }

  /** Native JS dialogs the control auto-answered (alert/confirm/prompt/beforeunload), oldest first. */
  dialogs(): JavaScriptDialogEvent[] {
    return redactSecrets(this.control.dialogEvents?.() ?? [], this.secretVault);
  }

  /** How later dialogs are answered; the default dismisses them (and accepts `beforeunload`). */
  setDialogPolicy(policy: JavaScriptDialogPolicy): void {
    if (!this.control.setDialogPolicy) throw new Error("Dialog policy needs a CDP-backed browser control");
    this.control.setDialogPolicy(policy);
  }

  private recordedSnapshot(snap: PageSnapshot): PageSnapshot {
    const redacted = this.redactSnapshot(snap);
    this.latestSnapshot = redacted;
    this.tracing?.recorder.recordSnapshot(redacted);
    return redacted;
  }

  /** Field values filled from a secret (any input type) must never reach the caller in plaintext. */
  private redactSnapshot(snap: PageSnapshot): PageSnapshot {
    if (!this.secretVault || this.secretVault.size === 0) return snap;
    const { find: _find, findAll: _findAll, ...data } = snap;
    return attachSnapshotHelpers(redactSecrets(data, this.secretVault));
  }

  /**
   * Streams compact line diffs whenever the page changes. Frames come from the read-only ref table with
   * their own tracker, so watching never bumps `latestSnapshotId`, never clobbers the agent's diff baseline,
   * and never restamps the owner refs a pinned `snapshotId` act resolves against.
   */
  watch(options?: WatchOptions): AsyncGenerator<WatchEvent, void, void> {
    const watchTracker = new SnapshotTracker();
    return watchSession(
      {
        snapshot: async (snapOptions) => {
          const snap = this.redactSnapshot(
            await captureSnapshot(this.control, snapOptions, this.bridge, watchTracker, {
              readOnlyRefs: true,
            }),
          );
          // Read-only refs are a separate table; `@wN` keeps them from being mistaken for actionable `@eN`.
          return { ...snap, tree: snap.tree.replace(/@(f\d+)?e(\d+)/g, "@$1w$2") };
        },
        isClosed: () => this.closed,
      },
      options,
    );
  }

  async act(step: ActionStep, options?: ActOptions): Promise<ActReceipt> {
    if (this.handoffCtrl.state !== "active" && !options?.throwOnRefusal) {
      return refusedActReceipt(this.control, step, "controller_busy", "Session is paused for handoff");
    }
    using _input = this.handoffCtrl.beginInput();
    if (options?.signal?.aborted) {
      throw Object.assign(new Error("action_aborted"), { code: "aborted" });
    }
    this.traceExchanges();
    const fused = this.fusedSnapshotSlot(options);
    const receipt = await executeAction(
      this.control,
      this.bridge,
      this.capture,
      step,
      options,
      this.createExecutorContext(fused),
    );
    if (receipt.url) this.lastUrl = receipt.url;
    const liveStatus = this.control.getLastMainDocumentStatus?.();
    if (liveStatus !== undefined) this.lastStatus = liveStatus;
    this.tracing?.recorder.recordAction(step, receipt);
    const snap = await this.returnedSnapshot(options, receipt.outcome, fused);
    if (snap) receipt.snapshot = snap;
    return receipt;
  }

  async run(steps: readonly ActionStep[], options?: BatchRunOptions): Promise<BatchActionReceipt> {
    if (this.handoffCtrl.state !== "active" && !options?.throwOnRefusal) {
      return refusedBatchReceipt(this.control, "controller_busy", "Session is paused for handoff");
    }
    using _input = this.handoffCtrl.beginInput();
    this.assertNotTracing("run");
    if (options?.signal?.aborted) {
      throw Object.assign(new Error("batch_aborted"), { code: "aborted" });
    }
    const fused = this.fusedSnapshotSlot(options);
    const receipt = await executeBatch(
      this.control,
      this.bridge,
      this.capture,
      steps,
      options,
      this.createExecutorContext(fused),
    );
    if (receipt.url) this.lastUrl = receipt.url;
    const liveStatus = this.control.getLastMainDocumentStatus?.();
    if (liveStatus !== undefined) this.lastStatus = liveStatus;
    else if (receipt.httpStatus !== undefined) this.lastStatus = receipt.httpStatus;
    const snap = await this.returnedSnapshot(options, receipt.outcome, fused);
    if (snap) receipt.snapshot = snap;
    return receipt;
  }

  /** Lets the last step's settle eval walk the owner snapshot `returnSnapshot` asks for. */
  private fusedSnapshotSlot(
    options: ActOptions | BatchRunOptions | undefined,
  ): FusedSnapshotSlot | undefined {
    if (options?.returnSnapshot !== "diff" && options?.returnSnapshot !== "full") return undefined;
    if (this.control.role === "observer" || this.control.capability === "read") return undefined;
    const snapOptions = returnSnapshotOptions(options);
    if (snapOptions.budgetTokens !== undefined) {
      try {
        assertSnapshotBudget(snapOptions.budgetTokens);
      } catch {
        return undefined;
      }
    }
    const snapshotId = this.snapshotTracker.latestSnapshotId + 1;
    return { snapshotId, expression: buildSnapshotExpression(snapOptions, { refs: "owner", snapshotId }) };
  }

  private async returnedSnapshot(
    options: ActOptions | BatchRunOptions | undefined,
    outcome: TerminalOutcome,
    fused: FusedSnapshotSlot | undefined,
  ): Promise<PageSnapshot | undefined> {
    if (options?.returnSnapshot !== "diff" && options?.returnSnapshot !== "full") return undefined;
    const inSync = fused?.attempted && fused.snapshotId === this.snapshotTracker.latestSnapshotId + 1;
    if (this.closed || options.signal?.aborted || outcome === "action_unknown_after_dispatch") {
      // The page's ref table may already carry the fused id; keep the tracker from reusing it.
      if (inSync) this.snapshotTracker.nextSnapshotId();
      return undefined;
    }
    const snapOptions = {
      ...returnSnapshotOptions(options),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    if (inSync && fused.result) {
      const snap = await captureSnapshot(
        this.control,
        snapOptions,
        this.bridge,
        this.snapshotTracker,
        {},
        fused.result,
      ).catch(() => undefined);
      if (snap) {
        this.lastUrl = snap.url;
        return this.recordedSnapshot(snap);
      }
    }
    // A retake reuses the fused id (the tracker never advanced), so ids stay gap-free.
    return this.snapshot(snapOptions).catch(() => undefined);
  }

  async script<T = unknown>(code: string, options?: ScriptOptions): Promise<ScriptResult<T>> {
    return executeSandboxedScript<T>(this, code, {
      ...options,
      capability: this.control.capability,
    });
  }

  receipts(): NetworkReceipt[] {
    return this.control.networkReceipts();
  }

  egressMeteringStats(): EgressMeteringStats | null {
    return this.control.egressMeteringStats?.() ?? null;
  }

  apiExchanges(): CapturedApiExchange[] {
    return redactSecrets(this.capture.getApiExchanges(), this.secretVault);
  }

  async exportApiSpec(): Promise<ExportedApiSpec> {
    await this.capture.flushPendingBodies(400);
    const sourceUrl =
      this.lastUrl ||
      (this.bridge
        ? await this.bridge
            .runReadOnlyProbe<{ url: string; title: string }>({ kind: "page_location" })
            .then((meta) => meta.url)
            .catch(() => "")
        : await this.control.evaluateIsolated<string>("location.href").catch(() => ""));
    return redactSecrets(
      exportApiSpec(this.capture.getApiExchanges(), sourceUrl, this.capture.getRedactedFields()),
      this.secretVault,
    );
  }

  async detectHandoff(): Promise<HandoffDetection> {
    const currentStatus = this.control.getLastMainDocumentStatus?.() ?? this.lastStatus;
    if (currentStatus !== undefined) this.lastStatus = currentStatus;
    return this.handoffCtrl.detect(currentStatus);
  }

  handoff(): HandoffController {
    return this.handoffCtrl;
  }

  async captureProfileData(allowedOrigins?: readonly string[]): Promise<{
    data: ProfileBundleData;
    allowedOrigins: string[];
  }> {
    const state = await this.handoffCtrl.exportState();
    const resolvedOrigins =
      allowedOrigins && allowedOrigins.length > 0
        ? normalizeAllowedOrigins(allowedOrigins)
        : state.origin && state.origin !== "null"
          ? normalizeAllowedOrigins([state.origin])
          : [];

    let cookies: SessionCookieState[] = state.cookies;
    if (this.bridge && resolvedOrigins.length > 0) {
      const res = await this.bridge.send<{
        cookies?: Array<{
          name: string;
          value: string;
          domain: string;
          path: string;
          expires?: number;
          httpOnly?: boolean;
          secure?: boolean;
          sameSite?: "Strict" | "Lax" | "None";
        }>;
      }>("Network.getCookies", { urls: resolvedOrigins });
      cookies = (res.cookies ?? []).map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        ...(c.expires !== undefined ? { expires: c.expires } : {}),
        ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
        ...(c.secure !== undefined ? { secure: c.secure } : {}),
        ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
      }));
    }

    const origins: ProfileOriginStorage[] = [];
    if (
      state.origin &&
      state.origin !== "null" &&
      (resolvedOrigins.length === 0 || resolvedOrigins.includes(state.origin))
    ) {
      origins.push({
        origin: state.origin,
        localStorage: { ...state.localStorage },
        ...(Object.keys(state.sessionStorage).length > 0
          ? { sessionStorage: { ...state.sessionStorage } }
          : {}),
        ...(state.indexedDb && state.indexedDb.length > 0 ? { indexedDb: state.indexedDb } : {}),
      });
    }

    return {
      data: {
        cookies,
        origins,
        savedAtMs: Date.now(),
      },
      allowedOrigins: resolvedOrigins,
    };
  }

  async restoreProfileData(data: ProfileBundleData, allowedOrigins?: readonly string[]): Promise<void> {
    using _in = this.handoff().beginInput();
    if (this.bridge) {
      this.bridge.assertMutation("restoreProfile");
    }
    const allowedSet =
      allowedOrigins && allowedOrigins.length > 0 ? new Set(normalizeAllowedOrigins(allowedOrigins)) : null;

    const cookiesToRestore = allowedSet
      ? data.cookies.filter((c) => {
          const cleanDomain = c.domain.replace(/^\./, "").toLowerCase();
          for (const origin of allowedSet) {
            try {
              const host = new URL(origin).hostname.toLowerCase();
              if (host === cleanDomain || host.endsWith(`.${cleanDomain}`)) return true;
            } catch {
              // ignore
            }
          }
          return false;
        })
      : data.cookies;

    if (this.bridge && cookiesToRestore.length > 0) {
      await this.bridge.send("Network.setCookies", {
        cookies: cookiesToRestore.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || "/",
          ...(c.expires !== undefined && c.expires > 0 ? { expires: c.expires } : {}),
          ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
          ...(c.secure !== undefined ? { secure: c.secure } : {}),
          ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
        })),
      });
    }

    const originsToRestore = allowedSet
      ? data.origins.filter((entry) => allowedSet.has(entry.origin))
      : data.origins;

    for (const entry of originsToRestore) {
      const lsKeys = Object.keys(entry.localStorage);
      const ssKeys = Object.keys(entry.sessionStorage ?? {});
      const idbDbs = entry.indexedDb ?? [];
      if (lsKeys.length === 0 && ssKeys.length === 0 && idbDbs.length === 0) continue;

      const idbSnippet =
        idbDbs.length > 0 ? `void (${buildRestoreIndexedDbScript(idbDbs, entry.origin)});` : "";
      const script = `(() => {
        if (location.origin !== ${JSON.stringify(entry.origin)}) return;
        try {
          const ls = ${JSON.stringify(entry.localStorage)};
          for (const [k, v] of Object.entries(ls)) {
            window.localStorage.setItem(k, String(v));
          }
        } catch {}
        try {
          const ss = ${JSON.stringify(entry.sessionStorage ?? {})};
          for (const [k, v] of Object.entries(ss)) {
            window.sessionStorage.setItem(k, String(v));
          }
        } catch {}
        ${idbSnippet}
      })();`;

      if (this.bridge) {
        const added = await this.bridge.send<{ identifier?: string }>(
          "Page.addScriptToEvaluateOnNewDocument",
          {
            source: script,
          },
        );
        const identifier = added.identifier;
        if (identifier) {
          let removed = false;
          const cleanupScript = () => {
            if (removed) return;
            removed = true;
            offNav();
            void this.bridge
              ?.send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
              .catch(() => {});
          };
          const offNav = this.bridge.on("Page.frameNavigated", (params) => {
            const frame = params.frame as { url?: string; parentId?: string } | undefined;
            if (!frame?.url || frame.parentId) return;
            try {
              if (new URL(frame.url).origin === entry.origin) {
                cleanupScript();
              }
            } catch {
              // ignore
            }
          });
          this.profileCleanups.push(() => {
            removed = true;
            offNav();
          });
        }
      }
    }
  }

  async waitForDownload(timeoutMs = 10_000): Promise<DownloadReceipt> {
    await this.enableDownloads();
    return this.capture.waitForDownload(timeoutMs);
  }

  downloads(): DownloadReceipt[] {
    return this.capture.getDownloads();
  }

  async screenshot(): Promise<Uint8Array> {
    return this.control.screenshot();
  }

  startRecording(options?: ScreencastRecordingOptions): Promise<RecordingManifest> {
    return this.recorder.start(options);
  }

  stopRecording(): Promise<RecordingManifest> {
    return this.recorder.stop();
  }

  exportRecording(destDir: string): RecordingManifest {
    return this.recorder.exportTo(destDir);
  }

  recordingManifest(): RecordingManifest {
    return this.recorder.manifest();
  }

  async prepareReceiptEvidence(options: ReceiptPrepareOptions = {}): Promise<PreparedReceiptEvidence> {
    await this.capture.waitForInFlightApiRequests(options.settleTimeoutMs ?? 2_000);
    await this.capture.flushPendingBodies(400);
    const pendingApiRequests = this.capture.getInFlightApiRequests();
    const trace = this.control.flightTrace();
    const sourceUrl =
      this.lastUrl ||
      (this.bridge
        ? await this.bridge
            .runReadOnlyProbe<{ url: string; title: string }>({ kind: "page_location" })
            .then((meta) => meta.url)
            .catch(() => "")
        : await this.control.evaluateIsolated<string>("location.href").catch(() => ""));
    const rec = options.includeRecording ? this.recorder.manifest() : undefined;
    const baseNetworkReceipts = this.control.networkReceipts();
    const unfinishedResponded = this.capture
      .getUnfinishedRespondedApiCalls()
      .map((r, idx): NetworkReceipt => {
        let origin = "";
        let host = "";
        try {
          const parsed = new URL(r.url);
          origin = parsed.origin;
          host = parsed.hostname;
        } catch {
          // ignore
        }
        return {
          requestId: `responded-unfinished-${idx}`,
          leaseId: this.control.leaseId,
          generation: this.control.generation,
          method: r.method,
          url: r.url,
          origin,
          host,
          resourceType: r.resourceType === "xhr" ? "xhr" : "fetch",
          status: r.status,
          allowed: false,
          blockedReason: "response_incomplete",
          bytesSent: 0,
          bytesReceived: 0,
          startedAtMs: Date.now(),
          durationMs: 0,
          requestHeaders: {},
          responseHeaders: {},
        };
      });
    const docStatus = this.control.getLastMainDocumentStatus?.() ?? this.lastStatus;
    return prepareReceiptEvidence({
      leaseId: this.control.leaseId,
      generation: this.control.generation,
      principalId: trace.principalId,
      engineVersion: trace.readiness?.engineVersion ?? "unknown",
      engineDigest: trace.readiness?.engineDigest ?? "unknown",
      sourceUrl,
      ...(docStatus !== undefined ? { documentStatus: docStatus } : {}),
      traceOutcome: trace.terminalOutcome,
      networkReceipts: [...baseNetworkReceipts, ...unfinishedResponded],
      apiExchanges: this.capture.getApiExchanges(),
      ...(pendingApiRequests.length > 0 ? { pendingApiRequests } : {}),
      redactedFields: this.capture.getRedactedFields(),
      ...(rec?.recordingId ? { recording: rec } : {}),
    });
  }

  async issueSignedReceipt(options: IssueReceiptOptions): Promise<SignedEvidenceReceipt> {
    const prepared = await this.prepareReceiptEvidence({
      ...(options.includeRecording !== undefined ? { includeRecording: options.includeRecording } : {}),
      ...(options.settleTimeoutMs !== undefined ? { settleTimeoutMs: options.settleTimeoutMs } : {}),
    });
    return signPreparedReceiptEvidence(prepared, {
      records: options.records,
      privateKeyPem: options.privateKeyPem,
      ...(options.keyId ? { keyId: options.keyId } : {}),
      ...(options.manifestDigest ? { manifestDigest: options.manifestDigest } : {}),
      ...(options.requireClean !== undefined ? { requireClean: options.requireClean } : {}),
    });
  }

  flightTrace(): FlightTrace {
    return this.control.flightTrace();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeControlClose();
    for (const cleanup of this.profileCleanups.splice(0, this.profileCleanups.length)) {
      cleanup();
    }
    await this.live.close();
    await this.recorder.close();
    this.capture.close();
    await this.control.close();
  }
}

function returnSnapshotOptions(options: ActOptions | BatchRunOptions): SnapshotOptions {
  return { ...(options.returnSnapshotOptions ?? {}), diff: options.returnSnapshot === "diff" };
}
