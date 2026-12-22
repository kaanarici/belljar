// SPDX-License-Identifier: Apache-2.0
// Programs of the host: `ip`, `nft` and `wg`, which end by themselves, and Firecracker and tunnels, which run on.
import { Database } from "bun:sqlite";
import { execFile, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settlesWithin } from "@belljar/contracts";

const EXIT_LIMIT_MS = 10_000;

export interface Running {
  readonly pid: number;
  isAlive(): boolean;
  /** False if it is still there after a while. */
  kill(): Promise<boolean>;
}

export function start([program = "", ...args]: readonly string[], cwd?: string): Running {
  const child = spawn(program, args, { cwd, stdio: "ignore" });
  const exited = Promise.withResolvers<void>();
  let isGone = false;
  for (const event of ["exit", "error"])
    child.once(event, () => {
      isGone = true;
      exited.resolve();
    });
  return {
    pid: child.pid ?? 0,
    isAlive: () => !isGone,
    kill() {
      child.kill("SIGKILL");
      return settlesWithin(exited.promise, EXIT_LIMIT_MS);
    },
  };
}

/** Runs a program to its end and returns what it wrote. Secrets go in through `input`: arguments can be seen by all. */
export function run([program = "", ...args]: readonly string[], input = ""): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = execFile(program, args, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  // It may end without reading.
  child.stdin?.on("error", () => {}).end(input);
  return promise;
}

export class HostLockHeldError extends Error {
  readonly code = "HOST_LOCK_HELD";
  constructor(readonly path: string) {
    super(`Another Belljar daemon holds ${path}. Only one per host can give machines network cards`);
    this.name = "HostLockHeldError";
  }
}

function lockDir(): string {
  const dirs = [join(tmpdir(), "belljar-host")];
  if (process.platform === "linux") dirs.unshift("/run/belljar");
  let failure: unknown;
  for (const dir of dirs)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    } catch (error) {
      failure = error;
    }
  throw failure;
}

/** Keeps other daemons on this host away until the returned function is called, or this process is gone. */
export function lockHost(dir = lockDir()): () => void {
  const path = join(dir, "network.lock");
  const lock = new Database(path, { create: true });
  try {
    lock.run("PRAGMA locking_mode = EXCLUSIVE");
    lock.run("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    throw (error as { code?: string }).code === "SQLITE_BUSY" ? new HostLockHeldError(path) : error;
  }
  return () => lock.close();
}
