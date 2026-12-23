// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Watches one step: what the input sets off, and the page's own turn in which that happens.
import { ownerDocOf, rootElementOf, rootOf } from "@belljar/engine/page";
import { type ChangeLog, takeDown } from "./changes.ts";
import type { Drag } from "./drag.ts";
import { habits } from "./habits.ts";
import { nextIds, ownTimeout, type Pending } from "./pending.ts";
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
  /**
   * When the page's handlers of each input event ran. A page does one thing at a time and a dialog stops it, so a
   * dialog within such a span was theirs.
   */
  readonly inputSpans: [from: number, to: number][];
  /** What canvases showed before. */
  paint?: ReadonlyMap<HTMLCanvasElement, number | null>;
  drag?: Drag;
  stop: () => void;
}
export type Wanted = Partial<Pick<Watched, "target" | "expectedSnapshotId" | "press">>;

let watched: Watched | null = null;
export const current = (): Watched | null => watched;
export function stopWatching(): void {
  watched?.stop();
  watched = null;
}

const TURN_EVENTS = [
  ...["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "auxclick", "contextmenu"],
  ...["dragstart", "drop", "keydown", "keyup", "input", "change", "submit", "invalid"],
];
const EVERYTHING = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeOldValue: true,
  characterData: true,
  characterDataOldValue: true,
};

/** Follows the input through the page, until what this returns is called. */
function followInput(state: Watched, observer: MutationObserver, docs: ReadonlySet<Document>) {
  let turn = 0;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  let urlBefore = location.href;
  const inTurn = { is: false };
  const endMarks: (() => void)[] = [];
  // Every node on the way of the event notes the end once the page's own listeners there are done, so that it counts
  // even if one of them stops the event.
  const noteSpan = (event: Event) => {
    const span: [number, number] = [Date.now(), Date.now()];
    state.inputSpans.push(span);
    const mark = (seen: Event) => {
      if (seen === event) span[1] = Date.now();
    };
    for (const node of event.composedPath()) {
      node.addEventListener(event.type, mark);
      endMarks.push(() => node.removeEventListener(event.type, mark));
    }
  };
  const endTurn = () => {
    const records = observer.takeRecords();
    if (records.length) takeDown(state, records, true);
    if (location.href !== urlBefore) state.urlChangedInInputTurn = true;
    inTurn.is = false;
  };
  const onInput = (event: Event) => {
    const { type, isTrusted } = event;
    if (type === "submit") state.submitEventFired = true;
    if (!isTrusted) return;
    if (type === "invalid") state.invalidEventFired = true;
    noteSpan(event);
    if (!inTurn.is) urlBefore = location.href;
    inTurn.is = true;
    const own = ++turn;
    clearTimeout(turnTimer);
    turnTimer = ownTimeout(state, () => turn === own && endTurn(), 0);
  };
  const { press } = state;
  // On the window, before every listener the page has further in.
  const views = press ? [...docs].flatMap(({ defaultView }) => defaultView ?? []) : [];
  const listen = (change: "addEventListener" | "removeEventListener") => {
    for (const doc of docs) for (const type of TURN_EVENTS) doc[change](type, onInput, true);
    for (const view of views)
      for (const type of PRESS_EVENTS) if (press) view[change](type, press.handle, true);
  };
  listen("addEventListener");
  const stop = () => {
    for (const forget of endMarks.splice(0)) forget();
    listen("removeEventListener");
    clearTimeout(turnTimer);
  };
  return { inTurn, stop };
}

/** Starts watching. What was watched before is over. */
export function startWatching(el: Element | null, wanted: Wanted = {}): Watched {
  const layout = habits();
  watched?.stop();
  const targetDoc = (el && ownerDocOf(el)) || document;
  const state: Watched = {
    targetEl: el,
    target: wanted.target ?? null,
    expectedSnapshotId: wanted.expectedSnapshotId ?? null,
    targetRoot: el ? rootOf(el) : document,
    targetDoc,
    press: wanted.press,
    mutTrack: new Map(),
    totalMutations: 0,
    causalMutations: 0,
    changedAt: 0,
    urlChangedInInputTurn: false,
    invalidEventFired: false,
    submitEventFired: false,
    inputSpans: [],
    ownTimers: 0,
    ids: nextIds(),
    timelineAt: document.timeline?.currentTime ?? 0,
    stop: () => {},
  };
  const observer = new MutationObserver((records) => takeDown(state, records, input.inTurn.is));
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
