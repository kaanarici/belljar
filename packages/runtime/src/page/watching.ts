// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Watches one step: what the input sets off, and the page's own turn in which that happens.
import { ownerDocOf, rootElementOf, rootOf } from "@belljar/engine/page";
import { type ChangeLog, takeDown } from "./changes.ts";
import type { Drag } from "./drag.ts";
import { habits } from "./habits.ts";
import { describeOther, type Other, type Ownership } from "./ownership.ts";
import { endStir, ownTimeout, type Pending, pageIds } from "./pending.ts";
import { PRESS_EVENTS, type Press } from "./press.ts";

/** One step, from right before its input until the page has been looked at after it. */
export interface Watched extends ChangeLog, Pending {
  targetEl: Element | null;
  readonly target: string | null;
  readonly expectedSnapshotId: number | null;
  readonly targetRoot: Node;
  readonly targetDoc: Document;
  /** Keeps the press from the page if the target has lost its place. */
  readonly press?: Press;
  urlChangedInInputTurn: boolean;
  invalidEventFired: boolean;
  submitEventFired: boolean;
  /** Tells our input from that of others. Without it all input is taken for ours. */
  readonly owner?: Ownership;
  /** What others did. A person's click has several events, and only the first says what it was. */
  readonly others: Other[];
  /**
   * When the page's handlers of each of our input events ran. A page does one thing at a time and a dialog stops it, so a
   * dialog within such a span was theirs.
   */
  readonly inputSpans: [from: number, to: number][];
  /** Its text is to be replaced as a whole, so that is what gets looked at. */
  isEditor?: boolean;
  /** When something in the page asked for another document, as a time of day. */
  leftAt?: number;
  /** Called then, or when nobody watches any more. */
  readonly onLeaving: Set<() => void>;
  /** Called once all clicks of the step have come, and the page has dealt with them. */
  readonly onDone: Set<() => void>;
  /** When all was over that came of our last input without a trace, as a time of day. */
  turnOverAt?: number;
  /** What canvases showed before. */
  paint?: ReadonlyMap<HTMLCanvasElement, number | null>;
  drag?: Drag;
  stop: () => void;
}
export type Wanted = Partial<Pick<Watched, "target" | "expectedSnapshotId" | "press" | "owner">>;

let watched: Watched | null = null;
export const current = (): Watched | null => watched;
export function stopWatching(): void {
  for (const tell of watched?.onLeaving ?? []) tell();
  watched?.stop();
  watched = null;
}

const TURN_EVENTS = [
  ...["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "auxclick", "contextmenu"],
  ...["dragstart", "drop", "keydown", "keyup", "input", "change", "submit", "invalid"],
];
/** One message can bring about the next. */
const ECHOES = 3;
const EVERYTHING = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeOldValue: true,
  characterData: true,
  characterDataOldValue: true,
};

/** Finer than `Date.now()`, unless the clock was set since the page began. */
function timeOfDay(): number {
  const [fine, coarse] = [performance.timeOrigin + performance.now(), Date.now()];
  return Math.abs(fine - coarse - 0.5) < 1 ? fine : coarse;
}

/** Follows the input through the page, until what this returns is called. */
function followInput(state: Watched, observer: MutationObserver, docs: ReadonlySet<Document>) {
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  let urlBefore = location.href;
  /** Whose turn it is. Undefined while the page is on its own. */
  const turn: { isOwn?: boolean } = {};
  const endMarks: (() => void)[] = [];
  const noteDone = () => {
    if (state.owner?.isDone) for (const tell of state.onDone) tell();
  };
  // Every node on the way of the event notes the end once the page's own listeners there are done, so that it counts
  // even if one of them stops the event.
  const spanOf = (event: Event) => {
    const span: [number, number] = [timeOfDay(), timeOfDay()];
    const mark = (seen: Event) => {
      if (seen !== event) return;
      span[1] = timeOfDay();
      // Not by a timer: Chrome draws a frame before it runs one, and somebody waits for this.
      if (seen.currentTarget === window) noteDone();
    };
    for (const node of event.composedPath()) {
      node.addEventListener(event.type, mark);
      endMarks.push(() => node.removeEventListener(event.type, mark));
    }
    return span;
  };
  const endTurn = () => {
    clearTimeout(turnTimer);
    if (turn.isOwn === undefined) return;
    const records = observer.takeRecords();
    if (records.length) takeDown(state, records, turn.isOwn);
    if (turn.isOwn && location.href !== urlBefore) state.urlChangedInInputTurn = true;
    if (turn.isOwn) waitForEcho();
    if (turn.isOwn) noteDone();
    turn.isOwn = undefined;
  };
  let echoes = 0;
  /** A page may go on by a message to itself, which nothing shows. One of ours gets there after it. */
  const waitForEcho = () => {
    const own = ++echoes;
    let left = ECHOES;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      if (own !== echoes) return port1.close();
      left -= 1;
      if (left) return port2.postMessage(0);
      port1.close();
      endStir(state);
      state.turnOverAt = timeOfDay();
    };
    port2.postMessage(0);
  };
  const onInput = (event: Event) => {
    const { type, isTrusted } = event;
    if (type === "submit") state.submitEventFired = true;
    if (!isTrusted) return;
    const isOwn = state.owner?.isOwn(event, turn.isOwn !== undefined) ?? true;
    if (type === "invalid") state.invalidEventFired = true;
    if (turn.isOwn !== isOwn) endTurn();
    const span = spanOf(event);
    if (isOwn) {
      state.inputSpans.push(span);
      state.stirFrom ??= pageIds();
      state.turnOverAt = undefined;
      echoes += 1;
    } else {
      const isOnTarget = state.targetEl !== null && event.composedPath().includes(state.targetEl);
      const isPress = type === "pointerdown";
      const isNew = isPress || type === "keydown";
      state.others.push({ what: isNew ? describeOther(event) : "", span, isOnTarget, isPress });
    }
    if (turn.isOwn === undefined) urlBefore = location.href;
    turn.isOwn = isOwn;
    clearTimeout(turnTimer);
    turnTimer = ownTimeout(endTurn, 0);
  };
  const { press } = state;
  // On the window, before every listener the page has further in.
  const views = press ? [...docs].flatMap(({ defaultView }) => defaultView ?? []) : [];
  const listen = (change: "addEventListener" | "removeEventListener") => {
    for (const doc of docs) for (const type of TURN_EVENTS) doc[change](type, onInput, true);
    for (const view of views)
      for (const type of PRESS_EVENTS) if (press) view[change](type, press.handle, true);
  };
  /** Told in the page the moment that it happens. The request may go out a good while later. */
  const onLeave = ({ destination }: NavigateEvent) => {
    if (destination.sameDocument) return;
    state.leftAt ??= timeOfDay();
    for (const tell of state.onLeaving) tell();
  };
  window.navigation?.addEventListener("navigate", onLeave);
  listen("addEventListener");
  const stop = () => {
    echoes += 1;
    window.navigation?.removeEventListener("navigate", onLeave);
    for (const forget of endMarks.splice(0)) forget();
    listen("removeEventListener");
    clearTimeout(turnTimer);
  };
  return { turn, stop };
}

/** Starts watching. What was watched before is over. */
export function startWatching(el: Element | null, wanted: Wanted = {}): Watched {
  const layout = habits();
  stopWatching();
  const targetDoc = (el && ownerDocOf(el)) || document;
  const state: Watched = {
    targetEl: el,
    target: wanted.target ?? null,
    expectedSnapshotId: wanted.expectedSnapshotId ?? null,
    targetRoot: el ? rootOf(el) : document,
    targetDoc,
    press: wanted.press,
    owner: wanted.owner,
    others: [],
    onLeaving: new Set(),
    onDone: new Set(),
    mutTrack: new Map(),
    totalMutations: 0,
    causalMutations: 0,
    changedAt: 0,
    urlChangedInInputTurn: false,
    invalidEventFired: false,
    submitEventFired: false,
    inputSpans: [],
    ids: pageIds(),
    hasStirred: false,
    timelineAt: document.timeline?.currentTime ?? 0,
    stop: () => {},
  };
  const observer = new MutationObserver((records) => takeDown(state, records, input.turn.isOwn === true));
  const input = followInput(state, observer, new Set([document, targetDoc]));
  state.stop = () => {
    observer.disconnect();
    input.stop();
  };
  layout.actionActive = true;
  const roots = new Set<Node | null>([rootElementOf(document)]);
  if (state.targetRoot !== document) roots.add(state.targetRoot);
  if (targetDoc !== document) roots.add(rootElementOf(targetDoc));
  for (const root of roots) if (root) observer.observe(root, EVERYTHING);
  watched = state;
  return state;
}
