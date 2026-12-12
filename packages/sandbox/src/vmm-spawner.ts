import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isProcessAlive } from "@belljar/engine";
import {
  type SpawnVmmRequest,
  UnreapedVmmBootError,
  type VmmProcessHandle,
  type VmmSpawner,
} from "./provider-types.ts";
import type { VmCgroup, VmCgroupPlacer } from "./vm-cgroup.ts";

export interface ReapableProcess {
  signal(signal: NodeJS.Signals): void;
  /** Resolves once the process exited or `ms` elapsed. */
  exitWithin(ms: number): Promise<void>;
  exited(): boolean;
}

/** SIGTERM, then SIGKILL, then `cgroup.kill` as the last resort; removes the cgroup once exit is confirmed. */
export async function killAndReapVmm(proc: ReapableProcess, cgroup?: VmCgroup): Promise<{ exited: boolean }> {
  for (const [signal, graceMs] of [
    ["SIGTERM", 1_000],
    ["SIGKILL", 500],
  ] as const) {
    if (proc.exited()) break;
    try {
      proc.signal(signal);
    } catch {
      // already gone
    }
    await proc.exitWithin(graceMs);
  }
  if (!proc.exited() && cgroup?.kill()) await proc.exitWithin(500);
  const exited = proc.exited();
  if (exited) cgroup?.remove();
  return { exited };
}

function waitForPathExists(filePath: string, isAlive: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    const tick = () => {
      if (existsSync(filePath)) {
        resolve();
        return;
      }
      if (!isAlive()) {
        reject(new Error(`Firecracker VMM exited before creating ${filePath}`));
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for Firecracker API socket ${filePath}`));
        return;
      }
      setTimeout(tick, 2);
    };
    tick();
  });
}

export function buildFirecrackerSpawnCommand(
  binaryPath: string,
  req: Pick<SpawnVmmRequest, "apiSocketPath" | "id" | "netnsName">,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  const fcArgs = ["--api-sock", req.apiSocketPath, "--id", req.id];
  if (req.netnsName && platform === "linux") {
    return { command: "ip", args: ["netns", "exec", req.netnsName, binaryPath, ...fcArgs] };
  }
  return { command: binaryPath, args: fcArgs };
}

export function createRealFirecrackerSpawner(
  binaryPath: string,
  apiSocketTimeoutMs = 5_000,
  placeInCgroup?: VmCgroupPlacer,
): VmmSpawner {
  return async (req: SpawnVmmRequest): Promise<VmmProcessHandle> => {
    const spec = buildFirecrackerSpawnCommand(binaryPath, req);
    const child = spawn(spec.command, spec.args, {
      cwd: req.workDir,
      stdio: ["ignore", "ignore", "ignore"],
      detached: false,
    });
    const pid = child.pid ?? -1;
    let exited = false;
    const exitPromise = new Promise<void>((resolve) => {
      child.once("exit", () => {
        exited = true;
        resolve();
      });
      child.once("error", () => {
        exited = true;
        resolve();
      });
    });

    /** Resolves once the VMM exited or `ms` elapsed, whichever comes first. */
    const exitWithin = async (ms: number): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    };

    const cgroup = exited ? undefined : placeInCgroup?.(req.id, pid);
    const killAndReap = () =>
      killAndReapVmm(
        {
          signal: (signal) => child.kill(signal),
          exitWithin,
          exited: () => exited || (pid > 0 && !isProcessAlive(pid)),
        },
        cgroup,
      );

    const handle: VmmProcessHandle = {
      id: req.id,
      pid,
      apiSocketPath: req.apiSocketPath,
      vsockUdsPath: req.vsockUdsPath,
      workDir: req.workDir,
      isAlive: () => !exited && (pid <= 0 || isProcessAlive(pid)),
      killAndReap,
      ...(cgroup ? { cgroup } : {}),
    };

    try {
      await waitForPathExists(req.apiSocketPath, () => !exited, apiSocketTimeoutMs);
    } catch (error) {
      const reapRes = await killAndReap().catch(() => ({ exited: false }));
      if (!reapRes.exited) {
        throw new UnreapedVmmBootError(handle, error);
      }
      throw error;
    }

    return handle;
  };
}
