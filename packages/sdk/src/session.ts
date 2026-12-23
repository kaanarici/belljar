// SPDX-License-Identifier: Apache-2.0
import { access } from "node:fs/promises";
import { basename } from "node:path";
import type * as Contracts from "@belljar/contracts";
import {
  ActionRefusalError,
  describeSessionCapabilities,
  ignored,
  MAX_SNAPSHOT_NODES,
  MAX_SNAPSHOT_TEXT,
  SecretVaultError,
} from "@belljar/contracts";
import type * as Runtime from "@belljar/runtime";
import {
  executeSandboxedScript,
  refusedActReceipt,
  refusedBatchReceipt,
  scanSnapshot,
} from "@belljar/runtime";
import type * as Backend from "./backend.ts";
import {
  ATTACHED,
  type AttachedCdpController,
  Custody,
  type HandoffEndpoint,
  type OpenHandoffEndpointOptions,
} from "./custody.ts";
import { allOrNothing, type CapturedState, capture, hydrate } from "./fork-state.ts";
import { isGone } from "./held-session.ts";
import { HookBus, NEUTRAL, refusalHookReason, withTarget } from "./hooks.ts";
import {
  ACT_OPTIONS,
  assertKnown,
  EGRESS_OPTIONS,
  EXTRACT_OPTIONS,
  FORK_OPTIONS,
  GOTO_OPTIONS,
  RUN_OPTIONS,
  SECRET_OPTIONS,
  SNAPSHOT_OPTIONS,
} from "./known-options.ts";
import * as NetworkInspection from "./network-inspection.ts";
import { advised, assertArrived, assertDone } from "./refusal.ts";
import type { DownloadedLeaseTrace, DownloadTraceOptions } from "./remote-files.ts";
import { UnsupportedRemoteOperationError } from "./remote-http.ts";

const log = ignored("session");
const MAX_FORK_COUNT = 16;

export interface FillSecretOptions extends Contracts.ActOptions {
  readonly snapshotId?: number;
  readonly timeoutMs?: number;
  /** `fill` (default) sets the field. `type` sends its keys one by one, checking the page before each. */
  readonly mode?: "fill" | "type";
  /** Between keys, for `type`. */
  readonly delayMs?: number;
}

export interface SearchSnapshotOptions extends Runtime.SnapshotSearchOptions {
  /** Searches this one instead of the page as it is now. */
  readonly snapshot?: Contracts.PageSnapshot;
  readonly snapshotOptions?: Contracts.SnapshotOptions;
}
export interface SnapshotSearchMatch extends Contracts.SnapshotSearchMatchWire {
  readonly snapshotId: number;
}

/** Where a session came from. */
export interface SessionOrigin {
  readonly egressPolicy: Contracts.EgressPolicy;
  readonly forkMetadata?: Contracts.ForkSessionMetadata;
  /** Opens one empty browser at each call, which guards what `parent` guards. */
  copies(
    parent: BrowserSession,
    options: Contracts.ForkSessionOptions,
  ): Promise<() => Promise<BrowserSession>>;
  onClosed(session: BrowserSession): void;
}

export class BrowserSession {
  readonly lease: Contracts.ReadyLease;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly persona?: Contracts.ResolvedPersona;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  readonly renderProfile?: Contracts.RenderProfile;
  readonly #on: Backend.SessionBackend;
  readonly #origin: SessionOrigin;
  readonly #custody: Custody;
  readonly #hooks = new HookBus();
  /** Whether the browser shows its requests to `onRequest` hooks. */
  #isArmed = false;
  #arming: Promise<void> = Promise.resolve();
  #inGate = false;
  /** How often one was set. */
  #dialogPolicies = 0;
  #profile?: Contracts.OpenedProfile;
  #closing?: Promise<Contracts.RetirementReceipt>;
  #retirement?: Contracts.RetirementReceipt;

  constructor(on: Backend.SessionBackend, origin: SessionOrigin) {
    this.#on = on;
    this.#origin = origin;
    this.#profile = on.profile;
    this.#custody = new Custody(on);
    ({
      lease: this.lease,
      readiness: this.readiness,
      persona: this.persona,
      humanize: this.humanize,
      renderProfile: this.renderProfile,
    } = on);
  }

  /** Names this session to `browser.attachSession()`, `belljar view` and the audit log. */
  get id(): string {
    return this.lease.leaseId;
  }

  get #open(): Backend.SessionBackend {
    this.#custody.assertOpen();
    return this.#on;
  }

  /**
   * Whether it is over, also when its time ran out or nobody used it for 30 minutes. Asking does not count as use.
   */
  isOver(): Promise<boolean> {
    return this.#retirement ? Promise.resolve(true) : this.#on.isOver();
  }

  /** What this session can do, and why it cannot do the rest. */
  capabilities(): Contracts.SessionCapabilities {
    const { isRemote, capability, secrets } = this.#on;
    return describeSessionCapabilities({
      transport: isRemote ? "remote" : "local",
      role: "owner",
      capability,
      readOnly: this.#origin.egressPolicy.readOnly === true,
      secretTripwire: secrets !== undefined,
      localBridgeAvailable: typeof Bun !== "undefined",
    });
  }
  /** What was asked for when it was opened. */
  get egressPolicy(): Contracts.EgressPolicy {
    return structuredClone(this.#origin.egressPolicy);
  }
  get forkMetadata(): Contracts.ForkSessionMetadata | undefined {
    return this.#origin.forkMetadata;
  }
  /** The saved login of `open({ profile })`. `isNew` until it is saved for the first time: the session began empty. */
  get profile(): (Contracts.OpenedProfile & { readonly isNew: boolean }) | undefined {
    return this.#profile && { ...this.#profile, isNew: this.#profile.version === 0 };
  }
  /** The snapshot whose refs are good now. */
  get latestSnapshotId(): number {
    return this.#on.latestSnapshotId;
  }
  get humanInteractionSeq(): number {
    return this.#on.humanInteractionSeq;
  }

  // Hooks

  /** Adds hooks. Call what it returns to remove them. `onRequest` works on local sessions only. */
  use(hooks: Contracts.SessionHooks, options?: Contracts.SessionHookOptions): () => void {
    this.#custody.assertOpen();
    assertKnown("use()", hooks, NEUTRAL);
    if (hooks.onRequest && this.#on.isRemote) throw new UnsupportedRemoteOperationError("use({ onRequest })");
    const remove = this.#hooks.use(hooks, options);
    this.#armed().catch(log);
    return () => {
      remove();
      if (!this.#custody.closedReason) this.#armed().catch(log);
    };
  }

  /** Waits until every `onRequest` hook sees requests. Each operation asks, and fails while one does not. */
  #armed(): Promise<void> {
    const arm = async () => {
      const isWanted = this.#hooks.has("onRequest");
      if (isWanted === this.#isArmed) return;
      try {
        await this.#on.setRequestHook(isWanted ? this.#hooks.onRequest : null);
        this.#isArmed = isWanted;
      } catch (error) {
        // Without hooks, one left behind lets every request through.
        if (isWanted) throw error;
        log(error);
      }
    };
    this.#arming = this.#arming.then(arm, arm);
    return this.#arming;
  }

  async #ready(): Promise<Backend.SessionBackend> {
    this.#custody.assertOpen();
    await this.#armed();
    this.#custody.assertAvailable();
    return this.#on;
  }

  /** What stands in the way of the page, after `onGate` hooks have heard of it. */
  async #gate(
    known: Contracts.HandoffDetection | undefined,
    title: string | undefined,
    audit: Contracts.HookAuditEntry[],
  ): Promise<Contracts.HandoffDetection | undefined> {
    if (this.#inGate || !this.#hooks.has("onGate")) return known;
    const detection = known ?? (await this.detectHandoff().catch(log));
    if (!detection?.needed) return known;
    this.#inGate = true;
    try {
      const gate = {
        detection,
        url: detection.url,
        title: title ?? (await this.tabs().catch(() => [])).find((tab) => tab.active)?.title ?? "",
        screenshot: () => this.screenshot(),
        snapshot: () => this.snapshot({ readOnly: true }),
        openLiveView: (options?: Backend.OpenLiveViewOptions) => this.openLiveView(options),
        openCdpEndpoint: (options?: Backend.OpenCdpEndpointOptions) => this.openCdpEndpoint(options),
      };
      if (await this.#hooks.onGate(gate, audit)) {
        this.#custody.closedReason = "gate_ended";
        await this.close("client_ended");
      }
    } finally {
      this.#inGate = false;
    }
    return detection;
  }

  // The page

  async goto(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    assertKnown("goto()", options, GOTO_OPTIONS);
    const on = await this.#ready();
    const audit: Contracts.HookAuditEntry[] = [];
    const { step, denied } = await this.#hooks.beforeAction({ op: "goto", url }, audit);
    if (denied !== undefined) throw new ActionRefusalError("hook_denied", denied);
    if (step.op !== "goto")
      throw new ActionRefusalError("hook_denied", "beforeAction may only replace goto with another goto");
    const result = await on.goto(step.url, options).catch((error: unknown) => Promise.reject(advised(error)));
    if (result.receipt.outcome !== "egress_refused") await this.#gate(undefined, undefined, audit);
    return assertArrived(step.url, result, options);
  }

  /** Takes one step. Throws when it was refused or failed; the error has the receipt. */
  async act(step: Contracts.ActionStep, options?: Contracts.ActOptions): Promise<Contracts.ActReceipt> {
    assertKnown("act()", options, ACT_OPTIONS);
    const receipt = await this.#acting(async () =>
      this.#custody.isHeld
        ? refusedActReceipt(this.lease, step, "controller_busy", ATTACHED)
        : this.#act(step, { ...options }),
    );
    return assertDone(receipt, [step], options);
  }

  /**
   * The text of what a CSS selector matches; with `all`, of everything it matches. Throws when a lone selector matches
   * nothing. With a selector for each field it returns a value for each, and `null` for what is not there.
   */
  extract(selector: string, options?: { all?: false }): Promise<string>;
  extract(selector: string, options: { all: true }): Promise<string[]>;
  extract<const F extends Record<string, Contracts.ExtractFieldSpec>>(
    fields: F,
  ): Promise<{ [K in keyof F]: F[K] extends { all: true } ? string[] : string | null }>;
  async extract(
    what: string | Record<string, Contracts.ExtractFieldSpec>,
    options?: { all?: boolean },
  ): Promise<unknown> {
    assertKnown("extract()", options, EXTRACT_OPTIONS);
    const from = typeof what === "string" ? { selector: what, ...options } : { schema: what };
    return (await this.act({ op: "extract", ...from })).value;
  }

  /** An "accept the next dialog" from before ends with this action, even if it never got as far as the page. */
  async #acting<T>(work: () => Promise<T>): Promise<T> {
    this.#custody.assertOpen();
    const policies = this.#dialogPolicies;
    try {
      await this.#armed();
      return await work();
    } finally {
      if (policies === this.#dialogPolicies) await this.#on.dropOneShotDialog().catch(log);
    }
  }

  async #act(wanted: Contracts.ActionStep, options: Contracts.ActOptions): Promise<Contracts.ActReceipt> {
    if (this.#hooks.isEmpty) return this.#on.act(wanted, options);
    const audit: Contracts.HookAuditEntry[] = [];
    let attempt = 0;
    const attemptStep = async (asked: Contracts.ActionStep) => {
      const { step, denied } = await this.#hooks.beforeAction(asked, audit);
      if (denied !== undefined)
        return { step: asked, receipt: refusedActReceipt(this.lease, asked, "hook_denied", denied) };
      const { idempotencyKey: key } = options;
      // Another try is another action, on the page as it is by then.
      const again = attempt
        ? { snapshotId: undefined, idempotencyKey: key && `${key}#retry${attempt}` }
        : undefined;
      attempt += 1;
      return { step, receipt: await this.#on.act(step, { ...options, ...again }) };
    };
    let { step, receipt } = await attemptStep(wanted);
    const reason = refusalHookReason(receipt);
    if (reason) {
      const refusal = {
        step,
        reason,
        receipt,
        screenshot: () => this.screenshot(),
        snapshot: () => this.snapshot({ diff: false, resetDiff: true }),
      };
      const target = await this.#hooks.onRefusal(refusal, audit);
      const elsewhere = target && withTarget(step, target);
      if (elsewhere) ({ step, receipt } = await attemptStep(elsewhere));
    }
    const retried = await this.#hooks.afterAction(step, receipt, audit);
    if (retried) ({ receipt } = await attemptStep(retried));
    if (receipt.effect !== "refused")
      receipt.handoff = await this.#gate(receipt.handoff, receipt.title, audit);
    if (audit.length) receipt.hooks = audit;
    return receipt;
  }

  /** Several steps under one receipt. Stops and throws at the first that was refused or failed. A `beforeAction` hook that denies one denies them all. */
  async run(
    steps: readonly Contracts.ActionStep[],
    options?: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt> {
    assertKnown("run()", options, RUN_OPTIONS);
    const receipt = await this.#acting(async () =>
      this.#custody.isHeld
        ? refusedBatchReceipt(this.lease, "controller_busy", ATTACHED)
        : this.#run(steps, { ...options }),
    );
    return assertDone(receipt, steps, options);
  }

  async #run(
    steps: readonly Contracts.ActionStep[],
    options: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt> {
    if (this.#hooks.isEmpty) return this.#on.run(steps, options);
    const audit: Contracts.HookAuditEntry[] = [];
    const vetted: Contracts.ActionStep[] = [];
    for (const asked of steps) {
      const { step, denied } = await this.#hooks.beforeAction(asked, audit);
      if (denied !== undefined)
        return { ...refusedBatchReceipt(this.lease, "hook_denied", denied), hooks: audit };
      vetted.push(step);
    }
    const receipt = await this.#on.run(vetted, options);
    if (receipt.effect !== "refused")
      receipt.handoff = await this.#gate(receipt.handoff, receipt.title, audit);
    if (audit.length) receipt.hooks = audit;
    return receipt;
  }

  /** Runs JavaScript of yours in a sandbox here, with this session's operations and hooks. */
  async script<T = unknown>(
    code: string,
    options?: Contracts.ScriptOptions,
  ): Promise<Contracts.ScriptResult<T>> {
    await this.#ready();
    const page = {
      goto: this.goto.bind(this),
      snapshot: this.snapshot.bind(this),
      act: this.act.bind(this),
      run: this.run.bind(this),
      detectHandoff: () => this.detectHandoff(),
    };
    return executeSandboxedScript<T>(page, code, options);
  }

  async snapshot(
    options?: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput,
  ): Promise<Contracts.PageSnapshot> {
    assertKnown("snapshot()", options, SNAPSHOT_OPTIONS);
    return this.#open.snapshot(options);
  }
  /** The lines that hold this text, with refs you can click. Reads up to 10,000 nodes, unlike a snapshot. */
  async searchSnapshot(
    pattern: string | RegExp,
    { snapshot, snapshotOptions, ...options }: SearchSnapshotOptions = {},
  ): Promise<SnapshotSearchMatch> {
    const look = { diff: false, ...snapshotOptions };
    const { budgetTokens = look.budgetTokens } = options;
    const wanted = { ...options, budgetTokens };
    if (!snapshot && typeof pattern === "string") {
      const { snapshotId, searchMatch } = await this.snapshot({ ...look, ...wanted, search: pattern });
      if (searchMatch) return { snapshotId, ...searchMatch };
    }
    const whole = {
      maxNodes: MAX_SNAPSHOT_NODES,
      maxTextLength: MAX_SNAPSHOT_TEXT,
      ...look,
      budgetTokens: undefined,
    };
    const page =
      snapshot ??
      (await this.snapshot(whole).catch((error: { code?: string }) => {
        // Too much for one reply of a server. The usual view says where it ends.
        if (error.code !== "payload_too_large") throw error;
        return this.snapshot({ ...look, budgetTokens: undefined });
      }));
    return { snapshotId: page.snapshotId, ...scanSnapshot(page.tree, pattern, wanted) };
  }
  async watchPoll(options?: Contracts.WatchCatalogInput): Promise<Contracts.WatchCatalogResult> {
    return this.#open.watchPoll(options);
  }
  /** What changes on the page, as it changes. Your refs stay good. */
  watch(options?: Contracts.WatchOptions): AsyncGenerator<Contracts.WatchEvent, void, void> {
    return this.#open.watch(options);
  }
  async screenshot(): Promise<Uint8Array> {
    return this.#open.screenshot();
  }
  async pdf(options?: Contracts.PdfOptions): Promise<Contracts.PdfResult & { data: Uint8Array }> {
    const result = await this.#open.pdf(options);
    return { ...result, data: new Uint8Array(Buffer.from(result.dataBase64, "base64")) };
  }

  async tabs(): Promise<Contracts.TabInfo[]> {
    return this.#open.tabs();
  }
  async newTab(url?: string): Promise<Contracts.TabInfo> {
    return (await this.#ready()).openTab(url);
  }
  async switchTab(targetId: string): Promise<Contracts.TabInfo> {
    return (await this.#ready()).switchTab(targetId);
  }
  /** The last tab cannot be closed. */
  async closeTab(targetId: string): Promise<void> {
    return (await this.#ready()).closeTab(targetId);
  }

  /** Dialogs so far, and how each was answered. */
  async dialogs(): Promise<Contracts.JavaScriptDialogEvent[]> {
    return this.#open.dialogs();
  }
  /** For dialogs from now on. */
  async setDialogPolicy(
    policy: Contracts.JavaScriptDialogPolicy | Contracts.JavaScriptDialogDecision,
  ): Promise<void> {
    this.#dialogPolicies += 1;
    return this.#open.setDialogPolicy(policy);
  }
  /** The `Cookie` header the browser would send. Local sessions only. */
  async cookieHeader(url: string): Promise<string | undefined> {
    return this.#open.cookieHeader(url);
  }

  // Secrets

  get #secrets(): Backend.SessionSecrets {
    const { secrets } = this.#open;
    if (secrets) return secrets;
    throw new Error("this daemon does not keep secrets");
  }
  /**
   * Gives this session a secret for `secret` steps and `fillSecret`. It is filled only on its `allowedOrigins`, sent
   * nowhere else, and hidden in what the session returns. `process.env.PW` that is not set is refused by name.
   */
  async registerSecret(
    name: string,
    value: string | undefined,
    options: Contracts.RegisterSecretOptions,
  ): Promise<Contracts.SecretHandle> {
    assertKnown(`registerSecret(${JSON.stringify(name)})`, options, SECRET_OPTIONS);
    if (!value)
      throw new SecretVaultError("invalid_secret", `${name} is empty. Is its environment variable set?`);
    return this.#secrets.register(name, value, options);
  }
  async listSecrets(): Promise<Contracts.SecretHandle[]> {
    return this.#secrets.list();
  }
  async deleteSecret(name: string): Promise<boolean> {
    return this.#secrets.delete(name);
  }
  /** Fills a registered secret, or today's code of a TOTP one. */
  fillSecret(
    target: Contracts.ActionTarget,
    secret: string,
    { snapshotId, timeoutMs, mode, delayMs, ...options }: FillSecretOptions = {},
  ): Promise<Contracts.ActReceipt> {
    const step = { target, secret, snapshotId, timeoutMs };
    return this.act(mode === "type" ? { op: "type", delayMs, ...step } : { op: "fill", ...step }, options);
  }

  // What happened

  receipts(): Contracts.NetworkReceipt[] {
    return this.#on.receipts();
  }
  egressMeteringStats(): Contracts.EgressMeteringStats | null {
    return this.#on.egressMeteringStats();
  }
  apiExchanges(): Contracts.CapturedApiExchange[] {
    return this.#on.apiExchanges();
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
    return this.#on.exportApiSpec();
  }
  issueSignedReceipt(options: Runtime.IssueReceiptOptions): Promise<Contracts.SignedEvidenceReceipt> {
    return this.#on.issueSignedReceipt(options);
  }

  // Files

  /** The next finished download that no earlier call returned. `downloadFile` fetches it. Default: 10 seconds. */
  async waitForDownload(timeoutMs?: number): Promise<Contracts.LeaseDownloadEntry> {
    return this.#open.waitForDownload(timeoutMs);
  }
  /** What the page downloaded. Two files of one name stay two files. */
  async listDownloads(): Promise<Contracts.LeaseDownloadEntry[]> {
    return this.#open.listDownloads();
  }
  /** By its name on disk or the site's own; into memory, or to `destPath`. */
  async downloadFile(
    filename: string,
    destPath?: string,
    options?: Contracts.SaveOptions,
  ): Promise<Contracts.DownloadedFile> {
    return this.#open.downloadFile(filename, destPath, options);
  }
  /**
   * Gives the session a file of yours, or `content` under that name. An `upload` step takes the `path` this returns,
   * and no other file of this machine.
   */
  async uploadFile(path: string, content?: Uint8Array): Promise<Contracts.LeaseUploadReceipt> {
    if (!content) await access(path);
    return this.#open.uploadFile(basename(path), content ?? path);
  }

  // Recordings

  startTraceRecording(options?: Runtime.SessionTraceOptions): Runtime.SessionTraceHandle {
    return this.#open.startTraceRecording(options);
  }
  async listTraces(): Promise<Contracts.ListLeaseTracesReply> {
    return this.#open.listTraces();
  }
  async downloadTrace(
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ): Promise<DownloadedLeaseTrace> {
    return this.#open.downloadTrace(traceId, destPath, options);
  }
  startRecording(options?: Contracts.ScreencastRecordingOptions): Promise<Contracts.RecordingManifest> {
    return this.#on.startRecording(options);
  }
  stopRecording(): Promise<Contracts.RecordingManifest> {
    return this.#on.stopRecording();
  }
  recordingStatus(): Promise<Contracts.RecordingManifest> {
    return this.#on.recordingStatus();
  }
  /** Copies the frames into a folder. Local sessions only. */
  exportRecording(destDir: string): Contracts.RecordingManifest {
    return this.#on.exportRecording(destDir);
  }
  /** An MP4 of one tab, or of the whole session, once the recording has stopped. */
  exportRecordingVideo(
    destPath: string,
    options?: Contracts.RecordingVideoOptions,
  ): Promise<Contracts.RecordingVideoExport> {
    return this.#on.exportRecordingVideo(destPath, options);
  }

  // Others

  detectHandoff(): Promise<Contracts.HandoffDetection> {
    return this.#on.detectHandoff();
  }
  handoff(): Backend.SessionHandoff {
    return this.#custody.handoff();
  }
  withHumanControl(...args: Parameters<Custody["withHumanControl"]>): Promise<"resume" | "cancel"> {
    return this.#custody.withHumanControl(...args);
  }
  openHandoffEndpoint(options?: OpenHandoffEndpointOptions): Promise<HandoffEndpoint> {
    return this.#custody.openHandoffEndpoint(options);
  }
  openLiveView(options?: Backend.OpenLiveViewOptions): Promise<Backend.LiveViewEndpoint> {
    return this.#custody.openLiveView(options);
  }
  openCdpEndpoint(options?: Backend.OpenCdpEndpointOptions): Promise<Backend.CdpBridgeEndpoint> {
    return this.#custody.openCdpEndpoint(options);
  }
  attach(options?: Contracts.AttachControllerOptions): Promise<AttachedCdpController> {
    return this.#custody.attach(options);
  }

  async rotateProxy(request: Contracts.RotateProxyRequest): Promise<Contracts.RotateProxyReply> {
    return this.#open.rotateProxy(request);
  }

  /** Saves this session's login, encrypted, under the name it was opened with. */
  async saveProfile(options: Backend.SaveProfileOptions = {}): Promise<Contracts.EncryptedProfileMetadata> {
    const { name } = this.#profile ?? {};
    if (!name)
      throw new Error('This session has no profile to save: open it with open({ profile: "a-name" })');
    const saved = await this.#open.saveProfile(name, options);
    this.#profile = { name, version: saved.version };
    return saved;
  }

  /**
   * Fresh browsers with this session's cookies, storage and open tabs, its secrets and hooks, and an egress policy
   * that can only be narrower.
   */
  async fork(count = 1, options: Contracts.ForkSessionOptions = {}): Promise<BrowserSession[]> {
    assertKnown("fork()", options, FORK_OPTIONS);
    assertKnown("fork({ egressPolicy })", options.egressPolicy, EGRESS_OPTIONS);
    const wanted = options.count ?? count;
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > MAX_FORK_COUNT)
      throw new RangeError(`fork count must be an integer in 1..${MAX_FORK_COUNT}`);
    await this.#ready();
    const state = await capture(this.#on);
    // Asked for after that, so that it covers whatever the state may hold.
    const open = await this.#origin.copies(this, options);
    return allOrNothing(Array.from({ length: wanted }, async () => (await open()).#become(this, state)));
  }
  /** Its hooks are there before its first page. They are not asked about the steps that only make the copy. */
  async #become(original: BrowserSession, state: CapturedState): Promise<this> {
    try {
      for (const { hooks, options } of original.#hooks.registrations) this.use(hooks, options);
      await this.#armed();
      await hydrate(this.#on, state);
      return this;
    } catch (error) {
      await this.close("engine_crash").catch(log);
      throw error;
    }
  }

  async close(reason: Contracts.RetirementReason = "completed"): Promise<Contracts.RetirementReceipt> {
    if (this.#retirement) return { ...this.#retirement, idempotentReplay: true };
    this.#closing ??= this.#end(reason).finally(() => {
      this.#closing = undefined;
    });
    return this.#closing;
  }
  async #end(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt> {
    this.#custody.closedReason ??= reason;
    this.#hooks.close();
    await this.#custody.close();
    this.#retirement = await this.#on.end(reason).catch((error: unknown) => {
      if (isGone(error)) this.#origin.onClosed(this);
      throw error;
    });
    this.#origin.onClosed(this);
    return this.#retirement;
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
