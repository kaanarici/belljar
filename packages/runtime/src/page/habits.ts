// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What the page does while nobody acts on it. None of that may count as the doing of a later step.
import { type LayoutState, layoutState, watchLayout } from "@belljar/engine/page";

const MAX_PATHS = 128;

type Kept = "ambientResourcePaths" | "ambientNavCount" | "idleSinceTime";
export type Habits = LayoutState & Required<Pick<LayoutState, Kept>>;

/** The state of this document, watched from now on. A snapshot may have made it already, with less in it. */
export function habits(): Habits {
  const state = layoutState({ lateUntil: 0, navObs: false });
  const { ambientResourcePaths = new Set(), ambientNavCount = 0, idleSinceTime = 0 } = state;
  const kept: Habits = Object.assign(state, { ambientResourcePaths, ambientNavCount, idleSinceTime });
  // If the snapshot came first, nobody knows until the first step ends what is late. Until then everything may be.
  const isLate = (now: number) => !(now >= (state.lateUntil ?? Number.NaN));
  if (!state.navObs) {
    const onAmbientNav = () => {
      if (!state.actionActive && !isLate(performance.now())) kept.ambientNavCount += 1;
    };
    window.addEventListener("hashchange", onAmbientNav, true);
    window.addEventListener("popstate", onAmbientNav, true);
    state.navObs = true;
  }
  watchLayout(state, isLate);
  return kept;
}

/** Nobody acts any more. What the page does for `lateMs` from now on may still be the late end of the step. */
export function endStep(lateMs?: number): void {
  const state = habits();
  state.actionActive = false;
  state.idleSinceTime = performance.now();
  if (lateMs === undefined) return;
  state.idleSinceTime += lateMs;
  state.lateUntil = state.idleSinceTime;
}
/** What somebody else did meanwhile is no habit of the page. */
export function forgetHabits(): void {
  const state = habits();
  state.ambientMut = new WeakMap();
  state.ambientResourcePaths = new Set();
  state.ambientNavCount = 0;
  state.idleSinceTime = performance.now();
}

/** When the page had loaded, or 0. */
function loadedAt(): number {
  const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return page ? Math.max(page.loadEventEnd || 0, page.domContentLoadedEventEnd || 0) : 0;
}
/** What the page asks for by itself: again and again, or once it had loaded and nobody was acting. */
export function ambientPaths({ ambientResourcePaths: paths, idleSinceTime: since }: Habits): string[] {
  const from = loadedAt();
  const times = new Map<string, number>();
  for (const entry of performance.getEntriesByType("resource") as PerformanceResourceTiming[]) {
    const { initiatorType, startTime, name } = entry;
    if (initiatorType !== "fetch" && initiatorType !== "xmlhttprequest") continue;
    if (since > 0 && startTime < since) continue;
    const url = URL.parse(name, location.href);
    if (!url) continue;
    const path = url.origin.toLowerCase() + url.pathname;
    const count = (times.get(path) || 0) + 1;
    times.set(path, count);
    const isAmbient = since > 0 || count >= 2 || (from > 0 && startTime >= from + 5);
    if (isAmbient && paths.size < MAX_PATHS) paths.add(path);
  }
  return [...paths];
}
