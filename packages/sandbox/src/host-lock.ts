// SPDX-License-Identifier: Apache-2.0
import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const HOST_LOCK_FILE = "belljar-host.lock";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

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
  /** True while this process still holds the kernel flock on the current lock inode. */
  held(): boolean;
  /** Releases the kernel flock and closes the descriptor (never unlinks the lock file). */
  release(): void;
}

export interface HostLockDeps {
  readonly pid?: number;
  /** Override `flock(fd, operation)` for unit tests; defaults to libc `flock(2)`. */
  readonly flock?: (fd: number, operation: number) => number;
}

type Inode = { dev: number; ino: number };
/** Canonical lock paths held by providers in this process. */
const heldInProcess = new Set<string>();
const sameInode = (a: Inode, b: Inode) => a.dev === b.dev && a.ino === b.ino;

let cachedFlock: ((fd: number, operation: number) => number) | undefined;

function loadSystemFlock(): (fd: number, operation: number) => number {
  if (cachedFlock) return cachedFlock;
  const candidates =
    process.platform === "darwin"
      ? ["libSystem.B.dylib"]
      : ["libc.so.6", "libc.so", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"];
  let lastError: unknown;
  for (const lib of candidates) {
    try {
      const handle = dlopen(lib, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });
      cachedFlock = (fd, op) => handle.symbols.flock(fd, op);
      return cachedFlock;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `Unable to load libc flock(2) for Belljar host lock: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

/**
 * Returns a stable host-wide lock directory independent of per-provider `runtimeDir`.
 * Prefers `/run/belljar` on Linux when writable, otherwise `<tmpdir>/belljar-host`.
 */
export function defaultHostLockDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "linux") {
    const runDir = "/run/belljar";
    try {
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      return runDir;
    } catch {
      // Unprivileged Linux user without write access to /run.
    }
  }
  const fallback = join(tmpdir(), "belljar-host");
  mkdirSync(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

function statOrNull(path: string): Inode | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function readHolderPid(path: string): number {
  try {
    const parsed = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

/**
 * Acquires the single-daemon host lock via kernel-managed `flock(2)` (`LOCK_EX | LOCK_NB`) on
 * `<dir>/belljar-host.lock`. The descriptor stays open for the provider lifetime, so a crash or
 * `SIGKILL` releases the lock atomically in the kernel without any stale-file unlink race.
 */
export function acquireHostLock(dir: string, deps: HostLockDeps = {}): HostLock {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = resolve(join(dir, HOST_LOCK_FILE));
  const pid = deps.pid ?? process.pid;
  const flock = deps.flock ?? loadSystemFlock();
  if (heldInProcess.has(path)) throw new HostLockHeldError(path, pid);

  for (let attempt = 0; attempt < 3; attempt++) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR, 0o600);
    let locked = false;
    try {
      if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
        const holder = readHolderPid(path);
        throw new HostLockHeldError(path, holder);
      }
      locked = true;
      const mine = fstatSync(fd);
      const current = statOrNull(path);
      if (!current || !sameInode(current, mine)) {
        // Lock file was externally unlinked/replaced between open() and flock(); retry cleanly.
        flock(fd, LOCK_UN);
        locked = false;
        closeSync(fd);
        continue;
      }
      ftruncateSync(fd, 0);
      writeSync(fd, `${pid}\n`, 0, "utf8");
      heldInProcess.add(path);
      let released = false;
      const held = () => {
        if (released) return false;
        const onDisk = statOrNull(path);
        return onDisk !== null && sameInode(onDisk, mine);
      };
      return {
        path,
        held,
        release: () => {
          if (released) return;
          released = true;
          heldInProcess.delete(path);
          try {
            flock(fd, LOCK_UN);
          } catch {
            // Best-effort unlock before closing fd (close also releases flock).
          }
          try {
            closeSync(fd);
          } catch {
            // Already closed.
          }
        },
      };
    } catch (error) {
      if (locked) {
        try {
          flock(fd, LOCK_UN);
        } catch {
          // ignore
        }
      }
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      throw error;
    }
  }
  throw new Error(`Could not stabilize host lock ${path}: lock file was replaced concurrently`);
}
