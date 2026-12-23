// SPDX-License-Identifier: Apache-2.0
// The lease's tabs, and the frames and workers inside them: each is a CDP session of its own. None runs a line of
// the page's code before it has the browser's identity and pauses the requests somebody has to look at.
import type * as Contracts from "@belljar/contracts";
import { ActionRefusalError, defined, ignored, inTurn, TabError } from "@belljar/contracts";
import type { CdpSendOptions, Params, QuietCdpClient } from "./cdp.ts";
import { type HostEgressBroker, redactUrl, type SecretVault } from "./egress.ts";
import { applyIdentity, type CoherentIdentity } from "./identity.ts";

export interface Target {
  readonly sessionId: string;
  readonly type: string;
  /** CDP's id for it. A frame's is also its frame id. */
  id?: string;
  /** The session it was found in. A tab has none. */
  readonly parent?: Target;
  url?: string;
  mainFrameId?: string;
  /** Where a tab's last document is, also after it changed its own address. */
  address?: string;
  /** Set while Chrome reports its requests. */
  network?: Promise<unknown>;
  /** What it was last told to pause and which sockets to refuse. */
  told?: { readonly fetch: string; readonly sockets: string; readonly done: Promise<unknown> };
  /** A tab's last document. */
  status?: number;
  headers?: Record<string, string>;
  method?: string;
  /** Why a redirect of the page it is loading was not followed. */
  refusedRedirect?: string;
  /** Where the document it is loading comes from: the end of its redirects so far. */
  loadingFrom?: string;
}

export interface Rules {
  /** Requests to pause, as `Fetch.enable` patterns. */
  readonly fetch: readonly object[];
  /** Network conditions that keep sockets from opening, first match wins. */
  readonly sockets: readonly object[];
  /** Every request has to be looked at: a target that did not take the rules must not run. */
  readonly areVital: boolean;
}

/** As `Target.attachedToTarget` reports a session. */
export interface Attached {
  readonly sessionId: string;
  readonly targetInfo: TargetInfo;
  readonly waitingForDebugger?: boolean;
}
interface TargetInfo {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
  readonly title: string;
  readonly browserContextId?: string;
  readonly openerId?: string;
}

/** The browser a lease got, and what it may do with it. */
export interface ControlOptions {
  readonly leaseId: string;
  readonly principalId: string;
  readonly generation: number;
  readonly capability: Contracts.ControlCapability;
  readonly deadlineMs: number;
  readonly cdp: QuietCdpClient;
  /** The first tab. */
  readonly sessionId: string;
  /** Its Page and Network domains are on already. */
  readonly preEnabled?: boolean;
  readonly initialMainFrameId?: string;
  readonly broker: HostEgressBroker;
  readonly egressPolicy: Contracts.EgressPolicy;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly renderProfile?: Contracts.RenderProfile;
  readonly identity?: CoherentIdentity;
  readonly secretVault?: SecretVault;
  readonly onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  readonly hasExtensions?: boolean;
  /** What an extension started before this control existed, still paused. */
  readonly takeEarlyTargets?: () => Attached[];
  /** Throws once the lease is over. */
  readonly assertActive: () => void;
  /** Counts as use of the lease until what it returns is called. */
  readonly use?: () => () => void;
}

/** Where a command goes: to the tab in front, unless it names another session or the browser. */
export interface CdpAddress extends Pick<CdpSendOptions, "sessionId" | "allowRawRuntimeEnable" | "isRaw"> {
  readonly isForBrowser?: boolean;
  /** A picture for a person who watches: secrets stay in it. */
  readonly isForPerson?: boolean;
}

/** A frame from another origin than the page around it. */
interface Frame {
  readonly index: number;
  readonly id: string;
  /** The session its document answers on: its own, or that of the page it shares a process with. */
  target: Target;
  /** The session of the page that holds its `<iframe>`. */
  owner: Target;
  /** The nearest such frame around it in the same process. */
  around?: string;
  url: string;
}
interface FrameTree {
  readonly frame: { readonly id: string; readonly url?: string; readonly securityOrigin?: string };
  readonly childFrames?: readonly FrameTree[];
}
type Box = { x: number; y: number; width: number; height: number };

/** Has Chrome attach new targets of these types paused, until `Runtime.runIfWaitingForDebugger`. */
export const holdNew = (...types: string[]) => ({
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: types.map((type) => ({ type, exclude: false })),
});
/** They belong to no tab, so only the browser itself can hold them. */
const SHARED_WORKERS = ["shared_worker", "service_worker"];
/** Without `page`, a `window.open()` never returns, and its page hangs with it. */
export const HOLD_SHARED_WORKERS = holdNew(...SHARED_WORKERS, "page");
/** With an extension, also its background and its pages. */
export const HOLD_EXTENSIONS = holdNew(...SHARED_WORKERS, "background_page", "page");
const INSIDE_A_PAGE = holdNew("iframe", "worker", ...SHARED_WORKERS);
const CLOSE_CHECKS = 100;
const MAX_FRAME_DEPTH = 8;
/** Chrome's own extensions start with the first page, which gets this much of a head start. */
const HEAD_START_MS = 400;

/** The upright box around a quad, as CDP gives them: four corners in a row. */
export const boxOf = (quad: readonly number[] = []): Box | undefined => {
  if (quad.length < 8 || !quad.every(Number.isFinite)) return undefined;
  const xs = quad.filter((_, i) => i % 2 === 0);
  const ys = quad.filter((_, i) => i % 2 === 1);
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
};

export class Targets {
  /** The tab commands go to. */
  active: Target;
  readonly #all = new Map<string, Target>();
  readonly #frames = new Map<string, Frame>();
  readonly #tabListeners = new Set<() => void>();
  readonly #openListeners = new Set<(tab: { targetId: string; openerId?: string }) => void>();
  /** Targets that are being told the rules. */
  readonly #admissions = new Set<Promise<unknown>>();
  #frameCount = 0;
  #switches = 0;
  #holdsShared = false;
  #contextId?: string;

  constructor(
    private readonly cdp: QuietCdpClient,
    private readonly options: ControlOptions,
    private readonly rules: () => Rules,
    private readonly assertOpen: () => void,
  ) {
    this.active = { sessionId: options.sessionId, type: "page", mainFrameId: options.initialMainFrameId };
    if (options.preEnabled) this.active.network = Promise.resolve();
    this.#all.set(options.sessionId, this.active);
  }

  /** Follows what comes, goes and navigates until the control ends. */
  follow(): (() => void)[] {
    return [
      this.cdp.on("Target.attachedToTarget", (params, parentId) =>
        this.#onAttached(params as unknown as Attached, parentId),
      ),
      this.cdp.on("Target.detachedFromTarget", ({ sessionId }) => this.#forget(String(sessionId))),
      this.cdp.on("Page.frameNavigated", ({ frame }, sessionId = "") => {
        const target = this.#all.get(sessionId);
        const {
          id,
          parentId,
          url,
          urlFragment = "",
        } = frame as {
          id: string;
          parentId?: string;
          url: string;
          urlFragment?: string;
        };
        if (target && !parentId) Object.assign(target, { mainFrameId: id, address: url + urlFragment });
      }),
      this.cdp.on("Page.navigatedWithinDocument", ({ frameId, url }, sessionId = "") => {
        const target = this.#all.get(sessionId);
        // Without the document's own address this may still be about the one before it.
        if (target?.address !== undefined && frameId === target.mainFrameId) target.address = String(url);
      }),
    ];
  }

  get(sessionId = ""): Target | undefined {
    return this.#all.get(sessionId);
  }
  tab(sessionId = ""): Target | undefined {
    const target = this.#all.get(sessionId);
    return target?.parent || target?.type !== "page" ? undefined : target;
  }
  /** Calls back when another tab comes to the front. */
  onSwitch(listener: () => void): () => void {
    this.#tabListeners.add(listener);
    return () => this.#tabListeners.delete(listener);
  }

  /** Calls back when a page opens a tab. The tab stays behind the one in front. */
  onOpen(listener: (tab: { targetId: string; openerId?: string }) => void): () => void {
    this.#openListeners.add(listener);
    return () => this.#openListeners.delete(listener);
  }

  #send<T extends object = Params>(target: Target, method: string, params?: object): Promise<T> {
    return this.cdp.send<T>(method, params, target.sessionId);
  }

  #forget(sessionId: string): void {
    if (sessionId === this.active.sessionId) return;
    this.#all.delete(sessionId);
    for (const { id, target } of this.#frames.values())
      if (target.sessionId === sessionId) this.#frames.delete(id);
  }

  /**
   * Code outside the page itself may answer it: a frame in a process of its own, a worker or an extension. Chrome's
   * own extensions do not count.
   */
  get hasCompany(): boolean {
    return [...this.#all.values()].some((target) =>
      target.type === "page" ? target.parent : !this.#isChromes(target),
    );
  }
  /** A worker of an extension that came with Chrome. */
  #isChromes({ type, url }: Target): boolean {
    const isExtension = type === "service_worker" && url?.startsWith("chrome-extension://") === true;
    return isExtension && !this.options.hasExtensions;
  }

  // Rules

  /** Has Chrome report a target's requests. It holds a second `Network.enable` while a request is paused. */
  watch(target: Target): Promise<unknown> {
    target.network ??= this.#send(target, "Network.enable", { maxPostDataSize: 0 }).catch((error) => {
      target.network = undefined;
      throw error;
    });
    return target.network;
  }

  /** Stops the reports, unless the socket rules need them: Chrome forgets those with its Network domain. */
  async unwatch(target: Target): Promise<void> {
    if (this.rules().sockets.length) return void (await this.watch(target));
    await this.#send(target, "Network.disable");
    target.network = undefined;
    if (target.told) target.told = { ...target.told, sockets: "[]" };
  }

  /** Tells a target the rules, if it was told others before. */
  async tell(target: Target): Promise<void> {
    const rules = this.rules();
    // A dedicated worker has no Fetch domain: its requests pause on its page's.
    const patterns = target.type === "worker" ? [] : rules.fetch;
    const [fetch, sockets] = [JSON.stringify(patterns), JSON.stringify(rules.sockets)];
    const before = target.told ?? { fetch: "[]", sockets: "[]", done: Promise.resolve() };
    if (before.fetch === fetch && before.sockets === sockets) return void (await before.done);
    const tellFetch = () =>
      patterns.length
        ? this.#send(target, "Fetch.enable", { patterns })
        : this.#send(target, "Fetch.disable");
    const tellSockets = async () => {
      await this.watch(target);
      const params = { matchedNetworkConditions: rules.sockets };
      await this.#send(target, "Network.emulateNetworkConditionsByRule", params);
    };
    const done = Promise.all([
      before.fetch !== fetch && tellFetch(),
      before.sockets !== sockets && tellSockets(),
    ]);
    const told = { fetch, sockets, done };
    target.told = told;
    try {
      await done;
    } catch (error) {
      // Nobody knows what it took, so whoever asks next tells it everything.
      if (target.told === told) target.told = undefined;
      throw error;
    }
  }

  /** Tells everybody, and has the browser hold the workers no tab holds. A frame or worker that is gone does not count. */
  async tellAll(): Promise<void> {
    await Promise.all([
      ...[...this.#all.values()].map((target) => {
        const told = this.tell(target);
        return target.parent || target.type !== "page" ? told.catch(ignored("targets: rules")) : told;
      }),
      this.holdShared(),
    ]);
    await Promise.all(this.#admissions);
  }

  /** Has the browser hold shared workers, and all an extension runs, from now on. */
  async holdShared(): Promise<void> {
    const { hasExtensions, identity, takeEarlyTargets } = this.options;
    if (this.#holdsShared || !(hasExtensions || identity || this.rules().fetch.length)) return;
    this.#holdsShared = true;
    for (const early of takeEarlyTargets?.() ?? []) this.#onAttached(early);
    await this.cdp
      .send("Target.setAutoAttach", hasExtensions ? HOLD_EXTENSIONS : HOLD_SHARED_WORKERS)
      .catch(ignored("targets: shared workers"));
    // An extension's service worker starts with the browser, long before the first page asks for anything.
    if (hasExtensions) await Promise.all(this.#admissions);
  }

  // Coming and going

  #onAttached({ sessionId, targetInfo, waitingForDebugger }: Attached, parentId?: string): void {
    const parent = parentId === undefined ? undefined : this.#all.get(parentId);
    if (this.#all.has(sessionId) || (parentId === undefined ? !this.#holdsShared : !parent)) return;
    const { type, targetId: id, url } = targetInfo;
    const target: Target = { sessionId, type, id, url, parent };
    const { filter } = parent
      ? INSIDE_A_PAGE
      : this.options.hasExtensions
        ? HOLD_EXTENSIONS
        : HOLD_SHARED_WORKERS;
    if (!filter.some((held) => held.type === type)) return;
    const admission = parent
      ? this.#admit(target)
      : this.#admitShared(target, targetInfo, waitingForDebugger);
    this.#admissions.add(admission);
    admission.catch(ignored("targets: admission")).finally(() => this.#admissions.delete(admission));
  }

  async #admitShared(target: Target, info: TargetInfo, isWaiting?: boolean): Promise<void> {
    const { hasExtensions } = this.options;
    const contextId = await this.context().catch(ignored("targets: context"));
    if (!contextId) return this.rules().areVital ? undefined : this.#resume(target);
    const isOurs = info.browserContextId === contextId;
    // One of our own tabs: `switchTab` attaches those itself, so let it run and leave.
    if (target.type === "page" && isOurs && !info.url.startsWith("chrome-extension://")) {
      if (!isWaiting) return;
      for (const listener of this.#openListeners) listener(info);
      await this.#resume(target);
      const { sessionId } = target;
      return void (await this.cdp
        .send("Target.detachFromTarget", { sessionId })
        .catch(ignored("targets: second session of a tab")));
    }
    // A browser with extensions is used by one lease only, and theirs may run outside its context.
    if (isOurs || hasExtensions) await this.#admit(target);
  }

  #resume(target: Target): Promise<void> {
    return this.#send(target, "Runtime.runIfWaitingForDebugger").then(() => {}, ignored("targets: resume"));
  }

  /** Lets a paused frame or worker run once it knows who it is and what to pause. */
  async #admit(target: Target): Promise<void> {
    const { sessionId, type, id = "", parent, url = "" } = target;
    const { identity, renderProfile, egressPolicy } = this.options;
    this.#all.set(sessionId, target);
    if (type === "iframe" && parent) this.#noteFrame(id, { target, owner: parent, url, around: undefined });
    if (identity && renderProfile && type !== "page" && type !== "background_page")
      void applyIdentity(this.cdp, target, identity, renderProfile);
    const isWorker = type.endsWith("worker");
    const holdInside = async () => {
      if (type === "service_worker") return;
      const held = this.#send(target, "Target.setAutoAttach", isWorker ? holdNew("worker") : INSIDE_A_PAGE);
      // What a read-only page starts inside a frame has to be held too. Otherwise it only stays out of our sight.
      await (egressPolicy.readOnly && !isWorker ? held : held.catch(ignored("targets: inside a frame")));
    };
    try {
      await Promise.all([this.tell(target), holdInside()]);
    } catch (error) {
      ignored("targets: rules")(error);
      if (this.rules().areVital) return;
    }
    if (this.#isChromes(target)) setTimeout(() => void this.#resume(target), HEAD_START_MS).unref();
    else await this.#resume(target);
  }

  /** Makes a tab ready: its page is blank until this is done. */
  async prepareTab(tab: Target): Promise<void> {
    const { identity, renderProfile, egressPolicy, preEnabled } = this.options;
    const isFirst = tab === this.active;
    const holdInside = this.#send(tab, "Target.setAutoAttach", INSIDE_A_PAGE);
    await Promise.all([
      isFirst && preEnabled ? undefined : this.#send(tab, "Page.enable"),
      this.watch(tab),
      this.tell(tab),
      // The first tab had it before the lease did.
      !isFirst && identity && renderProfile && applyIdentity(this.cdp, tab, identity, renderProfile),
      egressPolicy.readOnly ? holdInside : holdInside.catch(ignored("targets: inside a tab")),
      // A service worker would answer requests that Fetch then never sees.
      egressPolicy.readOnly && this.#send(tab, "Network.setBypassServiceWorker", { bypass: true }),
    ]);
  }

  // Tabs

  /** The browser context the lease's tabs share. */
  async context(): Promise<string> {
    if (this.#contextId) return this.#contextId;
    const tab = this.active;
    const { targetInfo } = await this.#send<{ targetInfo: TargetInfo }>(tab, "Target.getTargetInfo");
    if (!targetInfo.browserContextId) throw new TabError("tab_not_found", "lease browser context unknown");
    this.assertOpen();
    tab.id ??= targetInfo.targetId;
    this.#contextId = targetInfo.browserContextId;
    return this.#contextId;
  }

  #describe({ targetId, url, title, openerId }: TargetInfo): Contracts.TabInfo {
    const active = targetId === this.active.id;
    return defined({ targetId, url: url && redactUrl(url), title, active, openerId });
  }

  async list(): Promise<Contracts.TabInfo[]> {
    const contextId = await this.context();
    const { targetInfos } = await this.cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
    return targetInfos
      .filter(({ type, browserContextId }) => type === "page" && browserContextId === contextId)
      .map((info) => this.#describe(info));
  }

  async info(targetId: string): Promise<Contracts.TabInfo> {
    const contextId = await this.context();
    const info = await this.cdp
      .send<{ targetInfo: TargetInfo }>("Target.getTargetInfo", { targetId })
      .then(({ targetInfo }) => targetInfo)
      .catch((error: unknown) => {
        // A fenced writer learns that it was stopped, not that the tab is gone.
        if (error instanceof ActionRefusalError) throw error;
      });
    if (info?.type !== "page" || info.browserContextId !== contextId)
      throw new TabError("tab_not_found", `no tab ${targetId} in this lease`);
    return this.#describe(info);
  }

  /** Opens a blank tab and brings it to the front. */
  async open(): Promise<Contracts.TabInfo> {
    const params = { url: "about:blank", browserContextId: await this.context() };
    const { targetId } = await this.cdp.send<{ targetId: string }>("Target.createTarget", params);
    return this.switchTo(targetId);
  }

  /** Brings a tab to the front. Of several at once the last one asked for wins, and Chrome's focus agrees. */
  async switchTo(targetId: string): Promise<Contracts.TabInfo> {
    const order = ++this.#switches;
    const info = await this.info(targetId);
    let tab = [...this.#all.values()].find(({ id, parent }) => id === targetId && !parent);
    if (!tab) {
      const params = { targetId, flatten: true };
      const { sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", params);
      tab = { sessionId, type: "page", id: targetId };
      this.#all.set(sessionId, tab);
      await this.prepareTab(tab);
    }
    const next = tab;
    await inTurn(this, async () => {
      this.assertOpen();
      if (order !== this.#switches) return;
      await this.cdp.send("Target.activateTarget", { targetId });
      this.assertOpen();
      if (!this.#all.has(next.sessionId))
        throw new TabError("tab_not_found", `tab ${targetId} detached before activation`);
      if (next === this.active) return;
      this.active = next;
      for (const listener of this.#tabListeners) listener();
    });
    return { ...info, active: next === this.active };
  }

  /** Closes a tab, but never the last. If it was in front, `nextId` or another one comes forward first. */
  async close(targetId: string, nextId?: string): Promise<void> {
    await this.info(targetId);
    const others = (await this.list()).filter((tab) => tab.targetId !== targetId);
    const next = others.find((tab) => tab.targetId === nextId) ?? others[0];
    if (!next) throw new TabError("last_tab", "refusing to close the lease's last tab");
    if (targetId === this.active.id) await this.switchTo(next.targetId);
    await this.cdp.send("Target.closeTarget", { targetId });
    for (const { id, sessionId } of this.#all.values()) if (id === targetId) this.#forget(sessionId);
    // Chrome says yes before the tab is gone. Wait, so that lists and the check for the last tab stay exact.
    for (let i = 0; i < CLOSE_CHECKS; i++) {
      const isGone = await this.cdp.send("Target.getTargetInfo", { targetId }).then(
        () => false,
        () => true,
      );
      if (isGone) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  // Frames

  #noteFrame(id: string, facts: Pick<Frame, "target" | "owner" | "url" | "around">): void {
    const known = this.#frames.get(id);
    if (known) Object.assign(known, facts);
    else this.#frames.set(id, { id, index: ++this.#frameCount, ...facts });
  }

  /** A frame with a session of its own. */
  #frameOf(target: Target): Frame | undefined {
    return target.type === "iframe" ? this.#frames.get(target.id ?? "") : undefined;
  }

  #isIn(tab: Target, { owner }: Frame): boolean {
    let target: Target | undefined = owner;
    while (target?.parent) target = target.parent;
    return target === tab;
  }

  /** The frames in a tab that answer on a session of their own, and the session that holds each one's element. */
  apart(tab: Target): readonly Pick<Frame, "id" | "target" | "owner">[] {
    return [...this.#frames.values()].filter(
      (frame) => frame.target !== frame.owner && this.#isIn(tab, frame),
    );
  }

  /**
   * Finds the frames Chrome keeps in their page's process, such as another port of the same host: no session
   * attaches for those.
   */
  async #findInside(root: Target): Promise<void> {
    const reply = await this.#send<{ frameTree?: FrameTree }>(root, "Page.getFrameTree").catch(
      ignored("targets: frame tree"),
    );
    if (!reply?.frameTree) return;
    const seen = new Set<string>();
    const visit = ({ frame: { securityOrigin: origin }, childFrames = [] }: FrameTree, around?: string) => {
      for (const child of childFrames) {
        const { id, url = "", securityOrigin } = child.frame;
        const known = this.#frames.get(id);
        const isApart =
          !securityOrigin || securityOrigin === origin || (known && known.target !== known.owner);
        if (!isApart) {
          seen.add(id);
          this.#noteFrame(id, { target: root, owner: root, url, around });
        }
        visit(child, isApart ? around : id);
      }
    };
    visit(reply.frameTree, this.#frameOf(root)?.id);
    for (const { id, target, owner } of this.#frames.values())
      if (target === root && owner === root && !seen.has(id)) this.#frames.delete(id);
  }

  frame(index: number): Frame {
    for (const frame of this.#frames.values()) if (frame.index === index) return frame;
    throw new Error(`unknown cross-origin frame index ${index}`);
  }

  /** Where a frame's `<iframe>` and its contents are, seen from the page that holds it. */
  async #place({ id, owner }: Frame, scroll: boolean): Promise<{ border?: Box; content?: Box }> {
    const { backendNodeId } = await this.#send(owner, "DOM.getFrameOwner", { frameId: id });
    if (scroll)
      await this.#send(owner, "DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(
        ignored("targets: scroll"),
      );
    const { model } = await this.#send<{ model?: { border?: number[]; content?: number[] } }>(
      owner,
      "DOM.getBoxModel",
      { backendNodeId },
    );
    return { border: boxOf(model?.border), content: boxOf(model?.content) };
  }

  /** The frames of other origins in the tab in front. */
  async listFrames(): Promise<Contracts.FrameTargetInfo[]> {
    await Promise.all(
      [this.active, ...this.apart(this.active).map(({ target }) => target)].map((root) =>
        this.#findInside(root),
      ),
    );
    return Promise.all(
      [...this.#frames.values()]
        .filter((frame) => this.#isIn(this.active, frame))
        .map(async (frame) => {
          const { index: frameIndex, url, around, owner } = frame;
          const parent = around ? this.#frames.get(around) : this.#frameOf(owner);
          const place = await this.#place(frame, false).catch(ignored("targets: frame box"));
          return {
            frameIndex,
            url: redactUrl(url),
            parentFrameIndex: parent?.index,
            ownerRect: place?.border,
          };
        }),
    );
  }

  /** Scrolls a frame into view and says where its contents start in the tab's window, where input goes. */
  async frameOrigin(index: number): Promise<{ x: number; y: number }> {
    const chain: Frame[] = [];
    for (let frame: Frame | undefined = this.frame(index); frame; frame = this.#frameOf(frame.owner))
      if (chain.unshift(frame) > MAX_FRAME_DEPTH) throw new Error("cross-origin frame chain too deep");
    let [x, y] = [0, 0];
    for (const frame of chain) {
      const { content } = await this.#place(frame, true);
      if (!content) throw new Error(`cross-origin frame ${frame.index} has no layout box`);
      x += content.x;
      y += content.y;
    }
    return { x, y };
  }
}
