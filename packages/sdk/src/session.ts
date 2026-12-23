// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { describeSessionCapabilities } from "@belljar/contracts";
import type * as Stealth from "@belljar/contracts/stealth";
import { leaseUse } from "@belljar/engine/internal";
import type * as Runtime from "@belljar/runtime";
import { rotateSessionProxy } from "./browser-fetch.ts";
import * as NetworkInspection from "./network-inspection.ts";
import {
  type AttachedCdpController,
  type HandoffEndpoint,
  type OpenHandoffEndpointOptions,
  type SaveSessionProfileOptions,
  SessionAccess,
} from "./session-access.ts";
import { SessionActions, type SessionHookRegistration } from "./session-actions.ts";
import { SessionChallengeHelper } from "./session-challenge.ts";
import type * as Endpoints from "./session-endpoints.ts";
import { attachStickyFingerprint } from "./session-open.ts";
import type { SessionHandoff, SessionOpsFacade } from "./session-ops.ts";
import { type SearchSnapshotOptions, type SnapshotSearchMatch, searchSnapshot } from "./session-search.ts";
import {
  type FillSecretOptions,
  fillSessionSecret,
  fillSessionTotp,
  type SessionSecretBackend,
} from "./session-secrets.ts";

export type { FillSecretOptions, SearchSnapshotOptions, SnapshotSearchMatch };

export interface SessionLineage {
  readonly forkMetadata?: Contracts.ForkSessionMetadata;
  readonly egressPolicy: Contracts.EgressPolicy;
  readonly secretTripwire?: boolean;
  readonly secrets?: SessionSecretBackend;
  fork(
    parent: BrowserSession,
    count: number,
    options: Contracts.ForkSessionOptions,
  ): Promise<BrowserSession[]>;
}

export const MAX_FORK_COUNT = 16;

export class BrowserSession {
  readonly lease: Contracts.ReadyLease;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly persona?: Contracts.ResolvedPersona;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  readonly renderProfile?: Contracts.RenderProfile;
  readonly #actions: SessionActions;
  readonly #access: SessionAccess;
  readonly #challenge: SessionChallengeHelper;
  readonly #ops: SessionOpsFacade;
  readonly #control: Contracts.BrowserControl;
  private readonly provider: Contracts.LeaseProvider;
  private readonly onClosed: () => void;
  private _profileVersion?: number;
  private retirement?: Contracts.RetirementReceipt;
  readonly #lineage: SessionLineage;

  constructor(options: {
    lease: Contracts.ReadyLease;
    readiness: Contracts.ReadinessReceipt;
    controlToken: Contracts.ScopedControlToken;
    control: Contracts.BrowserControl;
    runtime: SessionOpsFacade;
    provider: Contracts.LeaseProvider;
    persona?: Contracts.ResolvedPersona;
    humanize?: boolean | Contracts.HumanizeOptions;
    renderProfile?: Contracts.RenderProfile;
    challengeSolver?: Stealth.ChallengeSolver;
    onChallengeEvent?: (event: Stealth.ChallengeEvent) => void;
    profileVersion?: number;
    lineage: SessionLineage;
    onClosed: () => void;
  }) {
    this.lease = options.lease;
    this.readiness = options.readiness;
    this.persona = options.persona;
    this.humanize = options.humanize;
    this.renderProfile = options.renderProfile;
    this.#access = new SessionAccess(options, (store, settings) => this.saveProfile(store, settings));
    this.#actions = new SessionActions(options.control, options.runtime, this.#access, this, () =>
      Boolean(this.retirement),
    );
    this.#challenge = new SessionChallengeHelper({
      leaseId: options.lease.leaseId,
      solver: options.challengeSolver,
      onEvent: options.onChallengeEvent,
      detect: () => this.detectHandoff(),
      snapshot: () => this.snapshot(),
      screenshot: async () => ({ data: await this.screenshot(), mimeType: "image/png" }),
      evalIsolated: <T = unknown>(expr: string) => this.#evalIsolatedChecked<T>(expr),
      withHumanControl: (review, liveView) => this.withHumanControl(review, liveView),
    });
    this.#ops = options.runtime;
    this.#control = options.control;
    this.provider = options.provider;
    this._profileVersion = options.profileVersion;
    this.onClosed = options.onClosed;
    this.#lineage = options.lineage;
  }

  /** Every call reaches the browser through here, so each one counts as use of the session. */
  get #runtime(): SessionOpsFacade {
    leaseUse(this.#control).touch();
    return this.#ops;
  }

  /** What this session supports (and why not), from its transport, role, capability and egress policy. */
  capabilities(): Contracts.SessionCapabilities {
    return describeSessionCapabilities({
      transport: this.#runtime.isRemote ? "remote" : "local",
      role: this.#control.role,
      capability: this.#control.capability,
      readOnly: this.#lineage.egressPolicy.readOnly === true,
      secretTripwire: this.#lineage.secretTripwire,
      // The local CDP bridge serves its endpoint with Bun.serve; Node.js hosts reach CDP through a daemon.
      localBridgeAvailable: typeof Bun !== "undefined",
    });
  }

  /** A copy of the egress policy this session's lease was created with. */
  get egressPolicy(): Contracts.EgressPolicy {
    return structuredClone(this.#lineage.egressPolicy);
  }

  /** Set on sessions created by `fork()`. */
  get forkMetadata(): Contracts.ForkSessionMetadata | undefined {
    return this.#lineage.forkMetadata;
  }

  /**
   * Clones this session `count` times (1..16) under the same principal: cookies, storage, and open tabs
   * are replayed into fresh isolated sessions.
   * `options.egressPolicy` may only narrow this session's policy. Every clone inherits this session's
   * hooks, armed before it is returned.
   */
  async fork(count = 1, options: Contracts.ForkSessionOptions = {}): Promise<BrowserSession[]> {
    const n = options.count ?? count;
    if (!Number.isInteger(n) || n < 1 || n > MAX_FORK_COUNT) {
      throw new RangeError(`fork count must be an integer in 1..${MAX_FORK_COUNT}`);
    }
    this.#access.assertOpen();
    await this.#actions.ready();
    const clones = await this.#lineage.fork(this, n, options);
    const inherited = this.hookRegistrations;
    if (inherited.length === 0) return clones;
    try {
      await Promise.all(clones.map((clone) => clone.installHooks(inherited)));
    } catch (error) {
      await Promise.allSettled(clones.map((clone) => clone.close("client_ended")));
      throw error;
    }
    return clones;
  }

  get profileVersion(): number | undefined {
    return this._profileVersion;
  }
  get downloadDirectory(): string | null {
    return this.#runtime.downloadDirectory;
  }
  get recordingDirectory(): string | null {
    return this.#runtime.recordingDirectory;
  }
  get humanInteractionSeq(): number {
    return this.#runtime.humanInteractionSeq;
  }
  get latestSnapshotId(): number {
    return this.#runtime.latestSnapshotId;
  }
  get isNetworkDomainEnabled(): boolean {
    return this.#runtime.isNetworkDomainEnabled;
  }
  goto(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    return this.#actions.goto(url, options);
  }

  /**
   * Registers hooks (chained in registration order) and returns their disposer.
   * `onRequest` runs only after egress/SSRF checks pass and is local-session only.
   */
  use(hooks: Contracts.SessionHooks, options?: Contracts.SessionHookOptions): () => void {
    return this.#actions.use(hooks, options);
  }

  /** Registered hooks in registration order (live `use()` calls not yet disposed). */
  get hookRegistrations(): readonly SessionHookRegistration[] {
    return this.#actions.hookRegistrations;
  }

  /**
   * Resolves once every `use({ onRequest })` is armed in the engine; rejects if one could not be. A request already on
   * its way by then, and the address it is redirected to, don't reach the hook: add hooks before opening the page.
   */
  whenHooksReady(): Promise<void> {
    return this.#actions.whenHooksReady();
  }

  /** Registers `registrations` in order, waits until they are armed, and returns their disposers. */
  installHooks(registrations: readonly SessionHookRegistration[]): Promise<Array<() => void>> {
    return this.#actions.installHooks(registrations);
  }

  act(step: Contracts.ActionStep, options?: Contracts.ActOptions): Promise<Contracts.ActReceipt> {
    return this.#actions.act(step, options);
  }

  /** Hooks: `beforeAction` vets every step up front (any deny refuses the batch); `onGate` runs after. */
  run(
    steps: readonly Contracts.ActionStep[],
    options?: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt> {
    return this.#actions.run(steps, options);
  }

  readonly registerSecret = (name: string, value: string, options: Contracts.RegisterSecretOptions) => {
    this.#access.assertOpen();
    if (!this.#lineage.secrets) throw new Error("Session secret backend unavailable");
    return this.#lineage.secrets.register(name, value, options);
  };
  readonly listSecrets = () => {
    this.#access.assertOpen();
    return this.#lineage.secrets?.list() ?? Promise.resolve([]);
  };
  readonly deleteSecret = (name: string) => {
    this.#access.assertOpen();
    return this.#lineage.secrets?.delete(name) ?? Promise.resolve(false);
  };
  readonly fillSecret = (target: Contracts.ActionTarget, secretName: string, options?: FillSecretOptions) =>
    fillSessionSecret((s, o) => this.act(s, o), target, secretName, options);
  readonly fillTotp = (target: Contracts.ActionTarget, secretName: string, options?: FillSecretOptions) =>
    fillSessionTotp(
      () => this.listSecrets(),
      (s, o) => this.act(s, o),
      target,
      secretName,
      options,
    );

  /** With hooks registered, script page ops go through this session's hooked `goto`/`act`/`run`. */
  script<T = unknown>(code: string, options?: Contracts.ScriptOptions): Promise<Contracts.ScriptResult<T>> {
    return this.#actions.script<T>(code, options);
  }
  async snapshot(
    options?: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput,
  ): Promise<Contracts.PageSnapshot> {
    this.#access.assertOpen();
    return this.#runtime.snapshot(options);
  }
  async dialogs(): Promise<Contracts.JavaScriptDialogEvent[]> {
    this.#access.assertOpen();
    return this.#runtime.dialogs();
  }
  async setDialogPolicy(
    policy: Contracts.JavaScriptDialogPolicy | Contracts.JavaScriptDialogDecision,
  ): Promise<void> {
    this.#access.assertOpen();
    await this.#runtime.setDialogPolicy(policy);
  }
  armedOneShotDialogGen(): number | null {
    return this.#runtime.armedOneShotDialogGen();
  }
  expireOneShotDialog(gen: number): Promise<void> {
    this.#access.assertOpen();
    return this.#runtime.expireOneShotDialog(gen);
  }
  cookieHeader(url: string): Promise<string | undefined> {
    return this.#runtime.cookieHeader(url);
  }
  async tabs(): Promise<Contracts.TabInfo[]> {
    this.#access.assertOpen();
    return this.#runtime.tabs();
  }
  async newTab(url?: string): Promise<Contracts.TabInfo> {
    await this.#actions.ready();
    return this.#runtime.openTab(url);
  }
  async switchTab(targetId: string): Promise<Contracts.TabInfo> {
    await this.#actions.ready();
    return this.#runtime.switchTab(targetId);
  }
  /** Closes a tab; refuses the last one (`TabError` "last_tab"). */
  async closeTab(targetId: string): Promise<void> {
    await this.#actions.ready();
    return this.#runtime.closeTab(targetId);
  }

  searchSnapshot(
    pattern: string | RegExp,
    options: SearchSnapshotOptions = {},
  ): Promise<SnapshotSearchMatch> {
    return searchSnapshot((o) => this.snapshot(o), pattern, options);
  }

  /**
   * Cursor-based watch operation from the generated catalog: returns bounded changed events since `after`
   * without mutating owner `@eN` refs or `latestSnapshotId`. Works identically on local, daemon, and routed sessions.
   */
  async watchPoll(options?: Contracts.WatchCatalogInput): Promise<Contracts.WatchCatalogResult> {
    this.#access.assertOpen();
    return this.#runtime.watchPoll(options);
  }

  /**
   * Streams compact line diffs whenever the page changes, calling the same generated `watch` catalog
   * operation across local, daemon, and routed sessions without mutating owner refs or `latestSnapshotId`.
   */
  watch(options?: Runtime.WatchOptions): AsyncGenerator<Runtime.WatchEvent, void, void> {
    this.#access.assertOpen();
    return this.#runtime.watch(options);
  }

  /** Starts recording goto, snapshot, act, and unauthenticated JSON GET calls into a signed `.belljartrace`. */
  startTraceRecording(options?: Runtime.SessionTraceOptions): Runtime.SessionTraceHandle {
    return this.#runtime.startTraceRecording(options);
  }
  listTraces() {
    this.#access.assertOpen();
    return this.#runtime.listTraces();
  }
  downloadTrace(traceId: string, destPath?: string, options?: { readonly publicKeyPem?: string }) {
    this.#access.assertOpen();
    return this.#runtime.downloadTrace(traceId, destPath, options);
  }

  receipts(): Contracts.NetworkReceipt[] {
    return this.#runtime.receipts();
  }
  egressMeteringStats(): Contracts.EgressMeteringStats | null {
    return this.#runtime.egressMeteringStats();
  }
  rotateProxy(request: Contracts.RotateProxyRequest): Promise<Contracts.RotateProxyReply> {
    this.#access.assertOpen();
    return rotateSessionProxy(this.provider, this.#control, this.lease, request);
  }
  apiExchanges(): Contracts.CapturedApiExchange[] {
    return this.#runtime.apiExchanges();
  }

  listNetworkRequests(
    options: NetworkInspection.ListNetworkRequestsOptions = {},
  ): NetworkInspection.NetworkRequestSummary[] {
    return NetworkInspection.listNetworkRequests(this, options);
  }
  inspectNetworkRequest(
    requestId: string,
    part: NetworkInspection.NetworkRequestPart,
    options: { maxBodyChars?: number } = {},
  ): NetworkInspection.NetworkRequestDetail | null {
    return NetworkInspection.inspectNetworkRequest(this, requestId, part, options);
  }
  exportApiSpec(): Promise<Contracts.ExportedApiSpec> {
    return this.#runtime.exportApiSpec();
  }

  #evalIsolatedChecked<T>(expression: string): Promise<T> {
    this.#access.assertOpen();
    this.#access.assertAvailable();
    return this.#control.evaluateIsolated<T>(expression);
  }

  detectHandoff(): Promise<Contracts.HandoffDetection> {
    return this.#runtime.detectHandoff();
  }
  async handleChallenge(options?: Stealth.HandleChallengeOptions): Promise<Stealth.HandleChallengeResult> {
    this.#access.assertOpen();
    this.#access.assertAvailable();
    return this.#challenge.handle(options);
  }
  challengeEvents(): Stealth.ChallengeEvent[] {
    return this.#challenge.events();
  }

  handoff(): SessionHandoff {
    return this.#access.wrapHandoff();
  }

  enableDownloads(): Promise<string | null> {
    return this.#runtime.enableDownloads();
  }
  waitForDownload(timeoutMs?: number): Promise<Contracts.DownloadReceipt> {
    return this.#runtime.waitForDownload(timeoutMs);
  }
  downloads(): Contracts.DownloadReceipt[] {
    return this.#runtime.downloads();
  }

  /** Files this session downloaded, each with bytes and SHA-256; same-name downloads stay separate. */
  async listDownloads(): Promise<Contracts.LeaseDownloadEntry[]> {
    this.#access.assertOpen();
    return this.#runtime.listDownloads();
  }
  /** One download (on-disk or unique suggested filename): its bytes, or with `destPath` the saved path. */
  async downloadFile(filename: string, destPath?: string): Promise<Contracts.DownloadedFile> {
    this.#access.assertOpen();
    return this.#runtime.downloadFile(filename, destPath);
  }
  /** Stages bytes or a local file (up to 100 MiB) where `upload` steps can read it, at the receipt's `path`. */
  async uploadFile(filename: string, source: Uint8Array | string): Promise<Contracts.LeaseUploadReceipt> {
    this.#access.assertOpen();
    return this.#runtime.uploadFile(filename, source);
  }
  /** `Page.printToPDF` of the active tab, with its bytes, SHA-256 and page count. */
  async pdf(options?: Contracts.PdfOptions): Promise<Contracts.PdfResult & { data: Uint8Array }> {
    this.#access.assertOpen();
    const result = await this.#runtime.pdf(options);
    return { ...result, data: new Uint8Array(Buffer.from(result.dataBase64, "base64")) };
  }
  async screenshot(): Promise<Uint8Array> {
    this.#access.assertOpen();
    return this.#runtime.screenshot();
  }

  startRecording(options?: Contracts.ScreencastRecordingOptions): Promise<Contracts.RecordingManifest> {
    return this.#runtime.startRecording(options);
  }
  stopRecording(): Promise<Contracts.RecordingManifest> {
    return this.#runtime.stopRecording();
  }
  exportRecording(destDir: string): Contracts.RecordingManifest {
    return this.#runtime.exportRecording(destDir);
  }
  recordingManifest(): Contracts.RecordingManifest {
    return this.#runtime.recordingManifest();
  }
  /** Recording manifest with per-tab spans; works on remote sessions (daemon paths are blanked). */
  recordingStatus(): Promise<Contracts.RecordingManifest> {
    return this.#runtime.recordingStatus();
  }
  /** H.264 MP4 of one tab (`tabId`) or the whole session at `destPath`, after `stopRecording()`. */
  exportRecordingVideo(
    destPath: string,
    options?: Contracts.RecordingVideoOptions,
  ): Promise<Contracts.RecordingVideoExport> {
    return this.#runtime.exportRecordingVideo(destPath, options);
  }
  issueSignedReceipt(options: Runtime.IssueReceiptOptions): Promise<Contracts.SignedEvidenceReceipt> {
    return this.#runtime.issueSignedReceipt(options);
  }
  flightTrace(): Contracts.FlightTrace {
    return this.#runtime.flightTrace();
  }

  async saveProfile(
    store: Runtime.EncryptedProfileStore,
    options: SaveSessionProfileOptions,
  ): Promise<Contracts.EncryptedProfileMetadata> {
    const captured = await this.#runtime.captureProfileData(options.allowedOrigins);
    const data = attachStickyFingerprint(captured.data, this, options.includeFingerprint);
    const meta = store.save({
      principalId: this.lease.principalId,
      profileId: options.profileId,
      data,
      allowedOrigins: captured.allowedOrigins,
      ...(options.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.expiresAtMs !== undefined ? { expiresAtMs: options.expiresAtMs } : {}),
    });
    this._profileVersion = meta.version;
    return meta;
  }

  attach(options: Contracts.AttachControllerOptions = {}): Promise<AttachedCdpController> {
    return this.#access.attach(options);
  }
  openCdpEndpoint(options: Endpoints.OpenCdpEndpointOptions = {}): Promise<Endpoints.CdpBridgeEndpoint> {
    return this.#access.openCdpEndpoint(options);
  }
  openLiveView(options: Endpoints.OpenLiveViewOptions = {}): Promise<Endpoints.LiveViewEndpoint> {
    return this.#access.openLiveView(options);
  }
  issueLiveViewToken(ttlMs?: number): Contracts.ScopedLiveViewToken {
    return this.#access.endpoints.issueLiveViewToken(ttlMs);
  }
  revokeLiveViewToken(tokenIdOrHash: string): boolean {
    return this.#access.endpoints.revokeLiveViewToken(tokenIdOrHash);
  }
  openHandoffEndpoint(options: OpenHandoffEndpointOptions = {}): Promise<HandoffEndpoint> {
    return this.#access.openHandoffEndpoint(options);
  }
  withHumanControl(
    review: (view: Pick<Endpoints.LiveViewEndpoint, "url" | "expiresAtMs">) => Promise<"resume" | "cancel">,
    options: Omit<Endpoints.OpenLiveViewOptions, "mode"> = {},
  ): Promise<"resume" | "cancel"> {
    return this.#access.withHumanControl(review, options);
  }
  async close(reason: Contracts.RetirementReason = "completed"): Promise<Contracts.RetirementReceipt> {
    if (this.retirement) return { ...this.retirement, idempotentReplay: true };
    this.#access.closedReason ??= reason;
    this.#actions.close();
    let err: unknown;
    const captureErr = (e: unknown) => {
      err ??= e;
    };
    await this.#access.close().catch(captureErr);
    await this.#runtime.close().catch(captureErr);
    this.retirement = await this.provider.end(this.lease.leaseId, this.lease.generation, reason);
    this.onClosed();
    if (err !== undefined) throw err;
    return this.retirement;
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close("completed");
  }
}
