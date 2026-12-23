// SPDX-License-Identifier: Apache-2.0
// Files that several commands use at the same time.

import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isProcessAlive } from "@belljar/contracts";

const LOOK_AGAIN_MS = 30;
/** Whoever takes a lock writes their name into it right away. */
const NAMELESS_MS = 2_000;

/** False if it is still not so after a while. */
export async function until(isSo: () => boolean, limitMs: number): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (!isSo()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
  }
  return true;
}

export function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Runs alone among all who use this lock. Whoever died with it has lost it. The Python and Go clients do the same. */
export async function withLock<T>(path: string, limitMs: number, work: () => Promise<T>): Promise<T> {
  const take = () => {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = Number(readIfThere(path));
    const sinceMs = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (holder ? !isProcessAlive(holder) : Date.now() - sinceMs > NAMELESS_MS) rmSync(path, { force: true });
    return false;
  };
  if (!(await until(take, limitMs))) throw new Error(`Timed out waiting for lock ${path}`);
  try {
    return await work();
  } finally {
    rmSync(path, { force: true });
  }
}
