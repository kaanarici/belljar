// SPDX-License-Identifier: Apache-2.0
/** Null if it throws: a page may have broken or frozen what it is asked for. */
export function attempt<T>(run: () => T): T | null {
  try {
    return run();
  } catch {
    return null;
  }
}
