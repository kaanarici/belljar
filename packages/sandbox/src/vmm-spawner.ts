import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isProcessAlive } from "@belljar/engine";
import { firstExecutable } from "./prewarm.ts";
import {
  type SpawnVmmRequest,
  UnreapedVmmBootError,
  type VmmProcessHandle,
  type VmmSpawner,
} from "./provider-types.ts";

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

export function resolvePrctlMergeBinary(
  firecrackerBinaryPath: string,
  explicitPath?: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return firstExecutable([
    explicitPath,
    env.BELLJAR_PRCTL_MERGE_BIN,
    firecrackerBinaryPath.includes("/") ? join(dirname(firecrackerBinaryPath), "prctl-merge") : undefined,
    resolve(import.meta.dir, "../host/prctl-merge"),
  ]);
}

export function buildFirecrackerSpawnCommand(
  binaryPath: string,
  req: Pick<SpawnVmmRequest, "apiSocketPath" | "id" | "enableMemoryMerge" | "netnsName">,
  options: {
    platform?: NodeJS.Platform;
    prctlMergeBinaryPath?: string;
    env?: Record<string, string | undefined>;
  } = {},
): { command: string; args: string[]; ksmWrapper: "none" | "prctl-merge" } {
  const fcArgs = ["--api-sock", req.apiSocketPath, "--id", req.id];
  const platform = options.platform ?? process.platform;
  let innerCommand = binaryPath;
  let innerArgs = fcArgs;
  let ksmWrapper: "none" | "prctl-merge" = "none";

  if (req.enableMemoryMerge && platform === "linux") {
    const prctlMergeBin = resolvePrctlMergeBinary(binaryPath, options.prctlMergeBinaryPath, options.env);
    if (!prctlMergeBin) {
      throw new Error(
        "enableMemoryMerge requires the prctl-merge helper: compile packages/sandbox/host/prctl-merge.c " +
          "(cc -O2 -o packages/sandbox/host/prctl-merge packages/sandbox/host/prctl-merge.c), " +
          "or point prctlMergeBinaryPath / BELLJAR_PRCTL_MERGE_BIN at an executable build",
      );
    }
    innerCommand = prctlMergeBin;
    innerArgs = [binaryPath, ...fcArgs];
    ksmWrapper = "prctl-merge";
  }

  if (req.netnsName && platform === "linux") {
    return {
      command: "ip",
      args: ["netns", "exec", req.netnsName, innerCommand, ...innerArgs],
      ksmWrapper,
    };
  }

  return { command: innerCommand, args: innerArgs, ksmWrapper };
}

export function createRealFirecrackerSpawner(
  binaryPath: string,
  apiSocketTimeoutMs = 5_000,
  prctlMergeBinaryPath?: string,
): VmmSpawner {
  return async (req: SpawnVmmRequest): Promise<VmmProcessHandle> => {
    const spec = buildFirecrackerSpawnCommand(binaryPath, req, {
      ...(prctlMergeBinaryPath ? { prctlMergeBinaryPath } : {}),
    });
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

    const killAndReap = async (): Promise<{ exited: boolean }> => {
      for (const [signal, graceMs] of [
        ["SIGTERM", 1_000],
        ["SIGKILL", 500],
      ] as const) {
        if (exited) break;
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
        await exitWithin(graceMs);
      }
      return { exited: exited || (pid > 0 && !isProcessAlive(pid)) };
    };

    const handle: VmmProcessHandle = {
      id: req.id,
      pid,
      apiSocketPath: req.apiSocketPath,
      vsockUdsPath: req.vsockUdsPath,
      workDir: req.workDir,
      isAlive: () => !exited && (pid <= 0 || isProcessAlive(pid)),
      killAndReap,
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
