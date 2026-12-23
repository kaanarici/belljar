// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Whether the page has something going. What it has set in motion shows in the ids Chrome hands out
// for timers, frames and idle calls: they are numbered through for the whole window, whichever world asks.

type Ids = readonly [timer: number, frame: number, idle: number];
export interface Pending {
  readonly targetEl: Element | null;
  ids: Ids;
  /** Where the page was when our own input came. */
  stirFrom?: Ids;
  /** Our own input has set something in motion. */
  hasStirred: boolean;
  readonly timelineAt: CSSNumberish;
}

/** Belljar takes numbers too. */
let [timers, looks] = [0, 0];
export function ownTimeout(run: () => void, ms: number): ReturnType<typeof setTimeout> {
  timers += 1;
  return setTimeout(run, ms);
}
/** How many timers, frames and idle callbacks the page has asked for so far. */
export function pageIds(): Ids {
  const timer = setTimeout(() => {}, 0) as unknown as number;
  clearTimeout(timer);
  const frame = requestAnimationFrame(() => {});
  cancelAnimationFrame(frame);
  const idle = requestIdleCallback(() => {});
  cancelIdleCallback(idle);
  looks += 1;
  return [timer - timers - looks, frame - looks, idle - looks];
}
const isSame = (a: Ids, b: Ids) => a.every((id, i) => id === b[i]);
export function endStir(state: Pending): void {
  if (state.stirFrom && !isSame(state.stirFrom, pageIds())) state.hasStirred = true;
}

/** A spinner, or something other than the target and what is around it that begins to move. */
const isMoving = ({ targetEl: el, timelineAt }: Pending): boolean =>
  document.getAnimations().some(({ playState, startTime, effect }) => {
    if (playState !== "running" || (startTime !== null && startTime < timelineAt)) return false;
    const at = (effect as KeyframeEffect | null)?.target;
    const isNear = el && at && (at === el || at.contains(el) || el.contains(at));
    return !isNear || effect?.getComputedTiming().endTime === Number.POSITIVE_INFINITY;
  });
/** Whether the page has asked to be called later, or moves. */
export function hasPending(state: Pending): boolean {
  const before = state.ids;
  state.ids = pageIds();
  // A frame of this process has timers of its own.
  return !isSame(before, state.ids) || window.length > 0 || isMoving(state);
}
/** Whether what comes later can be the doing of our input. Without a word of it nobody knows, and then it can. */
export function mayFollow(state: Pending): boolean {
  if (!state.hasStirred) endStir(state);
  return !state.stirFrom || state.hasStirred || window.length > 0 || isMoving(state);
}
