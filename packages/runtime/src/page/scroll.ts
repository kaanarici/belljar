// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Reads and writes a scroll position through the same element.
import type { ActionRefusalReason } from "@belljar/contracts";
import { parentOf, resolvePinned, type ViewportRect, viewportRectOf } from "@belljar/engine/page";
import { hitAt } from "./hits.ts";

export interface ScrollRequest {
  readonly target: string | null;
  readonly snapshotId?: number | null;
  readonly y: number | null;
  readonly deltaY: number | null;
  readonly deltaX: number | null;
  readonly at?: { readonly x: number; readonly y: number };
  /** Only `apply` changes anything. */
  readonly mode: "locate" | "read" | "apply";
}
export interface ScrollPosition {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollLeft?: number;
  readonly scrollWidth?: number;
  readonly clientWidth?: number;
}
export type Scrolled =
  | { readonly ok: false; readonly reason: ActionRefusalReason; readonly detail: string }
  | (ScrollPosition & {
      readonly ok: true;
      readonly rerenderSurvived: boolean;
      readonly scrollChanged: boolean;
      readonly rect?: ViewportRect;
    });

/** What the wheel turned last at a point, which is read again afterwards. */
let turned: Element | null = null;

/** The nearest at a point that can still go further. */
function turnedAt({ at, y, deltaY, deltaX }: ScrollRequest, page: Element): Element {
  const isFree = (overflow: string) => /auto|scroll|overlay/.test(overflow);
  const canGo = (by: number | null, from: number, most: number, overflow: string) =>
    Boolean(by && isFree(overflow) && (by > 0 ? from < most - 1 : from > 0));
  for (let node: Node | null = (at && hitAt(at.x, at.y)?.el) ?? null; node; node = parentOf(node)) {
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    const { overflowX, overflowY } = getComputedStyle(el);
    if (canGo(deltaX, el.scrollLeft, el.scrollWidth - el.clientWidth, overflowX)) return el;
    if (canGo(deltaY ?? y, el.scrollTop, el.scrollHeight - el.clientHeight, overflowY)) return el;
  }
  return page;
}

export function scroll(wanted: ScrollRequest): Scrolled {
  const { target, snapshotId = null, y, deltaY, deltaX, mode, at } = wanted;
  const found = target ? resolvePinned(target, snapshotId) : null;
  if (found && !found.ok) return { ok: false, reason: found.reason, detail: found.detail };
  const page = document.scrollingElement || document.documentElement;
  if (at && mode !== "read") turned = turnedAt(wanted, page);
  const el = found ? found.entry.el : (at && turned) || page;
  const [top, left] = [Math.round(el.scrollTop), Math.round(el.scrollLeft)];
  const isAsked = y !== null || deltaY !== null || deltaX !== null;
  if (mode === "apply" && !target && !at) {
    if (y !== null) window.scrollTo(0, y);
    else if (isAsked) window.scrollBy(deltaX ?? 0, deltaY ?? 0);
  } else if (mode === "apply" && isAsked) {
    if (y !== null) el.scrollTop = y;
    else el.scrollTop += deltaY ?? 0;
    el.scrollLeft += deltaX ?? 0;
    el.dispatchEvent(new Event("scroll", { bubbles: false }));
  } else if (mode === "apply") el.scrollIntoView({ behavior: "instant", block: "center" });
  const [scrollTop, scrollLeft] = [Math.round(el.scrollTop), Math.round(el.scrollLeft)];
  const { scrollWidth, clientWidth } = el;
  return {
    ok: true,
    scrollTop,
    scrollHeight: Math.round(el.scrollHeight),
    clientHeight: Math.round(el.clientHeight),
    ...(deltaX !== null ? { scrollLeft, scrollWidth, clientWidth } : {}),
    rerenderSurvived: Boolean(found?.rerenderSurvived),
    scrollChanged: scrollTop !== top || scrollLeft !== left || Boolean(target && y === 0),
    ...(mode === "locate" && found ? { rect: viewportRectOf(found.entry) } : {}),
  };
}
