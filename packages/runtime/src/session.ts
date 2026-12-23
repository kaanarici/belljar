// SPDX-License-Identifier: Apache-2.0
// A session: one browser, driven one action at a time, and everything it saw and saved.
import type * as Contracts from "@belljar/contracts";
import {
  ActionRefusalError,
  attachSnapshotHelpers,
  CatalogOpError,
  canonicalWireJson,
  defined,
  ignored,
  sha256Hex,
  streamWatch,
  toDialogPolicy,
  wrongStep,
} from "@belljar/contracts";
import { type QuietBrowserControl, redactUrl } from "@belljar/engine";
import {
  AUTOMATION,
  type RawSnapshotResult,
  type Screencast,
  sendHumanInput,
  type WriterGate,
  type WriterTicket,
} from "@belljar/engine/internal";
import { exportApiSpec } from "./api-spec.ts";
import type { Pointer } from "./executor/hand.ts";
import { ACTIONS } from "./executor/page-actions.ts";
import type { SnapshotSlot } from "./executor/settlement.ts";
import {
  type RunContext,
  refusedActReceipt,
  refusedBatchReceipt,
  runAct,
  runSteps,
  withExpect,
} from "./executor/steps.ts";
import { Absence, HandoffController } from "./handoff.ts";
import { type Captured, captureProfile, restoreProfile } from "./page-state.ts";
import { prepareReceiptEvidence, type ReceiptSigning, signPreparedReceiptEvidence } from "./receipts.ts";
import { Recorder, type RecordingVideoExportOptions } from "./recorder.ts";
import { redactPage, redactSecrets } from "./redaction.ts";
import * as SessionFiles from "./session-files.ts";
import { captureSnapshot, describeSource, SnapshotTracker, withLimits } from "./snapshot.ts";
import {
  type FinishedTrace,
  type SessionTraceHandle,
  type SessionTraceOptions,
  SessionTracer,
  signedTrace,
} from "./trace.ts";
import { Traffic } from "./traffic.ts";
import { SessionWatchJournal } from "./watch-journal.ts";

const MAX_KEYS = 512;

type Durable = Pick<RunContext, "beforeEffect">;
type RunOptions = Contracts.ActOptions | Contracts.BatchRunOptions;
type Receipt = Contracts.ActReceipt | Contracts.BatchActionReceipt;

function assertWanted(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) throw Object.assign(new Error(message), { code: "aborted" });
}
const wantsSnapshot = ({ returnSnapshot }: RunOptions) =>
  returnSnapshot === "diff" || returnSnapshot === "full";
const snapshotOptions = ({
  returnSnapshotOptions,
  returnSnapshot,
}: RunOptions): Contracts.SnapshotOptions => ({
  ...returnSnapshotOptions,
  diff: returnSnapshot === "diff",
});

export interface RuntimeSessionOptions {
  readonly secretVault?: Contracts.SecretResolver;
  readonly principalId?: string;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
}

export interface IssueReceiptOptions extends ReceiptSigning {
  readonly includeRecording?: boolean;
  readonly settleTimeoutMs?: number;
}

export class RuntimeSession {
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  readonly tracer: SessionTracer;
  readonly #vault?: Contracts.SecretResolver;
  readonly #principalId?: string;
  readonly #traffic: Traffic;
  readonly #recorder: Recorder;
  readonly #handoff: HandoffController;
  readonly #absence: Absence;
  /** For each tab, the absence whose traces its page has forgotten. */
  readonly #forgotten = new WeakMap<object, number>();
  readonly #snapshots = new SnapshotTracker();
  readonly #watches: SessionWatchJournal;
  readonly #pointer: Pointer = {};
  readonly #keyed = new Map<string, { readonly asked: string; readonly receipt: Promise<Receipt> }>();
  #last?: Contracts.PageSnapshot;
  #url = "";
  #humanInputs = 0;
  #turn?: Promise<unknown>;
  #hasOneShotDialog = false;
  #isClosed = false;
  /** What it was given of a saved login, or was last saved of it. */
  #profile?: Captured;

  constructor(
    readonly control: QuietBrowserControl,
    { secretVault, principalId, humanize }: RuntimeSessionOptions = {},
  ) {
    this.humanize = humanize;
    this.#vault = secretVault;
    this.#principalId = principalId;
    this.#traffic = new Traffic(control, secretVault);
    this.tracer = new SessionTracer(this.#traffic);
    this.#recorder = new Recorder(() => control.screencast, control, control);
    this.#handoff = new HandoffController(control);
    this.#absence = new Absence(control);
    this.#watches = new SessionWatchJournal({
      captureReadOnlySnapshot: (tracker, options) => this.#watch(options, tracker),
      isClosed: () => this.#isClosed,
    });
    control.onClose(() => {
      this.#isClosed = true;
      this.#recorder.close();
      this.#traffic.close();
    });
  }

  async close(): Promise<void> {
    await this.control.close();
  }

  // Turns

  /** Who may write: this session, a driver or a person. */
  get writers(): WriterGate {
    return this.control.writers;
  }
  handoff(): HandoffController {
    return this.#handoff;
  }
  async detectHandoff(): Promise<Contracts.HandoffDetection> {
    return this.#redact(await this.#handoff.detect());
  }
  /** How often a person in a live view did something. */
  get humanInteractionSeq(): number {
    return this.#humanInputs;
  }

  /** One thing at a time, in the order they were asked for. The first starts at once, so nobody gets in between. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.control.use();
    const run = async () => {
      if (this.#isClosed) throw new CatalogOpError("lease_expired", "lease_ended");
      return work();
    };
    const turn = this.#turn ? this.#turn.then(run, run) : run();
    const isOver = () => {
      done();
      if (this.#turn === turn) this.#turn = undefined;
    };
    this.#turn = turn;
    turn.then(isOver, isOver);
    return turn;
  }

  /**
   * Takes control back from a pause, a driver or a person, and looks at the page they left: refs and turns from
   * before can never act on it.
   */
  takeBack({
    updatedState,
    reviewed,
    snapshot,
  }: {
    updatedState?: Contracts.PortableSessionState;
    reviewed?: boolean;
    snapshot?: Contracts.SnapshotOptions;
  } = {}): Promise<Contracts.HandoffResumeResult> {
    return this.#inTurn(async () => {
      const resumed = await this.#handoff.resume(updatedState, { reviewed });
      try {
        const tabs = await this.control.listTabs();
        const opened = await this.#absence.openedTab(tabs);
        const tab = opened
          ? await this.control.switchTab(opened.targetId)
          : tabs.find(({ active }) => active);
        if (tab) this.#onTab(tab);
        await this.#forgetOthers();
        const page = await this.#look(snapshot);
        return { ...resumed, snapshot: { ...page, cursor: this.watchCursor() } };
      } catch (error) {
        ignored("session: page after a handoff")(error);
        // Control is back either way, and no ref from before may be good.
        this.#snapshots.nextSnapshotId();
        this.#snapshots.resetBaselines();
        return resumed;
      }
    });
  }

  /** What somebody else did to a page while they had it is no habit of that page. */
  async #forgetOthers(): Promise<void> {
    const { count } = this.#absence;
    const tab = this.control.targets.active;
    if ((this.#forgotten.get(tab) ?? 0) === count) return;
    await this.control.call(ACTIONS, "forgetHabits").catch(ignored("session: habits"));
    this.#forgotten.set(tab, count);
  }

  /** What `person`, a live view, does on the page: it takes a turn as theirs, or is refused. */
  async dispatchHumanInput(
    event: Contracts.HandoffInputEvent,
    person: { id: string; turn?: number },
  ): Promise<{ humanInteractionSeq: number; turn: number }> {
    const { turn } = await sendHumanInput(this.control, event, person);
    this.#humanInputs += 1;
    return { humanInteractionSeq: this.#humanInputs, turn };
  }

  // Pages

  goto(url: string, options: Contracts.NavigateOptions = {}): Promise<Contracts.NavigateResult> {
    return this.#inTurn(async () => {
      using _turn = this.writers.enter(AUTOMATION);
      this.tracer.flush();
      assertWanted(options.signal, "navigation_aborted");
      await this.#traffic.watch();
      const went = await this.control.navigate(url, options);
      this.#url = went.finalUrl;
      this.#snapshots.resetBaselines();
      if (!options.signal?.aborted) await this.#traffic.settleReads(200);
      this.tracer.navigated(url, went.finalUrl, went.status);
      return this.#redact(went);
    });
  }

  async tabs(): Promise<Contracts.TabInfo[]> {
    return this.#redact(await this.control.listTabs());
  }
  #onTab(tab: Contracts.TabInfo): Contracts.TabInfo {
    this.#snapshots.resetBaselines();
    this.#url = tab.url;
    return this.#redact(tab);
  }
  /** A recording follows one tab. */
  #changeTabs<T>(what: string, change: () => Promise<T>): Promise<T> {
    return this.#inTurn(async () => {
      using _turn = this.writers.enter(AUTOMATION);
      this.tracer.assertOff(what);
      return change();
    });
  }
  openTab(url?: string): Promise<Contracts.TabInfo> {
    return this.#changeTabs("openTab", async () => this.#onTab(await this.control.openTab(url)));
  }
  switchTab(targetId: string): Promise<Contracts.TabInfo> {
    return this.#changeTabs("switchTab", async () => {
      const tab = this.#onTab(await this.control.switchTab(targetId));
      await this.#forgetOthers();
      return tab;
    });
  }
  closeTab(targetId: string): Promise<void> {
    return this.#changeTabs("closeTab", async () => {
      await this.control.closeTab(targetId);
      this.#recorder.noteTabClosed(targetId);
      this.#snapshots.resetBaselines();
      this.#url = "";
    });
  }

  // Looking

  get latestSnapshotId(): number {
    return this.#snapshots.latestSnapshotId;
  }

  snapshot(
    options: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput = {},
  ): Promise<Contracts.PageSnapshot> {
    return this.#inTurn(async () => {
      const { search, contextLines, includeProvenance, diffOnly, diff = diffOnly, ...rest } = options;
      const page = await this.#look({ ...rest, diff, search, contextLines }, { isAttached: false });
      return attachSnapshotHelpers(
        defined({
          ...page,
          cursor: this.watchCursor(),
          provenance: includeProvenance ? describeSource(page) : undefined,
        }),
      );
    });
  }

  /** No secret reaches the caller: not from a field, nor where a page has put one in its address or title. */
  readonly #redact = <T>(raw: T): T => redactSecrets(raw, this.#vault);
  readonly #redactPage = (raw: RawSnapshotResult) => redactPage(raw, this.#vault);
  /** A look that leaves the refs of the session alone. */
  async #watch(
    options: Contracts.SnapshotOptions,
    tracker = new SnapshotTracker(),
  ): Promise<Contracts.PageSnapshot> {
    return captureSnapshot(this.control, options, tracker, { isReadOnly: true, redact: this.#redactPage });
  }
  async #look(
    options: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput = {},
    { taken, isAttached = true }: { taken?: SnapshotSlot["taken"]; isAttached?: boolean } = {},
  ): Promise<Contracts.PageSnapshot> {
    assertWanted(options.signal, "snapshot_aborted");
    if (options.readOnly) return this.#watch(options);
    if (!taken) this.tracer.flush();
    const page = await captureSnapshot(this.control, options, this.#snapshots, {
      taken,
      isAttached,
      redact: this.#redactPage,
    });
    this.#url = page.url;
    this.#last = page;
    this.tracer.saw(page);
    return page;
  }

  /** Where a watch with this filter stands. 0 before its first look. */
  watchCursor(args?: Contracts.WatchCatalogInput): number {
    return this.#watches.currentCursor(args);
  }
  /** What changed on the page since a cursor. */
  watchPoll(args?: Contracts.WatchCatalogInput): Promise<Contracts.WatchCatalogResult> {
    return this.#watches.poll(args);
  }
  watch(options?: Contracts.WatchOptions): AsyncGenerator<Contracts.WatchEvent, void, void> {
    return streamWatch((args) => this.watchPoll(args), options);
  }

  // Dialogs

  /** The dialogs that were answered, oldest first. */
  dialogs(): Contracts.JavaScriptDialogEvent[] {
    return redactSecrets(this.control.dialogs.answered.toArray(), this.#vault);
  }
  /** How later dialogs are answered. One that counts `once` is forgotten after the next action. */
  setDialogPolicy(
    policy: Contracts.JavaScriptDialogPolicy | Contracts.JavaScriptDialogDecision,
  ): Promise<void> {
    return this.#inTurn(async () => {
      this.control.setDialogPolicy(toDialogPolicy(policy));
      this.#hasOneShotDialog = typeof policy === "object" && policy.accept && policy.once === true;
    });
  }
  /** Forgets an "accept the next dialog" that no action has used up. */
  async dropOneShotDialog(): Promise<void> {
    if (this.#hasOneShotDialog) await this.#inTurn(async () => this.#forgetOneShotDialog());
  }
  #forgetOneShotDialog(): void {
    if (this.#hasOneShotDialog) this.control.setDialogPolicy("dismiss");
    this.#hasOneShotDialog = false;
  }

  // Acting

  /** `durable.beforeEffect` runs right before the step's first input. */
  act(
    step: Contracts.ActionStep,
    options: Contracts.ActOptions = {},
    durable?: Durable,
  ): Promise<Contracts.ActReceipt> {
    const refuse = (reason: Contracts.ActionRefusalReason, detail: string) =>
      refusedActReceipt(this.control, step, reason, detail);
    const wrong = wrongStep(step);
    if (wrong) return Promise.resolve(refuse(wrong.reason, wrong.detail));
    return this.#once(options, { step, snapshotId: options.snapshotId }, refuse, () =>
      this.#perform(options, refuse, durable, async (context) => {
        const receipt = await runAct(step, options, context);
        this.#url = receipt.url || this.#url;
        this.tracer.acted(withExpect(step, options.expect), receipt);
        return receipt;
      }),
    );
  }

  run(
    steps: readonly Contracts.ActionStep[],
    options: Contracts.BatchRunOptions = {},
  ): Promise<Contracts.BatchActionReceipt> {
    const { snapshotId, stopOnError = true } = options;
    const refuse = (reason: Contracts.ActionRefusalReason, detail: string) =>
      refusedBatchReceipt(this.control, reason, detail);
    for (const [index, step] of steps.entries()) {
      const wrong = wrongStep(step);
      if (wrong) return Promise.resolve(refuse(wrong.reason, `steps[${index}]: ${wrong.detail}`));
    }
    const onStep = (step: Contracts.ActionStep, done: Contracts.StepReceipt) => {
      this.#url = done.url || this.#url;
      const { effect = done.ok ? "confirmed" : "refused", evidence = {} } = done;
      this.tracer.acted(step, { effect, evidence, url: this.#url });
      this.tracer.flush();
    };
    return this.#once(options, { steps, snapshotId, stopOnError }, refuse, () =>
      this.#perform(options, refuse, undefined, async (context) => {
        const isRecorded = this.tracer.active !== undefined;
        const receipt = await runSteps(steps, options, {
          ...context,
          onStep: isRecorded ? onStep : undefined,
        });
        this.#url = receipt.url || this.#url;
        return receipt;
      }),
    );
  }

  /** Runs an action with a key only once: whoever comes with the key again gets the same receipt. */
  async #once<R extends Receipt>(
    { idempotencyKey: key }: RunOptions,
    payload: object,
    refuse: (reason: Contracts.ActionRefusalReason, detail: string) => R,
    act: () => Promise<R>,
  ): Promise<R> {
    if (!key?.trim()) return act();
    const asked = sha256Hex(canonicalWireJson(payload));
    const known = this.#keyed.get(key);
    if (known && known.asked !== asked)
      return {
        ...refuse("idempotency_conflict", `key "${key}" was already used with a different payload`),
        idempotencyKey: key,
        idempotentReplay: false,
      };
    if (known) return { ...((await known.receipt) as R), idempotencyKey: key, idempotentReplay: true };
    const receipt = act();
    this.#keyed.set(key, { asked, receipt });
    try {
      return { ...(await receipt), idempotencyKey: key, idempotentReplay: false };
    } catch (error) {
      // There is no receipt to give out.
      this.#keyed.delete(key);
      throw error;
    } finally {
      // Actions end in the order they came, so the oldest one is over.
      const [oldest = ""] = this.#keyed.keys();
      if (this.#keyed.size > MAX_KEYS) this.#keyed.delete(oldest);
    }
  }

  #perform<R extends Receipt>(
    options: RunOptions,
    refuse: (reason: Contracts.ActionRefusalReason, detail: string) => R,
    durable: Durable | undefined,
    act: (context: RunContext) => Promise<R>,
  ): Promise<R> {
    return this.#inTurn(async () => {
      try {
        let claimed: WriterTicket;
        try {
          claimed = this.writers.enter(AUTOMATION, options.expectedTurn);
        } catch (error) {
          if (!(error instanceof ActionRefusalError)) throw error;
          return refuse(error.reason, error.message);
        }
        using turn = claimed;
        assertWanted(options.signal, "action_aborted");
        await this.#forgetOthers();
        this.tracer.flush();
        const slot = this.#snapshotSlot(options);
        const dialogsFrom = this.control.dialogs.answered.total;
        const receipt = await act(this.#context(turn, slot, durable));
        const page = await this.#lookAfter(options, receipt.outcome, slot);
        if (page) receipt.snapshot = page;
        const { items } = this.control.dialogs.answered.since(dialogsFrom);
        if (items.length) receipt.dialogs = redactSecrets(items, this.#vault);
        return receipt;
      } finally {
        this.#forgetOneShotDialog();
      }
    });
  }

  #context(turn: WriterTicket, snapshot?: SnapshotSlot, durable?: Durable): RunContext {
    const { latestSnapshotId } = this.#snapshots;
    return {
      control: this.control,
      traffic: this.#traffic,
      pointer: this.#pointer,
      vault: this.#vault,
      principalId: this.#principalId,
      humanize: this.humanize,
      snapshot,
      latestSnapshotId,
      takeSnapshot: () => this.#look({ diff: false, resetDiff: true }),
      ...durable,
      filesDir: this.downloadDirectory,
      humanInputs: () => this.#humanInputs,
      isLive: () => turn.live(),
      onFound: (node, as) => this.tracer.found(node, as),
      onNavigation: () => this.#snapshots.resetBaselines(),
    };
  }

  /** Room for the snapshot a caller wants back, so that the last look at the page can bring it along. */
  #snapshotSlot(options: RunOptions): SnapshotSlot | undefined {
    if (!wantsSnapshot(options) || this.control.capability === "read") return undefined;
    const snapshotId = this.#snapshots.latestSnapshotId + 1;
    const scope = { refs: "owner", snapshotId } as const;
    return { snapshotId, wanted: { options: withLimits(snapshotOptions(options)), scope } };
  }

  async #lookAfter(
    options: RunOptions,
    outcome: Contracts.TerminalOutcome,
    slot: SnapshotSlot | undefined,
  ): Promise<Contracts.PageSnapshot | undefined> {
    if (!wantsSnapshot(options)) return undefined;
    const isNext = slot?.isAsked && slot.snapshotId === this.#snapshots.latestSnapshotId + 1;
    if (this.#isClosed || options.signal?.aborted || outcome === "action_unknown_after_dispatch") {
      // The page may have used the id already, so nobody else gets it.
      if (isNext) this.#snapshots.nextSnapshotId();
      return undefined;
    }
    const wanted = { ...snapshotOptions(options), signal: options.signal };
    const taken = isNext ? slot.taken : undefined;
    const page = taken && (await this.#look(wanted, { taken }).catch(ignored("session: snapshot")));
    return page ?? (await this.#look(wanted).catch(ignored("session: snapshot")));
  }

  // Recording what happens

  /** Records goto, snapshot, act, and anonymous JSON GETs into a signed `.belljartrace`. */
  startTraceRecording(options: SessionTraceOptions = {}): SessionTraceHandle {
    if (this.#isClosed) throw new Error("Runtime session is closed");
    const { traceId, startedAtMs } = this.tracer.start(options, {
      principalId: this.#principalId ?? this.control.options.principalId,
      startUrl: this.#url || "about:blank",
      vault: this.#vault,
      page: this.#last?.snapshotId === this.latestSnapshotId ? this.#last : undefined,
    });
    return {
      traceId,
      startedAtMs,
      stop: async (privateKeyPem) => {
        const { file, summary } = await this.stopTraceRecording(privateKeyPem, traceId);
        return signedTrace(new TextDecoder().decode(file), summary);
      },
    };
  }
  /** After the actions that were asked for before it. */
  stopTraceRecording(privateKeyPem?: string, traceId?: string): Promise<FinishedTrace> {
    return this.#inTurn(() => this.tracer.stop(privateKeyPem, traceId));
  }

  /** The pictures every live view and recording of this session shares. */
  get screencast(): Screencast {
    return this.control.screencast;
  }
  startRecording(options?: Contracts.ScreencastRecordingOptions): Promise<Contracts.RecordingManifest> {
    return this.#recorder.start(options);
  }
  async stopRecording(): Promise<Contracts.RecordingManifest> {
    return this.#recorder.finish();
  }
  async recordingStatus(): Promise<Contracts.RecordingManifest> {
    return this.#recorder.manifest();
  }
  exportRecording(destDir: string): Contracts.RecordingManifest {
    return this.#recorder.exportTo(destDir);
  }
  /** An H.264 MP4 of one tab or of the whole session, once the recording has stopped. */
  exportRecordingVideo(
    destPath: string,
    options?: RecordingVideoExportOptions,
  ): Promise<Contracts.RecordingVideoExport> {
    return this.#recorder.exportVideo(destPath, options);
  }

  // What it saw

  /** The API answers since a cursor, and where the next look starts. */
  apiExchangesSince(cursor: number): ReturnType<Traffic["exchangesSince"]> {
    return this.#traffic.exchangesSince(cursor);
  }
  apiExchanges(): Contracts.CapturedApiExchange[] {
    return this.#traffic.exchangesSince().exchanges;
  }
  receipts(): Contracts.NetworkReceipt[] {
    return this.control.networkReceipts();
  }
  egressMeteringStats(): Contracts.EgressMeteringStats {
    return this.control.egressMeteringStats();
  }
  async #sourceUrl(): Promise<string> {
    const url = this.#url || (await this.control.location().catch(ignored("session: url")))?.url;
    return this.#redact(url ?? "");
  }
  async exportApiSpec(): Promise<Contracts.ExportedApiSpec> {
    await this.#traffic.settleReads(400);
    const spec = exportApiSpec(this.apiExchanges(), await this.#sourceUrl(), [...this.#traffic.left]);
    return redactSecrets(spec, this.#vault);
  }

  async prepareReceiptEvidence({
    settleTimeoutMs = 2_000,
    includeRecording,
  }: Contracts.ReceiptPrepareOptions = {}): Promise<Contracts.PreparedReceiptEvidence> {
    await this.#traffic.settleCalls(settleTimeoutMs);
    const { leaseId, generation, principalId, readiness } = this.control.options;
    const trace = this.control.flightTrace();
    const open = this.#traffic.openCalls();
    // An answer that never came to an end proves nothing either.
    const cut = open.flatMap(({ request, url }) =>
      request.answer
        ? {
            method: request.method,
            url,
            resourceType: request.type,
            status: request.answer.status,
            allowed: false,
            blockedReason: "response_incomplete",
            bytesReceived: 0,
          }
        : [],
    );
    const pendingApiRequests = open
      .filter(({ request }) => !request.answer)
      .map(({ request, url }) => ({ method: request.method, url }));
    const recording = includeRecording ? this.#recorder.manifest() : undefined;
    return prepareReceiptEvidence({
      leaseId,
      generation,
      principalId,
      sourceUrl: await this.#sourceUrl(),
      engineVersion: readiness.engineVersion,
      engineDigest: readiness.engineDigest ?? "unknown",
      documentStatus: this.control.documentStatus,
      traceOutcome: trace.terminalOutcome,
      networkReceipts: redactSecrets([...trace.network, ...cut], this.#vault),
      apiExchanges: this.apiExchanges(),
      pendingApiRequests: redactSecrets(pendingApiRequests, this.#vault),
      redactedFields: [...this.#traffic.left],
      recording: recording?.recordingId ? recording : undefined,
    });
  }

  async issueSignedReceipt(options: IssueReceiptOptions): Promise<Contracts.SignedEvidenceReceipt> {
    return signPreparedReceiptEvidence(await this.prepareReceiptEvidence(options), options);
  }

  async screenshot(): Promise<Uint8Array> {
    return this.control.screenshot();
  }
  pdf(options?: Contracts.PdfOptions): Promise<Contracts.PdfResult> {
    return this.control.printPdf(options);
  }

  // What it keeps

  /** The `Cookie` header the browser would send to `url`. */
  async cookieHeader(url: string): Promise<string | undefined> {
    const { cookies } = await this.control.send<{ cookies: Contracts.SessionCookieState[] }>(
      "Network.getCookies",
      { urls: [url] },
    );
    return cookies.map(({ name, value }) => `${name}=${value}`).join("; ") || undefined;
  }
  async captureProfileData(allowedOrigins?: readonly string[]): Promise<Captured> {
    this.#profile = await captureProfile(this.control, allowedOrigins, this.#profile);
    return this.#profile;
  }
  async restoreProfileData(
    data: Contracts.ProfileBundleData,
    allowedOrigins?: readonly string[],
  ): Promise<void> {
    using _turn = this.writers.enter(AUTOMATION);
    await restoreProfile(this.control, data, allowedOrigins);
    this.#profile = { data, allowedOrigins: allowedOrigins ?? [] };
  }

  get downloadDirectory(): string | null {
    return this.#traffic.downloads.dir;
  }
  enableDownloads(): Promise<string | null> {
    return this.#traffic.downloads.enable(this.control);
  }
  /** The next finished download that no earlier call returned. */
  async waitForDownload(timeoutMs = 10_000): Promise<Contracts.LeaseDownloadEntry> {
    const done = this.control.use();
    try {
      await this.enableDownloads();
      const { filename, receivedBytes, sha256, url } = await this.#traffic.downloads.next(timeoutMs);
      return this.#shown({ filename, bytes: receivedBytes, sha256, url });
    } finally {
      done();
    }
  }
  /** A file keeps the name it has, since it is asked for by that. */
  #shown(download: Contracts.LeaseDownloadEntry): Contracts.LeaseDownloadEntry {
    return { ...download, url: download.url && this.#redact(redactUrl(download.url)) };
  }
  /** Every file in the download folder, with its SHA-256. */
  async listDownloads(): Promise<Contracts.LeaseDownloadEntry[]> {
    return (await this.finishedDownloads()).map(({ entry }) => entry);
  }
  async finishedDownloads(): Promise<SessionFiles.FinishedDownload[]> {
    const finished = await SessionFiles.finishedDownloads(this.#traffic.downloads);
    return finished.map((one) => ({ ...one, entry: this.#shown(one.entry) }));
  }
  /** A download's bytes or, with `destPath`, where they were written to. */
  downloadFile(
    filename: string,
    destPath?: string,
    options?: Contracts.SaveOptions,
  ): Promise<Contracts.DownloadedFile> {
    return SessionFiles.readDownload(this.#traffic.downloads, filename, destPath, options);
  }
  /** Where a downloaded file is on this machine. */
  resolveDownload(filename: string): SessionFiles.ResolvedDownload {
    return SessionFiles.resolveDownload(this.#traffic.downloads, filename);
  }
  /** Puts a file where `upload` steps may read it. */
  async uploadFile(
    filename: string,
    source: SessionFiles.UploadSource,
    maxBytes?: number,
  ): Promise<Contracts.LeaseUploadReceipt> {
    this.control.assertOpen("uploadFile");
    return SessionFiles.stageUpload((await this.enableDownloads()) ?? "", filename, source, maxBytes);
  }
  listUploads(): ReturnType<typeof SessionFiles.listUploads> {
    return SessionFiles.listUploads(this.downloadDirectory);
  }
}
