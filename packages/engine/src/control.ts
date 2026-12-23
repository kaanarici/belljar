// SPDX-License-Identifier: Apache-2.0
// The browser of one lease, as its session holds it. Every command goes through here: refused if the session may
// only look, and held back while pages still have to be told about a new secret.
import type * as Contracts from "@belljar/contracts";
import {
  ActionRefusalError,
  ControlAuthError,
  EgressRefusedError,
  ignored,
  isDnsFailure,
  PageNotRespondingError,
  SNAPSHOT_NODES,
} from "@belljar/contracts";
import type { Params, QuietCdpClient } from "./cdp.ts";
import { Dialogs } from "./dialogs.ts";
import { MAX_RECEIPTS_PER_LEASE } from "./egress/lease-egress.ts";
import { Ring } from "./egress/ring.ts";
import { redactUrl } from "./egress.ts";
import { hasPlainScreen } from "./identity.ts";
import { navigate } from "./navigation.ts";
import type { AnswerOf, ArgsOf, OpOf, PageModule } from "./page-code.ts";
import { printPdf } from "./pdf.ts";
import { RequestGate } from "./request-gate.ts";
import { type PageRequest, RequestLog } from "./request-log.ts";
import { Screencast, type ScreencastFrame } from "./screencast.ts";
import { SecretCover } from "./secret-cover.ts";
import type { RawSnapshotResult, RefScope } from "./snapshot-result.ts";
import { type CdpAddress, type ControlOptions, Targets } from "./targets.ts";
import { DOM, Worlds } from "./worlds.ts";
import { WriterGate } from "./writer-gate.ts";

const SELECTOR_POLL_MS = 25;
const VIEW = `({ ratio: devicePixelRatio, x: visualViewport.pageLeft, y: visualViewport.pageTop, width: innerWidth, height: innerHeight })`;

/** Commands that change nothing. A session that may only look can send these and no others. */
const READS: ReadonlySet<string> = new Set([
  "Browser.getVersion",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.setDiscoverTargets",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Page.captureScreenshot",
  "Page.startScreencast",
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "DOM.getDocument",
  "DOM.describeNode",
  "DOM.getOuterHTML",
  "DOM.getAttributes",
  "DOM.getBoxModel",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "CSS.getComputedStyleForNode",
  "CSS.getMatchedStylesForNode",
  "Network.getResponseBody",
  "Network.getRequestPostData",
  "Network.getCookies",
]);

export class QuietBrowserControl {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: Contracts.ControlCapability;
  readonly cdp: QuietCdpClient;
  readonly targets: Targets;
  readonly worlds: Worlds;
  readonly log: RequestLog;
  /** Who may write: the session, a driver or a person, one at a time. */
  readonly writers = new WriterGate();
  readonly #gate: RequestGate;
  readonly dialogs: Dialogs;
  readonly #startedAtMs = Date.now();
  /** The newest ones: a session can last a day. */
  readonly actions = new Ring<Contracts.ActionReceipt>(MAX_RECEIPTS_PER_LEASE);
  readonly #cleanups = new Set<() => void>();
  #screencast?: Screencast;
  readonly #cover?: SecretCover;
  #isClosed = false;
  /** Rules the pages should know, and those they do. */
  #wanted = 0;
  #told = 0;
  #telling?: Promise<void>;

  private constructor(readonly options: ControlOptions) {
    const { cdp } = options;
    this.leaseId = options.leaseId;
    this.generation = options.generation;
    this.capability = options.capability;
    this.cdp = cdp;
    this.worlds = new Worlds(cdp);
    this.targets = new Targets(
      cdp,
      options,
      () => this.#gate.rules(),
      () => this.assertOpen(),
      (target) => this.#gate.noteClosed(target),
    );
    this.log = new RequestLog(cdp, this.targets, options);
    this.#gate = new RequestGate(cdp, this.targets, this.log, options);
    this.dialogs = new Dialogs(cdp, this.targets);
    const { secretVault } = options;
    if (secretVault) this.#cover = new SecretCover(cdp, this.targets, this.worlds, secretVault);
  }

  static async attach(options: ControlOptions): Promise<QuietBrowserControl> {
    const control = new QuietBrowserControl(options);
    const { targets, log } = control;
    const cleanups = [...targets.follow(), ...log.follow(), ...control.#gate.follow()];
    if (options.capability !== "read") cleanups.push(control.dialogs.follow());
    const offVault = options.secretVault?.onRegister(() => {
      control.#wanted += 1;
      control.guarded().catch(ignored("control: rules for a new secret"));
    });
    for (const off of [...cleanups, offVault]) if (off) control.#cleanups.add(off);
    await Promise.all([
      targets.start(),
      control.worlds.mainFrame(targets.active).catch(ignored("control: main frame")),
    ]);
    return control;
  }

  // What it is

  /** The CDP session of the tab in front. */
  get sessionId(): string {
    return this.targets.active.sessionId;
  }
  get userAgent(): string {
    return this.options.identity?.userAgent ?? "";
  }
  get isClosed(): boolean {
    return this.#isClosed || this.cdp.isClosed;
  }
  /** Counts as use of the session until what it returns is called. One that nobody uses ends. */
  use(): () => void {
    return this.options.use?.() ?? (() => {});
  }
  /** Throws once the lease is over, and when `verb` would change something in a session that may only look. */
  assertOpen(verb?: string): void {
    if (this.#isClosed) throw new Error(`BrowserControl for lease ${this.leaseId} is closed`);
    this.options.assertActive();
    if (this.capability !== "read" || verb === undefined) return;
    const detail = `read-only capability cannot execute mutating verb "${verb}"`;
    throw new ControlAuthError("capability_exceeded", this.leaseId, detail);
  }

  /**
   * Resolves once every page watches for every secret registered so far; nothing is sent to one before. A run
   * that failed is made up for by whoever asks next.
   */
  async guarded(): Promise<void> {
    while (this.#told < this.#wanted && !this.#isClosed) {
      const wanted = this.#wanted;
      this.#telling ??= this.targets
        .tellAll()
        .then(() => {
          this.#told = wanted;
        })
        .finally(() => {
          this.#telling = undefined;
        });
      await this.#telling;
    }
    this.assertOpen();
  }

  /** Sends every request of every tab through `hook`, after the policy had its say. */
  async setRequestHook(hook: Contracts.RequestHookHandler | null): Promise<void> {
    this.assertOpen("Fetch.enable");
    this.#gate.hook = hook;
    this.#wanted += 1;
    await this.guarded();
  }

  // Raw CDP

  async send<T extends object = Params>(method: string, params?: object, to: CdpAddress = {}): Promise<T> {
    this.assertOpen(READS.has(method) ? undefined : method);
    if (method === "Page.captureScreenshot" && this.#cover && this.hasSecrets && !to.isForPerson) {
      const { sessionId = this.sessionId, signal: wanted } = to;
      const ready = async () => {
        if (this.#told < this.#wanted) await this.guarded();
      };
      const shoot = (signal: AbortSignal) =>
        this.cdp.send<T & { data: string }>(method, params, { sessionId, signal });
      const tab = this.targets.get(sessionId) ?? { sessionId, type: "page" };
      return this.#cover.take(tab, { ...params }, ready, shoot, wanted);
    }
    if (this.#told < this.#wanted) await this.guarded();
    const { isForBrowser, sessionId = this.sessionId, allowRawRuntimeEnable, signal } = to;
    if (isForBrowser) {
      // Without its context Chrome changes its default one, and the lease never sees a download.
      const isOfContext = method === "Browser.setDownloadBehavior";
      const own = isOfContext ? { browserContextId: await this.targets.context() } : undefined;
      return this.cdp.send<T>(method, params && { ...params, ...own });
    }
    const target = this.targets.get(sessionId);
    if (target && method === "Network.disable") {
      await this.targets.unwatch(target);
      if (!target.network) this.log.forget(target);
      return {} as T;
    }
    if (target && /^Network\.emulateNetworkConditions(ByRule)?$/.test(method)) {
      await this.targets.emulate(target, params as Params);
      return {} as T;
    }
    const reply = await this.cdp.send<T>(method, params, { sessionId, signal, allowRawRuntimeEnable });
    if (target && method === "Network.enable") target.network ??= Promise.resolve();
    return reply;
  }

  /** Keeps `off` until the control closes, or until the function this returns is called. */
  onClose(off: () => void): () => void {
    if (this.#isClosed) off();
    else this.#cleanups.add(off);
    return () => this.#cleanups.delete(off);
  }

  /** Every event of every session, as long as the lease lasts. */
  onEvent(
    listener: (method: string, params: Params, sessionId?: string) => void,
    onEnd?: () => void,
  ): () => void {
    const stop = this.cdp.onAnyEvent((method, params, sessionId) => {
      try {
        this.assertOpen();
      } catch {
        off();
        onEnd?.();
        return;
      }
      listener(method, params, sessionId);
    });
    const forget = this.onClose(stop);
    const off = () => {
      stop();
      forget();
    };
    return off;
  }

  /** Events of the tab in front. */
  on(method: string, listener: (params: Params) => void): () => void {
    const stop = this.cdp.on(method, (params, sessionId) => {
      if (sessionId === this.sessionId && !this.#isClosed) listener(params);
    });
    const forget = this.onClose(stop);
    return () => {
      stop();
      forget();
    };
  }

  // Code in the page

  /** Runs `run` with the session and frame it is for: the tab in front, or one of its frames. */
  async #inPage<T>(
    frameIndex: number | undefined,
    run: (target: Targets["active"], frameId?: string) => Promise<T>,
  ): Promise<T> {
    if (this.#told < this.#wanted) await this.guarded();
    if (frameIndex === undefined) return run(this.targets.active);
    const { target, id } = this.targets.frame(frameIndex);
    return run(target, id);
  }

  /** Runs an expression where the page cannot see it. */
  async evaluateIsolated<T = unknown>(expression: string, frameIndex?: number): Promise<T> {
    this.assertOpen("evaluateIsolated");
    return this.#inPage(frameIndex, (target, frameId) =>
      this.worlds.evaluate<T>(target, expression, frameId),
    );
  }

  /** Calls a function of Belljar's page code. */
  async call<F, K extends OpOf<F>>(
    module: PageModule<F>,
    op: K,
    args?: ArgsOf<F, K>,
    frameIndex?: number,
  ): Promise<AnswerOf<F, K>> {
    this.assertOpen(module.isReadOnly ? undefined : op);
    return this.#inPage(frameIndex, (target, frameId) => this.worlds.call(target, module, op, args, frameId));
  }

  /** Walks the page. A read-only walk numbers its own refs and leaves those of the session alone. */
  async walk(
    { maxNodes = SNAPSHOT_NODES, ...options }: Contracts.SnapshotOptions,
    scope: RefScope,
    frameIndex?: number,
  ): Promise<RawSnapshotResult> {
    this.assertOpen(scope.refs === "owner" ? "snapshot" : undefined);
    return this.#inPage(frameIndex, (target, frameId) =>
      this.worlds.call(target, DOM, "snapshot", { options: { ...options, maxNodes }, scope }, frameId),
    );
  }

  /** What an expression stands for in the page, as an object id of `objectGroup`. Its value comes along if it is plain. */
  async evaluateHandle(expression: string, objectGroup: string, frameIndex?: number) {
    this.assertOpen();
    return this.#inPage(frameIndex, (target, frameId) =>
      this.worlds.evaluateHandle(target, expression, objectGroup, frameId),
    );
  }

  async location(): Promise<{ url: string; title: string }> {
    this.assertOpen();
    return this.#inPage(undefined, (tab) =>
      this.worlds.evaluate(tab, `({ url: location.href, title: document.title || "" })`),
    );
  }

  async waitForSelector(selector: string, timeoutMs = 10_000): Promise<boolean> {
    const deadline = Math.min(Date.now() + timeoutMs, this.options.deadlineMs);
    const isThere = `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
    while (Date.now() <= deadline) {
      this.assertOpen();
      if (await this.worlds.evaluate<boolean>(this.targets.active, isThere)) return true;
      await new Promise((resolve) => setTimeout(resolve, SELECTOR_POLL_MS));
    }
    return false;
  }

  async queryText(selector: string): Promise<string | null> {
    this.assertOpen();
    const text = `document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`;
    return this.worlds.evaluate(this.targets.active, text);
  }

  // Where it is

  async navigate(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    this.assertOpen("navigate");
    if (this.#told < this.#wanted)
      await this.guarded().catch(async (error) => {
        if (!(error instanceof PageNotRespondingError)) throw error;
        // To go elsewhere is the way out of a page that is stuck.
        await this.targets.endScripts();
        await this.guarded();
      });
    const went = await navigate(this, url, options);
    this.actions.push(went.receipt);
    return went;
  }

  /** Loads the page again. One that answered a form is not: Chrome would send the form again without asking. */
  async reload(options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    this.assertOpen("reload");
    const { url } = await this.location();
    const { method = "GET" } = this.targets.active;
    if (method !== "GET") {
      const detail = `${redactUrl(url)} is the answer to a ${method}, which a reload would send again; use goto to open its address`;
      throw new ActionRefusalError("would_repeat_request", detail);
    }
    if (this.#told < this.#wanted) await this.guarded();
    const went = await navigate(this, url, options, true);
    this.actions.push(went.receipt);
    return went;
  }

  async listTabs(): Promise<Contracts.TabInfo[]> {
    this.assertOpen();
    return this.targets.list();
  }

  /** Opens a tab in front of the others. If the policy refuses its page, the tab is closed again. */
  async openTab(url?: string): Promise<Contracts.TabInfo> {
    this.assertOpen("openTab");
    const before = this.targets.active.id;
    const tab = await this.targets.open();
    if (url === undefined) return tab;
    const { receipt } = await this.navigate(url);
    const { outcome, refusalReason: reason, detail } = receipt;
    if (outcome === "egress_refused" || reason === "invalid_url" || isDnsFailure(reason)) {
      await this.targets.close(tab.targetId, before);
      throw outcome === "egress_refused"
        ? new EgressRefusedError(url, reason ?? "origin_not_allowed", detail)
        : new ActionRefusalError(
            `${reason}`,
            isDnsFailure(reason) ? `${url} did not load: ${detail}` : `${detail}`,
          );
    }
    return this.targets.info(tab.targetId);
  }

  async switchTab(targetId: string): Promise<Contracts.TabInfo> {
    this.assertOpen("switchTab");
    return this.targets.switchTo(targetId);
  }

  async closeTab(targetId: string): Promise<void> {
    this.assertOpen("closeTab");
    await this.targets.close(targetId);
  }

  /** Puts files into the `<input type=file>` an expression stands for. */
  async setFiles(input: string, files: readonly string[], frameIndex?: number): Promise<boolean> {
    this.assertOpen("DOM.setFileInputFiles");
    const objectGroup = "belljar_files";
    const element = await this.evaluateHandle(input, objectGroup, frameIndex);
    if (!element?.objectId) return false;
    const { sessionId } =
      frameIndex === undefined ? this.targets.active : this.targets.frame(frameIndex).target;
    await this.cdp.send("DOM.setFileInputFiles", { files, objectId: element.objectId }, sessionId);
    this.cdp
      .send("Runtime.releaseObjectGroup", { objectGroup }, sessionId)
      .catch(ignored("control: release"));
    return true;
  }

  // What it looks like

  get hasSecrets(): boolean {
    return Boolean(this.options.secretVault?.size);
  }
  /** Whether somebody who sees the tab in front could read a secret now. */
  async showsSecret(signal: AbortSignal): Promise<boolean> {
    this.assertOpen();
    return Boolean(this.hasSecrets && (await this.#cover?.isShown(this.targets.active, signal)));
  }
  cleanFrame(signal: AbortSignal): Promise<ScreencastFrame> {
    return this.screencast.cleanFrame(signal);
  }
  /**
   * A picture for whoever drives the session: registered secrets are covered. Its pixels are the points that steps
   * take, also on a screen with two for each.
   */
  async screenshot(): Promise<Uint8Array> {
    type View = { ratio: number; x: number; y: number; width: number; height: number };
    // A page that does not answer can still be pictured.
    const view = hasPlainScreen(this.options.renderProfile)
      ? undefined
      : await this.worlds.evaluate<View>(this.targets.active, VIEW).catch(ignored("control: view"));
    const { ratio = 1, ...window } = view ?? {};
    const clip = ratio === 1 ? undefined : { ...window, scale: 1 / ratio };
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip });
    return Buffer.from(data, "base64");
  }
  async printPdf(options?: Contracts.PdfOptions): Promise<Contracts.PdfResult> {
    this.assertOpen();
    return printPdf(this.cdp, this.sessionId, options);
  }
  get screencast(): Screencast {
    this.#screencast ??= new Screencast(this);
    return this.#screencast;
  }

  // What it did

  /** Calls back when a request of a tab starts, gets its answer, or is over. */
  onRequest(listener: (request: PageRequest) => void): () => void {
    return this.log.onRequest(listener);
  }
  networkReceipts(): Contracts.NetworkReceipt[] {
    return this.log.receipts.toArray();
  }
  bytesByResourceType(): Record<Contracts.ResourceType, number> {
    const { broker } = this.options;
    return broker.getTotalBytes() > 0 ? broker.getBytesByResourceType() : { ...this.log.bytes };
  }
  egressMeteringStats(): Contracts.EgressMeteringStats {
    return { ...this.options.broker.getMeteringStats(), droppedReceipts: this.log.dropped };
  }
  /** The status of the last document of the tab in front. */
  get documentStatus(): number | undefined {
    return this.targets.active.status;
  }
  setDialogPolicy(policy: Contracts.JavaScriptDialogPolicy): void {
    this.assertOpen("setDialogPolicy");
    this.dialogs.policy = policy;
  }

  flightTrace(): Contracts.FlightTrace {
    const { leaseId, generation, principalId, readiness } = this.options;
    const actions = this.actions.toArray();
    return {
      leaseId,
      generation,
      principalId,
      readiness,
      startedAtMs: this.#startedAtMs,
      actions,
      network: this.networkReceipts(),
      bytesByResourceType: this.bytesByResourceType(),
      terminalOutcome: actions.at(-1)?.outcome ?? "ok",
    };
  }

  async close(): Promise<void> {
    if (this.#isClosed) return;
    this.#screencast?.close();
    this.#isClosed = true;
    this.#gate.hook = null;
    for (const off of this.#cleanups) off();
    this.#cleanups.clear();
  }
}
