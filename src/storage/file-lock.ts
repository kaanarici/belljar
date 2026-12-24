// SPDX-License-Identifier: Apache-2.0
// Locks between processes, built on SQLite's file locks. The operating system releases a lock when its process ends,
// even if it is killed. So a lock is never stale, and never mistaken for that of a later process with the same ID.
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";

const TAKE = "BEGIN EXCLUSIVE";

/** Keeps a reference to each lock. Without one, garbage collection would close the database and release the lock. */
const held = new Set<Database>();

/** Belljar's lock files are always empty. One with content, or with SQLite's files next to it, is the user's. */
function checkOurs(file: string): void {
  const isYours =
    (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0 ||
    ["-journal", "-wal", "-shm"].some((end) => existsSync(file + end));
  if (isYours) throw new Error(`${file} is not a room's, and a room writes there. Open it in another folder`);
}

function attempt(file: string, how: string, waitMs: number): Database | undefined {
  checkOurs(file);
  const lock = new Database(file, { create: how === TAKE });
  try {
    // Set the timeout first, because the next statement may have to wait too.
    lock.run(`PRAGMA busy_timeout = ${waitMs}`);
    // Nothing is ever written, so there is no journal to recover from after a holder was killed.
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

/** Takes the lock if it is free, and returns the function that releases it. The empty file stays. */
export function takeLock(file: string, waitMs = 0): (() => void) | undefined {
  const lock = attempt(file, TAKE, waitMs);
  if (!lock) return undefined;
  held.add(lock);
  return () => {
    held.delete(lock);
    lock.close();
  };
}

/** Whether a process holds the lock. Several processes can ask at once without blocking each other. */
export function isLocked(file: string): boolean {
  try {
    const lock = attempt(file, "BEGIN; SELECT 1 FROM sqlite_master", 0);
    lock?.close();
    return !lock;
  } catch (error) {
    // The file never existed, or was deleted just now, as happens when a room ends.
    if (!existsSync(file)) return false;
    throw error;
  }
}
