// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Whether the page has something going. What it has set in motion shows in the ids Chrome hands out
// for timers, frames and idle calls: they are numbered through for the whole window, whichever world asks.

type Ids = readonly [timer: number, frame: number, idle: number];
export interface Pending {
  readonly targetEl: Element | null;
  /** Timers of Belljar's own, which are no sign that the page has something going. */
  ownTimers: number;
  ids: Ids;
  readonly timelineAt: CSSNumberish;
}

/** The numbers that the next timer, frame and idle callback get. The page's own go on from there. */
export function nextIds(): Ids {
  const timer = setTimeout(() => {}, 0) as unknown as number;
  clearTimeout(timer);
  const frame = requestAnimationFrame(() => {});
  cancelAnimationFrame(frame);
  const idle = requestIdleCallback(() => {});
  cancelIdleCallback(idle);
  return [timer, frame, idle];
}
export function ownTimeout(state: Pending, run: () => void, ms: number): ReturnType<typeof setTimeout> {
  state.ownTimers += 1;
  return setTimeout(run, ms);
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
  const [timer, frame, idle] = nextIds();
  const [timerBefore, frameBefore, idleBefore] = state.ids;
  const isMore =
    timer - timerBefore !== state.ownTimers + 1 || frame - frameBefore !== 1 || idle - idleBefore !== 1;
  state.ids = [timer, frame, idle];
  state.ownTimers = 0;
  // A frame of this process has timers of its own.
  return isMore || window.length > 0 || isMoving(state);
}
