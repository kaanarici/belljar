// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { parsePsTimeMs, r2 } from "../../arch-suite/src/metrics.ts";

export type ChromeProcRole = "browser" | "gpu" | "network" | "utility" | "renderer" | "other";

export interface ProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly rssBytes: number;
  readonly cpuMs: number;
  readonly args: string;
  readonly role: ChromeProcRole;
}

export interface RoleFootprint {
  readonly count: number;
  readonly physFootprintBytes: number;
  readonly rssBytes: number;
}

export interface TreeFootprintSnapshot {
  readonly processCount: number;
  readonly summaryFootprintBytes: number;
  readonly summedPhysFootprintBytes: number;
  readonly summedRssBytes: number;
  readonly totalCpuMs: number;
  readonly byRole: Record<ChromeProcRole, RoleFootprint>;
}

export interface VmmapSummary {
  readonly pid: number;
  readonly physicalFootprintBytes: number;
  readonly physicalFootprintPeakBytes: number;
}

export function classifyChromeRole(args: string, isRoot: boolean): ChromeProcRole {
  if (isRoot) return "browser";
  if (args.includes("--type=renderer")) return "renderer";
  if (args.includes("--type=gpu-process")) return "gpu";
  if (args.includes("--utility-sub-type=network.mojom.NetworkService")) return "network";
  if (args.includes("--type=utility")) return "utility";
  return "other";
}

export function listProcessTree(rootPid: number): ProcessInfo[] {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time=,args="], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const rows = new Map<number, Omit<ProcessInfo, "role">>();
  const children = new Map<number, number[]>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number.parseInt(m[1] ?? "0", 10);
    const ppid = Number.parseInt(m[2] ?? "0", 10);
    const rssKiB = Number.parseInt(m[3] ?? "0", 10);
    const cpuMs = parsePsTimeMs(m[4] ?? "");
    const args = m[5] ?? "";
    if (pid <= 0) continue;
    rows.set(pid, { pid, ppid, rssBytes: rssKiB * 1024, cpuMs, args });
    const list = children.get(ppid);
    if (list) list.push(pid);
    else children.set(ppid, [pid]);
  }
  const visited = new Set<number>();
  const queue: number[] = [];
  if (rows.has(rootPid)) {
    visited.add(rootPid);
    queue.push(rootPid);
  }
  const result: ProcessInfo[] = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) break;
    const row = rows.get(cur);
    if (row) {
      result.push({
        ...row,
        role: classifyChromeRole(row.args, row.pid === rootPid),
      });
    }
    for (const ch of children.get(cur) ?? []) {
      if (!visited.has(ch)) {
        visited.add(ch);
        queue.push(ch);
      }
    }
  }
  return result;
}

/**
 * Sample deduplicated physical memory footprint for a set of PIDs using macOS `footprint`.
 * `Summary Footprint` deduplicates shared physical pages across the target processes.
 */
export function sampleFootprintPids(pids: readonly number[]): {
  summaryFootprintBytes: number;
  perPidBytes: Map<number, number>;
} {
  const perPidBytes = new Map<number, number>();
  if (pids.length === 0) return { summaryFootprintBytes: 0, perPidBytes };

  const args = ["-f", "bytes", "--noCategories", ...pids.flatMap((p) => ["-p", String(p)])];
  let stdout = "";
  try {
    stdout = execFileSync("footprint", args, {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    // footprint exits non-zero if a short-lived helper exited between ps and footprint,
    // while still printing complete measurements for all live PIDs to stdout.
    const e = err as { stdout?: string | Buffer };
    stdout = typeof e.stdout === "string" ? e.stdout : (e.stdout?.toString("utf8") ?? "");
  }

  let currentPid: number | undefined;
  let summaryFootprintBytes = 0;

  for (const line of stdout.split("\n")) {
    const headerMatch = /\[(\d+)\]:.*Footprint:\s+(\d+)\s+B/.exec(line);
    if (headerMatch) {
      currentPid = Number.parseInt(headerMatch[1] ?? "0", 10);
      const fp = Number.parseInt(headerMatch[2] ?? "0", 10);
      if (currentPid > 0) perPidBytes.set(currentPid, fp);
      continue;
    }
    const physMatch = /^\s*phys_footprint:\s+(\d+)\s+B/.exec(line);
    if (physMatch && currentPid !== undefined) {
      perPidBytes.set(currentPid, Number.parseInt(physMatch[1] ?? "0", 10));
      continue;
    }
    const summaryMatch = /^Summary Footprint:\s+(\d+)\s+B/.exec(line);
    if (summaryMatch) {
      summaryFootprintBytes = Number.parseInt(summaryMatch[1] ?? "0", 10);
    }
  }

  if (summaryFootprintBytes === 0 && perPidBytes.size > 0) {
    // Single-process `footprint` omits the "Summary Footprint" line.
    for (const v of perPidBytes.values()) summaryFootprintBytes += v;
  }

  return { summaryFootprintBytes, perPidBytes };
}

export function sampleSinglePidFootprint(pid: number): number {
  const { summaryFootprintBytes, perPidBytes } = sampleFootprintPids([pid]);
  return perPidBytes.get(pid) ?? summaryFootprintBytes;
}

export function sampleChromeTreeFootprint(rootPid: number): TreeFootprintSnapshot {
  const procs = listProcessTree(rootPid);
  const pids = procs.map((p) => p.pid);
  const { summaryFootprintBytes, perPidBytes } = sampleFootprintPids(pids);

  const byRole: Record<ChromeProcRole, { count: number; physFootprintBytes: number; rssBytes: number }> = {
    browser: { count: 0, physFootprintBytes: 0, rssBytes: 0 },
    gpu: { count: 0, physFootprintBytes: 0, rssBytes: 0 },
    network: { count: 0, physFootprintBytes: 0, rssBytes: 0 },
    utility: { count: 0, physFootprintBytes: 0, rssBytes: 0 },
    renderer: { count: 0, physFootprintBytes: 0, rssBytes: 0 },
    other: { count: 0, physFootprintBytes: 0, rssBytes: 0 },
  };

  let summedPhysFootprintBytes = 0;
  let summedRssBytes = 0;
  let totalCpuMs = 0;

  for (const p of procs) {
    const fp = perPidBytes.get(p.pid) ?? 0;
    summedPhysFootprintBytes += fp;
    summedRssBytes += p.rssBytes;
    totalCpuMs += p.cpuMs;
    const bucket = byRole[p.role];
    bucket.count += 1;
    bucket.physFootprintBytes += fp;
    bucket.rssBytes += p.rssBytes;
  }

  return {
    processCount: procs.length,
    summaryFootprintBytes,
    summedPhysFootprintBytes,
    summedRssBytes,
    totalCpuMs,
    byRole,
  };
}

function parseSizeUnit(raw: string): number {
  const m = /^\s*([0-9.]+)\s*([KMGTP]?)(?:i?B)?\s*$/i.exec(raw.trim());
  if (!m) return 0;
  const val = Number.parseFloat(m[1] ?? "0");
  const unit = (m[2] ?? "").toUpperCase();
  const mult =
    unit === "K" ? 1024 : unit === "M" ? 1024 ** 2 : unit === "G" ? 1024 ** 3 : unit === "T" ? 1024 ** 4 : 1;
  return Math.round(val * mult);
}

/** Cross-check a single process with `vmmap -summary`. */
export function sampleVmmapSummary(pid: number): VmmapSummary | null {
  try {
    const out = execFileSync("vmmap", ["-summary", String(pid)], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const fpMatch = /Physical footprint:\s+([0-9.]+\s*[KMGTP]?B?)/i.exec(out);
    const peakMatch = /Physical footprint \(peak\):\s+([0-9.]+\s*[KMGTP]?B?)/i.exec(out);
    if (!fpMatch) return null;
    return {
      pid,
      physicalFootprintBytes: parseSizeUnit(fpMatch[1] ?? "0"),
      physicalFootprintPeakBytes: parseSizeUnit(peakMatch?.[1] ?? fpMatch[1] ?? "0"),
    };
  } catch {
    return null;
  }
}

export function mib(bytes: number): number {
  return r2(bytes / (1024 * 1024));
}

export function kib(bytes: number): number {
  return r2(bytes / 1024);
}
