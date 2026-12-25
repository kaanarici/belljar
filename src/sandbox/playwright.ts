// SPDX-License-Identifier: Apache-2.0
// Playwright for the programs in a room. Loading it takes longer than most scripts do, so once the first room has
// opened, a process of its own compiles it for Bun. Until then, and in Node, rooms use it as it was installed.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants, setPriority } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { version } from "playwright-core/package.json";
import { takeLock } from "../storage/file-lock.ts";
import { HOME } from "../storage/home.ts";

/** Next to Belljar or below it, depending on how it was installed. Bun may keep it in a store and only link to it. */
const INSTALLED = realpathSync(dirname(Bun.resolveSync("playwright-core/package.json", import.meta.dir)));
const FOLDER = join(HOME, "playwright");
/** A link to the package that rooms use: at first the installed one, later the compiled one. What is compiled is for one
 * version of Bun, and has links to the installation that it was made from. */
const CURRENT = join(FOLDER, `${version}-bun-${Bun.version}-${Bun.hash(INSTALLED).toString(36)}`);
const LINKED = /\/playwright\/[^/]+-bun-[^/]+$/;
const COMPILED = `${CURRENT}.compiled`;

/** What programs have to be able to read. */
export const playwrightPlaces = () => [INSTALLED, FOLDER];
/** Whether the link at this path was made by an earlier room, perhaps one with another BELLJAR_HOME. */
export const isRoomsLink = (path: string) => LINKED.test(readlinkSync(path));

/** Replaces the link at once, so that a program always finds one of the two packages. */
function pointTo(place: string): void {
  const link = `${CURRENT}.${process.pid}`;
  rmSync(link, { force: true });
  symlinkSync(place, link);
  renameSync(link, CURRENT);
}
/** Returns the path that a room's folder links to. */
export function playwright(): string {
  mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
  const best = existsSync(COMPILED) ? COMPILED : INSTALLED;
  const isLinked = lstatSync(CURRENT, { throwIfNoEntry: false }) && readlinkSync(CURRENT) === best;
  if (!isLinked) pointTo(best);
  return CURRENT;
}

/** In a process of its own, because it needs much memory for a moment. */
export function compileOnce(): void {
  if (existsSync(COMPILED)) return;
  const command = [process.execPath, resolve(import.meta.dir, "playwright.ts")];
  Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "inherit", detached: true }).unref();
}

async function compile(): Promise<void> {
  // The operating system releases the lock if this process is killed. The next one starts anew.
  if (!takeLock(`${CURRENT}.lock`) || existsSync(COMPILED)) return;
  // The room that has just opened goes first.
  setPriority(constants.priority.PRIORITY_LOW);
  const made = `${CURRENT}.new`;
  rmSync(made, { recursive: true, force: true });
  mkdirSync(join(made, "lib"), { recursive: true });
  // The same package, with one more file. Playwright finds its other files next to its code.
  for (const folder of ["", "lib"])
    for (const name of readdirSync(join(INSTALLED, folder)))
      if (!["lib", "package.json"].includes(join(folder, name)))
        symlinkSync(join(INSTALLED, folder, name), join(made, folder, name));
  const about = JSON.parse(readFileSync(join(INSTALLED, "package.json"), "utf8"));
  const { types, ...others } = about.exports["."];
  about.exports["."] = { types, bun: "./lib/compiled.js", ...others };
  writeFileSync(join(made, "package.json"), JSON.stringify(about));
  const { outputs } = await Bun.build({
    entrypoints: [join(INSTALLED, "index.js")],
    naming: "compiled.js",
    target: "bun",
    format: "cjs",
    bytecode: true,
    // Not minified: that saves no time, and Bun prints the lines around an error, which would be thousands of letters.
    // An error message begins with the method that failed. Playwright finds that by the folder of its own code, for
    // which Bun would put in the folder that it was compiled from.
    define: { __dirname: "ownFolder" },
    banner: "const ownFolder = __dirname;",
  });
  // On the disk before the folder gets its name: after a power failure an empty file would be taken for the whole.
  for (const file of outputs)
    writeFileSync(join(made, "lib", basename(file.path)), new Uint8Array(await file.arrayBuffer()), {
      flush: true,
    });
  renameSync(made, COMPILED);
  pointTo(COMPILED);
}

if (import.meta.main) {
  playwright();
  await compile();
}
