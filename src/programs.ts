// SPDX-License-Identifier: Apache-2.0
// Programs in a room. Whoever has the room starts them, from a process of their own; the room ends them when it ends.
// So each is written down in the room's place while it runs.
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RoomState } from "./rooms.ts";
import { inRoom } from "./shell.ts";

const placeOf = (home: string) => join(home, "programs");

/** It and all it started. */
export function stop(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {}
}

export function startProgram<Output extends "inherit" | "pipe">(
  { shell, home }: Pick<RoomState, "shell" | "home">,
  command: readonly string[],
  stdin: "inherit" | "ignore" | Response,
  output: Output,
) {
  const { command: whole, env } = inRoom(shell, command);
  const child = Bun.spawn(whole, {
    cwd: shell.folder,
    env,
    stdin,
    stdout: output,
    stderr: output,
    // A group of its own, to be ended as one.
    detached: true,
  });
  const note = join(placeOf(home), String(child.pid));
  try {
    writeFileSync(note, "");
  } catch {
    // The room's place is gone, and the room with it.
    stop(child.pid);
    throw new Error("The room is closed");
  }
  void child.exited.then(() => rmSync(note, { force: true }));
  return child;
}

export const makePlace = (home: string) => mkdirSync(placeOf(home), { recursive: true });

/** When the processes with these numbers began. */
function beganAt(pids: readonly string[]): Map<string, number> {
  const { stdout } = Bun.spawnSync(["ps", "-o", "pid=,lstart=", "-p", pids.join(",")], {
    env: { LC_ALL: "C" },
  });
  const lines = stdout.toString().trim().split("\n");
  return new Map(
    lines.map((line) => [line.trim().split(" ")[0] ?? "", Date.parse(line.trim().replace(/^\d+ +/, ""))]),
  );
}

/** Ends every program of a room. */
export function stopPrograms(home: string): void {
  let pids: string[] = [];
  try {
    pids = readdirSync(placeOf(home));
  } catch {}
  if (!pids.length) return;
  const began = beganAt(pids);
  for (const pid of pids) {
    // If its starter was killed the note may be old, and the number somebody else's by now.
    const { mtimeMs } = statSync(join(placeOf(home), pid), { throwIfNoEntry: false }) ?? { mtimeMs: 0 };
    if ((began.get(pid) ?? Number.POSITIVE_INFINITY) <= mtimeMs) stop(Number(pid));
  }
}

export const hasPrograms = (home: string) => readdirSync(placeOf(home)).length > 0;
