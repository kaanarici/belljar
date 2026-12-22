// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { attachSnapshotHelpers, CatalogOpError, streamWatch, toDialogPolicy } from "@belljar/contracts";
import { AUTOMATION, buildSnapshotExpression, type WriterTicket } from "@belljar/engine/internal";
import { exportApiSpec } from "./api-spec.ts";
import type { ExchangeSlice } from "./captured-traffic-utils.ts";
import { redactSecrets, withExpect } from "./executor/batch.ts";
import type { FusedSnapshotSlot } from "./executor/target.ts";
import * as Executor from "./executor.ts";
import { claimAutomation, trackExternalWriterAmbientReset, trackOpenedTabs } from "./handback.ts";
import { refusedActReceipt, refusedBatchReceipt } from "./refusals.ts";
import { executeSandboxedScript } from "./script.ts";
import { SessionResources } from "./session-resources.ts";
import { captureSnapshot, describeSource, SnapshotTracker, scanSnapshot } from "./snapshot.ts";
import { assertSnapshotBudget } from "./snapshot-budget.ts";
import {
  type FinishedTrace,
  type SessionTraceHandle,
  type SessionTraceOptions,
  SessionTracer,
  signedTrace,
} from "./trace.ts";
import { SessionWatchJournal } from "./watch-journal.ts";

type Durable = Pick<Executor.ExecutorContext, "beforeEffect">;

function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) throw Object.assign(new Error(message), { code: "aborted" });
}

const returnSnapshotOptions = ({
  returnSnapshotOptions: options,
  returnSnapshot,
}: Contracts.ActOptions | Contracts.BatchRunOptions): Contracts.SnapshotOptions => ({
  ...options,
  diff: returnSnapshot === "diff",
});

export interface RuntimeSessionOptions {
  secretVault?: Contracts.SecretResolver;
  principalId?: string;
  uploadRoots?: readonly string[];
  humanize?: boolean | Contracts.HumanizeOptions;
}

export class RuntimeSession extends SessionResources {
  private readonly snapshotTracker = new SnapshotTracker();
  private readonly watchJournal = new SessionWatchJournal({
    captureReadOnlySnapshot: (tracker, options) => this.captureReadOnlyWatchSnapshot(tracker, options),
    isClosed: () => this.closed,
  });
  private readonly idempotencyLedger = new Executor.IdempotencyLedger();
  private readonly principalId?: string;
  private readonly uploadRoots: readonly string[];
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  private readonly pointerState = Executor.createPointerState();
  private latestSnapshot?: Contracts.PageSnapshot;
  readonly tracer = new SessionTracer(this.capture);
  private turnTail: Promise<void> = Promise.resolve();
  private turnActive = false;
  #hasOneShotDialog = false;

  constructor(control: Contracts.BrowserControl, options: RuntimeSessionOptions = {}) {
    super(control, options.secretVault);
    this.principalId = options.principalId;
    this.uploadRoots = [...(options.uploadRoots ?? [])];
    this.humanize = options.humanize;
  }

  get latestSnapshotId(): number {
    return this.snapshotTracker.latestSnapshotId;
  }

  /** The last snapshot, while its refs still hold. */
  private get currentSnapshot(): Contracts.PageSnapshot | undefined {
    const isCurrent = this.latestSnapshot?.snapshotId === this.snapshotTracker.latestSnapshotId;
    return isCurrent ? this.latestSnapshot : undefined;
  }

  private createExecutorContext(fusedSnapshot?: FusedSnapshotSlot, durable?: Durable, ticket?: WriterTicket) {
    return {
      ...durable,
      ...(ticket ? { writerLive: () => ticket.live() } : {}),
      ...(fusedSnapshot ? { fusedSnapshot } : {}),
      getLatestSnapshotId: () => this.snapshotTracker.latestSnapshotId,
      getHumanInteractionSeq: () => this._humanInteractionSeq,
      onNavigation: () => {
        this.snapshotTracker.resetBaselines();
      },
      idempotencyLedger: this.idempotencyLedger,
      getLatestSnapshot: () => this.currentSnapshot,
      uploadRoots: [...this.uploadRoots, ...(this.capture.downloads.dir ? [this.capture.downloads.dir] : [])],
      ...(this.secretVault ? { secretVault: this.secretVault } : {}),
      ...(this.principalId !== undefined ? { principalId: this.principalId } : {}),
      ...(this.humanize !== undefined ? { humanize: this.humanize } : {}),
      pointerState: this.pointerState,
    };
  }

  /** Records goto, snapshot, act, and anonymous JSON GETs into a signed `.belljartrace`. */
  startTraceRecording(options: SessionTraceOptions = {}): SessionTraceHandle {
    if (this.closed) throw new Error("Runtime session is closed");
    const { traceId, startedAtMs } = this.tracer.start(options, {
      principalId: this.principalId ?? this.control.flightTrace().principalId,
      startUrl: this.lastUrl || "about:blank",
      vault: this.secretVault,
      page: this.currentSnapshot,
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
    return this.withTurn(() => this.tracer.stop(privateKeyPem, traceId));
  }

  /** FIFO turn: starts synchronously when idle so the writer claim runs before any microtask yields. */
  private withTurn<T>(fn: () => Promise<T>): Promise<T> {
    const ended = () => Promise.reject(new CatalogOpError("lease_expired", "lease_ended"));
    if (this.closed) return ended();
    const done = Promise.withResolvers<void>();
    const prev = this.turnTail;
    this.turnTail = done.promise;
    const release = () => {
      if (this.turnTail === done.promise) this.turnActive = false;
      done.resolve();
    };
    const run = (): Promise<T> => {
      if (this.closed) {
        release();
        return ended();
      }
      try {
        return fn().finally(release);
      } catch (error) {
        release();
        return Promise.reject(error);
      }
    };
    if (!this.turnActive) {
      this.turnActive = true;
      return run();
    }
    return prev.then(run);
  }

  /** A one-shot dialog accept never outlives the next action, even one that was refused or threw. */
  private withActionTurn<T>(fn: () => Promise<T>): Promise<T> {
    return this.withTurn(async () => {
      try {
        return await fn();
      } finally {
        this.#forgetOneShotDialog();
      }
    });
  }

  /**
   * Takes control back from a pause, a driver or a person and returns a fresh owner snapshot of the page they
   * left, so refs and turns from before the handoff can never act on it.
   */
  takeBack(
    options: {
      updatedState?: Contracts.PortableSessionState;
      reviewed?: boolean;
      snapshot?: Contracts.SnapshotOptions;
    } = {},
  ): Promise<Contracts.HandoffResumeResult> {
    return this.withTurn(async () => {
      const resumed = await this.handoffCtrl.resume(options.updatedState, {
        ...(options.reviewed ? { reviewed: true } : {}),
      });
      try {
        await this.followActiveTab();
        await this.syncTabAmbientState();
        const snapshot = await this.takeSnapshot(options.snapshot);
        return { ...resumed, snapshot: { ...snapshot, cursor: this.watchCursor() } };
      } catch {
        // Control is back either way; burning an id still makes every pre-handoff ref stale.
        this.snapshotTracker.nextSnapshotId();
        this.snapshotTracker.resetBaselines();
        return resumed;
      }
    });
  }

  /** After someone else drove the browser, automation continues on the newest tab they opened, else the active one. */
  private readonly openedSinceHandoff = trackOpenedTabs(this.writers, () => this.tabBridge().listTabs());
  private readonly syncTabAmbientState = trackExternalWriterAmbientReset(
    this.writers,
    () => this.bridge?.sessionId,
    this.control,
  );
  private async followActiveTab(): Promise<void> {
    if (!this.bridge) return;
    const tabs = await this.tabBridge().listTabs();
    const opened = await this.openedSinceHandoff(tabs);
    const next = opened ? await this.tabBridge().switchTab(opened.targetId) : tabs.find((t) => t.active);
    if (next) this.onActiveTab(next);
  }

  goto(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    return this.withTurn(async () => {
      using _w = this.writers.enter(AUTOMATION);
      this.tracer.flush();
      throwIfAborted(options?.signal, "navigation_aborted");
      await this.capture.ensureNetworkEnabled();
      throwIfAborted(options?.signal, "navigation_aborted");
      const res = await this.control.navigate(url, options);
      this.lastUrl = res.finalUrl;
      this.lastStatus = res.status;
      this.snapshotTracker.resetBaselines();
      if (!options?.signal?.aborted) await this.capture.flushPendingBodies(200);
      this.tracer.navigated(url, res.finalUrl, res.status);
      return res;
    });
  }

  tabs(): Promise<Contracts.TabInfo[]> {
    return this.tabBridge().listTabs();
  }

  openTab(url?: string): Promise<Contracts.TabInfo> {
    return this.withTurn(async () => {
      using _w = this.writers.enter(AUTOMATION);
      this.tracer.assertOff("openTab");
      return this.onActiveTab(await this.tabBridge().openTab(url));
    });
  }

  switchTab(targetId: string): Promise<Contracts.TabInfo> {
    return this.withTurn(async () => {
      using _w = this.writers.enter(AUTOMATION);
      this.tracer.assertOff("switchTab");
      const tab = this.onActiveTab(await this.tabBridge().switchTab(targetId));
      await this.syncTabAmbientState();
      return tab;
    });
  }

  closeTab(targetId: string): Promise<void> {
    return this.withTurn(async () => {
      using _w = this.writers.enter(AUTOMATION);
      this.tracer.assertOff("closeTab");
      await this.tabBridge().closeTab(targetId);
      this.noteTabClosed(targetId);
      this.snapshotTracker.resetBaselines();
      this.lastUrl = "";
    });
  }

  private onActiveTab(tab: Contracts.TabInfo): Contracts.TabInfo {
    this.snapshotTracker.resetBaselines();
    this.lastUrl = tab.url;
    this.lastStatus = this.control.getLastMainDocumentStatus?.();
    return tab;
  }

  snapshot(
    options: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput = {},
  ): Promise<Contracts.PageSnapshot> {
    return this.withTurn(async () => {
      const { search, contextLines, includeProvenance, diffOnly, diff = diffOnly, ...rest } = options;
      const snap = await this.takeSnapshot({ ...rest, diff: search === undefined && diff });
      return attachSnapshotHelpers({
        ...snap,
        cursor: this.watchCursor(),
        searchMatch: search === undefined ? undefined : scanSnapshot(snap.tree, search, { contextLines }),
        provenance: includeProvenance ? describeSource(snap) : undefined,
      });
    });
  }

  private async takeSnapshot(options?: Contracts.SnapshotOptions): Promise<Contracts.PageSnapshot> {
    throwIfAborted(options?.signal, "snapshot_aborted");
    if (options?.readOnly) {
      return this.redactSnapshot(
        await captureSnapshot(this.control, options, this.bridge, new SnapshotTracker(), {
          readOnlyRefs: true,
        }),
      );
    }
    this.tracer.flush();
    const snap = await captureSnapshot(this.control, options, this.bridge, this.snapshotTracker);
    this.lastUrl = snap.url;
    return this.recordedSnapshot(snap);
  }

  /** Native JS dialogs the control auto-answered (alert/confirm/prompt/beforeunload), oldest first. */
  dialogs(): Contracts.JavaScriptDialogEvent[] {
    return redactSecrets(this.control.dialogEvents?.() ?? [], this.secretVault);
  }

  /** Sets how later JS dialogs are answered (`dismiss` default; one-shot `once` reverts after the next action). */
  setDialogPolicy(
    policy: Contracts.JavaScriptDialogPolicy | Contracts.JavaScriptDialogDecision,
  ): Promise<void> {
    return this.withTurn(async () => {
      if (!this.control.setDialogPolicy) throw new Error("Dialog policy needs a CDP-backed browser control");
      this.control.setDialogPolicy(toDialogPolicy(policy));
      this.#hasOneShotDialog = typeof policy === "object" && policy.accept && policy.once === true;
    });
  }

  /** Forgets an "accept the next dialog" that no action has used up. */
  async dropOneShotDialog(): Promise<void> {
    if (this.#hasOneShotDialog) await this.withTurn(async () => this.#forgetOneShotDialog());
  }

  #forgetOneShotDialog(): void {
    if (this.#hasOneShotDialog) this.control.setDialogPolicy?.("dismiss");
    this.#hasOneShotDialog = false;
  }

  /** Attaches dialogs answered after `before` so an action never swallows or misattributes one. */
  private withDialogs<R extends { dialogs?: Contracts.JavaScriptDialogEvent[] }>(
    receipt: R,
    before: readonly Contracts.JavaScriptDialogEvent[],
  ): R {
    const after = this.dialogs();
    const same = (a: Contracts.JavaScriptDialogEvent, b: Contracts.JavaScriptDialogEvent | undefined) =>
      b !== undefined &&
      a.timestampMs === b.timestampMs &&
      a.type === b.type &&
      a.message === b.message &&
      a.handledAction === b.handledAction;
    let overlap = Math.min(before.length, after.length);
    while (overlap > 0 && !before.slice(before.length - overlap).every((e, i) => same(e, after[i]))) {
      overlap -= 1;
    }
    const fired = after.slice(overlap);
    if (fired.length > 0) receipt.dialogs = fired;
    return receipt;
  }

  private recordedSnapshot(snap: Contracts.PageSnapshot): Contracts.PageSnapshot {
    const redacted = this.redactSnapshot(snap);
    this.latestSnapshot = redacted;
    this.tracer.saw(redacted);
    return redacted;
  }

  /** Field values filled from a secret (any input type) must never reach the caller in plaintext. */
  private redactSnapshot(snap: Contracts.PageSnapshot): Contracts.PageSnapshot {
    if (!this.secretVault || this.secretVault.size === 0) return snap;
    const { find: _find, findAll: _findAll, ...data } = snap;
    return attachSnapshotHelpers(redactSecrets(data, this.secretVault));
  }

  private async captureReadOnlyWatchSnapshot(
    tracker: SnapshotTracker,
    options: Contracts.SnapshotOptions,
  ): Promise<Contracts.PageSnapshot> {
    return this.redactSnapshot(
      await captureSnapshot(this.control, options, this.bridge, tracker, { readOnlyRefs: true }),
    );
  }

  /** Latest watch cursor for the given watch filter (0 before the first observation). */
  watchCursor(args?: Contracts.WatchCatalogInput): number {
    return this.watchJournal.currentCursor(args);
  }

  /** Page changes since a cursor. */
  watchPoll(args?: Contracts.WatchCatalogInput): Promise<Contracts.WatchCatalogResult> {
    return this.watchJournal.poll(args);
  }

  /** Streams compact line diffs via the read-only watch journal without mutating owner snapshot state. */
  watch(options?: Contracts.WatchOptions): AsyncGenerator<Contracts.WatchEvent, void, void> {
    return streamWatch((args) => this.watchPoll(args), options);
  }

  /** `durable.beforeEffect` runs right before the step's first mutating input (see `ExecutorContext`). */
  act(step: Contracts.ActionStep, options?: Contracts.ActOptions, durable?: Durable) {
    return this.withActionTurn(async () => {
      const claim = claimAutomation(this.writers, options?.expectedTurn);
      if ("refusal" in claim) {
        if (options?.throwOnRefusal) throw claim.refusal;
        return refusedActReceipt(this.control, step, claim.refusal.reason, claim.refusal.message);
      }
      using ticket = claim.ticket;
      throwIfAborted(options?.signal, "action_aborted");
      await this.syncTabAmbientState();
      this.tracer.flush();
      const fused = this.fusedSnapshotSlot(options);
      const dialogsBefore = this.dialogs();
      const receipt = await Executor.executeAction(
        this.control,
        this.bridge,
        this.capture,
        step,
        options,
        this.createExecutorContext(fused, durable, ticket),
      );
      if (receipt.url) this.lastUrl = receipt.url;
      const liveStatus = this.control.getLastMainDocumentStatus?.();
      if (liveStatus !== undefined) this.lastStatus = liveStatus;
      this.tracer.acted(withExpect(step, options?.expect), receipt);
      const snap = await this.returnedSnapshot(options, receipt.outcome, fused);
      if (snap) receipt.snapshot = snap;
      return this.withDialogs(receipt, dialogsBefore);
    });
  }

  run(
    steps: readonly Contracts.ActionStep[],
    options?: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt> {
    return this.withActionTurn(async () => {
      const claim = claimAutomation(this.writers, options?.expectedTurn);
      if ("refusal" in claim) {
        if (options?.throwOnRefusal) throw claim.refusal;
        return refusedBatchReceipt(this.control, claim.refusal.reason, claim.refusal.message);
      }
      using ticket = claim.ticket;
      throwIfAborted(options?.signal, "batch_aborted");
      await this.syncTabAmbientState();
      this.tracer.flush();
      const fused = this.fusedSnapshotSlot(options);
      const dialogsBefore = this.dialogs();
      const onBatchStep = (step: Contracts.ActionStep, done: Contracts.StepReceipt) => {
        this.lastUrl = done.url || this.lastUrl;
        const { effect = done.ok ? "confirmed" : "refused", evidence = {} } = done;
        this.tracer.acted(step, { effect, evidence, url: this.lastUrl });
        this.tracer.flush();
      };
      const receipt = await Executor.executeBatch(this.control, this.bridge, this.capture, steps, options, {
        ...this.createExecutorContext(fused, undefined, ticket),
        onBatchStep: this.tracer.active && onBatchStep,
      });
      if (receipt.url) this.lastUrl = receipt.url;
      const liveStatus = this.control.getLastMainDocumentStatus?.();
      if (liveStatus !== undefined) this.lastStatus = liveStatus;
      else if (receipt.httpStatus !== undefined) this.lastStatus = receipt.httpStatus;
      const snap = await this.returnedSnapshot(options, receipt.outcome, fused);
      if (snap) receipt.snapshot = snap;
      return this.withDialogs(receipt, dialogsBefore);
    });
  }

  /** Lets the last step's settle eval walk the owner snapshot `returnSnapshot` asks for. */
  private fusedSnapshotSlot(
    options: Contracts.ActOptions | Contracts.BatchRunOptions | undefined,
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
    options: Contracts.ActOptions | Contracts.BatchRunOptions | undefined,
    outcome: Contracts.TerminalOutcome,
    fused: FusedSnapshotSlot | undefined,
  ): Promise<Contracts.PageSnapshot | undefined> {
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
    return this.takeSnapshot(snapOptions).catch(() => undefined);
  }

  async script<T = unknown>(
    code: string,
    options?: Contracts.ScriptOptions,
  ): Promise<Contracts.ScriptResult<T>> {
    return executeSandboxedScript<T>(this, code, {
      ...options,
      capability: this.control.capability,
    });
  }

  /** API exchanges after a cursor, and where the next look starts. */
  apiExchangesSince(cursor: number): ExchangeSlice {
    return this.capture.getApiExchangesSince(cursor);
  }

  apiExchanges(): Contracts.CapturedApiExchange[] {
    return redactSecrets(this.capture.getApiExchanges(), this.secretVault);
  }

  async exportApiSpec(): Promise<Contracts.ExportedApiSpec> {
    await this.capture.flushPendingBodies(400);
    const sourceUrl = await this.sourceUrl();
    return redactSecrets(
      exportApiSpec(this.capture.getApiExchanges(), sourceUrl, this.capture.getRedactedFields()),
      this.secretVault,
    );
  }
}
