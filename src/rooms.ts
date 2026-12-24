// SPDX-License-Identifier: Apache-2.0
// The rooms of this computer. Each lives in a process of its own, so it outlasts whoever opened it, and is found again
// by the file it writes about itself.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { removeProfile, stopChromeOf } from "./chrome.ts";
import type { FirstPage } from "./first-page.ts";
import { checkNames, isBeingOpened, lockFile, lockOpening, RECORD } from "./folder.ts";
import { HOME } from "./home.ts";
import { isLocked, takeLock } from "./lock.ts";
import { isAlive, stop, stopPrograms } from "./programs.ts";
import { noteKilled, readEntries } from "./record.ts";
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
  /** How many requests opening it took. */
  readonly opening: number;
  /** Sites that its first page asked for and that are none of the room's. */
  readonly refused: readonly string[];
  /** Whether its login had not been saved before. */
  readonly isNewLogin?: boolean;
  readonly note?: string;
  readonly hasExtension: boolean;
  readonly shell: ShellOptions;
}

export const homeOf = (id: string) => join(HOME, "rooms", id);
const stateFile = (home: string) => join(home, "room.json");
/** The room has it as long as it lives. */
const lockOf = (home: string) => join(home, "room.lock");
/** Written once whoever opened the room knows of it. */
const knownFile = (home: string) => join(home, "known");
/** Opening takes less, even on a slow computer. */
const OPENING_MS = 120_000;

/** Where a room is moved to be cleared away, and by whom. */
const GONE = ".gone-";
/** Tells a room from the one before it, which had the same place. */
const idFile = (home: string) => join(home, "id");
function readId(home: string): string {
  try {
    return readFileSync(idFile(home), "utf8");
  } catch {
    return "";
  }
}

export function findRoom(home: string): RoomState | undefined {
  if (!existsSync(stateFile(home))) return undefined;
  const id = readId(home);
  if (!isLocked(lockOf(home))) {
    // It was killed: its programs, its Chrome and the cookies in it go too.
    clear(home, id);
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(stateFile(home), "utf8"));
  } catch {
    // It ended just now.
    return undefined;
  }
}

/** Does away with a room that no process has any more. Several may want to at once, also while a new one is opened in
 * its place: it is whoever gets it out of the way first, and a new one is put back. */
function clear(home: string, id = readId(home)): void {
  const gone = `${home}${GONE}${process.pid}`;
  // First its Chrome, which would make its folder anew where it was. A new room has another id before it has a Chrome.
  stopChromeOf(home, () => readId(home) === id);
  try {
    renameSync(home, gone);
    if (readId(gone) !== id) return void renameSync(gone, home);
  } catch {
    return;
  }
  finish(gone);
}
function finish(gone: string): void {
  stopPrograms(gone);
  removeProfile(gone);
}

/** Where rooms that had this place were moved to and still are. */
const placesLeft = (home: string) =>
  readdirSync(dirname(home))
    .filter((name) => name.startsWith(`${basename(home)}${GONE}`))
    .map((name) => join(dirname(home), name));

/** What the guard of a room does once its process is gone. */
function clearAfter(home: string, folder: string, id: string): void {
  if (readId(home) === id) clear(home, id);
  // Or somebody else moved it away first, who may have been killed before the rest.
  for (const place of placesLeft(home)) if (readId(place) === id) finish(place);
  // Unless a new room has the folder already, and has said so itself.
  const release = takeLock(lockFile(folder));
  if (release) noteKilled(join(folder, RECORD));
  release?.();
}

/** The rooms that are open, by the names of their places. */
export function listRooms(): [id: string, state: RoomState][] {
  const place = homeOf(".");
  mkdirSync(place, { recursive: true, mode: 0o700 });
  return readdirSync(place).flatMap((id) => {
    const home = homeOf(id);
    if (id.includes(GONE)) {
      // Whoever was clearing it away may have been killed too.
      finish(home);
      return [];
    }
    const state = findRoom(home);
    if (state) return [[id, state]];
    // One that was killed before it was open.
    const { mtimeMs } = statSync(home, { throwIfNoEntry: false }) ?? { mtimeMs: Date.now() };
    if (Date.now() - mtimeMs > OPENING_MS && !isLocked(lockOf(home))) clear(home);
    return [];
  });
}

/** Opens a room in a new process and returns once it can be used. */
export async function startRoom(options: RoomOptions): Promise<RoomState> {
  const { home, folder, secrets = [] } = options;
  checkNames(folder, options.film);
  const release = lockOpening(folder);
  try {
    if (findRoom(home)) throw new Error("This folder has a room already. `belljar close` ends it");
    // What a room that never opened left there.
    clear(home);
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
        clear(home);
        throw new Error(`The room did not open: ${said}`);
      }
      await Bun.sleep(5);
    }
    child.unref();
    const state = findRoom(home);
    if (!state) throw new Error("The room closed as soon as it was open: its record says why");
    writeFileSync(knownFile(home), "");
    return state;
  } finally {
    release();
  }
}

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
  const { owner, home, note, folder } = options;
  // Somebody may be looking just now whether it is taken.
  if (!takeLock(lockOf(home), 1_000)) throw new Error("This room is open already");
  // If this process is killed outright, somebody has to end the browser and the programs. The guard hears of it by its
  // input ending, and is a shell, as that is small.
  const id = randomUUID();
  writeFileSync(idFile(home), id);
  const clearing = [process.execPath, import.meta.path, "clear", home, folder, id];
  const guard = Bun.spawn(["/bin/sh", "-c", 'cat > /dev/null; exec "$@"', "sh", ...clearing], {
    ...{ stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true },
  });
  process.on("exit", () => stop(guard.pid));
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
  void room.ended.then((why) => {
    if (isEnding) return;
    room.drop(why);
    process.exit(1);
  });
  setTimeout(end, room.until - Date.now(), "its minutes are over");
  setInterval(() => {
    // It may have been killed before it could pass on what it opened.
    const isKnown = existsSync(knownFile(home)) || isBeingOpened(folder) || existsSync(knownFile(home));
    if (!isKnown || (owner && !isAlive(owner))) end("whoever opened it is gone");
  }, 500);
  if (options.idle) {
    const [most, opened] = [options.idle * 60_000, Date.now()];
    setInterval(() => {
      if (Date.now() - Math.max(opened, room.lastUse()) > most)
        end(`nobody used it for ${options.idle} minutes`);
    }, 250);
  }
  const { chromePid, until, browser, person, page, opening, refused, isNewLogin, shell } = room;
  const state: RoomState = {
    ...{ pid: process.pid, chromePid, home, until, browser, person, page, opening, refused, isNewLogin },
    ...{ note, shell },
    hasExtension: options.extension !== undefined,
  };
  writeFileSync(`${stateFile(home)}.new`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${stateFile(home)}.new`, stateFile(home));
}
const [, , what, ...about] = process.argv;
if (import.meta.main && what === "clear") clearAfter(...(about as [string, string, string]));
else if (import.meta.main)
  await live().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
