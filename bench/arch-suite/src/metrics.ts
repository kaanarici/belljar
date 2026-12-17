// SPDX-License-Identifier: Apache-2.0
import { heapStats } from "bun:jsc";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { arch, cpus, hostname, loadavg, platform, release, totalmem } from "node:os";
import type {
  LatencySummary,
  MachineInfo,
  OwnedProcess,
  ProcessRole,
  ResourceSnapshot,
  WireCounters,
} from "./adapter.ts";

export const MIB = 1024 * 1024;

export function r2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function r3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Nearest-rank quantile for a non-empty sorted ascending array. */
export function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

export function summarizeLatencies(samples: readonly number[]): LatencySummary {
  const clean = samples.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const n = clean.length;
  if (n === 0) {
    return {
      n: 0,
      minMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      p999Ms: 0,
      maxMs: 0,
      p99Reliable: false,
      p999Reliable: false,
    };
  }
  let total = 0;
  for (const x of clean) total += x;
  return {
    n,
    minMs: r3(clean[0] ?? 0),
    meanMs: r3(total / n),
    p50Ms: r3(quantileSorted(clean, 0.5)),
    p95Ms: r3(quantileSorted(clean, 0.95)),
    p99Ms: r3(quantileSorted(clean, 0.99)),
    p999Ms: r3(quantileSorted(clean, 0.999)),
    maxMs: r3(clean[n - 1] ?? 0),
    p99Reliable: n >= 100,
    p999Reliable: n >= 1000,
  };
}

interface PsRow {
  readonly pid: number;
  readonly ppid: number;
  readonly rssBytes: number;
  readonly cpuMs: number;
}

/** Parse ps `time=` format (`MM:SS.cc`, `HH:MM:SS`, or `D-HH:MM:SS`) into milliseconds. */
export function parsePsTimeMs(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  let days = 0;
  let rest = trimmed;
  const dash = trimmed.indexOf("-");
  if (dash > 0) {
    days = Number.parseInt(trimmed.slice(0, dash), 10) || 0;
    rest = trimmed.slice(dash + 1);
  }
  const parts = rest.split(":");
  if (parts.length === 2) {
    const mins = Number.parseFloat(parts[0] ?? "0") || 0;
    const secs = Number.parseFloat(parts[1] ?? "0") || 0;
    return Math.round((days * 86400 + mins * 60 + secs) * 1000);
  }
  if (parts.length === 3) {
    const hrs = Number.parseFloat(parts[0] ?? "0") || 0;
    const mins = Number.parseFloat(parts[1] ?? "0") || 0;
    const secs = Number.parseFloat(parts[2] ?? "0") || 0;
    return Math.round((days * 86400 + hrs * 3600 + mins * 60 + secs) * 1000);
  }
  return 0;
}

export function readPsTable(): Map<number, PsRow> {
  const table = new Map<number, PsRow>();
  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time="], {
      encoding: "utf8",
      timeout: 5_000,
    });
    for (const line of out.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number.parseInt(m[1] ?? "0", 10);
      const ppid = Number.parseInt(m[2] ?? "0", 10);
      const rssKiB = Number.parseInt(m[3] ?? "0", 10);
      const cpuMs = parsePsTimeMs(m[4] ?? "");
      if (pid > 0) {
        table.set(pid, { pid, ppid, rssBytes: rssKiB * 1024, cpuMs });
      }
    }
  } catch {
    // ps unavailable
  }
  return table;
}

/** Collect all descendant PIDs of `rootPids` from a ps snapshot. */
export function expandProcessTree(rootPids: readonly number[], table: Map<number, PsRow>): Set<number> {
  const childrenByParent = new Map<number, number[]>();
  for (const row of table.values()) {
    const list = childrenByParent.get(row.ppid);
    if (list) list.push(row.pid);
    else childrenByParent.set(row.ppid, [row.pid]);
  }
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const pid of rootPids) {
    if (pid > 0 && table.has(pid) && !visited.has(pid)) {
      visited.add(pid);
      queue.push(pid);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) break;
    for (const child of childrenByParent.get(cur) ?? []) {
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  return visited;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "EPERM";
  }
}

export function findLivePids(pids: readonly number[]): number[] {
  return [...new Set(pids)].filter((pid) => isPidAlive(pid)).sort((a, b) => a - b);
}

/**
 * Sample RSS, process CPU, and driver JS heap/object allocations across owned processes.
 * Assigns each discovered PID to the most specific role (`browser` > `host` > `control_plane`)
 * so Chrome children spawned under a host daemon are counted under `browser`, not double-counted.
 */
export function sampleResources(owned: readonly OwnedProcess[], forceGc = false): ResourceSnapshot {
  if (forceGc) Bun.gc(true);
  const table = readPsTable();
  const byRoleRssBytes: Record<ProcessRole, number> = {
    control_plane: 0,
    host: 0,
    browser: 0,
  };
  const rolePriority: readonly ProcessRole[] = ["browser", "host", "control_plane"];
  const claimed = new Set<number>();
  let totalRssBytes = 0;
  let childCpuMs = 0;

  for (const role of rolePriority) {
    const roots = owned.filter((p) => p.role === role).map((p) => p.pid);
    const tree = expandProcessTree(roots, table);
    for (const pid of tree) {
      if (claimed.has(pid)) continue;
      claimed.add(pid);
      const row = table.get(pid);
      if (!row) continue;
      byRoleRssBytes[role] += row.rssBytes;
      totalRssBytes += row.rssBytes;
      childCpuMs += row.cpuMs;
    }
  }

  const cpu = process.cpuUsage();
  const mem = process.memoryUsage();
  const jsc = heapStats();

  return {
    totalRssBytes,
    byRoleRssBytes,
    processCount: claimed.size,
    cpuUserMs: cpu.user / 1000,
    cpuSysMs: cpu.system / 1000,
    childCpuMs,
    driverHeapUsedBytes: mem.heapUsed,
    driverHeapSizeBytes: jsc.heapSize,
    driverObjectCount: jsc.objectCount,
  };
}

export function emptyWireCounters(): WireCounters {
  return {
    controlPlaneToHostTxBytes: 0,
    controlPlaneToHostRxBytes: 0,
    httpApiTxBytes: 0,
    httpApiRxBytes: 0,
  };
}

export function diffWireCounters(before: WireCounters, after: WireCounters): WireCounters {
  return {
    controlPlaneToHostTxBytes: Math.max(
      0,
      after.controlPlaneToHostTxBytes - before.controlPlaneToHostTxBytes,
    ),
    controlPlaneToHostRxBytes: Math.max(
      0,
      after.controlPlaneToHostRxBytes - before.controlPlaneToHostRxBytes,
    ),
    httpApiTxBytes: Math.max(0, after.httpApiTxBytes - before.httpApiTxBytes),
    httpApiRxBytes: Math.max(0, after.httpApiRxBytes - before.httpApiRxBytes),
  };
}

export function detectSyscallSupport(): { available: boolean; note: string } {
  if (platform() === "linux") {
    const hasProcIo = existsSync("/proc/self/io");
    return {
      available: hasProcIo,
      note: hasProcIo
        ? "Linux /proc/<pid>/io syscr+syscw counters available"
        : "Linux /proc/<pid>/io unavailable in current environment",
    };
  }
  return {
    available: false,
    note: "macOS SIP blocks dtruss/dtrace without root; syscall counts unavailable on macOS (CPU and RSS sampled via ps/rusage)",
  };
}

export function readLinuxSyscalls(pids: readonly number[]): number | undefined {
  if (platform() !== "linux") return undefined;
  let total = 0;
  let found = false;
  for (const pid of pids) {
    const ioPath = `/proc/${pid}/io`;
    if (!existsSync(ioPath)) continue;
    try {
      const text = readFileSync(ioPath, "utf8");
      const r = /^syscr:\s+(\d+)/m.exec(text)?.[1];
      const w = /^syscw:\s+(\d+)/m.exec(text)?.[1];
      if (r) {
        total += Number.parseInt(r, 10);
        found = true;
      }
      if (w) {
        total += Number.parseInt(w, 10);
        found = true;
      }
    } catch {
      // process exited or permission denied
    }
  }
  return found ? total : undefined;
}

function safeExec(cmd: string, args: readonly string[], cwd?: string): string {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 3_000, ...(cwd ? { cwd } : {}) }).trim();
  } catch {
    return "unknown";
  }
}

function detectChromeVersion(): string {
  if (platform() === "darwin") {
    const plist = "/Applications/Google Chrome.app/Contents/Info.plist";
    if (existsSync(plist)) {
      const ver = safeExec("defaults", ["read", plist, "CFBundleShortVersionString"]);
      if (ver !== "unknown" && ver.length > 0) return `Google Chrome ${ver}`;
    }
  }
  const candidates =
    platform() === "darwin"
      ? [
          process.env.BELLJAR_CHROME_PATH,
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : [process.env.BELLJAR_CHROME_PATH, "google-chrome", "chromium", "chromium-browser"];
  for (const bin of candidates) {
    if (!bin) continue;
    const out = safeExec(bin, ["--version"]);
    if (out !== "unknown" && out.length > 0) return out;
  }
  return "unknown";
}

export function collectMachineInfo(repoDir: string): MachineInfo {
  const cpuList = cpus();
  const sys = detectSyscallSupport();
  return {
    hostname: hostname(),
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuModel: cpuList[0]?.model ?? "unknown",
    cpuCores: cpuList.length,
    totalMemGiB: r2(totalmem() / (1024 * 1024 * 1024)),
    bunVersion: Bun.version,
    chromeVersion: detectChromeVersion(),
    gitCommit: safeExec("git", ["rev-parse", "--short", "HEAD"], repoDir),
    gitBranch: safeExec("git", ["branch", "--show-current"], repoDir),
    loadAvgStart: loadavg().map(r2),
    syscallsAvailable: sys.available,
    syscallsNote: sys.note,
  };
}
