// SPDX-License-Identifier: Apache-2.0
// Programs of the host: `ip`, `nft` and `wg`, which end by themselves, and Firecracker and tunnels, which run on.
import { Database } from "bun:sqlite";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ignored, isProcessAlive, settlesWithin } from "@belljar/contracts";
import { sessionDirOwner } from "@belljar/engine/internal";

const EXIT_LIMIT_MS = 10_000;

export interface Running {
  readonly pid: number;
  isAlive(): boolean;
  /** False if it is still there after a while. */
  kill(): Promise<boolean>;
}

/** The kernel ends it with this process, however that ends: after a kill nobody else would. */
export function start(command: readonly string[], cwd?: string): Running {
  const withUs = process.platform === "linux" ? ["setpriv", "--pdeathsig", "KILL"] : [];
  const [program = "", ...args] = [...withUs, ...command];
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

/**
 * Ends the machines of daemons on this host that are gone. The kernel does that already, but not for daemons from
 * before it was asked to. Each machine runs in a folder inside the one that names its daemon's process.
 */
export function endLeftMachines(): void {
  if (process.platform !== "linux") return;
  for (const pid of readdirSync("/proc").map(Number).filter(Boolean))
    try {
      const daemon = sessionDirOwner(readlinkSync(`/proc/${pid}/cwd`).split("/").at(-2) ?? "");
      if (!daemon || isProcessAlive(daemon)) continue;
      // Somebody may only be looking around in there.
      if (readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes("--api-sock"))
        process.kill(pid, "SIGKILL");
    } catch (error) {
      ignored("host: a process that ended meanwhile, or is somebody else's")(error);
    }
}
