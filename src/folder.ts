// SPDX-License-Identifier: Apache-2.0
// What a room puts into its folder, and what it leaves alone there: everything of yours.
import { cpSync, existsSync, lstatSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { canFilm } from "./film.ts";
import { PLAYWRIGHT } from "./shell.ts";

/** The record of a room, in its folder. */
export const RECORD = "record.jsonl";
/** Where a film is in the folder of a room of this computer. */
export const FILM = "film";
const OURS = resolve(import.meta.dir, "../page");
const MARK = "The browser of a Belljar room";

const isOurs = (place: string) => {
  const about = join(place, "package.json");
  return !existsSync(place) || (existsSync(about) && readFileSync(about, "utf8").includes(MARK));
};

/** Before anything is written: what is there under the room's names has to be a room's. */
export function checkNames(folder: string, film?: string): void {
  const places = [join(folder, "node_modules/belljar")].filter((place) => !isOurs(place));
  if (film && !canFilm(film)) places.push(film);
  const [first] = places;
  if (first) throw new Error(`${first} is yours. A room writes there: open it in another folder`);
}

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
