// SPDX-License-Identifier: Apache-2.0
// The lease's tabs, and the frames and workers inside them: each is a CDP session of its own. None runs a line of
// the page's code before it has the browser's identity and pauses the requests somebody has to look at.
import type * as Contracts from "@belljar/contracts";
import {
  ActionRefusalError,
  defined,
  ignored,
  inTurn,
  PageNotRespondingError,
  TabError,
} from "@belljar/contracts";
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
  /** What a driver wants of its network, as `Network.emulateNetworkConditionsByRule` takes it. */
  conditions?: readonly object[];
  /** The network rules it was last given. */
  told?: { readonly rules: string; readonly done: Promise<unknown> };
  /**
   * It began before every request was paused, on connections that cannot be brought under that any more: a shared or
   * service worker, or a tab that a page opened and that has loaded nothing of its own. Such a tab sends over copies
   * of its opener's connections.
   */
  isOutside?: boolean;
  /** Set on the tab in front once it has closed itself. */
  isGone?: boolean;
  /** A tab's last document. */
  status?: number;
  headers?: Record<string, string>;
  method?: string;
  /** Where the document it is loading comes from: the end of its redirects so far. */
  loadingFrom?: string;
}

export interface Rules {
  /** Requests the browser pauses, as `Fetch.enable` patterns. */
  readonly fetch: readonly object[];
  /** Network conditions that keep sockets from opening, first match wins. */
  readonly sockets: readonly object[];
  /** Nothing may go unseen: a target that did not take the rules must not run. */
  readonly areVital: boolean;
}

/** As `Target.attachedToTarget` reports a session. */
export interface Attached {
  readonly sessionId: string;
  readonly targetInfo: TargetInfo;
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
  deadlineMs: number;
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
export interface CdpAddress
  extends Pick<CdpSendOptions, "sessionId" | "signal" | "allowRawRuntimeEnable" | "isRaw"> {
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
/** Pauses nothing, but has connections made from then on follow whatever is paused later. */
export const NO_REQUESTS = [{ urlPattern: "belljar-none:" }];
/** They belong to no tab, so only the browser itself can hold them. */
const SHARED_WORKERS = ["shared_worker", "service_worker"];
const HOLD_NEW = holdNew(...SHARED_WORKERS, "page");
/** With an extension, also its background and its pages. */
export const HOLD_EXTENSIONS = holdNew(...SHARED_WORKERS, "background_page", "page");
const INSIDE_A_PAGE = holdNew("iframe", "worker");
const UNLIMITED = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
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
  /** Sessions nobody has looked at yet. One that ends meanwhile is not taken on. */
  readonly #arriving = new Set<string>();
  /** Tabs that are still opening, by target id. */
  readonly #opening = new Map<string, Promise<unknown>>();
  /** What the browser was last told to pause. Undefined while it leaves requests alone. */
  #pausing?: string;
  /** Nothing is left outside of that. */
  #isWhole = false;
  /** How many pages tabs have loaded. Chrome may keep each but the last as it was, for when its tab goes back. */
  #loaded = 0;
  /** From then on Chrome holds what opens. Until then it attaches to what is there, also to the tab we have. */
  #isHolding = false;
  /** Service workers that were let run. They may start again without loading their script. */
  readonly #ran = new Set<string>();
  #frameCount = 0;
  #switches = 0;
  #contextId?: string;

  constructor(
    private readonly cdp: QuietCdpClient,
    private readonly options: ControlOptions,
    private readonly rules: () => Rules,
    private readonly assertOpen: () => void,
    /** Hears of what was closed because it could not be brought under the rules. */
    private readonly onRefused: (target: Target) => void,
  ) {
    // It was told so before any extension started.
    if (options.hasExtensions) this.#pausing = "[]";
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
        if (!target || parentId) return;
        Object.assign(target, { mainFrameId: id, address: url + urlFragment });
        // Only a load is reported here, whatever a script does to the address.
        if (url.startsWith("about:")) return;
        target.isOutside = false;
        this.#loaded++;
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
  #tabWith(targetId = ""): Target | undefined {
    return [...this.#all.values()].find(({ id, parent }) => id === targetId && !parent);
  }
  /** A frame with a session of its own, whose requests Chrome reports there. */
  frameTarget(sessionId = ""): Target | undefined {
    const target = this.#all.get(sessionId);
    return target?.parent && target.type === "iframe" ? target : undefined;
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
    this.#arriving.delete(sessionId);
    if (sessionId === this.active.sessionId) {
      this.active.isGone = true;
      return;
    }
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
    if (this.rules().sockets.length) return target.conditions && this.emulate(target, UNLIMITED);
    await this.#send(target, "Network.disable");
    target.network = target.conditions = undefined;
    if (target.told) target.told = { ...target.told, rules: "[]" };
  }

  /** Slows a target's network or cuts it off, as a driver asks. */
  async emulate(target: Target, { matchedNetworkConditions, ...forAll }: Params = {}): Promise<void> {
    const { conditions } = target;
    target.conditions = (matchedNetworkConditions as object[]) ?? [{ ...forAll, urlPattern: "" }];
    try {
      await this.tell(target);
    } catch (error) {
      target.conditions = conditions;
      throw error;
    }
    // What the page itself reads about its network.
    if (!matchedNetworkConditions) await this.#send(target, "Network.overrideNetworkState", forAll);
  }

  /** Puts the browser and the first tab under the rules, before anything is loaded. */
  async start(): Promise<void> {
    const { hasExtensions, takeEarlyTargets } = this.options;
    const telling = this.#tellBrowser();
    for (const early of takeEarlyTargets?.() ?? []) this.#onAttached(early);
    const { rules, look } = this.#prepare(this.active);
    const holding = this.cdp.send("Target.setAutoAttach", hasExtensions ? HOLD_EXTENSIONS : HOLD_NEW);
    await Promise.all([telling, rules, look, holding]);
    this.#isHolding = true;
    this.#isWhole = this.#pausing !== undefined;
    // An extension's service worker starts with the browser, long before the first page asks for anything.
    if (hasExtensions) await Promise.all(this.#admissions);
  }

  /**
   * Has the browser itself pause requests: of every tab, frame and worker, also the last ones of a tab that closes.
   * Once it does it goes on, so nothing can begin outside of it any more.
   */
  async #tellBrowser(): Promise<void> {
    const { fetch } = this.rules();
    const pausing = JSON.stringify(fetch);
    if (pausing === (this.#pausing ?? "[]")) return;
    await this.cdp.send("Fetch.enable", { patterns: fetch.length ? fetch : NO_REQUESTS });
    this.#pausing = pausing;
  }

  /** Tells a target which sockets to refuse, and then what a driver wants, if it was told something else before. */
  async tell(target: Target): Promise<void> {
    // Chrome keeps one list, and the first rule that fits a request counts.
    const matchedNetworkConditions = [...this.rules().sockets, ...(target.conditions ?? [])];
    const rules = JSON.stringify(matchedNetworkConditions);
    const before = target.told ?? { rules: "[]", done: Promise.resolve() };
    if (before.rules === rules) return void (await before.done);
    // They hold only where Chrome reports requests. A worker or frame has to say first that it does. A new tab says so
    // only once it runs, but takes both before that.
    const reports = this.watch(target);
    const refuse = () =>
      this.#send(target, "Network.emulateNetworkConditionsByRule", { matchedNetworkConditions });
    const isTab = target.type === "page";
    if (isTab) reports.catch(ignored("targets: reports"));
    const told = { rules, done: isTab ? refuse() : reports.then(refuse) };
    target.told = told;
    try {
      await told.done;
    } catch (error) {
      // Nobody knows what it took, so whoever asks next tells it everything.
      if (target.told === told) target.told = undefined;
      throw error;
    }
  }

  /** Tells everybody. A frame or worker that is gone does not count. */
  async tellAll(): Promise<void> {
    await this.#tellBrowser();
    if (this.#pausing !== undefined) {
      if (!this.#isWhole) {
        // Twice: a document that was on its way has old connections too, and is there once its tab has answered.
        for (let i = 0; i < 2; i++) await this.#ofAll((target) => this.#renew(target));
        // Chrome lets go of the pages it keeps when it empties its cache.
        if (this.#loaded > 1) await this.#send(this.active, "Network.clearBrowserCache");
      }
      this.#isWhole = true;
      await this.#closeOutside();
    }
    await this.#ofAll((target) => this.tell(target));
  }
  /** Ends the scripts of whoever did not answer when last asked. */
  async endScripts(): Promise<void> {
    const stuck = [...this.#all.keys()].filter((sessionId) => this.cdp.isLost(sessionId));
    await Promise.all(stuck.map((sessionId) => this.cdp.endScript(sessionId)));
  }
  async #ofAll(run: (target: Target) => Promise<unknown>): Promise<void> {
    await Promise.all(
      [...this.#all.values()].map((target) =>
        run(target).catch((error) => {
          const isThere = !target.isGone && this.#all.has(target.sessionId);
          const isVital = target.type === "page" && !target.parent;
          if (isThere && (isVital || error instanceof PageNotRespondingError)) throw error;
          ignored("targets: rules")(error);
        }),
      ),
    );
  }

  /**
   * Any pause of its own has a tab or frame make new connections, which then follow the browser's. Chrome says yes when
   * it has sent them. The page has them once it answers, and so do its workers and what it opens from then on.
   */
  async #renew(target: Target): Promise<void> {
    const isPage = target.type === "page" || target.type === "iframe";
    await Promise.all([
      isPage && this.#send(target, "Fetch.enable", { patterns: NO_REQUESTS }),
      isPage && this.#send(target, "Fetch.disable"),
      (isPage || target.parent) && this.#send(target, "Runtime.evaluate", { expression: "0" }),
    ]);
  }

  async #closeOutside(): Promise<void> {
    for (const target of this.#all.values()) {
      if (!target.isOutside) continue;
      this.onRefused(target);
      try {
        // The session goes on in an empty tab if this is all that is left of it.
        if (target.type === "page" && (await this.list()).length < 2) await this.open();
        await (target.type === "page" ? this.close(target.id ?? "") : this.#end(target));
      } catch (error) {
        // One that has just ended by itself needs nothing.
        if (this.#all.has(target.sessionId)) throw error;
      }
    }
  }

  // Coming and going

  #onAttached({ sessionId, targetInfo }: Attached, parentId?: string): void {
    const parent = parentId === undefined ? undefined : this.#all.get(parentId);
    if (this.#all.has(sessionId) || (parentId !== undefined && !parent)) return;
    const { type, targetId: id, url } = targetInfo;
    const target: Target = { sessionId, type, id, url, parent };
    const held = parent ? INSIDE_A_PAGE : this.options.hasExtensions ? HOLD_EXTENSIONS : HOLD_NEW;
    if (!held.filter.some((one) => one.type === type)) return;
    const { openerId } = targetInfo;
    target.isOutside =
      type === "page"
        ? openerId !== undefined && (!this.#isWhole || this.#tabWith(openerId)?.isOutside === true)
        : SHARED_WORKERS.includes(type) && this.#pausing === undefined && !this.#isChromes(target);
    const admission = parent ? this.#admit(target) : this.#admitShared(target, targetInfo, this.#isHolding);
    this.#admissions.add(admission);
    if (type === "page") this.#opening.set(id, admission);
    admission.catch(ignored("targets: admission")).finally(() => {
      this.#admissions.delete(admission);
      if (this.#opening.get(id) === admission) this.#opening.delete(id);
    });
  }

  async #admitShared(target: Target, info: TargetInfo, isNew: boolean): Promise<void> {
    const { hasExtensions } = this.options;
    this.#arriving.add(target.sessionId);
    const contextId = await this.context().catch(ignored("targets: context"));
    if (!this.#arriving.delete(target.sessionId)) return;
    if (!contextId) return this.rules().areVital ? undefined : this.#resume(target);
    const isOurs = info.browserContextId === contextId;
    if (target.type === "page" && isOurs && !info.url.startsWith("chrome-extension://")) {
      if (!this.#tabWith(target.id)) return this.#adopt(target, info);
      // Another session of a tab that we have: a driver asked for it, unless Chrome made it when we started.
      return isNew ? undefined : this.#detach(target);
    }
    // A browser with extensions is used by one lease only, and theirs may run outside its context.
    if (isOurs || hasExtensions) await this.#admit(target);
  }

  async #detach({ sessionId }: Target): Promise<void> {
    await this.cdp.send("Target.detachFromTarget", { sessionId }).catch(ignored("targets: detach"));
  }

  /** Takes on a tab that opened. It and the page that opened it both wait until it knows the rules. */
  async #adopt(tab: Target, info: TargetInfo): Promise<void> {
    this.#all.set(tab.sessionId, tab);
    for (const listener of this.#openListeners) listener(info);
    const { rules, look } = this.#prepare(tab);
    look.catch(ignored("targets: how a new tab looks"));
    try {
      await rules;
    } catch (error) {
      ignored("targets: rules")(error);
      // It may have closed itself.
      if (this.rules().areVital && this.#all.has(tab.sessionId)) {
        this.onRefused(tab);
        return this.#end(tab);
      }
    }
    await this.#resume(tab);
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
    if (type === "service_worker" && !url.startsWith("chrome-extension:")) {
      // The script of a new one is refused where sockets are, and until it is loaded the worker answers nothing.
      if (this.rules().sockets.length && !this.#ran.has(url)) return this.#resume(target);
      this.#ran.add(url);
    }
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

  /**
   * Makes a tab ready. Of one that waits to run, Chrome says at once that it took the `rules`. Its `look` it takes in
   * the same order, but may say so only once the tab runs.
   */
  #prepare(tab: Target): { readonly rules: Promise<unknown>; readonly look: Promise<unknown> } {
    const { identity, renderProfile, egressPolicy, preEnabled } = this.options;
    const isFirst = tab === this.active;
    const look = [
      isFirst && preEnabled ? undefined : this.#send(tab, "Page.enable"),
      this.watch(tab),
      // The first tab had it before the lease did.
      !isFirst && identity && renderProfile && applyIdentity(this.cdp, tab, identity, renderProfile),
    ];
    const holdInside = this.#send(tab, "Target.setAutoAttach", INSIDE_A_PAGE);
    const rules = [
      this.tell(tab),
      egressPolicy.readOnly ? holdInside : holdInside.catch(ignored("targets: inside a tab")),
    ];
    return { rules: Promise.all(rules), look: Promise.all(look) };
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
    await this.#opening.get(targetId);
    let tab = this.#tabWith(targetId);
    if (!tab) {
      const params = { targetId, flatten: true };
      const { sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", params);
      tab = { sessionId, type: "page", id: targetId };
      this.#all.set(sessionId, tab);
      const { rules, look } = this.#prepare(tab);
      await Promise.all([rules, look]);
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
    // One that is still held takes the page that opened it along: Chrome never lets that go on.
    await this.#opening.get(targetId);
    await this.info(targetId);
    const others = (await this.list()).filter((tab) => tab.targetId !== targetId);
    const next = others.find((tab) => tab.targetId === nextId) ?? others[0];
    if (!next) throw new TabError("last_tab", "refusing to close the lease's last tab");
    if (targetId === this.active.id) await this.switchTo(next.targetId);
    await this.#end({ id: targetId });
  }

  /** Chrome says yes before a target is gone. Wait, so that lists and the check for the last tab stay exact. */
  async #end({ id: targetId }: Pick<Target, "id">): Promise<void> {
    await this.cdp.send("Target.closeTarget", { targetId });
    const sessions = [...this.#all.values()].filter(({ id }) => id === targetId);
    // Chrome keeps a worker for as long as somebody is attached to it.
    await Promise.all(sessions.filter(({ type }) => type !== "page").map((one) => this.#detach(one)));
    for (let i = 0; i < CLOSE_CHECKS; i++) {
      const isGone = await this.cdp.send("Target.getTargetInfo", { targetId }).then(
        () => false,
        () => true,
      );
      if (isGone) {
        for (const { sessionId } of sessions) this.#forget(sessionId);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new TabError("tab_not_found", `${targetId} did not close`);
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

  hasFrame(id: string): boolean {
    return this.#frames.has(id);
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
