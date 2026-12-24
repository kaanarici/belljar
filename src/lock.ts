// SPDX-License-Identifier: Apache-2.0
// Locks between processes. The system keeps them, not what is written in a file: one goes with the process that has it,
// however that ends, and is never taken for one of a process that has the same number later. SQLite brings them.
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";

const TAKE = "BEGIN EXCLUSIVE";

/** They end when nothing refers to them any more. */
const held = new Set<Database>();

/** A lock is an empty file. One with something in it, or with SQLite's files beside it, is a database of yours. */
function checkOurs(file: string): void {
  const isYours =
    (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0 ||
    ["-journal", "-wal", "-shm"].some((end) => existsSync(file + end));
  if (isYours) throw new Error(`${file} is yours. A room writes there: open it in another folder`);
}

function attempt(file: string, how: string, waitMs: number): Database | undefined {
  checkOurs(file);
  const lock = new Database(file, { create: how === TAKE });
  try {
    // First, as the next line has to wait too.
    lock.run(`PRAGMA busy_timeout = ${waitMs}`);
    // Nothing is ever written, so nothing has to be put right after a holder that was killed.
    lock.run("PRAGMA journal_mode = MEMORY");
    lock.run(how);
    return lock;
  } catch (error) {
    lock.close();
    const { code } = error as { code?: string };
    if (code?.startsWith("SQLITE_BUSY")) return undefined;
    throw error;
  }
}

/** Takes it, if nobody has it, and returns what gives it back. The file stays, empty. */
export function takeLock(file: string, waitMs = 0): (() => void) | undefined {
  const lock = attempt(file, TAKE, waitMs);
  if (!lock) return undefined;
  held.add(lock);
  return () => {
    held.delete(lock);
    lock.close();
  };
}

/** Whether a process has it. Those who ask do not get into each other's way. */
export function isLocked(file: string): boolean {
  try {
    const lock = attempt(file, "BEGIN; SELECT 1 FROM sqlite_master", 0);
    lock?.close();
    return !lock;
  } catch (error) {
    // Not even there, or gone just now, as the place of a room is that ends.
    if (!existsSync(file)) return false;
    throw error;
  }
}
