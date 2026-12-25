// SPDX-License-Identifier: Apache-2.0
// What the tests share: temporary folders, and the command line as people use it.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

export interface Said {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The command line in a folder. Unless `env` sets BELLJAR_HOME, the folder gets its own. */
export function person(folder: string, env: Record<string, string> = {}) {
  mkdirSync(folder, { recursive: true });
  const home = env.BELLJAR_HOME ?? `${folder}-home`;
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
