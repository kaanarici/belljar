// SPDX-License-Identifier: Apache-2.0
// What the tests share: temporary folders, and the command line as people use it.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeLock } from "../src/storage/file-lock.ts";
import type { RoomState } from "../src/supervision/rooms.ts";

export const CLI = join(import.meta.dir, "../bin/belljar");

export const bases: string[] = [];
/** Creates a folder that is deleted after the tests. */
export function newBase(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "belljar-")));
  bases.push(base);
  return base;
}

/** Compiles Playwright in this home folder, as Belljar does after the first room, but before a test uses it. */
export function compilePlaywright(home: string, installation = join(import.meta.dir, "..")): void {
  const command = ["bun", join(installation, "src/sandbox/playwright.ts")];
  const { exitCode, stderr } = Bun.spawnSync(command, { env: { ...process.env, BELLJAR_HOME: home } });
  if (exitCode) throw new Error(stderr.toString());
}

const REPO = join(import.meta.dir, "..");
/** Where Playwright is compiled for the tests: again only when something changes that has an influence on it. */
const COMPILED = join(
  ...[REPO, "node_modules/.cache/belljar-tests"],
  Bun.hash(
    [
      REPO,
      Bun.version,
      ...["src/sandbox/playwright.ts", "bun.lock"].map((name) => readFileSync(join(REPO, name))),
    ].join(),
  ).toString(36),
);
/** Prepares a home folder as the first room leaves it, with a compiled Playwright. Compiling it takes more of the
 * processor than most tests do, and every room in a new home would do it again. */
export function newHome(home: string): string {
  if (existsSync(join(home, "playwright"))) return home;
  mkdirSync(COMPILED, { recursive: true });
  // Another test file may be compiling it at this moment.
  const release = takeLock(join(COMPILED, "lock"), 60_000);
  if (!release) throw new Error("Playwright is still being compiled");
  if (!existsSync(join(COMPILED, "done"))) {
    compilePlaywright(COMPILED);
    writeFileSync(join(COMPILED, "done"), "");
  }
  release();
  cpSync(join(COMPILED, "playwright"), join(home, "playwright"), { recursive: true });
  return home;
}

export interface Said {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The command line in a folder. Unless `env` sets BELLJAR_HOME, the folder gets its own. */
export function person(folder: string, env: Record<string, string> = {}) {
  mkdirSync(folder, { recursive: true });
  const home = env.BELLJAR_HOME ?? newHome(`${folder}-home`);
  const all = { ...process.env, BELLJAR_HOME: home, ...env };
  const start = (...args: string[]) =>
    Bun.spawn([CLI, ...args], { cwd: folder, env: all, stdout: "pipe", stderr: "pipe" });
  const cli = async (...args: string[]): Promise<Said> => {
    const child = start(...args);
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, out: out.trim(), err: err.trim() };
  };
  const rooms = () => {
    try {
      return readdirSync(join(home, "rooms"));
    } catch {
      return [];
    }
  };
  return {
    folder,
    home,
    /** Starts a command and returns its process. */
    start,
    /** Runs a command and returns its output, whether it succeeds or not. */
    cli,
    /** Runs a command that has to succeed, and returns its output. */
    async run(...args: string[]): Promise<string> {
      const { code, out, err } = await cli(...args);
      if (code) throw new Error(`belljar ${args.join(" ")}\n${out}\n${err}`);
      return out;
    },
    rooms,
    state: (): RoomState =>
      JSON.parse(readFileSync(join(home, "rooms", rooms()[0] ?? "", "room.json"), "utf8")),
    // biome-ignore lint/suspicious/noExplicitAny: entries have different fields
    record: (): any[] =>
      readFileSync(join(folder, "requests.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

export const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
export async function until(what: () => boolean, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (what()) return true;
  return what();
}

/** A shell command that takes longer than the end of a room, and that no other process on this computer has. */
export const newSleep = () => `sleep ${20 + Math.random()}`;
const commands = () => Bun.spawnSync(["ps", "-axww", "-o", "command="]).stdout.toString().split("\n");
/** Waits until a program's sleep is really running: one that never started proves nothing about how it ends. */
export const hasBegun = (sleep: string) => until(() => commands().includes(sleep), 10_000);
/** Waits until neither the sleep is left nor a shell that has it in its command. */
export const isGone = (sleep: string) => until(() => !commands().some((one) => one.includes(sleep)), 2_000);
