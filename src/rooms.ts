// SPDX-License-Identifier: Apache-2.0
// The rooms of this computer. Each lives in a process of its own, so it outlasts whoever opened it, and is found again
// by the file it writes about itself.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { killChrome } from "./chrome.ts";
import { HOME } from "./home.ts";
import { openRoom, type RoomOptions } from "./room.ts";
import type { ShellOptions } from "./shell.ts";

export interface RoomState {
  readonly pid: number;
  readonly chromePid: number;
  readonly until: number;
  /** The address of its browser, for this computer. */
  readonly browser: string;
  /** The same for a person, who can make programs wait. */
  readonly person: string;
  /** Where the browser was when the room opened, unless the page took too long. */
  readonly page?: { readonly url: string; readonly title: string };
  readonly shell: ShellOptions;
}

export const homeOf = (id: string) => join(HOME, "rooms", id);
const stateFile = (home: string) => join(home, "room.json");
const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

export function findRoom(home: string): RoomState | undefined {
  if (!existsSync(stateFile(home))) return undefined;
  const state: RoomState = JSON.parse(readFileSync(stateFile(home), "utf8"));
  if (isAlive(state.pid)) return state;
  // It was killed: its Chrome and the cookies in it go too.
  killChrome(state.chromePid, home);
  return undefined;
}

/** Opens a room in a new process and returns once it can be used. */
export async function startRoom(options: RoomOptions): Promise<RoomState> {
  const { home, secrets = [] } = options;
  // What a room that never opened left there.
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = Bun.file(join(home, "room.log"));
  const isSecret = (value = "") => secrets.some((secret) => secret.value === value);
  const child = Bun.spawn([process.execPath, import.meta.path], {
    // Through a pipe: arguments and variables of a process can be read by others.
    stdin: new Blob([JSON.stringify(options)]),
    stdout: log,
    stderr: log,
    env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => !isSecret(value))),
    detached: true,
  });
  let hasEnded = false;
  void child.exited.then(() => {
    hasEnded = true;
  });
  while (!existsSync(stateFile(home))) {
    if (hasEnded) {
      const said = (await log.text()).trim();
      rmSync(home, { recursive: true, force: true });
      throw new Error(`The room did not open: ${said}`);
    }
    await Bun.sleep(5);
  }
  child.unref();
  return JSON.parse(readFileSync(stateFile(home), "utf8"));
}

export async function endRoom({ pid }: RoomState): Promise<void> {
  process.kill(pid, "SIGTERM");
  while (isAlive(pid)) await Bun.sleep(10);
}

/** What the new process does. */
async function live(): Promise<void> {
  const options: RoomOptions = await Bun.stdin.json();
  const room = await openRoom(options);
  // Also when this process fails: a browser without its room is not looked after by anyone.
  process.on("exit", room.drop);
  let isEnding = false;
  const end = () => {
    if (!isEnding) void room.close().then(() => process.exit(0));
    isEnding = true;
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, end);
  // A browser that died has nothing to say any more, least of all for a saved login.
  void room.ended.then(() => isEnding || process.exit(1));
  setTimeout(end, room.until - Date.now());
  const { owner } = options;
  if (owner) setInterval(() => isAlive(owner) || end(), 500);
  const { chromePid, until, browser, person, page, shell } = room;
  const file = stateFile(options.home);
  writeFileSync(
    `${file}.new`,
    JSON.stringify({ pid: process.pid, chromePid, until, browser, person, page, shell }),
    {
      mode: 0o600,
    },
  );
  renameSync(`${file}.new`, file);
}
if (import.meta.main)
  await live().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
