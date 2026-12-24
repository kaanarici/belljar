// SPDX-License-Identifier: Apache-2.0
// The rooms of this computer. Each lives in a process of its own, room-main.ts, so it outlasts whoever opened it, and is
// found again by the file it writes about itself.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { removeProfile, stopChromeOf } from "../browser/chrome.ts";
import type { Room, RoomOptions } from "../room.ts";
import { checkNames, lockFile, lockOpening } from "../room-folder.ts";
import { isAlive, stopPrograms } from "../sandbox/programs.ts";
import { isLocked, takeLock } from "../storage/file-lock.ts";
import { HOME } from "../storage/home.ts";
import { lastRoomIn, noteKilledRoom, REQUEST_LOG } from "../storage/request-log.ts";

/** What others have to know of an open room. */
export type RoomState = Pick<
  Room,
  "until" | "page" | "refused" | "login" | "sandbox" | "chromePid" | "ownerAddress" | "personAddress"
> & {
  readonly pid: number;
  /** Where it keeps what programs may not touch. */
  readonly home: string;
  readonly note?: string;
  readonly hasExtension: boolean;
  readonly hasRecording: boolean;
};

export const homeOf = (id: string) => join(HOME, "rooms", id);
export const stateFile = (home: string) => join(home, "room.json");
/** The room has it as long as it lives. */
export const lockOf = (home: string) => join(home, "room.lock");
/** Written once whoever opened the room has got it. */
export const acknowledgedFile = (home: string) => join(home, "acknowledged");
/** Opening takes less, even on a slow computer. */
const OPENING_MS = 120_000;

/** After the name of a room that is being removed, before the number of the process that does it. */
const REMOVED = ".removed-";
/** Tells a room from the one before it, which had the same place. */
export const idFile = (home: string) => join(home, "id");
function readId(home: string): string {
  try {
    return readFileSync(idFile(home), "utf8");
  } catch {
    return "";
  }
}

/** An open room; undefined if there is none here, or one that was killed. */
export function findRoom(home: string): RoomState | undefined {
  if (!existsSync(stateFile(home)) || !isLocked(lockOf(home))) return undefined;
  try {
    return JSON.parse(readFileSync(stateFile(home), "utf8"));
  } catch {
    // It ended just now.
    return undefined;
  }
}

/** Removes a room that no process has any more, with its programs, its Chrome and the cookies in it. Several may want to
 * at once, also while a new one is opened in its place: it is whoever renames it first, and a new one is put back. */
function removeRoom(home: string, id = readId(home)): void {
  const renamed = `${home}${REMOVED}${process.pid}`;
  // First its Chrome, which would make its folder anew where it was. A new room has another id before it has a Chrome.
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
  removeProfile(home);
}

/** Rooms that had this place, were renamed, and are still there. */
const renamedFrom = (home: string) =>
  readdirSync(dirname(home))
    .filter((name) => name.startsWith(`${basename(home)}${REMOVED}`))
    .map((name) => join(dirname(home), name));

/** What the guard of a room does once its process is gone. */
export function cleanUpAfter(home: string, folder: string, id: string): void {
  if (readId(home) === id) removeRoom(home, id);
  // Or somebody else moved it away first, who may have been killed before the rest.
  for (const place of renamedFrom(home)) if (readId(place) === id) removeRenamed(place);
  // Unless a new room has the folder already, and has said so itself.
  const release = takeLock(lockFile(folder));
  if (release) noteKilledRoom(join(folder, REQUEST_LOG));
  release?.();
}

/** The rooms that are open, by the names of their places. */
export function listRooms(): [id: string, state: RoomState][] {
  const place = homeOf(".");
  mkdirSync(place, { recursive: true, mode: 0o700 });
  return readdirSync(place).flatMap((id) => {
    const home = homeOf(id);
    if (id.includes(REMOVED)) {
      // Whoever was clearing it away may have been killed too.
      removeRenamed(home);
      return [];
    }
    const state = findRoom(home);
    if (state) return [[id, state]];
    // One that was killed, or that never got to be open. Its guard removes it, unless that was killed too.
    const { mtimeMs } = statSync(home, { throwIfNoEntry: false }) ?? { mtimeMs: Date.now() };
    const isOver = existsSync(stateFile(home)) || Date.now() - mtimeMs > OPENING_MS;
    if (isOver && !isLocked(lockOf(home))) removeRoom(home);
    return [];
  });
}

/** Opens a room in a new process and returns once it can be used. */
export async function startRoom(options: RoomOptions): Promise<RoomState> {
  const { home, folder, secrets = [] } = options;
  checkNames(folder, options.recordingFolder);
  const release = lockOpening(folder);
  try {
    if (findRoom(home)) throw new Error("This folder has a room already. `belljar close` ends it");
    // What a room that never opened left there.
    removeRoom(home);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const log = Bun.file(join(home, "room.log"));
    const isSecret = (value = "") => secrets.some((secret) => secret.value === value);
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "room-main.ts")], {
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

/** Returns once nothing of it runs any more, with what went wrong in saving its login, if so. */
export async function endRoom({ pid, sandbox, login }: RoomState): Promise<string | undefined> {
  process.kill(pid, "SIGTERM");
  while (isAlive(pid)) await Bun.sleep(10);
  const outcome = lastRoomIn(join(sandbox.folder, REQUEST_LOG))?.login;
  // That another room saves it was said when this one was opened.
  return !login?.isMine || outcome?.isSaved ? undefined : `The login was not saved: ${outcome?.why}`;
}
