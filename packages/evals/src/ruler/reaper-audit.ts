// SPDX-License-Identifier: Apache-2.0
// Post-phase residue audit: processes, temp paths, shared memory and file descriptors.
// Any leftover, or any error that prevents proving the host is clean, fails the audit.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ReaperAuditOptions {
  /** `cgroup.procs` of the slice; the authoritative process list when present. */
  cgroupProcsPath?: string;
  /** Explicit PIDs to watch (plus their descendants when `includeChildren` is true). */
  pids?: readonly number[];
  includeChildren?: boolean;
  budgetMs?: number;
  pollMs?: number;
  /** Directories scanned for entries starting with `tempPrefix`; default the OS temp dir and /tmp. */
  tempDirs?: readonly string[];
  tempPrefix?: string;
  shmDir?: string;
  /** Open-FD count captured before the phase with `countOpenFds()`. */
  fdBaseline?: number;
  fdDir?: string;
}

export interface ReaperAuditResult {
  clean: boolean;
  timeToQuiescentMs: number | null;
  leftoverPids: number[];
  leftoverTempPaths: string[];
  leftoverShmPaths: string[];
  fdDelta: number | null;
  errors: string[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/** True when the PID exists (EPERM still means it exists, just not ours). */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    if (errorCode(error) === "EPERM") return true;
    throw error;
  }
}

/** Open file descriptors of this process, or null where `/proc/self/fd` (or `/dev/fd`) is absent. */
export function countOpenFds(fdDir?: string): number | null {
  const dir = fdDir ?? (existsSync("/proc/self/fd") ? "/proc/self/fd" : "/dev/fd");
  return existsSync(dir) ? readdirSync(dir).length : null;
}

function readCgroupProcs(path: string): number[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** PID to parent-PID table from `ps`, which works on Linux and macOS. */
function processTable(errors: string[]): Map<number, number> {
  const table = new Map<number, number>();
  const result = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    errors.push(`ps failed (exit ${result.exitCode}): ${result.stderr.toString().trim()}`);
    return table;
  }
  for (const line of result.stdout.toString().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && ppid !== undefined && Number.isInteger(pid) && Number.isInteger(ppid)) {
      table.set(pid, ppid);
    }
  }
  return table;
}

function addDescendants(tracked: Set<number>, errors: string[]): void {
  const table = processTable(errors);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, ppid] of table) {
      if (tracked.has(ppid) && !tracked.has(pid)) {
        tracked.add(pid);
        grew = true;
      }
    }
  }
}

function livePids(options: ReaperAuditOptions, tracked: Set<number>, errors: string[]): number[] {
  const live = new Set<number>();
  if (options.cgroupProcsPath !== undefined) {
    try {
      for (const pid of readCgroupProcs(options.cgroupProcsPath)) live.add(pid);
    } catch (error) {
      errors.push(`read ${options.cgroupProcsPath}: ${errorText(error)}`);
    }
  }
  if (options.includeChildren !== false && tracked.size > 0) addDescendants(tracked, errors);
  for (const pid of tracked) {
    try {
      if (isPidAlive(pid)) live.add(pid);
    } catch (error) {
      errors.push(`probe pid ${pid}: ${errorText(error)}`);
    }
  }
  return [...live].sort((a, b) => a - b);
}

function scanPrefixed(dirs: readonly string[], prefix: string, errors: string[]): string[] {
  const found: string[] = [];
  for (const dir of new Set(dirs)) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith(prefix)) found.push(join(dir, entry));
      }
    } catch (error) {
      errors.push(`scan ${dir}: ${errorText(error)}`);
    }
  }
  return found.sort();
}

export async function auditQuiescence(options: ReaperAuditOptions = {}): Promise<ReaperAuditResult> {
  const budgetMs = options.budgetMs ?? 10_000;
  const pollMs = options.pollMs ?? 50;
  const errors: string[] = [];
  const tracked = new Set(options.pids ?? []);
  const t0 = performance.now();
  let leftoverPids = livePids(options, tracked, errors);
  let timeToQuiescentMs: number | null = leftoverPids.length === 0 ? 0 : null;
  while (timeToQuiescentMs === null && performance.now() - t0 < budgetMs) {
    await Bun.sleep(Math.min(pollMs, Math.max(0, budgetMs - (performance.now() - t0))));
    leftoverPids = livePids(options, tracked, errors);
    if (leftoverPids.length === 0) timeToQuiescentMs = performance.now() - t0;
  }
  const prefix = options.tempPrefix ?? "belljar";
  const leftoverTempPaths = scanPrefixed(options.tempDirs ?? [tmpdir(), "/tmp"], prefix, errors);
  const leftoverShmPaths = scanPrefixed([options.shmDir ?? "/dev/shm"], prefix, errors);
  let fdDelta: number | null = null;
  if (options.fdBaseline !== undefined) {
    const now = countOpenFds(options.fdDir);
    if (now === null) errors.push("fd count unavailable on this host");
    else fdDelta = now - options.fdBaseline;
  }
  const clean =
    leftoverPids.length === 0 &&
    leftoverTempPaths.length === 0 &&
    leftoverShmPaths.length === 0 &&
    (fdDelta === null || fdDelta <= 0) &&
    errors.length === 0;
  return { clean, timeToQuiescentMs, leftoverPids, leftoverTempPaths, leftoverShmPaths, fdDelta, errors };
}
