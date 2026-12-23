// SPDX-License-Identifier: Apache-2.0
// A browser is a group of processes, and all of them have to end with it.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { ignored } from "@belljar/contracts";

const isGroup = (pgid: number) => Number.isInteger(pgid) && pgid > 0;

export function isProcessGroupAlive(pgid: number): boolean {
  if (!isGroup(pgid)) return false;
  try {
    return process.kill(-pgid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function signalProcessGroup(pgid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!isGroup(pgid)) return;
  for (const target of [-pgid, pgid])
    try {
      process.kill(target, signal);
      return;
    } catch (error) {
      ignored(`process-group: kill(${target}, ${signal})`)(error);
    }
}

export interface ProcessGroupMember {
  readonly pid: number;
  readonly ppid: number;
  readonly state: string;
  readonly command: string;
}

const PROC_STAT = /^(?<pid>\d+) \((?<command>.*)\) (?<state>\S) (?<ppid>\d+) (?<group>\d+) /s;
const PS_LINE = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<group>\d+)\s+(?<state>\S+)\s+(?<command>.+?)\s*$/;

function processLines(): string[] {
  // Images for containers often come without `ps`.
  if (process.platform !== "linux")
    return execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,comm="], { encoding: "utf8", timeout: 5_000 })
      .trimEnd()
      .split("\n");
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      return readFileSync(`/proc/${name}/stat`, "utf8");
    } catch (error) {
      ignored("process-group: ended meanwhile")(error);
      return [];
    }
  });
}

/** Who is still in a group, with those that have ended and wait for their parent to notice (zombies). */
export function inspectProcessGroup(pgid: number): ProcessGroupMember[] {
  if (!isProcessGroupAlive(pgid)) return [];
  const shape = process.platform === "linux" ? PROC_STAT : PS_LINE;
  return processLines().flatMap((line) => {
    const { pid, ppid, group, state = "", command = "" } = shape.exec(line)?.groups ?? {};
    return Number(group) === pgid ? [{ pid: Number(pid), ppid: Number(ppid), state, command }] : [];
  });
}
