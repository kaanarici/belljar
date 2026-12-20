// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { isProcessAlive } from "@belljar/engine";
import { isLinuxResourceAbsentError } from "./host-filter.ts";
import type { NetnsCommandInvocation, NetnsTeardownStepFailure } from "./netns-types.ts";
import { createDefaultSystemAdapter } from "./netns-upstream.ts";
import { reclaimVmCgroups, type VmCgroupConfig } from "./vm-cgroup.ts";

export interface HostReclaimAdapter {
  exec(invocation: NetnsCommandInvocation): Promise<{ stdout: string; stderr: string }>;
  listProcesses(): Array<{ pid: number; argv: readonly string[] }>;
  kill(pid: number, signal: NodeJS.Signals): void;
  isAlive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
}

export interface HostReclaimOptions {
  readonly runtimeDir: string;
  /** Live VM working dirs (a booting VM is owned before its pid is known). */
  readonly ownsWorkDir: (workDir: string) => boolean;
  /** Live netns slots. */
  readonly ownsSlot: (slot: number) => boolean;
  /** Reclaim host-global netns / veth / nft state; only safe while holding the single-daemon host lock. */
  readonly network: boolean;
  /** Optional per-VM cgroup v2 config to reclaim abandoned empty `vm-*` cgroups after VMM kill. */
  readonly vmCgroup?: VmCgroupConfig;
  /** Live VM IDs (`vm-*`) owned by this provider; defaults to checking `ownsWorkDir(resolve(runtimeDir, id))`. */
  readonly ownsVmId?: (vmId: string) => boolean;
  readonly adapter?: HostReclaimAdapter;
}

export interface HostReclaimReport {
  readonly killedPids: number[];
  /** Work directories of leaked VMMs that survived SIGKILL; callers must preserve these for retry. */
  readonly survivingWorkDirs: string[];
  readonly nftTables: string[];
  readonly veths: string[];
  readonly netns: string[];
  readonly cgroups: string[];
  readonly failures: NetnsTeardownStepFailure[];
}

function listLinuxProcesses(): Array<{ pid: number; argv: string[] }> {
  if (process.platform !== "linux") return [];
  const out: Array<{ pid: number; argv: string[] }> = [];
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      if (argv.length > 0) out.push({ pid, argv });
    } catch {
      // Exited while scanning.
    }
  }
  return out;
}

export function createDefaultHostReclaimAdapter(): HostReclaimAdapter {
  const { exec } = createDefaultSystemAdapter();
  return {
    exec,
    listProcesses: listLinuxProcesses,
    kill: (pid, signal) => process.kill(pid, signal),
    isAlive: isProcessAlive,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** `--api-sock <runtimeDir>/vm-*\/api.sock` names a Belljar Firecracker VMM; returns its workDir. */
function belljarVmmWorkDir(argv: readonly string[], runtimeDir: string): string | undefined {
  const flag = argv.indexOf("--api-sock");
  const sock = flag === -1 ? undefined : argv[flag + 1];
  if (!sock) return undefined;
  const workDir = dirname(resolve(sock));
  return dirname(workDir) === resolve(runtimeDir) && /\/vm-[^/]+$/.test(workDir) ? workDir : undefined;
}

const slotOf = (name: string, prefix: string) => Number(name.slice(prefix.length));

/**
 * Ordered crash reclaim: Firecracker VMMs first (they hold the TAPs), then `belljar_host_*` nft tables
 * (they reference the veths), then `pvh*` veths, then `belljar-vm-*` netns after killing anything left
 * inside them. Every step records failures and keeps going; absent resources count as reclaimed.
 */
export async function reclaimHost(options: HostReclaimOptions): Promise<HostReclaimReport> {
  const sys = options.adapter ?? createDefaultHostReclaimAdapter();
  const report: HostReclaimReport = {
    killedPids: [],
    survivingWorkDirs: [],
    nftTables: [],
    veths: [],
    netns: [],
    cgroups: [],
    failures: [],
  };

  const killAll = async (
    pids: number[],
    step: string,
  ): Promise<{ killed: number[]; survivors: number[] }> => {
    for (const pid of pids) {
      try {
        sys.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    for (let i = 0; i < 50 && pids.some((pid) => sys.isAlive(pid)); i++) await sys.sleep(20);
    const survivors = pids.filter((pid) => sys.isAlive(pid));
    for (const pid of survivors)
      report.failures.push({ step, error: new Error(`pid ${pid} survived SIGKILL`) });
    return { killed: pids.filter((pid) => !survivors.includes(pid)), survivors };
  };

  const leaked: Array<{ pid: number; workDir: string }> = [];
  for (const { pid, argv } of sys.listProcesses()) {
    const workDir = belljarVmmWorkDir(argv, options.runtimeDir);
    if (pid !== process.pid && workDir !== undefined && !options.ownsWorkDir(workDir)) {
      leaked.push({ pid, workDir });
    }
  }
  const vmmResult = await killAll(
    leaked.map((entry) => entry.pid),
    "vmm_kill",
  );
  report.killedPids.push(...vmmResult.killed);
  const survivorPids = new Set(vmmResult.survivors);
  const survivingWorkDirs = new Set<string>();
  const survivingVmIds = new Set<string>();
  for (const entry of leaked) {
    if (survivorPids.has(entry.pid)) {
      survivingWorkDirs.add(entry.workDir);
      survivingVmIds.add(basename(entry.workDir));
    }
  }
  report.survivingWorkDirs.push(...survivingWorkDirs);

  if (options.vmCgroup && options.vmCgroup.enabled !== false) {
    const ownsVmId =
      options.ownsVmId ?? ((vmId: string) => options.ownsWorkDir(resolve(options.runtimeDir, vmId)));
    report.cgroups.push(
      ...reclaimVmCgroups(options.vmCgroup, {
        ownsVmId,
        preserveVmIds: survivingVmIds,
      }),
    );
  }
  if (!options.network) return report;

  const list = async (step: string, args: string[], command = "ip"): Promise<string> => {
    try {
      return (await sys.exec({ command, args })).stdout;
    } catch (error) {
      report.failures.push({ step, error });
      return "";
    }
  };
  const remove = async (
    step: string,
    kind: "nft_table" | "ip_link" | "ip_netns",
    invocation: NetnsCommandInvocation,
  ): Promise<boolean> => {
    try {
      await sys.exec(invocation);
      return true;
    } catch (error) {
      if (isLinuxResourceAbsentError(kind, error)) return true;
      report.failures.push({ step, error });
      return false;
    }
  };
  const unowned = (text: string, pattern: RegExp, prefix: string) =>
    [...new Set(Array.from(text.matchAll(pattern), (m) => m[1] ?? ""))].filter(
      (name) => !options.ownsSlot(slotOf(name, prefix)),
    );

  const tables = unowned(
    await list("nft_list", ["list", "tables"], "nft"),
    /^table inet (belljar_host_\d+)$/gm,
    "belljar_host_",
  );
  for (const table of tables) {
    if (
      await remove("nft_delete", "nft_table", { command: "nft", args: ["delete", "table", "inet", table] })
    ) {
      report.nftTables.push(table);
    }
  }

  const veths = unowned(await list("link_list", ["-o", "link", "show"]), /^\d+:\s+(pvh\d+)[@:]/gm, "pvh");
  for (const veth of veths) {
    if (await remove("veth_delete", "ip_link", { command: "ip", args: ["link", "del", veth] })) {
      report.veths.push(veth);
    }
  }

  const namespaces = unowned(
    await list("netns_list", ["netns", "list"]),
    /^(belljar-vm-\d+)\b/gm,
    "belljar-vm-",
  );
  for (const ns of namespaces) {
    const pids = (await list("netns_pids", ["netns", "pids", ns]))
      .split(/\s+/)
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    await killAll(pids, "netns_pid_kill");
    if (await remove("netns_delete", "ip_netns", { command: "ip", args: ["netns", "del", ns] })) {
      report.netns.push(ns);
    }
  }
  return report;
}
