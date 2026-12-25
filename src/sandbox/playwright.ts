// SPDX-License-Identifier: Apache-2.0
// Playwright for the programs in a room. Loading it takes longer than most scripts do, so it is compiled for Bun once,
// after a first room has opened. Until then, and in Node, rooms use it as it was installed.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { version } from "playwright-core/package.json";
import { takeLock } from "../storage/file-lock.ts";
import { HOME } from "../storage/home.ts";

/** Next to Belljar or below it, depending on how it was installed. Bun may keep it in a store and only link to it. */
const INSTALLED = realpathSync(dirname(Bun.resolveSync("playwright-core/package.json", import.meta.dir)));
const COMPILED = join(HOME, "playwright");
/** Another version of Bun would not use what this one has compiled. */
const PLACE = join(COMPILED, `${version}-bun-${Bun.version}`);

/** Where a room's folder links to. */
export const playwright = () => (existsSync(PLACE) ? PLACE : INSTALLED);
/** Whether a link leads to a Playwright that Belljar put there, perhaps an earlier version. */
export const isOurPlaywright = (path: string) => path === INSTALLED || dirname(path) === COMPILED;
/** What programs have to be able to read: the compiled package links to the installed one. */
export const playwrightPlaces = () => [INSTALLED, PLACE].filter((place) => existsSync(place));

/** Compiles it in a process of its own, because that needs much memory for a moment. */
export function compileOnce(): void {
  if (existsSync(PLACE)) return;
  const command = [process.execPath, resolve(import.meta.dir, "playwright.ts")];
  Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "inherit", detached: true }).unref();
}

async function compile(): Promise<void> {
  mkdirSync(COMPILED, { recursive: true, mode: 0o700 });
  // The operating system releases the lock if this process is killed. The next one starts anew.
  if (!takeLock(`${PLACE}.lock`) || existsSync(PLACE)) return;
  const made = `${PLACE}.new`;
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
    // An error message begins with the method that failed. Playwright finds that by the names in the stack and by the
    // folder of its own code, for which Bun would put in the folder that it was compiled from.
    minify: { whitespace: true, syntax: true },
    define: { __dirname: "ownFolder" },
    banner: "const ownFolder = __dirname;",
  });
  for (const file of outputs)
    writeFileSync(join(made, "lib", basename(file.path)), new Uint8Array(await file.arrayBuffer()));
  renameSync(made, PLACE);
}

if (import.meta.main) await compile();
