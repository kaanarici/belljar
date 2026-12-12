// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** `cpu.max` period: 20 ms instead of the 100 ms default so a capped VM is throttled in short slices. */
export const VM_CGROUP_CPU_PERIOD_US = 20_000;

export interface VmCgroupFs {
  mkdir(path: string): void;
  write(path: string, data: string): void;
  rmdir(path: string): void;
}

export interface VmCgroupConfig {
  readonly enabled?: boolean;
  /** Delegated cgroup v2 parent for per-VM groups (default `/sys/fs/cgroup/belljar`). */
  readonly root?: string;
  /** Steady-state CPU cap in cores applied once a lease is bound (default: the VM's vCPU count). */
  readonly activeCpuCores?: number;
  readonly fs?: VmCgroupFs;
  readonly platform?: NodeJS.Platform;
}

/** One VMM's cgroup. Every write is best-effort: a failed write never fails a lease. */
export interface VmCgroup {
  readonly path: string;
  /** `cpu.weight=1`: a warm-pool boot yields CPU to active leases. */
  warmup(): void;
  /** Normal weight plus the deferred `cpu.max` cap, applied after boot and Chrome launch. */
  activate(cores: number): void;
  /** Writes `cgroup.kill`; returns whether the kernel accepted it. */
  kill(): boolean;
  remove(): void;
}

export type VmCgroupPlacer = (vmId: string, pid: number) => VmCgroup | undefined;

const nodeFs: VmCgroupFs = {
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  write: (path, data) => writeFileSync(path, data),
  rmdir: (path) => rmdirSync(path),
};

function attempt(fn: () => void): boolean {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
}

/**
 * Places each VMM in `<root>/<vmId>`. Off Linux, or when the root cannot be created (unprivileged,
 * cgroup v1, no delegation), placement is a no-op and VMs run unconfined exactly as before.
 */
export function createVmCgroupPlacer(config: VmCgroupConfig = {}): VmCgroupPlacer {
  const fs = config.fs ?? nodeFs;
  const root = config.root ?? "/sys/fs/cgroup/belljar";
  let usable: boolean | undefined = (config.platform ?? process.platform) === "linux" ? undefined : false;
  return (vmId, pid) => {
    if (usable === undefined) {
      usable = attempt(() => fs.mkdir(root));
      // Without the cpu controller the cgroup still confines and kills; only the CPU knobs no-op.
      if (usable) attempt(() => fs.write(join(root, "cgroup.subtree_control"), "+cpu"));
    }
    if (!usable || pid <= 0) return undefined;
    const path = join(root, vmId);
    if (!attempt(() => fs.mkdir(path))) return undefined;
    if (!attempt(() => fs.write(join(path, "cgroup.procs"), String(pid)))) {
      attempt(() => fs.rmdir(path));
      return undefined;
    }
    const write = (file: string, data: string) => attempt(() => fs.write(join(path, file), data));
    return {
      path,
      warmup: () => void write("cpu.weight", "1"),
      activate: (cores) => {
        write("cpu.weight", "100");
        const cap = config.activeCpuCores ?? cores;
        if (cap > 0)
          write("cpu.max", `${Math.round(cap * VM_CGROUP_CPU_PERIOD_US)} ${VM_CGROUP_CPU_PERIOD_US}`);
      },
      kill: () => write("cgroup.kill", "1"),
      remove: () => void attempt(() => fs.rmdir(path)),
    };
  };
}
