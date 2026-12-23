// SPDX-License-Identifier: Apache-2.0
// Finds out what an input really did, from what the server answered, where the tab went and what the page shows.
// What the page does by itself counts for nothing, and when nobody can tell, the answer is that nobody can tell.
import type * as Contracts from "@belljar/contracts";
import {
  defined,
  formatEgressRefusedMessage,
  ignored,
  isDnsFailure,
  READ_ONLY_EGRESS_BLOCKED,
} from "@belljar/contracts";
import { type QuietBrowserControl, redactUrl } from "@belljar/engine";
import type { SnapshotRequest } from "@belljar/engine/internal";
import type { Before } from "../page/before.ts";
import type { Calm, Doing, Settled } from "../page/settle.ts";
import type { Call, Traffic } from "../traffic.ts";
import { pause, until } from "../waiting.ts";
import { describeExpectation, findExpected, type Match, observed } from "./expectations.ts";
import type { Point } from "./hand.ts";
import { isHeard } from "./listeners.ts";
import { describeMissing } from "./missing-text.ts";
import { describeTarget, type Place } from "./place.ts";

const DEFAULT_MAX_MS = 2_000;
/** A page that will react to a click has begun to by then. */
const NOTICE_MS = 180;
const NEW_TAB_MS = 1_000;
/** A page with nothing left to do has been still for this long after the input. */
export const CALM_MS = 40;
/** The page may never get a click of ours, and then it has nothing to say about it. */
const CLICK_SEEN_MS = 60;
/** A request that starts this long after the input was not sent by its handler. */
const SAME_TURN_MS = 25;
/** So much may the clocks of the page and of Chrome be apart. */
const CLOCK_MS = 1;
const LATE_DOCUMENT_MS = 100;
/** Chrome may confirm an input before it reports what that did. Only counts when the page could not be asked. */
const REPORT_MS = 50;
const ARRIVAL_MS = 2_500;
/** Most pages have loaded so soon after their DOM is there that it is worth the wait. */
const LOAD_GRACE_MS = 120;
const READ_NEW_MS = 500;
const RETRY_MS = 15;
/** Libraries let what was dropped glide for less than this. */
const GLIDE_MS = 1_500;

/** The same afterwards, or the page that took its place. */
type After = Partial<Settled> &
  Pick<Settled, "url" | "activeElementDesc" | "totalMutations" | "domDigest" | "observerPresent">;

/** What was sent to the page. */
export interface Sent {
  readonly before: Before;
  readonly rerenderSurvived?: boolean;
  /** What the step returns. */
  readonly value?: unknown;
  /** What the field should hold now, or after `type` end with. */
  readonly text?: string;
  /** That field is a text editor of the page's own. */
  readonly isInEditor?: boolean;
  readonly scrollChanged?: boolean;
  /** Nothing on the page listens for it, and the browser does nothing with it either. */
  readonly isUnheard?: boolean;
  /** The browser opens a tab for it, unless the page prevents that. */
  readonly opensTab?: boolean;
  readonly frameId?: string;
  readonly point?: Point;
  /** Whether it is over, asked before the click. */
  readonly calm?: Promise<Calm | undefined>;
  readonly endedAtMs?: number;
  /** The page right after the input. It holds while the page asks nobody for anything. */
  readonly after?: After;
}

/** A snapshot to be taken along with the last look at the page. */
export interface SnapshotSlot {
  readonly snapshotId: number;
  readonly wanted: SnapshotRequest;
  /** The page may have been told the id, whether an answer came or not. */
  isAsked?: boolean;
  taken?: After["snapshot"];
}

export interface StepResult {
  readonly effect: Contracts.ActionEffect;
  readonly evidence: Contracts.ActionEvidence;
  readonly value?: unknown;
  readonly outcome?: Contracts.TerminalOutcome;
  readonly settledMs?: number;
  readonly rerenderSurvived?: boolean;
  /** Where the page is by now, if that is known. */
  readonly page?: { readonly url: string; readonly title: string };
  readonly openedTab?: Contracts.TabInfo;
  readonly failure?: string;
}

/** Follows where the tab in front goes during a step. */
export class Departure {
  /** It was asked to load another document. */
  isLeaving = false;
  /** The other document is there. */
  isGone = false;
  isReady = false;
  isLoaded = false;
  hasNewAddress = false;
  /** Before our input went out the page was on its way already, so where it ends up is not our doing. */
  isEarly = false;
  /**
   * It asked to leave before Chrome said that our input is done. So does a handler of ours, and the page can no longer
   * be asked about it then.
   */
  isByInput = false;
  #inputUntilMs = 0;
  /** Chrome's word for what in the page asked for another document. */
  reason?: string;
  /** The tab the page opened, and where Chrome said it would go. */
  opened?: { readonly targetId: string };
  #openedUrl?: string;
  #mainFrameId?: string;
  #mayOpen = false;
  #stray?: { readonly targetId: string };
  url = "";
  readonly #offs: (() => void)[];
  readonly #listeners = new Set<() => void>();

  constructor(private readonly control: QuietBrowserControl) {
    this.#mainFrameId = control.targets.active.mainFrameId;
    const changed = () => {
      for (const listener of this.#listeners) listener();
    };
    const on = (event: string, handler: (params: { url?: string; frame?: Frame; reason?: string }) => void) =>
      control.on(`Page.${event}`, (params) => {
        const { mainFrameId } = this;
        const { frameId = mainFrameId, frame } = params as { frameId?: string; frame?: Frame };
        if (frame?.parentId || frameId !== mainFrameId) return;
        handler(params);
        changed();
      });
    const leave = ({ url = this.url }: { url?: string }) => {
      this.isLeaving = true;
      this.url = url;
    };
    this.#offs = [
      control.on("Page.windowOpen", ({ url }) => {
        this.#openedUrl = String(url);
      }),
      control.targets.onOpen((tab) => {
        if (tab.openerId && tab.openerId !== control.targets.active.id) return;
        // One without an opener can be anybody's, unless the page or our own click asked for it.
        if (tab.openerId || this.#openedUrl !== undefined || this.#mayOpen) this.opened = tab;
        else this.#stray = tab;
        changed();
      }),
      on("frameRequestedNavigation", ({ reason, ...to }) => {
        this.isByInput ||= Date.now() <= this.#inputUntilMs;
        this.reason ??= reason;
        leave(to);
      }),
      on("frameStartedLoading", leave),
      // The answer was a download, or nothing.
      on("frameStoppedLoading", () => {
        this.isLeaving = this.isGone;
      }),
      on("frameNavigated", ({ frame }) => {
        leave(frame ?? {});
        this.isGone = true;
        control.worlds.prepare(control.targets.active);
      }),
      on("navigatedWithinDocument", ({ url = "" }) => {
        this.hasNewAddress = true;
        this.url = url;
      }),
      // The page before it may still be loading.
      on("domContentEventFired", () => {
        this.isReady = this.isGone;
      }),
      on("loadEventFired", () => {
        this.isReady = this.isLoaded = this.isGone;
      }),
    ];
  }

  readonly onChange = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** The browser itself opens a tab for the input, and says nothing about where it came from. */
  expectTab(): void {
    this.#mayOpen = true;
    this.opened ??= this.#stray;
  }
  /** The key or the button goes down now, or for a click comes up: only then does it happen. */
  noteInput(): void {
    this.isEarly ||= this.isLeaving;
    this.#inputUntilMs = Number.POSITIVE_INFINITY;
  }
  noteInputDone(): void {
    this.#inputUntilMs = Date.now() + REPORT_MS;
  }
  /** What happened so far had nothing to do with the input. */
  reset(): void {
    this.noteInput();
    this.isLeaving = this.isGone = this.isReady = this.isLoaded = this.hasNewAddress = false;
    this.url = "";
    this.reason = undefined;
    this.isByInput = false;
    this.#inputUntilMs = 0;
    this.opened = this.#openedUrl = this.#stray = undefined;
    this.#mayOpen = false;
  }

  /** Of the tab. While one document takes the place of another the engine may not know it for a moment. */
  get mainFrameId(): string | undefined {
    this.#mainFrameId = this.control.targets.active.mainFrameId ?? this.#mainFrameId;
    return this.#mainFrameId;
  }
  /** The page asked for a tab that is not there yet. */
  get isOpening(): boolean {
    return this.#openedUrl !== undefined && !this.opened;
  }

  /** The tab the page opened, with the address it was sent to while it has none of its own. */
  async describeOpened(): Promise<Contracts.TabInfo | undefined> {
    const { targetId } = this.opened ?? {};
    if (targetId === undefined) return undefined;
    const look = () => this.control.targets.info(targetId).catch(ignored("settlement: opened tab"));
    const isEmpty = (url: string) => !URL.canParse(url) || url === "about:blank";
    let tab = await look();
    // Of one the browser opened by itself, for a click with Cmd, nobody says where it is going until it is there.
    for (const end = Date.now() + READ_NEW_MS; tab && isEmpty(tab.url) && this.#openedUrl === undefined; ) {
      if (Date.now() > end) break;
      await pause(RETRY_MS);
      tab = await look();
    }
    // It may have closed itself again.
    if (!tab) return undefined;
    const isBlank = isEmpty(tab.url);
    return isBlank && this.#openedUrl ? { ...tab, url: redactUrl(this.#openedUrl) } : tab;
  }

  /** Waits for the new document to be usable. */
  async arrive(timeoutMs: number): Promise<void> {
    const when = (isTrue: () => boolean, ms: number) =>
      until(() => (isTrue() ? 0 : Number.POSITIVE_INFINITY), Date.now() + ms, [this.onChange]);
    await when(() => this.isReady, timeoutMs);
    await when(() => this.isLoaded, Math.min(LOAD_GRACE_MS, timeoutMs));
  }

  close(): void {
    for (const off of this.#offs) off();
  }
}
interface Frame {
  readonly parentId?: string;
  readonly url?: string;
}

/** What the network says about the step so far. */
interface Sight {
  readonly open: Call[];
  lost?: Call;
  /** The session may only read, so its request never left. */
  isKept?: boolean;
  rejected?: Call;
  answered?: Call;
}

const isRead = (method: string) => method === "GET" || method === "HEAD" || method === "OPTIONS";
const isData = ({ request: { type } }: Call) => type === "xhr" || type === "fetch";
const isDone = ({ request: { end } }: Call) => end !== undefined && !end.error;
/** The page that was asked is gone. */
const isReplaced = (error: unknown) =>
  /context was destroyed|cannot find context|target navigated|context with specified id/i.test(String(error));

/** Reads a fresh document with plain calls, so that it does not have to take in any of our code. */
const READ_NEW = `(() => {
  const doc = document;
  const text = (doc.body && doc.body.textContent) || "";
  const refs = globalThis[Symbol.for("belljar.isolated.dom")]?.pristine.refSymbol;
  const tag = (el) => String(el.tagName || "").toUpperCase();
  let active = doc.activeElement;
  for (let depth = 0; active && depth < 10; depth++) {
    const inner =
      (active.shadowRoot && active.shadowRoot.activeElement) ||
      (/^I?FRAME$/.test(tag(active)) && active.contentDocument && active.contentDocument.activeElement);
    if (!inner || inner === active) break;
    active = inner;
  }
  const describe = (el) =>
    tag(el) + "#" + (el.id || "") + "@" + (el.getAttribute("name") || "") + ":" + ((refs && el[refs]?.ref) || "");
  return {
    isLoading: doc.readyState === "loading",
    url: location.href,
    title: doc.title || "",
    activeElementDesc: active ? describe(active) : "",
    domDigest: [doc.querySelectorAll("*").length, text.length, text.slice(0, 120), text.slice(-120)].join(":"),
  };
})()`;

export interface SettlementOptions {
  readonly control: QuietBrowserControl;
  /** The tab the input went to. Another one may be in front by now. */
  readonly tab: string;
  readonly traffic: Traffic;
  readonly departure: Departure;
  readonly place: Place;
  /** The frame of another site that the step acts in. */
  readonly frameId?: string;
  readonly step: Contracts.ActionStep;
  readonly sent: Sent;
  readonly run: Pick<Contracts.BatchRunOptions, "settle" | "settleMaxMs">;
  readonly snapshot?: SnapshotSlot;
  /** What the step expects of the page was already so. */
  readonly wasMet: boolean;
  readonly downloadsBefore: number;
  /** How many network receipts there were. */
  readonly receiptsBefore: number;
}

export class Settlement {
  readonly #startedAt = performance.now();
  readonly #maxMs: number;
  readonly #deadline: number;
  readonly #isPatient: boolean;
  readonly #signals: readonly ((listener: () => void) => () => void)[];
  #heldBack?: string;
  /** Whose doing things on the page can be, as far as the page has said. */
  #doing?: Doing;
  #isStirred = false;
  /** Until then the page may still react to the input, whether somebody waits for it or not. */
  #noticedBy = 0;

  constructor(private readonly on: SettlementOptions) {
    this.#maxMs = on.run.settleMaxMs ?? DEFAULT_MAX_MS;
    this.#deadline = Date.now() + this.#maxMs;
    this.#isPatient = on.run.settle !== false;
    this.#signals = [on.traffic.onChange, on.departure.onChange];
    if (on.sent.opensTab) on.departure.expectTab();
    void on.sent.calm?.then((calm) => this.#learn(calm?.doing));
  }

  async settle(): Promise<StepResult> {
    const { step } = this.on;
    const result = await this.#judge();
    if ((step.op !== "click" && step.op !== "drag") || !this.#heldBack) return result;
    // Not a refusal: a listener on the window may have heard the press before it was kept from the rest of the page.
    const what = step.op === "click" ? "Click on" : "Drag of";
    const reason = `${what} ${describeTarget(step)} was held back: ${this.#heldBack}`;
    const outcome = "action_unknown_after_dispatch";
    return { effect: "unverifiable", evidence: { reason }, outcome, failure: reason, page: result.page };
  }

  #judge(): Promise<StepResult> {
    const { step } = this.on;
    if ("expect" in step && step.expect) return this.#settleExpected(step.expect);
    if (step.op === "drag") return this.#settleDrop();
    return step.op === "click" || step.op === "press" ? this.#settleActivation() : this.#settleChange();
  }

  // Looking

  /** Can it have come of our own input? If somebody else acted too, only what the page sent in our turn did. */
  #isOurs({ request }: Call): boolean {
    const { others } = this.#doing ?? {};
    const [own, their] = this.#msFromTurns(request);
    if (!others || own === undefined || their === undefined) return true;
    if (this.#isInTurn(request)) return true;
    if (this.#isBeforeInput(request)) return false;
    if (their <= CLOCK_MS) return false;
    // Chrome sends for a new document a little later than the page asks.
    const isDocument = request.type === "document";
    if (own < their && (isDocument ? own <= LATE_DOCUMENT_MS : this.#isInTime(request))) return true;
    return !others.length && (isDocument || this.#canFollow);
  }
  /** How far a request is from what our own input ran in the page, and from what that of others ran. */
  #msFromTurns({ sentAtMs: at }: Call["request"]): readonly number[] {
    const { spans, others } = this.#doing ?? {};
    if (!spans || !others || at === undefined) return [];
    const msFrom = ([from, to]: readonly [number, number]) => Math.max(0, from - at, at - to);
    return [spans, others.map(({ span }) => span)].map((all) => Math.min(...all.map(msFrom)));
  }
  /** The page had asked for it before our input reached it. */
  #isBeforeInput({ sentAtMs: at }: Call["request"]): boolean {
    const [first] = this.#doing?.spans[0] ?? [];
    return at !== undefined && first !== undefined && at < first - CLOCK_MS;
  }
  /** The page went elsewhere, and our input neither asked for that nor set anything in motion that could have. */
  get #isGoneByItself(): boolean {
    const { departure, frameId, sent } = this.on;
    if (departure.isEarly) return true;
    if (!departure.isGone) return false;
    // Whoever navigates from inside a frame of another site is not seen in the page around it.
    if (frameId !== undefined || sent.before.targetHasNativeAction) return false;
    // It was gone before it could be asked.
    if (!this.#doing) return !departure.isByInput;
    const { spans, leftAt, hasSubmitted } = this.#doing;
    // Asked to leave before anything of ours had come.
    if (!spans.length) return leftAt !== undefined;
    if (leftAt !== undefined && this.#isInTime({ sentAtMs: leftAt })) return false;
    return !hasSubmitted && !this.#canFollow;
  }
  #leftByItself(after: After): StepResult {
    const detail = `the page went elsewhere, and nothing shows that the ${this.on.step.op} made it`;
    return this.#unknown("left_by_itself", detail, after);
  }
  /** Sent while the page dealt with our own input, and not with that of others. */
  #isInTurn(request: Call["request"]): boolean {
    const [own = Number.POSITIVE_INFINITY, their = 0] = this.#msFromTurns(request);
    return own <= CLOCK_MS && own < their;
  }
  /** Before all was over that comes of our input without a trace. */
  #isInTime({ sentAtMs: at = 0 }: Pick<Call["request"], "sentAtMs">): boolean {
    const { spans = [], overAt } = this.#doing ?? {};
    const [first] = spans[0] ?? [];
    const [, last = Number.POSITIVE_INFINITY] = spans.at(-1) ?? [];
    return (
      first !== undefined && at >= first - CLOCK_MS && at <= (overAt ?? last + LATE_DOCUMENT_MS) + CLOCK_MS
    );
  }
  /** Our input has set something in motion, so that what comes later can be of it. */
  get #canFollow(): boolean {
    const { control, traffic } = this.on;
    // What the next document asks for says nothing about how it came to be there.
    const { sentAtMs: end = Number.POSITIVE_INFINITY } = this.#pageRequest?.request ?? {};
    const isAsking = ({ request }: Call) => (request.sentAtMs ?? 0) < end && this.#isInTime(request);
    return (
      this.#isStirred || control.targets.hasCompany || traffic.hasTalked || traffic.caused.some(isAsking)
    );
  }
  #learn(doing: Doing | null | undefined): void {
    if (!doing) return;
    this.#doing = doing;
    this.#isStirred ||= doing.mayFollow;
  }
  /** What others did, if they did anything. */
  get #meddling(): string | undefined {
    const [first, ...more] = new Set(this.#doing?.others.flatMap(({ what }) => what || []));
    return first && (more.length ? `${first}, and more` : first);
  }

  /** The step's own requests: those of the tab, and of its origin's API that the page does not make by itself. */
  #look(): Sight {
    const { traffic, sent, departure } = this.on;
    const { mainFrameId } = departure;
    const { before, isUnheard, frameId = this.on.frameId ?? mainFrameId } = sent;
    const { endedAtMs = Number.POSITIVE_INFINITY } = sent;
    const origin = URL.parse(before.url)?.origin;
    const sight: Sight = { open: [] };
    if (isUnheard) return sight;
    for (const call of traffic.caused) {
      if (!this.#isOurs(call)) continue;
      const { request, isQuiet } = call;
      const { answer, end, method } = request;
      const isApi = isData(call) && call.origin === origin;
      if (isQuiet || !(isApi || request.type === "document")) continue;
      const isOurs = [undefined, frameId, isApi ? undefined : mainFrameId].includes(request.frameId);
      if (!before.targetInSubframe && frameId && !isOurs) continue;
      const isLate = request.startedAtMs > endedAtMs + SAME_TURN_MS;
      const isKnown = before.ambientResourcePaths?.includes(call.origin + call.pathname);
      // Our click and somebody else's can send the same. Twice in one step then makes it no habit of the page.
      const isHabit = traffic.isHabit(call) && !(this.#meddling && this.#isInTurn(request));
      if (isApi && (isHabit || (isKnown && (isRead(method) || isLate)))) continue;
      // Chrome never tells the end of an answer that the page has not read when it leaves.
      const isLeft = this.on.departure.isGone && isApi && answer !== undefined;
      if (!end) {
        if (!isLeft) sight.open.push(call);
      } else if (end.error === READ_ONLY_EGRESS_BLOCKED) sight.isKept = true;
      else if (end.error && !end.isCanceled) sight.lost ??= call;
      if (!isApi || !answer) continue;
      if (answer.status >= 400) sight.rejected ??= call;
      else if (isDone(call) && answer.status < 300 && !(isRead(method) && isLate)) sight.answered ??= call;
    }
    return sight;
  }

  #hasDownload(): boolean {
    return this.on.traffic.downloads.count > this.on.downloadsBefore;
  }

  /** The network once `isEnough`, or as it is when time is up. */
  async #when(isEnough: (sight: Sight) => unknown, isPatient = this.#isPatient): Promise<Sight> {
    let sight = this.#look();
    const msLeft = () => {
      sight = this.#look();
      return isEnough(sight) ? 0 : Number.POSITIVE_INFINITY;
    };
    if (isPatient) await until(msLeft, this.#deadline, this.#signals);
    return sight;
  }

  /** Waits for whatever comes next. */
  async #next(deadline: number): Promise<void> {
    let looks = 0;
    await until(() => (looks++ ? 0 : Number.POSITIVE_INFINITY), deadline, this.#signals);
  }

  /** What the page shows now. Ends the watch, unless `keep` is set and nothing about the target changed yet. */
  async #read(keep = false): Promise<After> {
    const { place, departure, sent, snapshot } = this.on;
    if (departure.isGone) return this.#readNew();
    const slot = keep ? undefined : snapshot;
    if (slot) slot.isAsked = true;
    const kept = { keep, before: sent.before, focusCounts: this.#focusCounts };
    const lateMs = Math.max(0, this.#noticedBy - Date.now());
    const read = place.call(
      "settle",
      keep ? kept : { snapshot: slot?.wanted, lateMs, text: sent.isInEditor ? sent.text : undefined },
    );
    read.catch(ignored("settlement: page"));
    const leaving = new AbortController();
    const gone = until(
      () => (departure.isGone ? 0 : Number.POSITIVE_INFINITY),
      Number.POSITIVE_INFINITY,
      [departure.onChange],
      leaving.signal,
    );
    try {
      const after = await Promise.race([read, gone.then(() => undefined)]);
      if (after?.snapshot && slot) slot.taken = after.snapshot;
      this.#heldBack ??= after?.heldBack;
      this.#learn(after?.doing);
      return after ?? (await this.#readNew());
    } catch (error) {
      if (departure.isGone) return this.#readNew();
      if (this.on.frameId !== undefined) return this.#readFrame(this.on.frameId);
      return isReplaced(error) ? this.#readNew() : { ...NOWHERE };
    } finally {
      leaving.abort();
    }
  }

  /** What is in the frame once its document has gone. */
  async #readFrame(frameId: string): Promise<After> {
    const { control, place } = this.on;
    for (const deadline = Date.now() + READ_NEW_MS; Date.now() < deadline; await pause(RETRY_MS)) {
      if (!control.targets.hasFrame(frameId)) break;
      const after = await place.call("settle", {}).catch(ignored("settlement: frame"));
      if (after) return after;
    }
    return { ...NOWHERE };
  }

  /** The page the tab went to. */
  async #readNew(): Promise<After> {
    const { control, departure } = this.on;
    await departure.arrive(Math.min(ARRIVAL_MS, Math.max(RETRY_MS, this.#deadline - Date.now())));
    for (const deadline = Date.now() + READ_NEW_MS; Date.now() < deadline; await pause(RETRY_MS)) {
      try {
        const { isLoading, ...page } = await control.evaluateIsolated<
          Pick<After, "url" | "title" | "activeElementDesc" | "domDigest"> & { isLoading: boolean }
        >(READ_NEW);
        if (!isLoading || departure.isReady) return { ...NOWHERE, ...page };
      } catch (error) {
        if (!isReplaced(error)) break;
      }
    }
    return { ...NOWHERE, url: departure.url };
  }

  // Comparing

  /** Where the focus is says something about a key, or a click into a field. */
  get #focusCounts(): boolean {
    return this.on.step.op === "press" || this.on.sent.before.targetEditable;
  }

  #evidence(after: After, known: Contracts.ActionEvidence = {}): Contracts.ActionEvidence {
    const { before } = this.on.sent;
    const { hit } = before;
    const urlChanged = after.url !== "" && after.url !== before.url;
    const { targetValue: value, targetChecked = before.targetChecked } = after;
    return defined({
      valueReadback: value !== undefined && before.targetIsPassword ? "[REDACTED]" : value,
      checkedFlipped: before.targetIsCheckboxLike ? targetChecked !== before.targetChecked : undefined,
      urlChanged,
      domMutated: after.persistentDomChanged === true || (!after.observerPresent && urlChanged),
      focusChanged: after.activeElementDesc !== "" && after.activeElementDesc !== before.activeElementDesc,
      hit,
      ...known,
    });
  }
  #isValueChanged({ targetValue }: After): boolean {
    return targetValue !== undefined && targetValue !== this.on.sent.before.targetValue;
  }
  /** The target itself is not what it was. */
  #isTargetChanged(after: After): boolean {
    if (this.#doing?.others.some(({ isOnTarget }) => isOnTarget)) return false;
    const { checkedFlipped, focusChanged } = this.#evidence(after);
    return (
      checkedFlipped === true || this.#isValueChanged(after) || (focusChanged === true && this.#focusCounts)
    );
  }
  /** The input itself changed the address, and not a page that does so all the time. */
  #isTaken(after: After): boolean {
    const { traffic, sent } = this.on;
    const { ambientNavSeen, targetIsAnchorLink, url } = sent.before;
    const isOwnDoing = traffic.changesOwnAddress || ambientNavSeen;
    const isNew = after.url !== "" && after.url !== url;
    return isNew && !isOwnDoing && (after.urlChangedInInputTurn || targetIsAnchorLink) === true;
  }

  /**
   * The page answered the input with an `alert`. A `confirm` or a `prompt` only asks: the answer, above all the usual
   * no, does not show that anything was done, and neither does an alert that comes with one ("Cancelled").
   */
  #hasAlerted({ doing }: After): boolean {
    const { control, tab } = this.on;
    const raised = control.dialogs.answeredOn(tab).filter(({ openedAtMs, timestampMs }) =>
      // Of a dialog only the millisecond is known.
      doing?.spans.some(([start, end]) => openedAtMs >= Math.floor(start) && timestampMs < Math.floor(end)),
    );
    return raised.length > 0 && raised.every(({ type }) => type === "alert");
  }

  // Answering

  #result(
    effect: Contracts.ActionEffect,
    after: After,
    evidence: Contracts.ActionEvidence,
    more: Pick<StepResult, "outcome" | "failure"> = {},
  ): StepResult {
    const { value, rerenderSurvived } = this.on.sent;
    const { url, title } = after;
    const settledMs = this.#isPatient ? Math.round(performance.now() - this.#startedAt) : undefined;
    const page = title === undefined || this.#isInFrame ? undefined : { url, title };
    return {
      effect,
      evidence: this.#evidence(after, evidence),
      value,
      rerenderSurvived,
      page,
      settledMs,
      ...more,
    };
  }

  /** It may have happened, so repeating it could do it twice. */
  #unknown(reason: string, detail: string, after: After): StepResult {
    const known = { urlChanged: false, domMutated: false, reason };
    const failure = `${reason}: ${detail}`;
    return this.#result("unverifiable", after, known, { outcome: "action_unknown_after_dispatch", failure });
  }
  #lost({ request, url }: Call, after: After): StepResult {
    const why = request.end?.error ?? "loading_failed";
    return this.#unknown("lost_reply", `${request.method} ${url} failed (${why})`, after);
  }
  #unanswered({ length }: readonly Call[], after: After): StepResult {
    const detail = `${length} destination request(s) still in flight after ${this.#maxMs}ms`;
    return this.#unknown("in_flight_timeout", detail, after);
  }
  #nothing(after: After): StepResult {
    const known = { urlChanged: false, domMutated: false, reason: "no_observable_state_change" };
    return this.#result("suspected_noop", after, known);
  }
  /** The server said no, or was never asked. The page may show something else for a while. */
  #refused(after: After, reason: string, rejected?: Call): StepResult {
    const domMutated = after.totalMutations > 0 || (after.causalMutations ?? 0) > 0;
    const serverRejected = rejected && observed(rejected);
    return this.#result(domMutated ? "partial" : "suspected_noop", after, {
      domMutated,
      serverRejected,
      reason,
    });
  }

  /** What happened in a frame does not say where the page is. */
  get #isInFrame(): boolean {
    return this.on.frameId !== undefined && !this.on.departure.isGone;
  }
  /** The step's request for another page in this tab, or in the frame it acts in. */
  get #pageRequest(): Call | undefined {
    const { departure, frameId, traffic } = this.on;
    const { mainFrameId } = departure;
    const wanted = departure.isGone ? mainFrameId : (frameId ?? mainFrameId);
    return traffic.caused.findLast(
      ({ request }) => request.type === "document" && (request.frameId ?? mainFrameId) === wanted,
    );
  }
  /** The document in the frame has gone, and what was watched with it. The frame may be gone too. */
  #isFrameReplaced({ observerPresent, url }: After): boolean {
    const { control, frameId } = this.on;
    return frameId !== undefined && !observerPresent && (url !== "" || !control.targets.hasFrame(frameId));
  }

  /** The session may not reach the page that the step went for. The request never left. */
  #refusedPage(): ((after: After) => StepResult) | undefined {
    const page = this.#pageRequest;
    const { control, receiptsBefore } = this.on;
    const { items } = control.log.receipts.since(receiptsBefore);
    const { blockedReason: reason } =
      items.findLast(
        ({ origin, status = 0, blockedReason }) =>
          origin === page?.origin && blockedReason && !blockedReason.startsWith("net::") && status < 500,
      ) ?? {};
    if (!page || !reason) return undefined;
    const { url } = page;
    const failure = formatEgressRefusedMessage(url, reason);
    const more = { outcome: isDnsFailure(reason) ? "action_failed" : "egress_refused", failure } as const;
    const at = this.#isInFrame ? undefined : { url, title: "" };
    return (after) => ({ ...this.#result("refused", after, { reason }, more), page: at });
  }

  // Clicks and keys, which may do anything

  async #settleActivation(): Promise<StepResult> {
    const { sent, step, departure, traffic } = this.on;
    const { targetIsCheckboxLike, targetEditable } = sent.before;
    if (sent.isUnheard || !this.#isPatient) return this.#conclude();
    this.#noticedBy = Date.now() + Math.min(this.#maxMs, sent.opensTab ? NEW_TAB_MS : NOTICE_MS);
    let isAsked = this.#maxMs <= CALM_MS;
    const showsItself = targetIsCheckboxLike || targetEditable || step.op === "press";
    let seen = 0;
    let wasLeaving = false;
    for (;;) {
      // The page can say it only as long as it is there.
      const isNews = departure.isLeaving && !wasLeaving && this.#doing?.leftAt === undefined;
      wasLeaving ||= departure.isLeaving;
      const isUnclear = !this.#doing || traffic.caused.some((call) => !this.#isOurs(call));
      if (isNews || (isUnclear && traffic.caused.length)) await this.#ask();
      const { open, lost, isKept, rejected, answered } = this.#look();
      const isBusy = open.length > 0 || departure.isLeaving;
      if (lost || isKept || rejected || departure.isGone || departure.opened) break;
      if (this.#hasDownload() || (answered && !isBusy)) break;
      // Some things show at once, and then nobody has to wait: the target itself, or a new address.
      const toSee = Number(showsItself) + Number(departure.hasNewAddress);
      if (!isBusy && toSee > seen) {
        seen = toSee;
        const after = await this.#read(true);
        const { open: started, ...meanwhile } = this.#look();
        // Of a form sent in a frame the first word comes later than this look, and not from the page itself.
        const isSending = this.on.frameId !== undefined && after.submitEventFired === true;
        const isQuiet =
          !isSending && !started.length && !departure.isLeaving && !Object.values(meanwhile).some(Boolean);
        if (isQuiet && !sent.opensTab && this.#isTargetChanged(after))
          return this.#result("confirmed", after, {});
        if (isQuiet && this.#isTaken(after)) break;
      }
      if (!isBusy && !isAsked) {
        isAsked = true;
        if (await this.#isOver()) break;
        continue;
      }
      const deadline = isBusy ? this.#deadline : this.#noticedBy;
      if (Date.now() >= deadline) break;
      await this.#next(deadline);
    }
    return this.#conclude();
  }

  /** Whether the page has shown what it had to show. What nobody can see it wait for counts as a no. */
  async #isOver(): Promise<boolean> {
    const { control, traffic, departure, place, sent } = this.on;
    const isAlone = () =>
      traffic.isSilent &&
      !departure.isLeaving &&
      !departure.isOpening &&
      !sent.opensTab &&
      !control.targets.hasCompany &&
      place.frameIndex === undefined;
    if (!isAlone()) return false;
    const calm = await (sent.calm
      ? Promise.race([sent.calm, pause(CALM_MS + CLICK_SEEN_MS).then(() => undefined)])
      : place.call("isOver", { calmMs: CALM_MS }).catch(ignored("settlement: still going")));
    this.#learn(calm?.doing);
    return calm?.isOver === true && isAlone();
  }

  /** Asks the page whose doing things can be, before it is gone. */
  async #ask(): Promise<void> {
    const { departure, place } = this.on;
    const gone = until(() => (departure.isGone ? 0 : Number.POSITIVE_INFINITY), this.#deadline, [
      departure.onChange,
    ]).then(() => undefined);
    const asked = place.call("doing").catch(ignored("settlement: doing"));
    this.#learn(await Promise.race([asked, gone]));
  }
  /** Something that can only have come of our own input. */
  #isShown(after: After, answered?: Call): boolean {
    const isChanged = after.persistentDomChanged === true || after.urlChangedInInputTurn === true;
    return answered !== undefined || isChanged || this.#isTargetChanged(after) || this.#hasAlerted(after);
  }
  get #isOfAnotherLink(): boolean {
    const { targetIsAnchorLink, targetHasInlineHandler } = this.on.sent.before;
    return this.on.departure.reason === "anchorClick" && !targetIsAnchorLink && !targetHasInlineHandler;
  }
  #cutShort(after: After): StepResult {
    const detail = `${this.#meddling} while the ${this.on.step.op} was going on, and the page got no click of ours`;
    return this.#unknown("click_cut_short", detail, after);
  }
  #meddled(after: After): StepResult {
    const detail = `${this.#meddling} meanwhile, so nobody can tell whether the ${this.on.step.op} did anything`;
    return this.#unknown("others_acted", detail, after);
  }

  async #conclude(): Promise<StepResult> {
    const { sent, step, departure } = this.on;
    const after = await this.#read();
    // A field takes the focus without anybody listening.
    if (sent.isUnheard && this.#isTargetChanged(after)) return this.#result("confirmed", after, {});
    if (sent.isUnheard) return this.#nothing(after);
    if (this.#doing?.isCutShort) return this.#cutShort(after);
    const { open, lost, isKept, rejected, answered } = this.#look();
    const refusal = this.#refusedPage();
    if (refusal) return refusal(after);
    // In the place of a page that did not come Chrome shows one of its own.
    const isErrorPage = after.url.startsWith("chrome-error:");
    if (lost && (!departure.isGone || isErrorPage)) return this.#lost(lost, after);
    if (isKept) {
      const failure = "The session may only read, so what this step wanted to send never left the browser";
      const kept = this.#refused(after, READ_ONLY_EGRESS_BLOCKED);
      return { ...kept, outcome: "egress_refused", failure };
    }
    if (rejected) return this.#refused(after, "server_rejected", rejected);
    if (this.#isGoneByItself && !answered) return this.#leftByItself(after);
    const page = this.#pageRequest;
    const isReplaced = departure.isGone || this.#isFrameReplaced(after);
    if (this.#meddling && (isReplaced ? !page || !this.#isOurs(page) : !this.#isShown(after, answered)))
      return this.#meddled(after);
    if (departure.isGone && !this.#doing && this.#isOfAnotherLink) {
      const detail = `the page followed a link that the ${step.op} was not on, and was gone before it could say why`;
      return this.#unknown("others_acted", detail, after);
    }
    if (isReplaced) {
      const isError = (this.#pageRequest?.request.answer?.status ?? 0) >= 400;
      return isError
        ? this.#result("suspected_noop", after, { domMutated: true, reason: "nav_server_rejected" })
        : this.#result("confirmed", after, { domMutated: true });
    }
    if (this.#hasDownload() || departure.opened) return this.#result("confirmed", after, {});
    if (open.length && Date.now() >= this.#deadline) return this.#unanswered(open, after);
    if (answered)
      return this.#result("confirmed", after, { domMutated: true, requestMatched: observed(answered) });
    const urlChanged = this.#isTaken(after);
    const alertRaised = this.#hasAlerted(after) || undefined;
    if (alertRaised || urlChanged || after.persistentDomChanged || this.#isTargetChanged(after))
      return this.#result("confirmed", after, { urlChanged, alertRaised });
    if (await this.#isUnheard(after)) return this.#nothing(after);
    const detail = `the ${step.op} was sent, but nothing on the page or the network shows what it did`;
    return this.#unknown("unconfirmed_handler_activity", detail, after);
  }

  /** Whether nothing on the page can have noticed: a key nobody listens for, or a form the browser did not send. */
  async #isUnheard({ invalidEventFired, submitEventFired }: After): Promise<boolean> {
    const { control, step, sent } = this.on;
    const { targetIsFormSubmit, targetHasInlineHandler, targetHasNativeAction } = sent.before;
    if (targetHasInlineHandler) return false;
    if (step.op === "press")
      return !targetHasNativeAction && (await isHeard(control, "press")).isHeard === false;
    const isHeldBack = targetIsFormSubmit && invalidEventFired && !submitEventFired && sent.point;
    return Boolean(isHeldBack) && (await isHeard(control, "blocked_submit", sent.point)).isHeard === false;
  }

  // Everything else, which shows in the target

  /** What was dropped glides to its place, or back, and a server may say later that it cannot stay there. */
  async #settleDrop(): Promise<StepResult> {
    const { place, traffic, departure } = this.on;
    const rest = () => {
      const timeoutMs = Math.min(GLIDE_MS, Math.max(1, this.#deadline - Date.now()));
      const still = place.call("rest", { timeoutMs }).catch(ignored("settlement: rest"));
      const gone = until(() => (departure.isGone ? 0 : Number.POSITIVE_INFINITY), this.#deadline, [
        departure.onChange,
      ]);
      return Promise.race([still, gone]);
    };
    if (this.#isPatient) await rest();
    const asked = traffic.caused.length;
    await this.#when((sight) => sight.lost || !sight.open.some(isData));
    if (this.#isPatient && (asked || traffic.caused.length)) await rest();
    return this.#settleChange();
  }

  async #settleChange(): Promise<StepResult> {
    const { departure, traffic, sent, step } = this.on;
    if (traffic.caused.length) await this.#ask();
    const { open, lost } = await this.#when(
      (sight) => sight.lost || !sight.open.some(isData),
      this.#isPatient && step.op !== "eval",
    );
    const after = this.#seen() ?? (await this.#read());
    // By now the page has said whose doing it was.
    const { rejected, answered } = this.#look();
    if (lost && !departure.isGone) return this.#lost(lost, after);
    const unanswered = open.filter(isData);
    if (unanswered.length && Date.now() >= this.#deadline) return this.#unanswered(unanswered, after);
    const isTraffic =
      answered !== undefined ||
      traffic.caused.some(
        (call) =>
          !call.isQuiet &&
          this.#isOurs(call) &&
          isDone(call) &&
          (call.request.type === "document" || (step.op === "eval" && isData(call))),
      );
    const isMoved = after.url !== "" && after.url !== sent.before.url && !this.#isGoneByItself;
    const isRedrawn =
      after.domDigest !== "" && sent.before.domDigest !== "" && after.domDigest !== sent.before.domDigest;
    const domMutated =
      after.isArranged ??
      (after.observerPresent ? after.causalMutations !== 0 : isRedrawn || isMoved || isTraffic);
    const { effect, reason, failure } = this.#judgeChange(after, isMoved || domMutated, isTraffic);
    const isState = step.op === "fill" || step.op === "type" || step.op === "select" || sent.scrollChanged;
    if (this.#meddling && effect === "confirmed" && !isState && !this.#isShown(after, answered))
      return this.#meddled(after);
    if (failure)
      return this.#result(effect, after, { domMutated, reason }, { outcome: "action_failed", failure });
    if (!rejected) return this.#result(effect, after, { domMutated, reason });
    const serverRejected = observed(rejected);
    return effect === "confirmed"
      ? this.#result("partial", after, { domMutated, serverRejected, reason: "server_rejected" })
      : this.#result(effect, after, { domMutated, serverRejected, reason });
  }

  /** What the input itself brought back, if the page has done nothing since that would need another look. */
  #seen(): After | undefined {
    const { departure, place, sent, snapshot, traffic } = this.on;
    if (!sent.after || snapshot || !traffic.isSilent || departure.isLeaving) return undefined;
    // Chrome runs this before anything the next step sends.
    place.call("disconnect").catch(ignored("settlement: watch"));
    return sent.after;
  }

  #judgeChange(
    after: After,
    isChanged: boolean,
    isTraffic: boolean,
  ): Pick<StepResult, "effect" | "failure"> & { reason?: string } {
    const { step, sent } = this.on;
    const { op } = step;
    const { targetValue: value } = after;
    const noop = (reason: string) =>
      sent.before.isOpaque
        ? ({ effect: "unverifiable", reason: "in_frame_of_another_site" } as const)
        : ({ effect: "suspected_noop", reason } as const);
    const isConfirmed = { effect: "confirmed" } as const;
    const hasChanged = isChanged || isTraffic;
    switch (op) {
      case "fill":
      case "type":
      case "select": {
        const { text } = sent;
        const isThere =
          text !== undefined &&
          (op === "type" ? !text || (this.#isValueChanged(after) && value?.endsWith(text)) : value === text);
        if (isThere) return isConfirmed;
        // Such as words in a field for numbers.
        if (op === "fill" && text && value === "")
          return {
            effect: "refused",
            reason: "value_unchanged",
            failure: "The field took nothing and is empty",
          };
        if (sent.isInEditor && text && value && this.#isValueChanged(after)) {
          const { reason, isCut } = describeMissing(text, value);
          const detail =
            "secret" in step && step.secret ? "the editor does not show all of the secret" : reason;
          // Nobody can say more of what is out of view.
          return isCut
            ? { effect: "unverifiable", reason: `text_out_of_view: ${detail}` }
            : { effect: "partial", reason: `text_missing: ${detail}` };
        }
        const isSelect = op === "select";
        if (this.#isValueChanged(after))
          return { effect: "partial", reason: isSelect ? "selection_partial" : "value_transformed" };
        // A rich editor keeps its text elsewhere, and a field may be gone with the page.
        if (isChanged && (op !== "fill" || value === undefined)) return isConfirmed;
        return noop(isSelect ? "selection_unchanged" : "value_unchanged");
      }
      case "drag":
        if (hasChanged || this.#isValueChanged(after) || this.#hasAlerted(after)) return isConfirmed;
        // Something else has changed, or there was nothing to look at, as in a frame of another site.
        return after.persistentDomChanged || after.isArranged === undefined
          ? { effect: "unverifiable", reason: "nothing_moved" }
          : noop("nothing_moved");
      case "upload":
        return this.#isValueChanged(after) || hasChanged ? isConfirmed : noop("file_input_unchanged");
      case "scroll":
        return sent.scrollChanged || hasChanged ? isConfirmed : noop("scroll_position_unchanged");
      default:
        // Most of what the pointer passes over does nothing, and a script may only have looked.
        return hasChanged ? isConfirmed : { effect: "unverifiable" };
    }
  }

  // What the caller said would happen

  async #settleExpected(expect: Contracts.ActionExpectation): Promise<StepResult> {
    const { traffic, sent, wasMet } = this.on;
    const { request, urlContains, textContains } = expect;
    let answered: Call | undefined;
    if (request) {
      const find = () =>
        findExpected(
          request,
          traffic.caused.filter((call) => this.#isOurs(call)),
        );
      const isDecided = ({ lost, answered, rejected }: Match) => lost ?? answered ?? rejected;
      const msLeft = () => (isDecided(find()) ? 0 : Number.POSITIVE_INFINITY);
      let match: Match;
      do {
        await until(msLeft, this.#deadline, this.#signals);
        // It may have been somebody else's, and the page knows that.
        if (traffic.caused.length) await this.#ask();
        match = find();
      } while (!isDecided(match) && Date.now() < this.#deadline);
      const { lost, rejected, open, closest } = match;
      answered = match.answered;
      if (lost) return this.#lost(lost, await this.#read());
      if (!answered && rejected) return this.#unmet(expect, await this.#read(), rejected, true);
      if (!answered && open.length) return this.#unanswered(open, await this.#read());
      if (!answered) return this.#unmet(expect, await this.#read(), closest);
    }
    if (urlContains !== undefined || textContains !== undefined) {
      const isShown = await this.#untilShown(expect);
      // A page often shows success before the server had its say.
      const { lost, open } = request
        ? { lost: undefined, open: [] }
        : await this.#when((sight) => !isShown || sight.lost || !sight.open.some(isData), true);
      if (lost && !this.on.departure.isGone) return this.#lost(lost, await this.#read());
      const waiting = isShown ? open.filter(isData) : open;
      if (waiting.length) return this.#unanswered(waiting, await this.#read());
      if (!isShown) return this.#unmet(expect, await this.#read());
    }
    const after = await this.#read();
    if (this.#doing?.isCutShort) return this.#cutShort(after);
    if (this.#isGoneByItself && !answered) return this.#leftByItself(after);
    if (this.#meddling && !this.#isShown(after, answered)) return this.#meddled(after);
    const domMutated = answered !== undefined || after.totalMutations > 0 || after.url !== sent.before.url;
    const requestMatched = answered && observed(answered);
    const rejected = request ? undefined : this.#look().rejected;
    if (rejected)
      return this.#result("partial", after, {
        domMutated,
        requestMatched,
        serverRejected: observed(rejected),
        reason: "server_rejected",
      });
    const reason = wasMet ? "expect_held_before_action" : undefined;
    return this.#result(wasMet ? "unverifiable" : "confirmed", after, { domMutated, requestMatched, reason });
  }

  /** Until the page shows it, time is up, or a request failed that it may have waited for. */
  async #untilShown({ request, urlContains, textContains }: Contracts.ActionExpectation): Promise<boolean> {
    const { place, departure } = this.on;
    for (let left = this.#maxMs; left > 0; left = this.#deadline - Date.now()) {
      const { isGone } = departure;
      if (isGone) await departure.arrive(left);
      const over = new AbortController();
      const hasFailed = () => !request && !departure.isGone && this.#look().lost !== undefined;
      const interrupted = until(
        () => (hasFailed() || departure.isGone !== isGone ? 0 : Number.POSITIVE_INFINITY),
        this.#deadline,
        this.#signals,
        over.signal,
      );
      const asked = { urlContains, textContains, timeoutMs: Math.max(1, this.#deadline - Date.now()) };
      const shown = place.call("waitPredicate", asked).then(({ matched, doing }) => {
        this.#learn(doing);
        // It is on its way to where that may be.
        return doing ? undefined : matched;
      }, ignored("settlement: expectation"));
      const isShown = await Promise.race([shown, interrupted.then(() => undefined)]);
      over.abort();
      if (typeof isShown === "boolean") return isShown;
      if (hasFailed()) return false;
      await pause(RETRY_MS);
    }
    return false;
  }

  #unmet(expect: Contracts.ActionExpectation, after: After, closest?: Call, isRejected = false): StepResult {
    const expected = describeExpectation(expect);
    const { method = "", answer } = closest?.request ?? {};
    const status = answer?.status;
    const reason = isRejected ? "server_rejected" : "expect_unmet";
    const detail = isRejected
      ? `${method} ${closest?.url} returned ${status} (expected ${expected})`
      : `${expected} not observed within ${this.#maxMs}ms`;
    return this.#result(
      "suspected_noop",
      after,
      {
        serverRejected: isRejected && closest ? observed(closest) : undefined,
        expectMiss: { expected, closestRequest: closest && { method, url: closest.url, status } },
        reason,
      },
      { failure: `${reason}: ${detail}` },
    );
  }
}

/** What is known of a page that did not answer. */
const NOWHERE: After = {
  url: "",
  activeElementDesc: "",
  totalMutations: 0,
  domDigest: "",
  observerPresent: false,
};
