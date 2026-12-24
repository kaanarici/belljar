// SPDX-License-Identifier: Apache-2.0
// The rooms of this computer. Each lives in a process of its own, so it outlasts whoever opened it, and is found again
// by the file it writes about itself.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { killChrome } from "./chrome.ts";
import type { FirstPage } from "./first-page.ts";
import { RECORD } from "./folder.ts";
import { HOME } from "./home.ts";
import { stopPrograms } from "./programs.ts";
import { readEntries } from "./record.ts";
import { openRoom, type RoomOptions } from "./room.ts";
import type { ShellOptions } from "./shell.ts";

export interface RoomState {
  readonly pid: number;
  readonly chromePid: number;
  /** Where it keeps what programs may not touch. */
  readonly home: string;
  readonly until: number;
  /** The address of its browser, for this computer. */
  readonly browser: string;
  /** The same for a person, who can make programs wait. */
  readonly person: string;
  /** Where the browser was when the room opened, unless the page took too long. */
  readonly page?: FirstPage;
  readonly note?: string;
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
  // It was killed: its programs, its Chrome and the cookies in it go too.
  stopPrograms(home);
  killChrome(state.chromePid, home);
  return undefined;
}

/** Runs it while nobody else opens a room in the same place. */
async function claim<T>(home: string, open: () => Promise<T>): Promise<T> {
  const file = `${home}.opening`;
  mkdirSync(dirname(home), { recursive: true, mode: 0o700 });
  const other = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  if (other && !isAlive(other)) rmSync(file, { force: true });
  try {
    writeFileSync(file, String(process.pid), { flag: "wx" });
  } catch {
    throw new Error("A room is being opened in this folder already");
  }
  try {
    return await open();
  } finally {
    rmSync(file, { force: true });
  }
}

/** Opens a room in a new process and returns once it can be used. */
export const startRoom = (options: RoomOptions): Promise<RoomState> =>
  claim(options.home, async () => {
    const { home, secrets = [] } = options;
    if (findRoom(home)) throw new Error("This folder has a room already. `belljar close` ends it");
    // What a room that never opened left there.
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { mode: 0o700 });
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
  });

/** Returns once nothing of it runs any more, with what went wrong in saving its login, if so. */
export async function endRoom({ pid, shell }: RoomState): Promise<string | undefined> {
  process.kill(pid, "SIGTERM");
  while (isAlive(pid)) await Bun.sleep(10);
  const last = readEntries(readFileSync(join(shell.folder, RECORD), "utf8")).at(-1);
  return last?.login?.startsWith("saved") ? undefined : last?.login;
}

/** What the new process does. */
async function live(): Promise<void> {
  const options: RoomOptions = await Bun.stdin.json();
  const room = await openRoom(options);
  // Also when this process fails: a browser without its room is not looked after by anyone.
  process.on("exit", () => room.drop("it failed"));
  let isEnding = false;
  const end = (why: string) => {
    if (!isEnding) void room.close(why).then(() => process.exit(0));
    isEnding = true;
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(signal, () => end("it was told to"));
  // A browser that died has nothing to say any more, least of all for a saved login.
  void room.ended.then(() => {
    if (isEnding) return;
    room.drop("its browser ended");
    process.exit(1);
  });
  setTimeout(end, room.until - Date.now(), "its minutes are over");
  const { owner } = options;
  if (owner) setInterval(() => isAlive(owner) || end("whoever opened it is gone"), 500);
  if (options.idle) {
    const most = options.idle * 60_000;
    let last = Date.now();
    setInterval(() => {
      if (room.isUsed()) last = Date.now();
      else if (Date.now() - last > most) end(`nobody used it for ${options.idle} minutes`);
    }, 250);
  }
  const { chromePid, until, browser, person, page, shell } = room;
  const { home, note } = options;
  const state: RoomState = {
    ...{ pid: process.pid, chromePid, home, until, browser, person, page, note, shell },
  };
  writeFileSync(`${stateFile(home)}.new`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${stateFile(home)}.new`, stateFile(home));
}
if (import.meta.main)
  await live().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
