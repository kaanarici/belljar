// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What a drag did: how the part of the page around it looked before, and how it looks now.
import {
  attr,
  childNodesOf,
  childrenOf,
  fieldValueOf,
  frameDocOf,
  hasAttr,
  isChecked,
  isConnected,
  parentOf,
  rectOf,
  shadowOf,
  tagOf,
  textOf,
} from "@belljar/engine/page";
import type { ChangeLog } from "./changes.ts";
import { habits } from "./habits.ts";
import { upFrom } from "./hits.ts";

const UNSEEN = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|META|LINK|HEAD)$/;
const SILENT = /^(status|alert|log|tooltip)$/;
const STATES = [
  ...["aria-valuenow", "aria-valuetext", "aria-checked"],
  ...["aria-selected", "aria-pressed", "aria-expanded"],
];
const MAX_SEEN = 4000;
const MAX_CANVASES = 4;
const REPAINT_MS = 60;
const REST_MS = 40;

type Spot = readonly [x: number, y: number];
interface Placed {
  readonly parent: Node | null;
  readonly place: Spot;
}
interface Seen extends Placed {
  readonly words: string;
}
/** What a canvas shows, as one number. Null when nobody may know. */
type Paint = ReadonlyMap<HTMLCanvasElement, number | null>;
interface Look {
  readonly seen: ReadonlyMap<Element, Seen>;
  readonly hidden: ReadonlySet<Element>;
  readonly paint: Paint;
}
/** What is dragged, and how things were before. */
export interface Drag {
  readonly el: Element;
  readonly words: string;
  readonly board: Element;
  readonly leastPx: number;
  /** The element and what it is in, from the inside. */
  readonly around: readonly (readonly [Element, Placed])[];
  readonly isLoading: boolean;
  readonly look: Look;
}

const isElementNode = (node: Node | null | undefined): node is Element => node?.nodeType === 1;
/** Where it is in what is around it, so that neither scrolling nor a banner above moves it. */
function placeIn(el: Element, around: Node | null): Spot {
  const { left, top } = rectOf(el);
  if (!isElementNode(around)) return [left, top];
  const from = rectOf(around);
  return [left - from.left + around.scrollLeft, top - from.top + around.scrollTop];
}
/** Nothing for an element that only holds others. */
function wordsOf(el: Element): string {
  const said: (string | null | undefined)[] = [attr(el, "src"), attr(el, "alt")];
  for (const node of childNodesOf(el)) if (node.nodeType === 3) said.push(node.nodeValue?.trim());
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(tagOf(el))) said.push(`=${fieldValueOf(el)}${isChecked(el)}`);
  // What it was drawn to, such as a pane or a picture.
  const { style } = el as Partial<HTMLElement>;
  said.push(style?.width, style?.height, style?.flexBasis);
  for (const name of STATES) if (hasAttr(el, name)) said.push(`${name}=${attr(el, name)}`);
  const words = said.filter(Boolean).join(" ");
  return words && `${tagOf(el)} ${words}`;
}
function isSilent(el: Element): boolean {
  const live = attr(el, "aria-live");
  return UNSEEN.test(tagOf(el)) || Boolean(live && live !== "off") || SILENT.test(attr(el, "role") || "");
}
export function paintOf(canvas: HTMLCanvasElement): number | null {
  try {
    const { width, height } = canvas;
    const copy = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
    if (!copy) return null;
    copy.drawImage(canvas, 0, 0);
    let sum = 0;
    for (const pixel of new Uint32Array(copy.getImageData(0, 0, width, height).data.buffer)) {
      sum = Math.imul(sum ^ pixel, 0x01000193);
      sum ^= sum >>> 15;
    }
    return sum;
  } catch {
    // A picture from another site is in it, or it is empty.
    return null;
  }
}
function lookAt(board: Element): Look {
  const seen = new Map<Element, Seen>();
  const hidden = new Set<Element>();
  const canvases: HTMLCanvasElement[] = [];
  const walk = (el: Element, parent: Node | null) => {
    if (seen.size + hidden.size >= MAX_SEEN || isSilent(el)) return;
    const place = placeIn(el, parent);
    const { width, height } = rectOf(el);
    const isShown =
      width > 0 && height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    if (isShown) seen.set(el, { place, parent, words: wordsOf(el) });
    else hidden.add(el);
    if (tagOf(el) === "CANVAS" && canvases.length < MAX_CANVASES) canvases.push(el as HTMLCanvasElement);
    for (const child of childrenOf(el)) walk(child, el);
    const tree = shadowOf(el);
    if (tree) for (const child of childrenOf(tree)) walk(child, el);
    const body = /^I?FRAME$/.test(tagOf(el)) ? frameDocOf(el)?.body : null;
    if (body) walk(body, null);
  };
  walk(board, parentOf(board));
  return { seen, hidden, paint: paintsOf(canvases) };
}
const paintsOf = (canvases: Iterable<HTMLCanvasElement>): Paint =>
  new Map([...canvases].map((canvas) => [canvas, paintOf(canvas)]));

const isElsewhere = (a: Spot, b: Spot, most: number) =>
  Math.abs(a[0] - b[0]) > most || Math.abs(a[1] - b[1]) > most;
/** The smallest part of the page that has both in it, with what lies on top of or under a canvas. */
function boardOf(el: Element, other: Element): Element {
  const around = new Set<Node>();
  for (let at: Node | null = el; at; at = upFrom(at)) around.add(at);
  let shared: Node | null = other;
  while (shared && !around.has(shared)) shared = upFrom(shared);
  const board = isElementNode(shared) ? shared : document.body;
  const isAlone = board === el || board === other || tagOf(board) === "CANVAS";
  const parent = isAlone ? parentOf(board) : null;
  return isElementNode(parent) ? parent : board;
}
/** The page itself has put it somewhere else. What the mouse over it does to a card leaves no such trace. */
const isMoved = (el: Element, was: Placed, now: Placed, leastPx: number, { mutTrack }: ChangeLog): boolean =>
  was.parent !== now.parent ||
  (isElsewhere(was.place, now.place, leastPx) &&
    Boolean(mutTrack.get(el)?.attrOld.size || (was.parent && mutTrack.get(was.parent)?.touchedChildList)));

function isDifferent({ el: dragged, look, leastPx }: Drag, now: Look, changes: ChangeLog): boolean {
  const { ambientMut } = habits();
  for (const [el, was] of look.seen) {
    if (ambientMut.has(el)) continue;
    const later = now.seen.get(el);
    const isChanged = later
      ? later.words !== was.words || isMoved(el, was, later, leastPx, changes)
      : el === dragged && now.hidden.has(el);
    if (isChanged) return true;
  }
  // Other elements may say the same, where a page draws itself anew. What only the mouse over it shows or hides
  // was there before and after.
  const said = (one: Look, other: Look) =>
    [...one.seen].flatMap(([el, { words }]) => (words && !other.hidden.has(el) ? [words] : [])).join("\n");
  return ![...now.seen.keys()].some((el) => ambientMut.has(el)) && said(look, now) !== said(now, look);
}
/** What a map or a chart moves is often not on the board but around it. */
const isTaken = ({ around, leastPx }: Drag, changes: ChangeLog): boolean =>
  around.some(([el, was]) => {
    const now = { parent: parentOf(el), place: placeIn(el, was.parent) };
    return isConnected(el) && isMoved(el, was, now, leastPx, changes);
  });
/** It is gone from where it was, and another that says the same is somewhere else. */
function isRedrawn({ el, words, around: [inner], look }: Drag, now: Look): boolean {
  const parent = inner?.[1].parent;
  if (!words || !parent || isConnected(el) || !isConnected(parent)) return false;
  return [...now.seen].some(
    ([one, at]) =>
      !look.seen.has(one) &&
      !look.hidden.has(one) &&
      at.parent !== parent &&
      !parent.contains(one) &&
      textOf(one) === words,
  );
}
/** Something else on the page has changed, and nobody can tell whether that was the drop. Styles count for nothing. */
function isToldElsewhere({ mutTrack }: ChangeLog): boolean {
  const { ambientMut } = habits();
  return [...mutTrack].some(([node, { addedNodes, removedNodes, charOld }]) => {
    if (ambientMut.has(node)) return false;
    for (let at: Node | null = node; at; at = parentOf(at))
      if (isElementNode(at) && isSilent(at)) return false;
    return (
      [...addedNodes].some(isConnected) ||
      [...removedNodes].some((one) => !isConnected(one)) ||
      [...charOld].some(([text, was]) => isConnected(text) && text.nodeValue !== was)
    );
  });
}
async function isRepaintedSince(before: Paint, now: Paint): Promise<boolean> {
  const changed = [...before].filter(([canvas, paint]) => paint !== null && now.get(canvas) !== paint);
  if (!changed.length) return false;
  // One that never stands still says nothing about the input.
  await new Promise((resolve) => setTimeout(resolve, REPAINT_MS));
  return changed.some(([canvas]) => isConnected(canvas) && paintOf(canvas) === now.get(canvas));
}
export const isRepainted = (before: Paint): Promise<boolean> =>
  isRepaintedSince(before, paintsOf(before.keys()));

/** Keeps how things are right before `el` is dragged to `drop`. */
export function beginDrag(el: Element, drop: Element | undefined, distance: number): Drag {
  const board = boardOf(el, drop || el);
  const around: [Element, Placed][] = [];
  for (let at: Node | null = el; isElementNode(at) && at !== document.body; ) {
    const parent = parentOf(at);
    around.push([at, { parent, place: placeIn(at, parent) }]);
    at = parent;
  }
  // A card may rise a little under the mouse. That is no move.
  const leastPx = Math.max(4, Math.min(8, distance / 3));
  const isLoading = document.readyState !== "complete";
  return { el, words: textOf(el), board, leastPx, around, isLoading, look: lookAt(board) };
}
/** Whether what was dragged is somewhere else now, and whether anything has changed at all. */
export async function endDrag(drag: Drag, changes: ChangeLog) {
  const now = lookAt(drag.board);
  const isDrawn = isDifferent(drag, now, changes) || (await isRepaintedSince(drag.look.paint, now.paint));
  // While the page still loads, the rest of it changes by itself.
  const isArranged = isTaken(drag, changes) || isRedrawn(drag, now) || (isDrawn && !drag.isLoading);
  return { isArranged, isChanged: isDrawn || isToldElsewhere(changes) };
}

/** Until what was dropped has come to rest: libraries let it glide to its place, or back. */
export async function comeToRest({ board }: Drag, timeoutMs: number): Promise<boolean> {
  const isGliding = () =>
    board
      .getAnimations({ subtree: true })
      .some(
        ({ playState, effect }) =>
          playState === "running" && effect?.getComputedTiming().endTime !== Number.POSITIVE_INFINITY,
      );
  const isSame = (now: Look, before: Look) =>
    now.seen.size === before.seen.size &&
    [...now.seen].every(([el, { place, words }]) => {
      const was = before.seen.get(el);
      return was?.words === words && !isElsewhere(place, was.place, 0.5);
    });
  let before = lookAt(board);
  let calm = 0;
  for (const end = performance.now() + timeoutMs; calm < 3 && performance.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, REST_MS));
    const now = lookAt(board);
    calm = isSame(now, before) && !isGliding() ? calm + 1 : 0;
    before = now;
  }
  return calm >= 3;
}
