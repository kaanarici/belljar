// SPDX-License-Identifier: Apache-2.0
// Programs in a room. Clients start them from their own processes, but the room ends them when it ends. So each program
// is recorded in the room's home folder while it runs.
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type SandboxOptions, sandboxed } from "./index.ts";

const programsFolder = (home: string) => join(home, "programs");

export function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Signals the whole process group: the program, and every process it started that has not left the group. */
export function stop(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {}
}

export function startProgram<Output extends "inherit" | "pipe">(
  { sandbox, home }: { readonly sandbox: SandboxOptions; readonly home: string },
  command: readonly string[],
  stdin: "inherit" | "ignore" | Response,
  output: Output,
) {
  const { command: whole, env } = sandboxed(sandbox, command);
  const child = Bun.spawn(whole, {
    cwd: sandbox.folder,
    env,
    stdin,
    stdout: output,
    stderr: output,
    // A separate process group, so that the program and its children can be ended together.
    detached: true,
  });
  const note = join(programsFolder(home), String(child.pid));
  try {
    writeFileSync(note, "");
  } catch {
    // The room's home folder is gone, so the room has ended.
    stop(child.pid);
    throw new Error("The room is closed");
  }
  // End what the program left running. On Linux that happens anyway, because its sandbox ends with it.
  void child.exited.then(() => {
    stop(child.pid);
    rmSync(note, { force: true });
  });
  return child;
}

export const makeProgramsFolder = (home: string) => mkdirSync(programsFolder(home), { recursive: true });

export function stopPrograms(home: string): void {
  let pids: string[] = [];
  try {
    pids = readdirSync(programsFolder(home));
  } catch {}
  if (!pids.length) return;
  const { stdout } = Bun.spawnSync(["ps", "-axo", "pid=,pgid=,lstart="], {
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
  });
  const all = stdout
    .toString()
    .split("\n")
    .map((line) => /^ *(\d+) +(\d+) +(.+)$/.exec(line) ?? []);
  for (const pid of pids) {
    const { mtimeMs } = statSync(join(programsFolder(home), pid), { throwIfNoEntry: false }) ?? {
      mtimeMs: 0,
    };
    const [, , , began] = all.find(([, one]) => one === pid) ?? [];
    // If the process that started a program was killed, this record may be stale and the process ID reused. A group
    // whose first process has ended keeps its ID while any other member runs.
    if (!began || Date.parse(began) <= mtimeMs) stop(Number(pid));
  }
}

/** When a program last started or ended in the room; the current time if one is running. */
export const lastRun = (home: string) =>
  readdirSync(programsFolder(home)).length ? Date.now() : statSync(programsFolder(home)).mtimeMs;
