// SPDX-License-Identifier: Apache-2.0
// Runs in the page. All that a step can ask of it. Each function gets what was sent as JSON, and answers in JSON.
import {
  isConnected,
  isDisabled,
  markOf,
  refStateOf,
  refTableOf,
  resolvePinned,
  tagOf,
  viewportRectOf,
} from "@belljar/engine/page";
import { type Before, watch } from "./before.ts";
import { beginDrag } from "./drag.ts";
import { confirmField, type Pinned, type Written } from "./fields.ts";
import { activeElement } from "./focus.ts";
import { hitAt, isOpaque, nameHit, upFrom } from "./hits.ts";
import { type Expected, Ownership } from "./ownership.ts";
import { dropEntry, keepDrop, type Refusal, type WebkitScroll } from "./ready.ts";
import { type Settled, settle } from "./settle.ts";
import { current } from "./watching.ts";

export {
  fileInput,
  isFocused,
  notAField,
  prepareField as prepareFill,
  selectAll,
  selectOptions as select,
  takeFocus as focus,
  uploadCheck,
  writeField as writeFill,
} from "./fields.ts";
export { forgetHabits } from "./habits.ts";
export { frameHit } from "./hits.ts";
export { ready as target } from "./ready.ts";
export { scroll } from "./scroll.ts";
export { disconnect, doing, hasDatabase, isOver, rest, settle } from "./settle.ts";
export { waitPredicate } from "./waiting.ts";

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** The ref the caller's own snapshot gave to an element that was looked up by name. */
export function ownRef({ ref }: { readonly ref: string }): string | null {
  const owner = refTableOf("owner");
  const el = refStateOf(refTableOf("named"))?.refs.get(ref)?.el;
  const known = el && markOf(el, owner.refSymbol);
  return known && known.snapshotId === refStateOf(owner)?.snapshotId ? known.ref : null;
}

/** Starts watching for a step that names no element: at a point, where the focus is, or anywhere. */
export function observe({
  at,
  isFocus,
  isPressed,
  expected,
}: {
  readonly at?: Point;
  readonly isFocus?: boolean;
  readonly isPressed?: boolean;
  readonly expected?: Expected;
}): Before | { readonly refusal: Refusal } {
  const owner = expected && new Ownership(expected, at && [at.x, at.y]);
  if (!at) {
    const focused = isFocus ? activeElement() : null;
    return { ...watch(focused, { owner }), isOpaque: focused !== null && isOpaque(focused) };
  }
  const { x, y } = at;
  const hit = hitAt(x, y);
  if (!hit) {
    const isOutside = x >= innerWidth || y >= innerHeight;
    const window = isOutside ? `: the window is ${innerWidth}x${innerHeight}` : "";
    return { refusal: { reason: "target_not_found", detail: `There is nothing at ${x},${y}${window}` } };
  }
  const { el } = hit;
  const name = nameHit(el);
  let around: Node | null = isPressed ? el : null;
  for (let i = 0; around && i < 6; around = upFrom(around), i++)
    if (around.nodeType === 1 && isDisabled(around))
      return { refusal: { reason: "target_disabled", detail: `${name} at ${x},${y} is disabled` } };
  return { ...watch(el, { owner }), hit: name, isOpaque: isOpaque(el) };
}
export function isPointedAt({ target, snapshotId = null }: Pinned): boolean {
  const found = resolvePinned(target, snapshotId);
  return !found.ok || found.entry.el.matches(":hover");
}

/** Where in the window of this page the press will land. */
export function aimPress({ x, y }: Point): void {
  const { press, owner } = current() ?? {};
  press?.aim(x, y);
  owner?.aim(x, y);
}

/** Where a drag is to end. Found before it begins, since what is dragged will cover it. */
export function dropAt({ x, y }: Point): { readonly hit: string; readonly isOpaque: boolean } | null {
  const hit = hitAt(x, y);
  keepDrop(hit);
  return hit && { hit: nameHit(hit.el), isOpaque: isOpaque(hit.el) };
}
export function dropBox() {
  const entry = dropEntry();
  if (!entry || !isConnected(entry.el)) return null;
  (entry.el as Element & WebkitScroll).scrollIntoViewIfNeeded(true);
  return viewportRectOf(entry);
}
/** The page right before it is dragged, with the mouse over it already. Null if it is not under the mouse any more. */
export function beforeDrag({ distance, at }: { readonly distance: number; readonly at: Point }) {
  const watched = current();
  const el = watched?.targetEl;
  if (!el) return { isCanvas: false };
  watched.press?.aim(at.x, at.y);
  watched.owner?.aim(at.x, at.y);
  let under: Node | null = hitAt(at.x, at.y)?.el ?? null;
  while (under && under !== el) under = upFrom(under);
  if (!under) return null;
  watched.drag = beginDrag(el, dropEntry()?.el, distance);
  return { isCanvas: tagOf(el) === "CANVAS" };
}

/** Confirms what the keyboard wrote. With `isLooking` the page is looked at in the same call. */
export async function confirmFill({
  isLooking,
  ...wanted
}: Pinned & { readonly value: string; readonly isLooking: boolean }): Promise<
  Written & { readonly after?: Settled }
> {
  const done = confirmField(wanted);
  if (!done.ok || !isLooking) return done;
  // The page's own code comes first, as it would before the next command.
  await new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = resolve;
    port2.postMessage(0);
  });
  return { ...done, after: await settle({ keep: true }) };
}
