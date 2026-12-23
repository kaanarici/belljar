// SPDX-License-Identifier: Apache-2.0
// What processes use, by Linux' own books. Pages that several share are split between them (PSS).
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

function parentOf(pid: string): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  } catch {
    // It ended while we looked.
    return undefined;
  }
}

/** Everything a process started, and what those started. */
export function descendants(root: number): number[] {
  const parents = new Map(
    readdirSync("/proc")
      .filter((name) => /^\d+$/.test(name))
      .map((pid) => [Number(pid), parentOf(pid)]),
  );
  const isBelow = (pid: number | undefined): boolean =>
    pid !== undefined && pid > 1 && (parents.get(pid) === root || isBelow(parents.get(pid)));
  return [...parents.keys()].filter(isBelow);
}

/** Megabytes. Chrome's own processes and a container's may only be read as root. */
export function usedMB(pids: readonly number[]): number {
  if (!pids.length) return 0;
  const files = pids.map((pid) => `/proc/${pid}/smaps_rollup`);
  const { stdout, stderr } = spawnSync("sudo", ["-n", "grep", "-sh", "^Pss:", ...files], {
    encoding: "utf8",
  });
  const sizes = [...stdout.matchAll(/^Pss:\s+(\d+) kB/gm)].map(([, kB]) => Number(kB));
  if (sizes.length < pids.length / 2)
    throw new Error(`cannot read the memory of ${pids.length} processes: ${stderr}`);
  return sizes.reduce((sum, kB) => sum + kB, 0) / 1024;
}

export const freeMB = () =>
  Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1]) / 1024;
