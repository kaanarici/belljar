// SPDX-License-Identifier: Apache-2.0
// What a room writes into its folder, and how it avoids overwriting the user's own files there.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { canRecordIn } from "./browser/recorder.ts";
import { isOurPlaywright, playwright } from "./sandbox/playwright.ts";
import { isLocked, takeLock } from "./storage/file-lock.ts";
import { isLog, REQUEST_LOG } from "./storage/request-log.ts";

/** The folder of a recording, within that of a room on this computer. */
export const RECORDING = "recording";
export const DOWNLOADS = "downloads";
const OURS = resolve(import.meta.dir, "../page");
const MARK = "The browser of a Belljar room";

const isOurs = (place: string) => {
  const about = join(place, "package.json");
  return !existsSync(place) || (existsSync(about) && readFileSync(about, "utf8").includes(MARK));
};

/** Before anything is written: a file with one of the room's names has to be from a room, and must not be a link. */
export function checkNames(folder: string, recording?: string): void {
  for (const name of [".tmp", "node_modules", "node_modules/belljar", DOWNLOADS, REQUEST_LOG, RECORDING])
    if (lstatSync(join(folder, name), { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`${join(folder, name)} is a link, and a room writes there: open it in another folder`);
  const places = [join(folder, "node_modules/belljar")].filter((place) => !isOurs(place));
  if (!isLog(join(folder, REQUEST_LOG))) places.push(join(folder, REQUEST_LOG));
  if (recording && !canRecordIn(recording)) places.push(recording);
  const [first] = places;
  if (first) throw new Error(`${first} is not a room's, and a room writes there. Open it in another folder`);
}

/** The path of one of the room's own files, which programs must not touch. */
function ownFile(folder: string, name: string): string {
  mkdirSync(join(folder, ".tmp"), { recursive: true, mode: 0o700 });
  return join(folder, ".tmp", name);
}
export const lockFile = (folder: string) => ownFile(folder, "room.lock");
const openingFile = (folder: string) => ownFile(folder, "opening.lock");
/** Those of the paths that only the room may write that exist. */
export const ownPlaces = (folder: string) =>
  [
    ...[REQUEST_LOG, DOWNLOADS, RECORDING].map((name) => join(folder, name)),
    ...[lockFile(folder), openingFile(folder)],
  ].filter((place) => existsSync(place));

/** Locks the folder for the room of this process, also against rooms with another BELLJAR_HOME. */
export function lockFolder(folder: string): void {
  // The guard of the previous room may still be logging that the room was killed.
  if (!takeLock(lockFile(folder), 1_000))
    throw new Error("This folder has a room already, under another BELLJAR_HOME");
}
/** Makes sure that only one room at a time opens in a folder. Returns the function that releases the lock. */
export function lockOpening(folder: string): () => void {
  // Another process may be testing the lock at this moment.
  const release = takeLock(openingFile(folder), 100);
  if (!release) throw new Error("A room is being opened in this folder already");
  return release;
}
export const isBeingOpened = (folder: string) => isLocked(openingFile(folder));

/** The packages that scripts can import in any runtime: "belljar", and Playwright under both of its names. */
export function putPackages(folder: string): void {
  const packages = join(folder, "node_modules");
  cpSync(OURS, join(packages, "belljar"), { recursive: true });
  for (const name of ["playwright-core", "playwright"]) {
    const place = join(packages, name);
    const isLink = lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink();
    // Keep a package of the user's, even if it is a link. Replace a broken link, and that of an earlier room.
    if (existsSync(place) && !(isLink && isOurPlaywright(realpathSync(place)))) continue;
    if (isLink) unlinkSync(place);
    symlinkSync(playwright(), place);
  }
}
