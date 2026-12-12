// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  linkSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isProcessAlive } from "@belljar/engine";

export const HOST_LOCK_FILE = "belljar-host.lock";

export class HostLockHeldError extends Error {
  readonly code = "HOST_LOCK_HELD";
  constructor(
    readonly lockPath: string,
    readonly holderPid: number,
  ) {
    super(`Another Belljar daemon (pid=${holderPid}) holds ${lockPath}; refusing to share 10.200.0.0/16`);
    this.name = "HostLockHeldError";
  }
}

export interface HostLock {
  readonly path: string;
  /** True while the lock file on disk is still the inode this process created. */
  held(): boolean;
  /** Unlinks the lock file only if it is still ours (never another daemon's takeover). */
  release(): void;
}

export interface HostLockDeps {
  readonly pid?: number;
  readonly isAlive?: (pid: number) => boolean;
}

type Inode = { dev: number; ino: number };
/** Lock paths held by providers in this process: a pid match alone could be a recycled pid (e.g. pid 1). */
const heldInProcess = new Set<string>();
const sameInode = (a: Inode, b: Inode) => a.dev === b.dev && a.ino === b.ino;

function statOrNull(path: string): Inode | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/**
 * Takes the single-daemon host lock (atomic `link()` of `<dir>/belljar-host.lock` holding our pid).
 * A lock whose pid is dead is taken over, but only after re-verifying the stale file's inode so two
 * racing daemons never both unlink a fresh lock.
 */
export function acquireHostLock(dir: string, deps: HostLockDeps = {}): HostLock {
  const path = join(dir, HOST_LOCK_FILE);
  const pid = deps.pid ?? process.pid;
  const isAlive = deps.isAlive ?? isProcessAlive;
  if (heldInProcess.has(path)) throw new HostLockHeldError(path, pid);
  for (let attempt = 0; attempt < 2; attempt++) {
    // Publish a fully written pid file atomically: link() fails with EEXIST instead of exposing an empty lock.
    const tmp = `${path}.${randomUUID()}`;
    writeFileSync(tmp, `${pid}\n`, { mode: 0o600 });
    let mine: Inode;
    try {
      mine = statSync(tmp);
      linkSync(tmp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let staleFd: number;
      try {
        staleFd = openSync(path, "r");
      } catch {
        continue; // Holder released between our create and open.
      }
      let staleInode: Inode;
      let holder: number;
      try {
        staleInode = fstatSync(staleFd);
        holder = Number.parseInt(readFileSync(staleFd, "utf8").trim(), 10);
      } finally {
        closeSync(staleFd);
      }
      if (Number.isInteger(holder) && holder > 0 && holder !== pid && isAlive(holder)) {
        throw new HostLockHeldError(path, holder);
      }
      const current = statOrNull(path);
      if (current && sameInode(current, staleInode)) rmSync(path, { force: true });
      continue;
    } finally {
      unlinkSync(tmp);
    }
    heldInProcess.add(path);
    const held = () => {
      const current = statOrNull(path);
      return current !== null && sameInode(current, mine);
    };
    return {
      path,
      held,
      release: () => {
        heldInProcess.delete(path);
        if (held()) unlinkSync(path);
      },
    };
  }
  throw new Error(`Could not take host lock ${path}: contended stale-lock takeover`);
}
