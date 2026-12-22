// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { debuglog } from "node:util";

export interface ProcessGroupMember {
  readonly pid: number;
  readonly ppid: number;
  readonly state: string;
  readonly command: string;
}

/** A process we may not signal (`EPERM`) is still a process. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether the process now numbered `pid` was already running at `atMs`. Numbers are reused, quickly so in a
 * container, so a process that is alive may still not be the one that wrote its number down. True when unsure.
 */
export function wasRunningAt(pid: number, atMs: number): boolean {
  if (pid === process.pid) return Date.now() - process.uptime() * 1000 <= atMs;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22, counted after the command's closing bracket, in hundredths of a second since boot.
      const startedSec = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) / 100;
      const runningMs = (Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) - startedSec) * 1000;
      return Number.isNaN(runningMs) || Date.now() - runningMs - 20 <= atMs;
    }
    const elapsed = execFileSync("/bin/ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const [seconds = 0, minutes = 0, hours = 0, days = 0] = elapsed.split(/[-:]/).reverse().map(Number);
    const runningSec = ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
    // `ps` rounds down to a whole second.
    return Number.isNaN(runningSec) || Date.now() - (runningSec + 1) * 1000 <= atMs;
  } catch (error) {
    debuglog("belljar")(`process-group: start time of ${pid} unreadable: ${String(error)}`);
    return true;
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function signalProcessGroup(pgid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!Number.isInteger(pgid) || pgid <= 0) return;
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    debuglog("belljar")(`process-group: kill(-${pgid}, ${signal}) failed: ${String(error)}`);
    try {
      process.kill(pgid, signal);
    } catch (inner) {
      debuglog("belljar")(`process-group: kill(${pgid}, ${signal}) failed: ${String(inner)}`);
    }
  }
}

/**
 * Independently enumerates remaining live or zombie members of a POSIX process group.
 * Uses `/proc/<pid>/stat` on Linux (zero external tools, detects zombies) and `ps` on macOS.
 */
export function inspectProcessGroup(pgid: number): ProcessGroupMember[] {
  if (!Number.isInteger(pgid) || pgid <= 0) return [];
  if (process.platform === "linux") {
    const members: ProcessGroupMember[] = [];
    let entries: string[] = [];
    try {
      entries = readdirSync("/proc");
    } catch (error) {
      debuglog("belljar")(`process-group: /proc scan failed: ${String(error)}`);
      return members;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: string;
      try {
        stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      } catch (error) {
        debuglog("belljar")(`process-group: skipped /proc/${entry}/stat: ${String(error)}`);
        continue;
      }
      const open = stat.indexOf("(");
      const close = stat.lastIndexOf(")");
      if (open === -1 || close <= open) continue;
      const command = stat.slice(open + 1, close);
      const rest = stat
        .slice(close + 2)
        .trim()
        .split(/\s+/);
      const state = rest[0] ?? "?";
      const ppid = Number.parseInt(rest[1] ?? "0", 10);
      const pgrp = Number.parseInt(rest[2] ?? "0", 10);
      if (pgrp === pgid) {
        members.push({ pid: Number.parseInt(entry, 10), ppid, state, command });
      }
    }
    return members;
  }
  if (!isProcessGroupAlive(pgid)) return [];
  try {
    const raw = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,comm="], {
      encoding: "utf8",
      timeout: 1_000,
    });
    const members: ProcessGroupMember[] = [];
    for (const line of raw.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
      if (!m) continue;
      const memberPgid = Number.parseInt(m[3] ?? "0", 10);
      if (memberPgid === pgid) {
        members.push({
          pid: Number.parseInt(m[1] ?? "0", 10),
          ppid: Number.parseInt(m[2] ?? "0", 10),
          state: m[4] ?? "?",
          command: m[5] ?? "",
        });
      }
    }
    return members;
  } catch (error) {
    debuglog("belljar")(`process-group: ps inspection failed: ${String(error)}`);
    return [];
  }
}
