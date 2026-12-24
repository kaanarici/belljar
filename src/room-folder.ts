// SPDX-License-Identifier: Apache-2.0
// What a room puts into its folder, and what it leaves alone there: everything of yours.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { canRecordIn } from "./browser/recorder.ts";
import { PLAYWRIGHT } from "./sandbox/index.ts";
import { isLocked, takeLock } from "./storage/file-lock.ts";
import { isLog, REQUEST_LOG } from "./storage/request-log.ts";

/** Where a recording is in the folder of a room of this computer. */
export const RECORDING = "recording";
export const DOWNLOADS = "downloads";
const OURS = resolve(import.meta.dir, "../page");
const MARK = "The browser of a Belljar room";

const isOurs = (place: string) => {
  const about = join(place, "package.json");
  return !existsSync(place) || (existsSync(about) && readFileSync(about, "utf8").includes(MARK));
};

/** Before anything is written: what is there under the room's names has to be a room's, and in this folder. */
export function checkNames(folder: string, recording?: string): void {
  for (const name of [".tmp", "node_modules", "node_modules/belljar", DOWNLOADS, REQUEST_LOG, RECORDING])
    if (lstatSync(join(folder, name), { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`${join(folder, name)} is a link, and a room writes there: open it in another folder`);
  const places = [join(folder, "node_modules/belljar")].filter((place) => !isOurs(place));
  if (!isLog(join(folder, REQUEST_LOG))) places.push(join(folder, REQUEST_LOG));
  if (recording && !canRecordIn(recording)) places.push(recording);
  const [first] = places;
  if (first) throw new Error(`${first} is yours. A room writes there: open it in another folder`);
}

/** Files of the room's own in a folder, that programs in it leave alone. */
function ownFile(folder: string, name: string): string {
  mkdirSync(join(folder, ".tmp"), { recursive: true, mode: 0o700 });
  return join(folder, ".tmp", name);
}
export const lockFile = (folder: string) => ownFile(folder, "room.lock");
const openingFile = (folder: string) => ownFile(folder, "opening.lock");
/** What only the room writes, as far as it is there. */
export const ownPlaces = (folder: string) =>
  [
    ...[REQUEST_LOG, DOWNLOADS, RECORDING].map((name) => join(folder, name)),
    ...[lockFile(folder), openingFile(folder)],
  ].filter((place) => existsSync(place));

/** Takes the folder for the room of this process, whatever BELLJAR_HOME it goes by. */
export function lockFolder(folder: string): void {
  // The guard of the room before may just be saying in the log that it was killed.
  if (!takeLock(lockFile(folder), 1_000))
    throw new Error("This folder has a room already, under another BELLJAR_HOME");
}
/** While a room is being opened in a folder no other is. Returns what ends that. */
export function lockOpening(folder: string): () => void {
  // Somebody may be looking just now whether it is taken.
  const release = takeLock(openingFile(folder), 100);
  if (!release) throw new Error("A room is being opened in this folder already");
  return release;
}
export const isBeingOpened = (folder: string) => isLocked(openingFile(folder));

/** What scripts can import, whichever runtime they are for: "belljar", and Playwright by both of its names. */
export function putPackages(folder: string): void {
  const packages = join(folder, "node_modules");
  cpSync(OURS, join(packages, "belljar"), { recursive: true });
  for (const name of ["playwright-core", "playwright"]) {
    const place = join(packages, name);
    // One of your own stays, link or not. That of an earlier room may lead nowhere by now.
    if (existsSync(place)) continue;
    if (lstatSync(place, { throwIfNoEntry: false })) unlinkSync(place);
    symlinkSync(PLAYWRIGHT, place);
  }
}
