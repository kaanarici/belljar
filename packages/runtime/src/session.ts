// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { attachSnapshotHelpers, toDialogPolicy } from "@belljar/contracts";
import { buildSnapshotExpression } from "@belljar/engine/internal";
import { exportApiSpec } from "./api-exporter.ts";
import { redactSecrets } from "./executor/batch.ts";
import type { FusedSnapshotSlot } from "./executor/target.ts";
import * as Executor from "./executor.ts";
import { refusedActReceipt, refusedBatchReceipt } from "./refusals.ts";
import { executeSandboxedScript } from "./script.ts";
import { SessionResources } from "./session-resources.ts";
import { returnSnapshotOptions, throwIfAborted, withOptionsExpect } from "./session-steps.ts";
import { captureSnapshot, SnapshotTracker } from "./snapshot.ts";
import { assertSnapshotBudget } from "./snapshot-budget.ts";
import { TraceRecorder } from "./trace.ts";
import type { SignedTrace } from "./trace-format.ts";
import { type WatchEvent, type WatchOptions, watchSession } from "./watch.ts";

export interface RuntimeSessionOptions {
  secretVault?: Contracts.SecretResolver;
  /** Principal this session acts for; principal-scoped secrets resolve only for it. */
  principalId?: string;
  /**
   * Directories `upload` steps may read files from (symlinks resolved). The session's download directory,
   * once enabled, is always allowed; with neither, every upload is refused.
   */
  uploadRoots?: readonly string[];
  /** Enables realistic human pointer, scroll, and keyboard physics across act() and run(). */
  humanize?: boolean | Contracts.HumanizeOptions;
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
function isReplayableExchange(exchange: Contracts.CapturedApiExchange, credentialed: boolean): boolean {
  return (
    exchange.method.toUpperCase() === "GET" &&
    (credentialed || !exchange.authRequired) &&
    /json/i.test(exchange.contentType)
  );
}

export class RuntimeSession extends SessionResources {
  private readonly snapshotTracker = new SnapshotTracker();
  private readonly idempotencyLedger = new Executor.IdempotencyLedger();
  private readonly secretVault?: Contracts.SecretResolver;
  private readonly principalId?: string;
  private readonly uploadRoots: readonly string[];
  private readonly humanize?: boolean | Contracts.HumanizeOptions;
  private readonly pointerState = Executor.createPointerState();
  private latestSnapshot?: Contracts.PageSnapshot;
  private tracing?: { recorder: TraceRecorder; exchangeCursor: number; credentialed: boolean };
  private turnTail: Promise<void> = Promise.resolve();
  private turnActive = false;
  #dialogPolicyGen = 0;
  #oneShotDialogGen: number | null = null;

  constructor(control: Contracts.BrowserControl, options: RuntimeSessionOptions = {}) {
    super(control);
    this.secretVault = options.secretVault;
    this.principalId = options.principalId;
    this.uploadRoots = [...(options.uploadRoots ?? [])];
    this.humanize = options.humanize;
  }

  get latestSnapshotId(): number {
    return this.snapshotTracker.latestSnapshotId;
  }

  private createExecutorContext(fusedSnapshot?: FusedSnapshotSlot): Executor.ExecutorContext {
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
      stop: (privateKeyPem) =>
        this.withTurn(async () => {
          if (this.tracing !== tracing) throw new Error("Trace recording already stopped");
          await this.capture.waitForInFlightApiRequests(2_000);
          this.traceExchanges();
          this.tracing = undefined;
          return recorder.finalize(privateKeyPem);
        }),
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

  /** FIFO turn: starts synchronously when idle so `beginInput()` runs before any microtask yields. */
  private withTurn<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Runtime session is closed"));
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
        return Promise.reject(new Error("Runtime session is closed"));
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
        this.#disarmOneShotDialog(this.#oneShotDialogGen);
      }
    });
  }

  goto(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    return this.withTurn(async () => {
      using _input = this.handoffCtrl.beginInput();
      this.traceExchanges();
      throwIfAborted(options?.signal, "navigation_aborted");
      await this.capture.ensureNetworkEnabled();
      throwIfAborted(options?.signal, "navigation_aborted");
      const res = await this.control.navigate(url, options);
      this.lastUrl = res.finalUrl;
      this.lastStatus = res.status;
      this.snapshotTracker.resetBaselines();
      if (!options?.signal?.aborted) await this.capture.flushPendingBodies(200);
      this.tracing?.recorder.recordNavigate({ url, finalUrl: res.finalUrl, status: res.status });
      return res;
    });
  }

  tabs(): Promise<Contracts.TabInfo[]> {
    return this.tabBridge().listTabs();
  }

  openTab(url?: string): Promise<Contracts.TabInfo> {
    return this.withTurn(async () => {
      using _input = this.handoffCtrl.beginInput();
      this.assertNotTracing("openTab");
      return this.onActiveTab(await this.tabBridge().openTab(url));
    });
  }

  switchTab(targetId: string): Promise<Contracts.TabInfo> {
    return this.withTurn(async () => {
      using _input = this.handoffCtrl.beginInput();
      this.assertNotTracing("switchTab");
      return this.onActiveTab(await this.tabBridge().switchTab(targetId));
    });
  }

  closeTab(targetId: string): Promise<void> {
    return this.withTurn(async () => {
      using _input = this.handoffCtrl.beginInput();
      this.assertNotTracing("closeTab");
      await this.tabBridge().closeTab(targetId);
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

  snapshot(options?: Contracts.SnapshotOptions): Promise<Contracts.PageSnapshot> {
    return this.withTurn(() => this.takeSnapshot(options));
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
    this.traceExchanges();
    const snap = await captureSnapshot(this.control, options, this.bridge, this.snapshotTracker);
    this.lastUrl = snap.url;
    return this.recordedSnapshot(snap);
  }

  /** Native JS dialogs the control auto-answered (alert/confirm/prompt/beforeunload), oldest first. */
  dialogs(): Contracts.JavaScriptDialogEvent[] {
    return redactSecrets(this.control.dialogEvents?.() ?? [], this.secretVault);
  }

  /**
   * How later dialogs are answered; the default dismisses them (and accepts `beforeunload`). A fixed
   * `{ accept, promptText, once }` decision is the serializable form the daemon wire carries; a `once`
   * accept reverts to dismiss when the next act()/run() ends, even if no dialog fired or it was refused.
   * Queued as a turn, so it never changes how an in-flight action's dialogs are answered.
   */
  setDialogPolicy(
    policy: Contracts.JavaScriptDialogPolicy | Contracts.JavaScriptDialogDecision,
  ): Promise<void> {
    return this.withTurn(async () => {
      if (!this.control.setDialogPolicy) throw new Error("Dialog policy needs a CDP-backed browser control");
      this.control.setDialogPolicy(toDialogPolicy(policy));
      const gen = ++this.#dialogPolicyGen;
      this.#oneShotDialogGen =
        typeof policy === "object" && policy.accept && policy.once === true ? gen : null;
    });
  }

  /** `setDialogPolicy` generation of the unspent one-shot dialog accept, or `null` when none is armed. */
  armedOneShotDialogGen(): number | null {
    return this.#oneShotDialogGen;
  }

  /** Dismisses again if one-shot `gen` is still unspent (an action denied before it ran); never a newer policy. */
  expireOneShotDialog(gen: number): Promise<void> {
    if (this.#oneShotDialogGen !== gen) return Promise.resolve();
    return this.withTurn(async () => this.#disarmOneShotDialog(gen));
  }

  #disarmOneShotDialog(gen: number | null): void {
    if (gen === null || this.#oneShotDialogGen !== gen) return;
    this.#oneShotDialogGen = null;
    this.control.setDialogPolicy?.("dismiss");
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
    this.tracing?.recorder.recordSnapshot(redacted);
    return redacted;
  }

  /** Field values filled from a secret (any input type) must never reach the caller in plaintext. */
  private redactSnapshot(snap: Contracts.PageSnapshot): Contracts.PageSnapshot {
    if (!this.secretVault || this.secretVault.size === 0) return snap;
    const { find: _find, findAll: _findAll, ...data } = snap;
    return attachSnapshotHelpers(redactSecrets(data, this.secretVault));
  }

  /** Streams compact line diffs via a separate read-only ref table without mutating owner snapshot state. */
  watch(options?: WatchOptions): AsyncGenerator<WatchEvent, void, void> {
    const watchTracker = new SnapshotTracker();
    const snapshot = async (snapOptions?: Contracts.SnapshotOptions): Promise<Contracts.PageSnapshot> => {
      const snap = this.redactSnapshot(
        await captureSnapshot(this.control, snapOptions, this.bridge, watchTracker, { readOnlyRefs: true }),
      );
      return { ...snap, tree: snap.tree.replace(/@(f\d+)?e(\d+)/g, "@$1w$2") };
    };
    return watchSession({ snapshot, isClosed: () => this.closed }, options);
  }

  act(step: Contracts.ActionStep, options?: Contracts.ActOptions): Promise<Contracts.ActReceipt> {
    return this.withActionTurn(async () => {
      if (this.handoffCtrl.state !== "active" && !options?.throwOnRefusal) {
        return refusedActReceipt(this.control, step, "controller_busy", "Session is paused for handoff");
      }
      using _input = this.handoffCtrl.beginInput();
      throwIfAborted(options?.signal, "action_aborted");
      this.traceExchanges();
      const fused = this.fusedSnapshotSlot(options);
      const dialogsBefore = this.dialogs();
      const receipt = await Executor.executeAction(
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
      this.tracing?.recorder.recordAction(withOptionsExpect(step, options?.expect), receipt);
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
      if (this.handoffCtrl.state !== "active" && !options?.throwOnRefusal) {
        return refusedBatchReceipt(this.control, "controller_busy", "Session is paused for handoff");
      }
      using _input = this.handoffCtrl.beginInput();
      this.assertNotTracing("run");
      throwIfAborted(options?.signal, "batch_aborted");
      const fused = this.fusedSnapshotSlot(options);
      const dialogsBefore = this.dialogs();
      const receipt = await Executor.executeBatch(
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
