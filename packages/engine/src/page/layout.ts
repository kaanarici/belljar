// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Keeps what the page does by itself, so that a later step is not credited with it.

import { rootElementOf } from "./pristine.ts";
import type { SnapshotRect } from "./refs.ts";

export interface LayoutState {
  /** Where each control was in the last snapshot. */
  readonly rects: WeakMap<Element, SnapshotRect>;
  /** When a node last changed in a way that can move things. */
  readonly layoutMut: WeakMap<Node, number>;
  /** How often a node has changed while nobody acted. */
  ambientMut: WeakMap<Node, number>;
  actionActive: boolean;
  obs: MutationObserver | null;
  // Only once a step has run in this document.
  ambientResourcePaths?: Set<string>;
  ambientNavCount?: number;
  idleSinceTime?: number;
  /** Until then a change may still be the late end of a step. */
  lateUntil?: number;
  navObs?: boolean;
}
const KEY = Symbol.for("belljar.isolated.layout");
type World = typeof globalThis & Partial<Record<symbol, LayoutState>>;

/** The one state of this document. `more` is what it starts with besides. */
export function layoutState(more: Partial<LayoutState> = {}): LayoutState {
  const world: World = globalThis;
  world[KEY] ??= {
    rects: new WeakMap(),
    layoutMut: new WeakMap(),
    ambientMut: new WeakMap(),
    actionActive: false,
    obs: null,
    ...more,
  };
  return world[KEY];
}

/** Watches the document from now on, once. `isLate`: whether a change now may still belong to a step. */
export function watchLayout(state: LayoutState, isLate: (now: number) => boolean = () => false): void {
  const root = state.obs || typeof MutationObserver === "undefined" ? null : rootElementOf(document);
  if (!root) return;
  const { layoutMut } = state;
  const observer = new MutationObserver((records) => {
    const now = performance.now();
    for (const { type, target, attributeName, addedNodes } of records) {
      if (type === "attributes" && (attributeName === "style" || attributeName === "class")) {
        layoutMut.set(target, now);
      } else if (type === "childList") {
        layoutMut.set(target, now);
        for (const node of addedNodes) if (node.nodeType === 1) layoutMut.set(node, now);
      }
      if (state.actionActive || isLate(now)) continue;
      const el = target.nodeType === 3 ? target.parentNode : target;
      // What the page does by itself can be forgotten, so this is read anew each time.
      if (el) state.ambientMut.set(el, (state.ambientMut.get(el) || 0) + 1);
    }
  });
  observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  state.obs = observer;
}
