// SPDX-License-Identifier: Apache-2.0
// The rooms on this computer. Each runs in a separate process, room-main.ts, so it outlives the process that opened it.
// Others find it through the state file that it writes.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { profileIn, removeProfile, stopChromeOf } from "../browser/chrome.ts";
import type { Room, RoomOptions } from "../room.ts";
import { checkNames, lockFile, lockOpening } from "../room-folder.ts";
import { isAlive, stopPrograms } from "../sandbox/programs.ts";
import { isLocked, takeLock } from "../storage/file-lock.ts";
import { HOME } from "../storage/home.ts";
import { lastRoomIn, noteKilledRoom, REQUEST_LOG } from "../storage/request-log.ts";

/** What other processes have to know about an open room. */
export type RoomState = Pick<
  Room,
  "until" | "page" | "refused" | "login" | "sandbox" | "chromePid" | "ownerAddress" | "personAddress"
> & {
  readonly pid: number;
  /** The folder for data that programs in the room must not touch. */
  readonly home: string;
  readonly note?: string;
  readonly hasExtension: boolean;
  readonly hasRecording: boolean;
};

export const homeOf = (id: string) => join(HOME, "rooms", id);
export const stateFile = (home: string) => join(home, "room.json");
/** Held by the room's process for as long as it runs. */
export const lockOf = (home: string) => join(home, "room.lock");
/** Written once the process that opened the room has received its state. */
export const acknowledgedFile = (home: string) => join(home, "acknowledged");
/** Longer than it takes to open a room, even on a slow computer. */
const OPENING_MS = 120_000;

/** Comes between the name of a room that is being removed and the ID of the process that removes it. */
const REMOVED = ".removed-";
/** Tells a room from an earlier one with the same home folder. */
export const idFile = (home: string) => join(home, "id");
function readId(home: string): string {
  try {
    return readFileSync(idFile(home), "utf8");
  } catch {
    return "";
  }
}

/** Returns the open room, or undefined if there is none or it was killed. */
export function findRoom(home: string): RoomState | undefined {
  if (!existsSync(stateFile(home)) || !isLocked(lockOf(home))) return undefined;
  try {
    return JSON.parse(readFileSync(stateFile(home), "utf8"));
  } catch {
    // The room ended just now.
    return undefined;
  }
}

/** Removes a room whose process is gone, with its programs, its Chrome and the cookies in it. Several processes may try
 * at once, even while a new room opens in the same place. The first to rename the folder removes it. If that turns out
 * to be the folder of a new room, it is moved back. */
function removeRoom(home: string, id = readId(home)): void {
  const renamed = `${home}${REMOVED}${process.pid}`;
  // Stop Chrome first, or it would recreate its folder at the old path. A new room has another id before its Chrome.
  stopChromeOf(home, () => readId(home) === id);
  try {
    renameSync(home, renamed);
    if (readId(renamed) !== id) return void renameSync(renamed, home);
  } catch {
    return;
  }
  removeRenamed(renamed);
}
function removeRenamed(home: string): void {
  stopPrograms(home);
  removeProfile(profileIn(home));
  removeProfile(home);
}

/** Folders of this room that were renamed for removal and still exist. */
const renamedFrom = (home: string) =>
  readdirSync(dirname(home))
    .filter((name) => name.startsWith(`${basename(home)}${REMOVED}`))
    .map((name) => join(dirname(home), name));

/** What the guard of a room does once the room's process is gone. */
export function cleanUpAfter(home: string, folder: string, id: string): void {
  if (readId(home) === id) removeRoom(home, id);
  // Another process may have renamed the folder first, and been killed before it could remove it.
  for (const place of renamedFrom(home)) if (readId(place) === id) removeRenamed(place);
  // Not if a new room has the folder already: that room has logged the end of this one.
  const release = takeLock(lockFile(folder));
  if (release) noteKilledRoom(join(folder, REQUEST_LOG));
  release?.();
}

/** The open rooms, each with the name of its home folder as the id. */
export function listRooms(): [id: string, state: RoomState][] {
  const place = homeOf(".");
  mkdirSync(place, { recursive: true, mode: 0o700 });
  return readdirSync(place).flatMap((id) => {
    const home = homeOf(id);
    if (id.includes(REMOVED)) {
      // The process that was removing it may have been killed too.
      removeRenamed(home);
      return [];
    }
    const state = findRoom(home);
    if (state) return [[id, state]];
    // The room was killed or never finished opening. Its guard removes it, unless the guard was killed too.
    const { mtimeMs } = statSync(home, { throwIfNoEntry: false }) ?? { mtimeMs: Date.now() };
    const isOver = existsSync(stateFile(home)) || Date.now() - mtimeMs > OPENING_MS;
    if (isOver && !isLocked(lockOf(home))) removeRoom(home);
    return [];
  });
}

/** What a new Chrome and the first pages write. */
const NEEDED_BYTES = 200e6;
function checkDisk(): void {
  const { bavail, bsize } = statfsSync(HOME);
  const free = bavail * bsize;
  if (free < NEEDED_BYTES)
    throw new Error(`The disk is full: ${Math.floor(free / 1e6)} MB are left where ${HOME} is`);
}

/** Opens a room in a new process and returns once it can be used. */
export async function startRoom(options: RoomOptions): Promise<RoomState> {
  const { home, folder, secrets = [] } = options;
  checkNames(folder, options.recordingFolder);
  checkDisk();
  const release = lockOpening(folder);
  try {
    if (findRoom(home)) throw new Error("This folder has a room already. `belljar close` ends it");
    // Remove what a room that never opened has left there.
    removeRoom(home);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const log = Bun.file(join(home, "room.log"));
    const isSecret = (value = "") => secrets.some((secret) => secret.value === value);
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "room-main.ts")], {
      // Through a pipe, because other processes can read the arguments and environment variables of a process.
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
        removeRoom(home);
        throw new Error(`The room did not open: ${said}`);
      }
      await Bun.sleep(5);
    }
    child.unref();
    const state = findRoom(home);
    if (!state) throw new Error("The room closed as soon as it was open: its log says why");
    writeFileSync(acknowledgedFile(home), "");
    return state;
  } finally {
    release();
  }
}

/** Ends a room and waits until its process is gone. Returns an error message if its login was not saved. */
export async function endRoom({ pid, sandbox, login }: RoomState): Promise<string | undefined> {
  process.kill(pid, "SIGTERM");
  while (isAlive(pid)) await Bun.sleep(10);
  const outcome = lastRoomIn(join(sandbox.folder, REQUEST_LOG))?.login;
  // If another room saves the login, the user was told when this one opened.
  return !login?.isSavedHere || outcome?.isSaved ? undefined : `The login was not saved: ${outcome?.why}`;
}
