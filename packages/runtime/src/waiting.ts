// SPDX-License-Identifier: Apache-2.0
/** Something that says when it changed. Returns how to stop listening. */
export type Signal = (listener: () => void) => () => void;

const LONGEST_TIMER = 2 ** 31;

/**
 * Waits until `msLeft` is 0, and says whether it was before the deadline. It looks again whenever a signal comes
 * or that time is up, so nothing polls. `Infinity` means that only a signal can help.
 */
export function until(
  msLeft: () => number,
  deadline: number,
  signals: readonly Signal[],
  callOff?: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offs: (() => void)[] = [];
    const settle = (isDone: boolean) => {
      clearTimeout(timer);
      callOff?.removeEventListener("abort", stop);
      for (const off of offs) off();
      resolve(isDone);
    };
    const stop = () => settle(false);
    const look = () => {
      clearTimeout(timer);
      const left = msLeft();
      const next = Math.min(left, deadline - Date.now());
      if (next <= 0) settle(left <= 0);
      else if (next < LONGEST_TIMER) timer = setTimeout(look, next);
    };
    callOff?.addEventListener("abort", stop, { once: true });
    for (const signal of signals) offs.push(signal(look));
    look();
  });
}

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
