// SPDX-License-Identifier: Apache-2.0
// Platform disk primitives for the effect store: the storage barrier (fsync, plus F_FULLFSYNC on Darwin),
// flock, and the store's typed errors.
import { dlopen, FFIType } from "bun:ffi";
import { appendFileSync, fsyncSync } from "node:fs";

export const LOCK_EX = 2;
export const LOCK_NB = 4;
export const LOCK_UN = 8;
const F_FULLFSYNC = 51;

export type EffectStoreErrorCode =
  | "storage_unavailable"
  | "barrier_failed"
  | "backend_unqualified"
  | "lock_timeout"
  | "stream_corrupt"
  | "invalid_transition";

export class EffectStoreError extends Error {
  constructor(
    readonly code: EffectStoreErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "EffectStoreError";
  }
}

/** One storage barrier per file or directory; any failure blocks durable mode. */
export interface Barrier {
  readonly name: string;
  sync(fd: number, path: string): void;
}

export type SyncTrace = (event: { op: string; path: string; ok: boolean; atMs: number }) => void;

let fcntlFn: ((fd: number, cmd: number) => number) | undefined;
let flockFn: ((fd: number, op: number) => number) | undefined;
export function libc() {
  if (fcntlFn && flockFn) return { fcntl: fcntlFn, flock: flockFn };
  const lib = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
  // F_FULLFSYNC takes no third argument, so the non-variadic binding is safe.
  const h = dlopen(lib, {
    fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  fcntlFn = (fd, cmd) => h.symbols.fcntl(fd, cmd);
  flockFn = (fd, op) => h.symbols.flock(fd, op);
  return { fcntl: fcntlFn, flock: flockFn };
}

const nowMs = () => performance.timeOrigin + performance.now();

/** Darwin: fsync plus F_FULLFSYNC; Linux: fsync. Every other platform is unqualified. */
export function systemBarrier(trace?: SyncTrace, failInjected = false): Barrier {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    throw new EffectStoreError("backend_unqualified", `no qualified storage barrier on ${platform}`);
  }
  return {
    name: platform === "darwin" ? "darwin-f_fullfsync" : "linux-fsync",
    sync(fd, path) {
      let ok = false;
      try {
        if (failInjected) throw new Error("injected barrier failure");
        fsyncSync(fd);
        if (platform === "darwin" && libc().fcntl(fd, F_FULLFSYNC) !== 0)
          throw new Error("F_FULLFSYNC failed");
        ok = true;
      } catch (error) {
        throw new EffectStoreError("barrier_failed", `${path}: ${(error as Error).message}`);
      } finally {
        trace?.({ op: platform === "darwin" ? "f_fullfsync" : "fsync", path, ok, atMs: nowMs() });
      }
    },
  };
}

/** Appends one JSON line per barrier to `BELLJAR_EFFECT_TRACE` so a harness can order syncs against effects. */
export function envSyncTrace(): SyncTrace | undefined {
  const path = process.env.BELLJAR_EFFECT_TRACE?.trim();
  if (!path) return undefined;
  return (event) => appendFileSync(path, `${JSON.stringify({ pid: process.pid, ...event })}\n`);
}
