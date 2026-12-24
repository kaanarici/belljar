// SPDX-License-Identifier: Apache-2.0
// What the tests share: a place of their own, and the command line in it as people use it.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomState } from "../src/rooms.ts";

export const CLI = join(import.meta.dir, "../src/cli.ts");

/** A new folder that goes when this process ends. */
export function newBase(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "belljar-")));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  return base;
}

export interface Said {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The command line in a folder, with a home for its rooms that is this folder's alone unless one is given. */
export function person(folder: string, env: Record<string, string> = {}) {
  mkdirSync(folder, { recursive: true });
  const home = env.BELLJAR_HOME ?? `${folder}-home`;
  const all = { ...process.env, BELLJAR_HOME: home, ...env };
  const start = (...args: string[]) =>
    Bun.spawn(["bun", CLI, ...args], { cwd: folder, env: all, stdout: "pipe", stderr: "pipe" });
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
    /** Starts a command and leaves it to the test. */
    start,
    /** What a command says, whether it succeeds or not. */
    cli,
    /** The output of a command that has to succeed. */
    async run(...args: string[]): Promise<string> {
      const { code, out, err } = await cli(...args);
      if (code) throw new Error(`belljar ${args.join(" ")}\n${out}\n${err}`);
      return out;
    },
    rooms,
    state: (): RoomState =>
      JSON.parse(readFileSync(join(home, "rooms", rooms()[0] ?? "", "room.json"), "utf8")),
    // biome-ignore lint/suspicious/noExplicitAny: entries of many shapes
    record: (): any[] =>
      readFileSync(join(folder, "record.jsonl"), "utf8")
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
