// SPDX-License-Identifier: Apache-2.0
// Programs in a room. Whoever has the room starts them, from a process of their own; the room ends them when it ends.
// So each is written down in the room's home while it runs.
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

/** It and all it started. */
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
    // A group of its own, to be ended as one.
    detached: true,
  });
  const note = join(programsFolder(home), String(child.pid));
  try {
    writeFileSync(note, "");
  } catch {
    // The room's home is gone, and the room with it.
    stop(child.pid);
    throw new Error("The room is closed");
  }
  // What it left running ends with it, as on Linux, where its sandbox goes.
  void child.exited.then(() => {
    stop(child.pid);
    rmSync(note, { force: true });
  });
  return child;
}

export const makeProgramsFolder = (home: string) => mkdirSync(programsFolder(home), { recursive: true });

/** Ends every program of a room. */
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
    // If its starter was killed the note may be old, and the number somebody else's by now. A group whose first process
    // is gone keeps its number while any of it runs.
    if (!began || Date.parse(began) <= mtimeMs) stop(Number(pid));
  }
}

/** When a program last began or ended in there; now, if one runs. */
export const lastRun = (home: string) =>
  readdirSync(programsFolder(home)).length ? Date.now() : statSync(programsFolder(home)).mtimeMs;
