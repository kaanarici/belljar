// SPDX-License-Identifier: Apache-2.0
const turns = new Map<unknown, Promise<unknown>>();

/** Runs work on one key in the order it was asked for, so each run sees what the one before it left. */
export function inTurn<T>(key: unknown, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(key) ?? Promise.resolve()).then(work, work);
  const done = () => {
    if (turns.get(key) === turn) turns.delete(key);
  };
  turns.set(key, turn);
  turn.then(done, done);
  return turn;
}

/** Waits for `turn`, or throws as soon as `signal` says that nobody wants it any more. */
export async function takeTurn<T>(turn: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise: off, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([off, turn]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Whether `work` settled before `ms` passed. Its failure is not reported here. */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  const late = Promise.withResolvers<false>();
  const timer = setTimeout(late.resolve, Math.max(0, ms), false);
  const done = () => true;
  try {
    return await Promise.race([work.then(done, done), late.promise]);
  } finally {
    clearTimeout(timer);
  }
}
