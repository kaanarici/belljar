// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Default delegated cgroup v2 parent for per-VM groups. */
export const DEFAULT_VM_CGROUP_ROOT = "/sys/fs/cgroup/belljar";

/** `cpu.max` period: 20 ms instead of the 100 ms default so a capped VM is throttled in short slices. */
export const VM_CGROUP_CPU_PERIOD_US = 20_000;

export interface VmCgroupFs {
  mkdir(path: string): void;
  write(path: string, data: string): void;
  rmdir(path: string): void;
  readdir?(path: string): string[];
  readFile?(path: string): string;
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
  /** Reads `memory.current` in bytes when the memory controller is delegated, otherwise `undefined`. */
  readMemoryCurrentBytes?(): number | undefined;
  /** Writes `cgroup.kill`; returns whether the kernel accepted it. */
  kill(): boolean;
  remove(): void;
}

export type VmCgroupPlacer = (vmId: string, pid: number) => VmCgroup | undefined;

const nodeFs: Required<VmCgroupFs> = {
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  write: (path, data) => writeFileSync(path, data),
  rmdir: (path) => rmdirSync(path),
  readdir: (path) => readdirSync(path),
  readFile: (path) => readFileSync(path, "utf8"),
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
  const readFile = fs.readFile ?? (config.fs ? undefined : nodeFs.readFile);
  const root = config.root ?? DEFAULT_VM_CGROUP_ROOT;
  let usable: boolean | undefined = (config.platform ?? process.platform) === "linux" ? undefined : false;
  return (vmId, pid) => {
    if (usable === undefined) {
      usable = attempt(() => fs.mkdir(root));
      // Enable cpu and memory controllers independently so hosts with only one delegated still use it.
      if (usable) {
        attempt(() => fs.write(join(root, "cgroup.subtree_control"), "+cpu"));
        attempt(() => fs.write(join(root, "cgroup.subtree_control"), "+memory"));
      }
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
      readMemoryCurrentBytes: () => {
        if (!readFile) return undefined;
        try {
          const raw = readFile(join(path, "memory.current")).trim();
          if (!/^\d+$/.test(raw)) return undefined;
          const parsed = Number(raw);
          return Number.isSafeInteger(parsed) ? parsed : undefined;
        } catch {
          return undefined;
        }
      },
      kill: () => write("cgroup.kill", "1"),
      remove: () => void attempt(() => fs.rmdir(path)),
    };
  };
}

export interface ReclaimVmCgroupsOptions {
  /** Live VM IDs owned by this provider (kept even if not yet populated). */
  readonly ownsVmId: (vmId: string) => boolean;
  /** VM IDs whose VMM process survived termination (kept for retry). */
  readonly preserveVmIds?: ReadonlySet<string>;
}

/**
 * Removes empty, unowned `vm-*` cgroups under the configured root after crash recovery.
 * Any cgroup with live tasks in `cgroup.procs` (or failing `rmdir` with `EBUSY`) is left untouched.
 */
export function reclaimVmCgroups(config: VmCgroupConfig, options: ReclaimVmCgroupsOptions): string[] {
  if (config.enabled === false) return [];
  if ((config.platform ?? process.platform) !== "linux") return [];
  const fs = config.fs ?? nodeFs;
  const readdir = fs.readdir ?? (config.fs ? undefined : nodeFs.readdir);
  const readFile = fs.readFile ?? (config.fs ? undefined : nodeFs.readFile);
  if (!readdir) return [];

  const root = config.root ?? DEFAULT_VM_CGROUP_ROOT;
  let entries: string[];
  try {
    entries = readdir(root);
  } catch {
    return [];
  }

  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.startsWith("vm-")) continue;
    if (options.ownsVmId(entry) || options.preserveVmIds?.has(entry)) continue;
    const path = join(root, entry);
    if (readFile) {
      try {
        if (readFile(join(path, "cgroup.procs")).trim().length > 0) continue;
      } catch {
        // Proceed to rmdir only if procs file is absent or unreadable; kernel still refuses non-empty cgroups.
      }
    }
    if (attempt(() => fs.rmdir(path))) {
      removed.push(path);
    }
  }
  return removed;
}
