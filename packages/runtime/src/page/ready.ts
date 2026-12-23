// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Finds the target, and waits until it holds still and can be hit.
import type { ActionRefusalReason } from "@belljar/contracts";
import {
  attempt,
  type Entry,
  isConnected,
  isDisabled,
  isStrictlyVisible,
  pristine,
  resolvePinned,
  type SnapshotRect,
  type ViewportRect,
  viewportRectOf,
} from "@belljar/engine/page";
import { type Before, watch } from "./before.ts";
import { type Prepared, prepareField, takeFocus } from "./fields.ts";
import { habits } from "./habits.ts";
import { coverOf } from "./hits.ts";
import { type Expected, Ownership } from "./ownership.ts";
import { guardPress } from "./press.ts";

const CENTER = { behavior: "instant", block: "center", inline: "center" } as const;
const MAX_DEPTH = 12;
/** An element that has just changed may still be on its way somewhere. */
const JUST_CHANGED_MS = 50;

export interface Refusal {
  readonly reason: ActionRefusalReason;
  readonly detail: string;
}
export interface Wanted {
  readonly target: string;
  readonly expectedSnapshotId: number | null;
  readonly requireEnabled: boolean;
  readonly requireHitTest: boolean;
  readonly stabilityMs: number;
  /** So many presses will follow, which are kept from anything that has taken its place. */
  readonly presses?: number;
  /** What the step sends next, to tell it from the input of others. */
  readonly expected?: Expected;
  /** What to do with it at once. */
  readonly also?: "focus" | "prepare";
  /** Something is to be dropped there. It is kept, and not watched. */
  readonly isDrop?: boolean;
  /** Does not scroll to what can be seen already. */
  readonly stays?: boolean;
}
interface FoundTarget {
  readonly ok: true;
  readonly rerenderSurvived: boolean;
  readonly cx: number;
  readonly cy: number;
  readonly width: number;
  readonly height: number;
  /** Not where something is to be dropped. */
  readonly pre?: Before;
  readonly done?: boolean | Prepared;
}
/** `immediateRefusal`: waiting does not help. */
export type Found = FoundTarget | (Refusal & { readonly ok: false; readonly immediateRefusal?: boolean });

const isSameRect = (a: SnapshotRect, b: SnapshotRect) =>
  Math.abs(a.x - b.x) <= 1 &&
  Math.abs(a.y - b.y) <= 1 &&
  Math.abs(a.width - b.width) <= 1 &&
  Math.abs(a.height - b.height) <= 1;
/** The element and what it is in, as far as that can move it. */
function* parentsOf(el: Element): Generator<Element, void, void> {
  let at: Element | null = el;
  for (let depth = 0; at && depth < MAX_DEPTH; depth++, at = at.parentElement) yield at;
}
function hasRunningAnimation(el: Element): boolean {
  return parentsOf(el).some((at) => at.getAnimations().some(({ playState }) => playState === "running"));
}
function hasJustChanged(el: Element): boolean {
  const { layoutMut } = habits();
  const now = performance.now();
  return parentsOf(el).some((at) => now - (layoutMut.get(at) ?? Number.NEGATIVE_INFINITY) <= JUST_CHANGED_MS);
}

/** Where something is to be dropped, until the next drag. */
let drop: Entry | null = null;
export const dropEntry = (): Entry | null => drop;
export function keepDrop(entry: Entry | null): void {
  drop = entry;
}

export async function ready(wanted: Wanted): Promise<Found> {
  const { target, expectedSnapshotId, requireEnabled, requireHitTest, stabilityMs, presses, expected, also } =
    wanted;
  const refuse = (
    reason: ActionRefusalReason,
    detail: string,
    more?: { immediateRefusal: boolean },
  ): Found => ({
    ok: false,
    reason,
    detail: `${detail}: ${target}`,
    ...more,
  });
  const { rects } = habits();
  const resolved = resolvePinned(target, expectedSnapshotId);
  if (!resolved.ok) {
    const { reason, detail, isFinal } = resolved;
    const immediateRefusal =
      reason === "stale_snapshot" ||
      reason === "ambiguous_ref" ||
      reason === "node_detached" ||
      Boolean(isFinal);
    return { ok: false, reason, detail, immediateRefusal };
  }
  const { entry, rerenderSurvived } = resolved;
  const { el } = entry;
  if (!isConnected(el))
    return refuse("node_detached", "Target node is detached", { immediateRefusal: /^@[en]/.test(target) });
  if (requireEnabled && isDisabled(el)) return refuse("target_disabled", "Target is disabled");
  if (!isStrictlyVisible(el)) return refuse("target_invisible", "Target is not visible");
  // Where that fails it is where it is, and the test below says whether it can be hit there.
  attempt(() => {
    if (wanted.stays) (el as Element & WebkitScroll).scrollIntoViewIfNeeded(true);
    else pristine.scrollIntoView.call(el, CENTER);
  });

  const first = viewportRectOf(entry);
  if (first.width <= 0 || first.height <= 0)
    return refuse("target_invisible", "Target has zero bounding box");
  // No wait where the snapshot had it, with nothing around it that moves or has just changed.
  const known = rects.get(el) || entry.pinnedRect;
  const isStill =
    known && isSameRect(first, known) && !hasRunningAnimation(el) && !hasJustChanged(el) && !rerenderSurvived;
  let rect: ViewportRect = first;
  if (stabilityMs > 0 && !isStill) {
    await new Promise((resolve) => setTimeout(resolve, stabilityMs));
    if (!isConnected(el)) return refuse("node_detached", "Target detached during stability check");
    if (requireEnabled && isDisabled(el)) return refuse("target_disabled", "Target became disabled");
    if (!isStrictlyVisible(el)) return refuse("target_invisible", "Target became invisible");
    rect = viewportRectOf(entry);
    if (rect.width <= 0 || rect.height <= 0 || !isSameRect(first, rect))
      return refuse("target_unstable", "Target bounding rect moved across 32ms sample");
  }
  const cover = requireHitTest ? coverOf(entry, rect) : undefined;
  if (cover) return { ok: false, reason: "target_occluded", detail: cover };

  const { x, y, width, height, cx, cy } = rect;
  rects.set(el, { x, y, width, height });
  const own = { ok: true, rerenderSurvived, cx, cy, width, height } as const;
  if (wanted.isDrop) {
    keepDrop(entry);
    return own;
  }
  const press = presses ? guardPress(entry, rect, presses) : undefined;
  const owner = expected && new Ownership(expected, [cx, cy]);
  const pre = watch(el, { target, expectedSnapshotId, press, owner });
  const field = { target, snapshotId: expectedSnapshotId };
  const done = also && (also === "focus" ? takeFocus(field) : prepareField(field));
  return { ...own, done, pre };
}
/** Chrome's own, and older than the standard one. */
export interface WebkitScroll {
  scrollIntoViewIfNeeded(isCentered: boolean): void;
}
