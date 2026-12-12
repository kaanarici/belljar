// SPDX-License-Identifier: Apache-2.0
import {
  type CdpBridgeAuditEvent,
  type CdpBridgeServer,
  createCdpBridgeServer,
  createHandoffServer,
  type HandoffAuditEvent,
  type HandoffServer,
} from "@belljar/bridge";
import {
  type ActionRefusalReason,
  type ActionStep,
  type ActOptions,
  type ActReceipt,
  type AttachControllerOptions,
  type AttachedController,
  type BatchActionReceipt,
  type BatchRunOptions,
  type BrowserControl,
  type CapturedApiExchange,
  type CdpCompatibilityMode,
  type ControlRole,
  type DownloadReceipt,
  type EgressMeteringStats,
  type EgressPolicy,
  EgressRefusedError,
  type EncryptedProfileMetadata,
  type ExportedApiSpec,
  type FlightTrace,
  type ForkSessionMetadata,
  type ForkSessionOptions,
  type HandoffDetection,
  type HandoffEndpointStatus,
  type HandoffReason,
  type HandoffResolution,
  type HookAuditEntry,
  type HumanizeOptions,
  type JavaScriptDialogEvent,
  type JavaScriptDialogPolicy,
  type LeaseProvider,
  type LiveViewMode,
  type NavigateOptions,
  type NavigateResult,
  type NetworkReceipt,
  type PageSnapshot,
  type ReadinessReceipt,
  type ReadyLease,
  type RecordingManifest,
  type ResolvedPersona,
  type RetirementReason,
  type RetirementReceipt,
  type ScopedControlToken,
  type ScopedLiveViewToken,
  type ScreencastRecordingOptions,
  type ScriptOptions,
  type ScriptResult,
  type SessionHookOptions,
  type SessionHooks,
  type SignedEvidenceReceipt,
  type SnapshotOptions,
  type TabInfo,
} from "@belljar/contracts";
import { QuietBrowserControl } from "@belljar/engine";
import {
  ActionRefusalError,
  createLiveViewServer,
  type EncryptedProfileStore,
  executeSandboxedScript,
  formatSnapshotTree,
  type IssueReceiptOptions,
  type LiveViewServer,
  LiveViewTokenStore,
  refusedActReceipt,
  refusedBatchReceipt,
  type SessionTraceHandle,
  type SessionTraceOptions,
  scanSnapshot,
  type WatchEvent,
  type WatchOptions,
} from "@belljar/runtime";
import { SessionClosedError, type SessionClosedReason } from "./errors.ts";
import { HookBus, refusalHookReason, withTarget } from "./hooks.ts";
import {
  RemoteBrowserControl,
  RemoteLeaseProvider,
  UnsupportedRemoteOperationError,
} from "./remote-provider.ts";
import type { SessionHandoff, SessionOpsFacade } from "./session-ops.ts";

export interface SaveSessionProfileOptions {
  profileId: string;
  allowedOrigins?: readonly string[];
  expectedVersion?: number;
  ttlMs?: number;
  expiresAtMs?: number;
}

export interface OpenCdpEndpointOptions {
  role?: ControlRole;
  ttlMs?: number;
  /**
   * `playwright` lets an unmodified Playwright/Puppeteer client drive the owner endpoint (it enables raw
   * `Runtime.enable`, which pages can fingerprint); `quiet` (default) keeps the quiet-CDP guards. Owner only.
   */
  compatibility?: CdpCompatibilityMode;
  allowRawRuntimeEnable?: boolean;
  allowedDownloadDir?: string;
  onAudit?: (event: CdpBridgeAuditEvent) => void;
}

export interface CdpBridgeEndpoint {
  readonly leaseId: string;
  readonly generation: number;
  readonly role: ControlRole;
  readonly compatibility: CdpCompatibilityMode;
  readonly port: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
  /** Same as `wsUrl`; pass with `headers` to `chromium.connectOverCDP(wsEndpoint, { headers })`. */
  readonly wsEndpoint: string;
  /** `Authorization: Bearer <token>` for the CDP client; works for local and remote endpoints. */
  readonly headers: Readonly<Record<string, string>>;
  readonly tokenId: string;
  readonly token: string;
  /** Local endpoints only: remote grants never expose their hash. */
  readonly tokenHash?: string;
  readonly expiresAtMs: number;
  readonly isClosed: boolean;
  /** Local endpoints only: the remote daemon does not report live connection counts. */
  readonly activeConnections?: number;
  revoke(reason?: string): void;
  close(): Promise<void>;
}

export interface OpenLiveViewOptions {
  /** `watch` (default) streams frames only; `interactive` also forwards clicks, scroll, and keys. */
  mode?: LiveViewMode;
  ttlMs?: number;
  /** Per-viewer frame cap. */
  fps?: number;
  /** Local sessions only: screencast tuning for the first live view opened on the session. */
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
}

export interface LiveViewEndpoint {
  readonly leaseId: string;
  readonly generation: number;
  readonly mode: LiveViewMode;
  /** Embeddable viewer (`<iframe src>`); the token rides in the URL fragment, never sent to servers. */
  readonly url: string;
  readonly streamUrl: string;
  readonly frameUrl: string;
  readonly inputUrl: string;
  readonly tokenId: string;
  readonly token: string;
  readonly expiresAtMs: number;
  readonly isClosed: boolean;
  /** Revokes this endpoint's token (or another local live-view token) and cuts its streams. */
  revokeToken(tokenIdOrHash?: string): boolean;
  close(): Promise<void>;
}

export interface OpenHandoffEndpointOptions {
  reason?: HandoffReason;
  ttlMs?: number;
  profileStore?: EncryptedProfileStore;
  profileId?: string;
  allowedOrigins?: readonly string[];
  expectedProfileVersion?: number;
  profileTtlMs?: number;
  includeViewerUrl?: boolean;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
  onAudit?: (event: HandoffAuditEvent) => void;
}

export interface HandoffEndpoint {
  readonly handoffId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly reason: HandoffReason;
  readonly port: number;
  readonly url: string;
  readonly viewerUrl?: string;
  readonly statusUrl: string;
  readonly streamUrl: string;
  readonly frameUrl: string;
  readonly snapshotUrl: string;
  readonly inputUrl: string;
  readonly resumeUrl: string;
  readonly cancelUrl: string;
  readonly token: string;
  readonly tokenHash: string;
  readonly expiresAtMs: number;
  readonly status: HandoffEndpointStatus;
  readonly isClosed: boolean;
  readonly activeViewers: number;
  readonly humanInteractionSeq: number;
  waitForResolution(): Promise<HandoffResolution>;
  close(): Promise<void>;
}

export interface SearchSnapshotOptions {
  snapshot?: PageSnapshot;
  contextLines?: number;
  snapshotOptions?: SnapshotOptions;
}

export interface SnapshotSearchMatch {
  snapshotId: number;
  matchText: string;
  totalLines: number;
  matchedLines: number;
}

export interface NetworkRequestSummary {
  id: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  allowed: boolean;
  blockedReason?: string;
  durationMs: number;
  bytesReceived: number;
  hasResponseBody: boolean;
}

export type NetworkRequestPart = "summary" | "request_headers" | "response_headers" | "response_body";

export type NetworkRequestDetail =
  | { requestId: string; part: "summary"; data: NetworkRequestSummary }
  | { requestId: string; part: "request_headers"; data: Record<string, string> }
  | { requestId: string; part: "response_headers"; data: Record<string, string> }
  | {
      requestId: string;
      part: "response_body";
      data: string | null;
      contentType?: string;
      truncated?: boolean;
      note?: string;
    };

export interface ListNetworkRequestsOptions {
  urlPattern?: string | RegExp;
  resourceType?: string;
  statusMin?: number;
  statusMax?: number;
  onlyFailed?: boolean;
  limit?: number;
}

interface IndexedNetworkRequest {
  summary: NetworkRequestSummary;
  receipt?: NetworkReceipt;
  exchange?: CapturedApiExchange;
}

/** Browser-side fork implementation bound to the session's creating `BelljarBrowser`. */
export interface SessionLineage {
  readonly forkMetadata?: ForkSessionMetadata;
  /** The policy this session's lease was created with; forks may only narrow it. */
  readonly egressPolicy: EgressPolicy;
  fork(parent: BrowserSession, count: number, options: ForkSessionOptions): Promise<BrowserSession[]>;
}

export const MAX_FORK_COUNT = 16;

const PROXY_RECEIPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const urlWithoutQuery = (url: string): string => url.split(/[?#]/, 1)[0] ?? url;

function indexNetworkRequests(
  receipts: readonly NetworkReceipt[],
  exchanges: readonly CapturedApiExchange[],
): Map<string, IndexedNetworkRequest> {
  // The egress proxy re-records each browser request under a UUID; fold it into its CDP twin.
  const cdpTwins = new Map<string, number>();
  const twinKey = (r: NetworkReceipt): string => `${r.method} ${r.url}`;
  for (const r of receipts) {
    if (!PROXY_RECEIPT_ID.test(r.requestId)) cdpTwins.set(twinKey(r), (cdpTwins.get(twinKey(r)) ?? 0) + 1);
  }
  const byId = new Map<string, NetworkReceipt>();
  for (const receipt of receipts) {
    const twins = cdpTwins.get(twinKey(receipt)) ?? 0;
    if (PROXY_RECEIPT_ID.test(receipt.requestId) && twins > 0) cdpTwins.set(twinKey(receipt), twins - 1);
    else byId.set(receipt.requestId, receipt);
  }
  const exchangeFor = new Map<string, CapturedApiExchange>();
  const unmatched: CapturedApiExchange[] = [];
  for (const exchange of exchanges) {
    const receipt =
      byId.get(exchange.requestId) ??
      [...byId.values()].find(
        (r) =>
          !exchangeFor.has(r.requestId) &&
          r.method === exchange.method &&
          urlWithoutQuery(r.url) === `${exchange.origin}${exchange.pathname}`,
      );
    if (receipt && !exchangeFor.has(receipt.requestId)) exchangeFor.set(receipt.requestId, exchange);
    else unmatched.push(exchange);
  }
  const index = new Map<string, IndexedNetworkRequest>();
  for (const receipt of byId.values()) {
    const exchange = exchangeFor.get(receipt.requestId);
    index.set(receipt.requestId, {
      receipt,
      ...(exchange ? { exchange } : {}),
      summary: {
        id: receipt.requestId,
        method: receipt.method,
        url: receipt.url,
        resourceType: receipt.resourceType,
        ...(receipt.status !== undefined ? { status: receipt.status } : {}),
        allowed: receipt.allowed,
        ...(receipt.blockedReason !== undefined ? { blockedReason: receipt.blockedReason } : {}),
        durationMs: receipt.durationMs,
        bytesReceived: receipt.bytesReceived,
        hasResponseBody: exchange?.responseBody !== undefined,
      },
    });
  }
  for (const exchange of unmatched) {
    if (index.has(exchange.requestId)) continue;
    index.set(exchange.requestId, {
      exchange,
      summary: {
        id: exchange.requestId,
        method: exchange.method,
        url: exchange.url,
        resourceType: "other",
        status: exchange.status,
        allowed: true,
        durationMs: exchange.durationMs,
        bytesReceived: exchange.responseBytes,
        hasResponseBody: exchange.responseBody !== undefined,
      },
    });
  }
  return index;
}

function throwIfRefused<R extends { effect?: string; evidence?: { reason?: string } }>(
  receipt: R,
  detail: string | undefined,
  throwOnRefusal: boolean | undefined,
): R {
  if (!throwOnRefusal || receipt.effect !== "refused") return receipt;
  const reason = (receipt.evidence?.reason ?? "target_not_found") as ActionRefusalReason;
  throw new ActionRefusalError(reason, detail ?? `Action refused (${reason})`);
}

const isFailedRequest = (s: NetworkRequestSummary): boolean =>
  !s.allowed || s.blockedReason !== undefined || (s.status ?? 0) >= 400;

/** One `use()` call: the exact `hooks` object and options it was registered with. */
export interface SessionHookRegistration {
  readonly hooks: SessionHooks;
  readonly options?: SessionHookOptions;
}

/** `attach()` result plus what a Playwright/Puppeteer client needs to connect. */
export interface AttachedCdpController extends AttachedController {
  readonly compatibility: CdpCompatibilityMode;
  /** Pass with `headers` to `chromium.connectOverCDP(wsEndpoint, { headers })`. */
  readonly wsEndpoint: string;
  readonly headers: Readonly<Record<string, string>>;
}

const bearerHeaders = (token: string): Readonly<Record<string, string>> =>
  Object.freeze({ Authorization: `Bearer ${token}` });

function resolveCompatibility(role: ControlRole, compatibility: CdpCompatibilityMode | undefined) {
  const mode = compatibility ?? "quiet";
  if (mode === "playwright" && role !== "owner") {
    throw new TypeError('compatibility: "playwright" needs an owner endpoint (attach mode "exclusive")');
  }
  return mode;
}

export class BrowserSession {
  readonly lease: ReadyLease;
  readonly readiness: ReadinessReceipt;
  /** Resolved coherent persona when opened with `persona` or `stealth`. */
  readonly persona?: ResolvedPersona;
  /** Default human input physics setting configured on this session. */
  readonly humanize?: boolean | HumanizeOptions;
  readonly #controlToken: ScopedControlToken;
  readonly #control: BrowserControl;
  private readonly runtime: SessionOpsFacade;
  private readonly provider: LeaseProvider;
  private readonly onClosed: () => void;
  private readonly endpointClosers = new Set<() => Promise<void>>();
  private readonly handoffEndpoints = new Set<() => Promise<void>>();
  private readonly liveViewTokenStore = new LiveViewTokenStore();
  private liveViewServer: LiveViewServer | null = null;
  private _profileVersion?: number;
  private retirement?: RetirementReceipt;
  /** Set as soon as closing starts (or an `onGate` hook ends the session), so later calls fail fast. */
  #closedReason: SessionClosedReason | null = null;
  readonly #hooks = new HookBus();
  /** Live `use()` registrations in order, so a successor session (park/wake) can re-install them. */
  readonly #hookRegistrations: SessionHookRegistration[] = [];
  /** Pending `Fetch` re-configuration from `use({ onRequest })`; every mutating op awaits it. Never rejects. */
  #hookSync: Promise<void> = Promise.resolve();
  /** Engine hook state; `null` after a failed sync so the next op retries. */
  #requestHookInstalled: boolean | null = false;
  #hookSyncError: unknown = null;
  #inGate = false;
  #baton: object | null = null;
  readonly #controllers = new Set<() => Promise<void>>();
  readonly #lineage: SessionLineage;

  constructor(options: {
    lease: ReadyLease;
    readiness: ReadinessReceipt;
    controlToken: ScopedControlToken;
    control: BrowserControl;
    runtime: SessionOpsFacade;
    provider: LeaseProvider;
    persona?: ResolvedPersona;
    humanize?: boolean | HumanizeOptions;
    profileVersion?: number;
    lineage: SessionLineage;
    onClosed: () => void;
  }) {
    this.lease = options.lease;
    this.readiness = options.readiness;
    this.persona = options.persona;
    this.humanize = options.humanize;
    this.#controlToken = options.controlToken;
    this.#control = options.control;
    this.runtime = options.runtime;
    this.provider = options.provider;
    this._profileVersion = options.profileVersion;
    this.onClosed = options.onClosed;
    this.#lineage = options.lineage;
  }

  /** A copy of the egress policy this session's lease was created with. */
  get egressPolicy(): EgressPolicy {
    return structuredClone(this.#lineage.egressPolicy);
  }

  /** Set on sessions created by `fork()`. */
  get forkMetadata(): ForkSessionMetadata | undefined {
    return this.#lineage.forkMetadata;
  }

  /**
   * Clones this session `count` times (1..16) under the same principal: cookies, storage, and open tabs
   * are replayed into fresh isolated sessions.
   * `options.egressPolicy` may only narrow this session's policy. Every clone inherits this session's
   * hooks, armed before it is returned.
   */
  async fork(count = 1, options: ForkSessionOptions = {}): Promise<BrowserSession[]> {
    const n = options.count ?? count;
    if (!Number.isInteger(n) || n < 1 || n > MAX_FORK_COUNT) {
      throw new RangeError(`fork count must be an integer in 1..${MAX_FORK_COUNT}`);
    }
    this.#assertOpen();
    await this.#ready();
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
    return this.runtime.downloadDirectory;
  }

  get recordingDirectory(): string | null {
    return this.runtime.recordingDirectory;
  }

  get humanInteractionSeq(): number {
    return this.runtime.humanInteractionSeq;
  }

  get latestSnapshotId(): number {
    return this.runtime.latestSnapshotId;
  }

  get isNetworkDomainEnabled(): boolean {
    return this.runtime.isNetworkDomainEnabled;
  }

  async goto(url: string, options?: NavigateOptions): Promise<NavigateResult> {
    await this.#ready();
    const audit: HookAuditEntry[] = [];
    let target = url;
    if (this.#hooks.has("beforeAction")) {
      const verdict = await this.#hooks.beforeAction({ op: "goto", url }, audit);
      if (verdict.kind === "deny") throw new ActionRefusalError("hook_denied", verdict.reason);
      if (verdict.step.op !== "goto") {
        throw new ActionRefusalError("hook_denied", "beforeAction may only replace goto with another goto");
      }
      target = verdict.step.url;
    }
    const res = await this.runtime.goto(target, options);
    if (res.receipt.outcome === "egress_refused" && options?.throwOnRefusal !== false) {
      throw new EgressRefusedError(
        target,
        res.receipt.refusalReason ?? "origin_not_allowed",
        res.receipt.detail,
      );
    }
    if (res.receipt.outcome !== "egress_refused") await this.#gate(undefined, undefined, audit);
    return res;
  }

  /**
   * Registers hooks (chained in registration order) and returns their disposer.
   * `onRequest` runs only after egress/SSRF checks pass and is local-session only.
   */
  use(hooks: SessionHooks, options?: SessionHookOptions): () => void {
    this.#assertOpen();
    if (hooks.onRequest && !(this.#control instanceof QuietBrowserControl)) {
      throw new UnsupportedRemoteOperationError("use({ onRequest })");
    }
    const off = this.#hooks.use(hooks, options);
    const registration: SessionHookRegistration = { hooks, ...(options ? { options: { ...options } } : {}) };
    this.#hookRegistrations.push(registration);
    this.#syncRequestHook();
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      off();
      const at = this.#hookRegistrations.indexOf(registration);
      if (at !== -1) this.#hookRegistrations.splice(at, 1);
      if (!this.retirement) this.#syncRequestHook();
    };
  }

  /** Registered hooks in registration order (live `use()` calls not yet disposed). */
  get hookRegistrations(): readonly SessionHookRegistration[] {
    return [...this.#hookRegistrations];
  }

  /** Resolves once every `use({ onRequest })` is armed in the engine; rejects if one could not be. */
  whenHooksReady(): Promise<void> {
    return this.#awaitHookSync();
  }

  /** Registers `registrations` in order, waits until they are armed, and returns their disposers. */
  async installHooks(registrations: readonly SessionHookRegistration[]): Promise<Array<() => void>> {
    const disposers = registrations.map(({ hooks, options }) => this.use(hooks, options));
    await this.whenHooksReady();
    return disposers;
  }

  /**
   * Hands raw CDP to an outside controller. `exclusive` (default) holds the baton: `goto`/`act`/`run`
   * refuse with `controller_busy` until `release()` (or the endpoint's TTL) returns it.
   */
  async attach(options: AttachControllerOptions = {}): Promise<AttachedCdpController> {
    this.#assertOpen();
    const mode = options.mode ?? "exclusive";
    const role: ControlRole = mode === "exclusive" ? "owner" : "observer";
    resolveCompatibility(role, options.compatibility);
    const holder = {};
    if (mode === "exclusive") {
      this.#assertAvailable();
      this.#baton = holder;
    }
    let endpoint: CdpBridgeEndpoint;
    try {
      endpoint = await this.openCdpEndpoint({
        role,
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.compatibility ? { compatibility: options.compatibility } : {}),
      });
    } catch (error) {
      if (this.#baton === holder) this.#baton = null;
      throw error;
    }
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      await endpoint.close();
      released = true;
      clearTimeout(expiry);
      this.#controllers.delete(release);
      if (this.#baton === holder) this.#baton = null;
    };
    const expiry = setTimeout(
      () => void release().catch(() => {}),
      Math.max(0, endpoint.expiresAtMs - Date.now()),
    );
    expiry.unref();
    this.#controllers.add(release);
    return {
      mode,
      role: endpoint.role,
      compatibility: endpoint.compatibility,
      httpUrl: endpoint.httpUrl,
      wsUrl: endpoint.wsUrl,
      wsEndpoint: endpoint.wsEndpoint,
      headers: endpoint.headers,
      token: endpoint.token,
      expiresAtMs: endpoint.expiresAtMs,
      get released(): boolean {
        return released;
      },
      release,
      close: release,
      [Symbol.asyncDispose]: release,
    };
  }

  #syncRequestHook(): void {
    const control = this.#control;
    const wanted = this.#hooks.has("onRequest");
    if (!(control instanceof QuietBrowserControl) || wanted === this.#requestHookInstalled) return;
    this.#requestHookInstalled = wanted;
    this.#hookSync = this.#hookSync.then(async () => {
      try {
        await control.setRequestHook(wanted ? (request) => this.#hooks.onRequest(request) : null);
        this.#hookSyncError = null;
      } catch (error) {
        this.#requestHookInstalled = null;
        // Only a missing `onRequest` policy must stop ops; a failed uninstall leaves a hook that continues.
        this.#hookSyncError = wanted ? error : null;
      }
    });
  }

  /** Retries a failed `onRequest` install, then fails closed (once per op) if it still is not in place. */
  async #awaitHookSync(): Promise<void> {
    this.#syncRequestHook();
    await this.#hookSync;
    const error = this.#hookSyncError;
    this.#hookSyncError = null;
    if (error) throw error;
  }

  #assertOpen(): void {
    if (this.#closedReason) {
      throw new SessionClosedError(
        this.#closedReason,
        `session ${this.lease.leaseId} is closed (${this.#closedReason})`,
      );
    }
  }

  async #ready(): Promise<void> {
    this.#assertOpen();
    await this.#awaitHookSync();
    this.#assertAvailable();
  }

  #assertAvailable(): void {
    if (this.#baton || this.runtime.handoff().state === "paused_for_human") {
      throw new ActionRefusalError("controller_busy", "Session control is held by another caller");
    }
  }

  /** Runs `onGate` hooks when a gate is detected; detection only runs if an `onGate` hook exists. */
  async #gate(
    known: HandoffDetection | undefined,
    title: string | undefined,
    audit: HookAuditEntry[],
  ): Promise<HandoffDetection | undefined> {
    if (this.#inGate || !this.#hooks.has("onGate")) return known;
    const detection = known ?? (await this.detectHandoff().catch(() => undefined));
    if (!detection?.needed) return known;
    this.#inGate = true;
    try {
      const decision = await this.#hooks.onGate(
        {
          detection,
          url: detection.url,
          title: title ?? (await this.tabs().catch(() => [])).find((t) => t.active)?.title ?? "",
          screenshot: () => this.screenshot(),
          snapshot: () => this.snapshot(),
          openLiveView: (opts) => this.openLiveView(opts),
          openCdpEndpoint: (opts) => this.openCdpEndpoint(opts),
        },
        audit,
      );
      if (decision === "end") {
        this.#closedReason = "gate_ended";
        await this.close("client_ended");
      }
    } finally {
      this.#inGate = false;
    }
    return detection;
  }

  async #hookedAct(step: ActionStep, options: ActOptions | undefined): Promise<ActReceipt> {
    const audit: HookAuditEntry[] = [];
    let attempt = 0;
    const exec = async (next: ActionStep): Promise<{ step: ActionStep; receipt: ActReceipt }> => {
      const verdict = await this.#hooks.beforeAction(next, audit);
      if (verdict.kind === "deny") {
        return { step: next, receipt: refusedActReceipt(this.lease, next, "hook_denied", verdict.reason) };
      }
      const key = options?.idempotencyKey;
      const receipt = await this.runtime.act(verdict.step, {
        ...options,
        throwOnRefusal: false,
        ...(attempt > 0 ? { snapshotId: undefined } : {}),
        ...(key && attempt > 0 ? { idempotencyKey: `${key}#retry${attempt}` } : {}),
      });
      attempt += 1;
      return { step: verdict.step, receipt };
    };
    let { step: current, receipt } = await exec(step);
    const reason = refusalHookReason(receipt);
    if (reason && this.#hooks.has("onRefusal")) {
      const target = await this.#hooks.onRefusal(
        {
          step: current,
          reason,
          receipt,
          screenshot: () => this.screenshot(),
          snapshot: () => this.snapshot(),
        },
        audit,
      );
      const retargeted = target === null ? null : withTarget(current, target);
      if (retargeted) ({ step: current, receipt } = await exec(retargeted));
    }
    if (this.#hooks.has("afterAction")) {
      const retry = await this.#hooks.afterAction(current, receipt, audit);
      if (retry) ({ receipt } = await exec(retry));
    }
    if (receipt.effect !== "refused") {
      const handoff = await this.#gate(receipt.handoff, receipt.title, audit);
      if (handoff) receipt.handoff = handoff;
    }
    if (audit.length > 0) receipt.hooks = audit;
    return receipt;
  }

  async snapshot(options?: SnapshotOptions): Promise<PageSnapshot> {
    this.#assertOpen();
    return this.runtime.snapshot(options);
  }

  /** Native JS dialogs (alert/confirm/prompt/beforeunload) auto-answered so far, oldest first. Local only. */
  dialogs(): JavaScriptDialogEvent[] {
    return this.runtime.dialogs();
  }

  /** How later dialogs are answered: `dismiss` (default), `accept`, or a handler. Local only. */
  setDialogPolicy(policy: JavaScriptDialogPolicy): void {
    this.#assertOpen();
    this.runtime.setDialogPolicy(policy);
  }

  /** The `Cookie` header the browser would send to `url` (httpOnly included). Local only. */
  cookieHeader(url: string): Promise<string | undefined> {
    return this.runtime.cookieHeader(url);
  }

  /** Page tabs in this lease; exactly one is `active` (the target every other call acts on). */
  async tabs(): Promise<TabInfo[]> {
    this.#assertOpen();
    return this.runtime.tabs();
  }

  /** Opens and activates a tab; `url` is egress-enforced (throws `EgressRefusedError`, tab not kept). */
  async newTab(url?: string): Promise<TabInfo> {
    await this.#ready();
    return this.runtime.openTab(url);
  }

  async switchTab(targetId: string): Promise<TabInfo> {
    await this.#ready();
    return this.runtime.switchTab(targetId);
  }

  /** Closes a tab; refuses the last one (`TabError` "last_tab"). */
  async closeTab(targetId: string): Promise<void> {
    await this.#ready();
    return this.runtime.closeTab(targetId);
  }

  async searchSnapshot(
    pattern: string | RegExp,
    options: SearchSnapshotOptions = {},
  ): Promise<SnapshotSearchMatch> {
    const snapshot = options.snapshot ?? (await this.snapshot({ diff: false, ...options.snapshotOptions }));
    const result = scanSnapshot(formatSnapshotTree(snapshot), pattern, {
      ...(options.contextLines !== undefined ? { contextLines: options.contextLines } : {}),
    });
    return { snapshotId: snapshot.snapshotId, ...result };
  }

  /**
   * Streams compact line diffs whenever the page changes, without mutating the agent's snapshot ID, diff
   * baseline, or pinned refs. Frame refs are read-only `@wN` and cannot be acted on. Local sessions only.
   */
  watch(options?: WatchOptions): AsyncGenerator<WatchEvent, void, void> {
    return this.runtime.watch(options);
  }

  /** Starts recording goto, snapshot, act, and unauthenticated JSON GET calls into a signed `.belljartrace`. */
  startTraceRecording(options?: SessionTraceOptions): SessionTraceHandle {
    return this.runtime.startTraceRecording(options);
  }

  async act(step: ActionStep, options?: ActOptions): Promise<ActReceipt> {
    this.#assertOpen();
    await this.#awaitHookSync();
    const receipt = this.#baton
      ? refusedActReceipt(this.lease, step, "controller_busy", "an exclusive controller is attached")
      : this.#hooks.isEmpty
        ? await this.runtime.act(step, options)
        : await this.#hookedAct(step, options);
    return throwIfRefused(receipt, receipt.error, options?.throwOnRefusal);
  }

  /** Hooks: `beforeAction` vets every step up front (any deny refuses the batch); `onGate` runs after. */
  async run(steps: readonly ActionStep[], options?: BatchRunOptions): Promise<BatchActionReceipt> {
    this.#assertOpen();
    await this.#awaitHookSync();
    if (this.#baton) {
      const busy = refusedBatchReceipt(this.lease, "controller_busy", "an exclusive controller is attached");
      return throwIfRefused(busy, busy.detail, options?.throwOnRefusal);
    }
    if (this.#hooks.isEmpty) return this.runtime.run(steps, options);
    const audit: HookAuditEntry[] = [];
    const vetted: ActionStep[] = [];
    for (const step of steps) {
      const verdict = await this.#hooks.beforeAction(step, audit);
      if (verdict.kind === "deny") {
        const denied = { ...refusedBatchReceipt(this.lease, "hook_denied", verdict.reason), hooks: audit };
        return throwIfRefused(denied, denied.detail, options?.throwOnRefusal);
      }
      vetted.push(verdict.step);
    }
    const receipt = await this.runtime.run(vetted, { ...options, throwOnRefusal: false });
    if (receipt.effect !== "refused") {
      const handoff = await this.#gate(receipt.handoff, receipt.title, audit);
      if (handoff) receipt.handoff = handoff;
    }
    if (audit.length > 0) receipt.hooks = audit;
    return throwIfRefused(receipt, receipt.detail, options?.throwOnRefusal);
  }

  /** With hooks registered, script page ops go through this session's hooked `goto`/`act`/`run`. */
  async script<T = unknown>(code: string, options?: ScriptOptions): Promise<ScriptResult<T>> {
    await this.#ready();
    if (this.#hooks.isEmpty) return this.runtime.script<T>(code, options);
    return executeSandboxedScript<T>(
      {
        goto: (url, opts) => this.goto(url, { ...opts, throwOnRefusal: false }),
        snapshot: (opts) => this.snapshot(opts),
        act: (step, opts) => this.act(step, opts),
        run: (steps, opts) => this.run(steps, opts),
        detectHandoff: () => this.detectHandoff(),
      },
      code,
      { ...options, capability: this.#control.capability },
    );
  }

  receipts(): NetworkReceipt[] {
    return this.runtime.receipts();
  }

  egressMeteringStats(): EgressMeteringStats | null {
    return this.runtime.egressMeteringStats();
  }

  apiExchanges(): CapturedApiExchange[] {
    return this.runtime.apiExchanges();
  }

  listNetworkRequests(options: ListNetworkRequestsOptions = {}): NetworkRequestSummary[] {
    const limit = Math.min(500, Math.max(0, Math.floor(options.limit ?? 50)));
    const { urlPattern, resourceType, statusMin, statusMax, onlyFailed } = options;
    const out: NetworkRequestSummary[] = [];
    for (const { summary } of indexNetworkRequests(this.receipts(), this.apiExchanges()).values()) {
      if (typeof urlPattern === "string" && !summary.url.toLowerCase().includes(urlPattern.toLowerCase()))
        continue;
      if (urlPattern instanceof RegExp && summary.url.search(urlPattern) === -1) continue;
      if (resourceType !== undefined && summary.resourceType !== resourceType) continue;
      if (statusMin !== undefined && (summary.status === undefined || summary.status < statusMin)) continue;
      if (statusMax !== undefined && (summary.status === undefined || summary.status > statusMax)) continue;
      if (onlyFailed && !isFailedRequest(summary)) continue;
      out.push(summary);
    }
    return limit === 0 ? [] : out.slice(-limit);
  }

  inspectNetworkRequest(
    requestId: string,
    part: NetworkRequestPart,
    options: { maxBodyChars?: number } = {},
  ): NetworkRequestDetail | null {
    const entry = indexNetworkRequests(this.receipts(), this.apiExchanges()).get(requestId);
    if (!entry) return null;
    const { receipt, exchange } = entry;
    switch (part) {
      case "summary":
        return { requestId, part, data: entry.summary };
      case "request_headers":
        return { requestId, part, data: { ...(receipt?.requestHeaders ?? exchange?.requestHeaders) } };
      case "response_headers":
        return { requestId, part, data: { ...(receipt?.responseHeaders ?? exchange?.responseHeaders) } };
      case "response_body": {
        const body = exchange?.responseBody;
        if (!exchange || body === undefined) {
          return {
            requestId,
            part,
            data: null,
            note: "Response body not captured (non-API or binary resource).",
          };
        }
        const text = typeof body === "string" ? body : JSON.stringify(body);
        const maxChars = Math.max(0, Math.floor(options.maxBodyChars ?? 16_000));
        return {
          requestId,
          part,
          data: text.slice(0, maxChars),
          contentType: exchange.contentType,
          ...(text.length > maxChars ? { truncated: true } : {}),
        };
      }
    }
  }

  exportApiSpec(): Promise<ExportedApiSpec> {
    return this.runtime.exportApiSpec();
  }

  detectHandoff(): Promise<HandoffDetection> {
    return this.runtime.detectHandoff();
  }

  handoff(): SessionHandoff {
    const control = this.runtime.handoff();
    const assertManual = () => {
      this.#assertOpen();
      if (this.#baton) throw new ActionRefusalError("controller_busy", "Release the active controller first");
    };
    return {
      get state() {
        return control.state;
      },
      events: () => control.events(),
      detect: (status) => control.detect(status),
      exportState: () => control.exportState(),
      importState: (state) => control.importState(state),
      pause: async (reason) => {
        assertManual();
        return control.pause(reason);
      },
      resume: async (state) => {
        assertManual();
        return control.resume(state);
      },
    };
  }

  enableDownloads(): Promise<string | null> {
    return this.runtime.enableDownloads();
  }

  waitForDownload(timeoutMs?: number): Promise<DownloadReceipt> {
    return this.runtime.waitForDownload(timeoutMs);
  }

  downloads(): DownloadReceipt[] {
    return this.runtime.downloads();
  }

  async screenshot(): Promise<Uint8Array> {
    this.#assertOpen();
    return this.runtime.screenshot();
  }

  startRecording(options?: ScreencastRecordingOptions): Promise<RecordingManifest> {
    return this.runtime.startRecording(options);
  }

  stopRecording(): Promise<RecordingManifest> {
    return this.runtime.stopRecording();
  }

  exportRecording(destDir: string): RecordingManifest {
    return this.runtime.exportRecording(destDir);
  }

  recordingManifest(): RecordingManifest {
    return this.runtime.recordingManifest();
  }

  issueSignedReceipt(options: IssueReceiptOptions): Promise<SignedEvidenceReceipt> {
    return this.runtime.issueSignedReceipt(options);
  }

  flightTrace(): FlightTrace {
    return this.runtime.flightTrace();
  }

  async saveProfile(
    store: EncryptedProfileStore,
    options: SaveSessionProfileOptions,
  ): Promise<EncryptedProfileMetadata> {
    const captured = await this.runtime.captureProfileData(options.allowedOrigins);
    const meta = store.save({
      principalId: this.lease.principalId,
      profileId: options.profileId,
      data: captured.data,
      allowedOrigins: captured.allowedOrigins,
      ...(options.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.expiresAtMs !== undefined ? { expiresAtMs: options.expiresAtMs } : {}),
    });
    this._profileVersion = meta.version;
    return meta;
  }

  #trackGrant(control: RemoteBrowserControl, grantId: string) {
    let pending: Promise<void> | undefined;
    const close = () => {
      pending ??= control
        .revokeControlGrant(grantId)
        .then(() => {
          this.endpointClosers.delete(close);
        })
        .catch((error) => {
          pending = undefined;
          throw error;
        });
      return pending;
    };
    this.endpointClosers.add(close);
    return { close, isClosed: () => !this.endpointClosers.has(close) };
  }

  async openCdpEndpoint(options: OpenCdpEndpointOptions = {}): Promise<CdpBridgeEndpoint> {
    this.#assertOpen();
    const role: ControlRole = options.role ?? "owner";
    const compatibility = resolveCompatibility(role, options.compatibility);
    if (this.#control instanceof RemoteBrowserControl && this.provider instanceof RemoteLeaseProvider) {
      const remoteCtrl = this.#control;
      const ttl = options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {};
      const issued = await remoteCtrl.issueControlGrant(
        role === "observer"
          ? { op: "issue", scope: "cdp_observer", ...ttl }
          : {
              op: "issue",
              scope: "cdp_owner",
              ...ttl,
              ...(options.compatibility ? { compatibility } : {}),
            },
      );
      if (issued.endpoint.scope !== "cdp_owner" && issued.endpoint.scope !== "cdp_observer") {
        throw new Error("Unexpected endpoint scope returned for CDP grant");
      }
      const base = new URL(this.provider.baseOrigin);
      const wsProto = base.protocol === "https:" ? "wss:" : "ws:";
      const httpUrl = `${base.origin}${issued.endpoint.discoveryPath}`;
      const wsUrl = `${wsProto}//${base.host}${issued.endpoint.wsPath}`;
      const tracked = this.#trackGrant(remoteCtrl, issued.grant.grantId);
      return {
        leaseId: this.lease.leaseId,
        generation: this.lease.generation,
        role,
        compatibility,
        port: Number(base.port || (base.protocol === "https:" ? 443 : 80)),
        httpUrl,
        wsUrl,
        wsEndpoint: wsUrl,
        headers: bearerHeaders(issued.grant.token),
        tokenId: issued.grant.grantId,
        token: issued.grant.token,
        expiresAtMs: issued.grant.expiresAtMs,
        get isClosed(): boolean {
          return tracked.isClosed();
        },
        revoke(): void {
          void tracked.close().catch(() => {});
        },
        close: tracked.close,
      };
    }

    let targetControl: BrowserControl;
    let token: ScopedControlToken;
    let ownsControl = false;

    if (role === "owner") {
      targetControl = this.#control;
      token = this.#controlToken;
    } else {
      if (!this.provider.issueControlToken) {
        throw new Error("LeaseProvider does not support issuing observer tokens for CDP bridge");
      }
      token = this.provider.issueControlToken(this.lease.leaseId, this.lease.generation, {
        role: "observer",
        capability: "read",
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      });
      targetControl = await this.provider.openControl(this.lease, "read", {
        token: token.token,
        role: "observer",
      });
      ownsControl = true;
    }

    const effectiveDeadline =
      options.ttlMs !== undefined
        ? Math.min(this.lease.deadlineMs, token.expiresAtMs, Date.now() + options.ttlMs)
        : Math.min(this.lease.deadlineMs, token.expiresAtMs);
    const allowedDownloadDir = options.allowedDownloadDir ?? this.downloadDirectory ?? undefined;

    let bridge: CdpBridgeServer;
    try {
      bridge = await createCdpBridgeServer({
        control: targetControl,
        leaseId: this.lease.leaseId,
        generation: this.lease.generation,
        role,
        tokenHash: token.tokenHash,
        allowRawRuntimeEnable: Boolean(options.allowRawRuntimeEnable) || compatibility === "playwright",
        ...(allowedDownloadDir ? { allowedDownloadDir } : {}),
        deadlineMs: effectiveDeadline,
        ...(options.onAudit ? { onAudit: options.onAudit } : {}),
      });
    } catch (error) {
      if (ownsControl) {
        await targetControl.close().catch(() => {});
      }
      throw error;
    }

    const closeEndpoint = async (): Promise<void> => {
      this.endpointClosers.delete(closeEndpoint);
      await bridge.close();
      if (ownsControl) {
        await targetControl.close().catch(() => {});
      }
    };
    this.endpointClosers.add(closeEndpoint);

    return {
      leaseId: bridge.leaseId,
      generation: bridge.generation,
      role: bridge.role,
      compatibility,
      port: bridge.port,
      httpUrl: bridge.httpUrl,
      wsUrl: bridge.wsUrl,
      wsEndpoint: bridge.wsUrl,
      headers: bearerHeaders(token.token),
      tokenId: token.tokenId,
      token: token.token,
      tokenHash: token.tokenHash,
      expiresAtMs: effectiveDeadline,
      get isClosed(): boolean {
        return bridge.isClosed;
      },
      get activeConnections(): number {
        return bridge.activeConnections;
      },
      revoke(reason?: string): void {
        bridge.revoke(reason);
      },
      close: closeEndpoint,
    };
  }

  issueLiveViewToken(ttlMs?: number): ScopedLiveViewToken {
    return this.liveViewTokenStore.issue(this.lease, ttlMs);
  }

  revokeLiveViewToken(tokenIdOrHash: string): boolean {
    if (this.liveViewServer) {
      return this.liveViewServer.revokeToken(tokenIdOrHash);
    }
    return this.liveViewTokenStore.revokeToken(this.lease.leaseId, tokenIdOrHash);
  }

  async withHumanControl(
    review: (view: Pick<LiveViewEndpoint, "url" | "expiresAtMs">) => Promise<"resume" | "cancel">,
    options: Omit<OpenLiveViewOptions, "mode"> = {},
  ): Promise<"resume" | "cancel"> {
    this.#assertOpen();
    this.#assertAvailable();
    const holder = {};
    this.#baton = holder;
    const handoff = this.runtime.handoff();
    try {
      await handoff.pause();
      const view = await this.#openLiveView({ ...options, mode: "interactive" });
      const cancelled = Promise.withResolvers<"cancel">();
      const cancel = async () => cancelled.resolve("cancel");
      this.#controllers.add(cancel);
      const timer = setTimeout(cancel, Math.max(0, view.expiresAtMs - Date.now()));
      try {
        if (this.#closedReason || Date.now() >= view.expiresAtMs) return "cancel";
        const result = await Promise.race([
          review({ url: view.url, expiresAtMs: view.expiresAtMs }),
          cancelled.promise,
        ]);
        if (result !== "resume" || view.isClosed) return "cancel";
      } finally {
        clearTimeout(timer);
        this.#controllers.delete(cancel);
        await view.close();
      }
      if (this.#closedReason || Date.now() >= view.expiresAtMs) return "cancel";
      await handoff.resume();
      return "resume";
    } finally {
      if (this.#baton === holder) this.#baton = null;
    }
  }

  async openLiveView(options: OpenLiveViewOptions = {}): Promise<LiveViewEndpoint> {
    this.#assertOpen();
    if (options.mode === "interactive" && this.#baton)
      throw new ActionRefusalError("controller_busy", "An exclusive controller is attached");
    return this.#openLiveView(options);
  }

  async #openLiveView(options: OpenLiveViewOptions): Promise<LiveViewEndpoint> {
    const mode: LiveViewMode = options.mode ?? "watch";
    if (this.#control instanceof RemoteBrowserControl) {
      const remoteCtrl = this.#control;
      const issued = await remoteCtrl.issueControlGrant({
        op: "issue",
        scope: "live_view",
        mode,
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.fps !== undefined ? { fps: options.fps } : {}),
      });
      const { endpoint, grant } = issued;
      if (endpoint.scope !== "live_view") {
        throw new Error("Unexpected endpoint scope returned for live-view grant");
      }
      const origin = new URL(endpoint.url).origin;
      const tracked = this.#trackGrant(remoteCtrl, grant.grantId);
      return {
        leaseId: this.lease.leaseId,
        generation: this.lease.generation,
        mode: endpoint.mode,
        url: `${endpoint.url}#token=${encodeURIComponent(grant.token)}`,
        streamUrl: `${origin}${endpoint.streamPath}`,
        frameUrl: `${origin}${endpoint.framePath}`,
        inputUrl: `${origin}${endpoint.inputPath}`,
        tokenId: grant.grantId,
        token: grant.token,
        expiresAtMs: grant.expiresAtMs,
        get isClosed(): boolean {
          return tracked.isClosed();
        },
        revokeToken(tokenIdOrHash = grant.grantId): boolean {
          if (tokenIdOrHash !== grant.grantId) return false;
          void tracked.close().catch(() => {});
          return true;
        },
        close: tracked.close,
      };
    }

    if (!this.liveViewServer || this.liveViewServer.isClosed) {
      this.liveViewServer = await createLiveViewServer({
        control: this.#control,
        lease: this.lease,
        tokenStore: this.liveViewTokenStore,
        onHumanInput: () => this.runtime.recordHumanInteraction(),
        ...(options.fps !== undefined ? { fps: options.fps } : {}),
        ...(options.quality !== undefined ? { quality: options.quality } : {}),
        ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
        ...(options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
        ...(options.everyNthFrame !== undefined ? { everyNthFrame: options.everyNthFrame } : {}),
      });
    }
    const server = this.liveViewServer;
    const token = server.issueToken(options.ttlMs, mode);
    let revoked = false;
    const revoke = (tokenIdOrHash: string = token.tokenId): boolean => {
      const ok = server.revokeToken(tokenIdOrHash);
      if (ok && tokenIdOrHash === token.tokenId) revoked = true;
      return ok;
    };
    return {
      leaseId: server.leaseId,
      generation: server.generation,
      mode,
      url: `${server.pageUrl}#token=${encodeURIComponent(token.token)}`,
      streamUrl: server.streamUrl,
      frameUrl: server.frameUrl,
      inputUrl: server.inputUrl,
      tokenId: token.tokenId,
      token: token.token,
      expiresAtMs: token.expiresAtMs,
      get isClosed(): boolean {
        return revoked || server.isClosed;
      },
      revokeToken: revoke,
      async close(): Promise<void> {
        revoke();
      },
    };
  }

  async openHandoffEndpoint(options: OpenHandoffEndpointOptions = {}): Promise<HandoffEndpoint> {
    if (this.runtime.isRemote) {
      throw new UnsupportedRemoteOperationError("openHandoffEndpoint");
    }
    if (Boolean(options.profileStore) !== Boolean(options.profileId)) {
      throw new Error("openHandoffEndpoint requires both profileStore and profileId when saving a profile");
    }

    this.#assertOpen();
    this.#assertAvailable();
    const reason: HandoffReason = options.reason ?? "manual";
    const handoff = this.runtime.handoff();
    const holder = {};
    this.#baton = holder;
    const release = () => {
      if (this.#baton === holder) this.#baton = null;
    };

    let server: HandoffServer;
    try {
      await handoff.pause(reason);
      server = await createHandoffServer({
        control: this.#control,
        leaseId: this.lease.leaseId,
        generation: this.lease.generation,
        reason,
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        profileSaveAvailable: Boolean(options.profileStore && options.profileId),
        ...(options.quality !== undefined ? { quality: options.quality } : {}),
        ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
        ...(options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
        ...(options.everyNthFrame !== undefined ? { everyNthFrame: options.everyNthFrame } : {}),
        ...(options.onAudit ? { onAudit: options.onAudit } : {}),
        onHumanInput: (seq) => {
          this.runtime.recordHumanInteraction(seq);
        },
        onResume: async ({ saveProfile }) => {
          let profileMetadata: EncryptedProfileMetadata | undefined;
          if (options.profileStore && options.profileId && saveProfile) {
            profileMetadata = await this.saveProfile(options.profileStore, {
              profileId: options.profileId,
              ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
              ...(options.expectedProfileVersion !== undefined
                ? { expectedVersion: options.expectedProfileVersion }
                : {}),
              ...(options.profileTtlMs !== undefined ? { ttlMs: options.profileTtlMs } : {}),
            });
          }
          return {
            profileSaved: Boolean(profileMetadata),
            ...(profileMetadata ? { profileMetadata } : {}),
          };
        },
      });
    } catch (error) {
      release();
      throw error;
    }

    const resolution = server
      .waitForResolution()
      .then(async (result) => {
        if (result.status === "resumed" && !this.#closedReason) await handoff.resume();
        return result;
      })
      .finally(release);
    const closeEndpoint = async (): Promise<void> => {
      this.handoffEndpoints.delete(closeEndpoint);
      await server.close();
      await resolution;
    };
    this.handoffEndpoints.add(closeEndpoint);

    return {
      handoffId: server.handoffId,
      leaseId: server.leaseId,
      generation: server.generation,
      reason: server.reason,
      port: server.port,
      url: server.url,
      ...(options.includeViewerUrl
        ? { viewerUrl: `${server.url}/view#token=${encodeURIComponent(server.token)}` }
        : {}),
      statusUrl: server.statusUrl,
      streamUrl: server.streamUrl,
      frameUrl: server.frameUrl,
      snapshotUrl: server.snapshotUrl,
      inputUrl: server.inputUrl,
      resumeUrl: server.resumeUrl,
      cancelUrl: server.cancelUrl,
      token: server.token,
      tokenHash: server.tokenHash,
      expiresAtMs: server.expiresAtMs,
      get status(): HandoffEndpointStatus {
        return server.status;
      },
      get isClosed(): boolean {
        return server.isClosed;
      },
      get activeViewers(): number {
        return server.activeViewers;
      },
      get humanInteractionSeq(): number {
        return server.humanInteractionSeq;
      },
      waitForResolution(): Promise<HandoffResolution> {
        return resolution;
      },
      close: closeEndpoint,
    };
  }

  async close(reason: RetirementReason = "completed"): Promise<RetirementReceipt> {
    if (this.retirement) {
      return { ...this.retirement, idempotentReplay: true };
    }
    this.#closedReason ??= reason;
    this.#hooks.close();
    await Promise.allSettled([...this.#controllers].map((release) => release()));
    const endpoints = [...this.endpointClosers];
    this.endpointClosers.clear();
    await Promise.allSettled(endpoints.map((closeFn) => closeFn()));
    const handoffs = [...this.handoffEndpoints];
    this.handoffEndpoints.clear();
    await Promise.allSettled(handoffs.map((closeFn) => closeFn()));
    if (this.liveViewServer) {
      await this.liveViewServer.close().catch(() => {});
      this.liveViewServer = null;
    }
    this.liveViewTokenStore.revokeLease(this.lease.leaseId);
    await this.runtime.close();
    this.retirement = await this.provider.end(this.lease.leaseId, this.lease.generation, reason);
    this.onClosed();
    return this.retirement;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close("completed");
  }
}
