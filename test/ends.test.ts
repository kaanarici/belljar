// SPDX-License-Identifier: Apache-2.0
// However a room ends, its browser ends with it and nothing of it stays but the folder.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomState } from "../src/rooms.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "belljar-")));
const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hello") });
const start = `http://127.0.0.1:${site.port}/`;
afterAll(() => site.stop(true));

/** A folder and a place for rooms of its own, so that what is left there is this test's. */
function place(name: string) {
  const [folder, home] = [join(base, name), join(base, `${name}-home`)];
  mkdirSync(folder);
  const cli = async (env: Record<string, string>, ...args: string[]) => {
    const child = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], {
      cwd: folder,
      env: { ...process.env, BELLJAR_HOME: home, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const said = await new Response(child.stderr).text();
    return { code: await child.exited, said: said.trim() };
  };
  const rooms = () => (existsSync(join(home, "rooms")) ? readdirSync(join(home, "rooms")) : []);
  const state = (): RoomState =>
    JSON.parse(readFileSync(join(home, "rooms", rooms()[0]!, "room.json"), "utf8"));
  return { folder, cli, rooms, state };
}
const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
async function until(what: () => boolean, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (what()) return true;
  return what();
}

test("when its time is up", async () => {
  const { folder, cli, rooms, state } = place("time");
  expect(await cli({}, "open", start, "--minutes", "0.05")).toEqual({ code: 0, said: "" });
  const { pid, chromePid } = state();
  expect(await until(() => !isAlive(pid) && !isAlive(chromePid) && !rooms().length)).toBe(true);
  expect(readFileSync(join(folder, "record.jsonl"), "utf8")).toContain(start);
  expect((await cli({}, "run", "true")).said).toContain("No room is open");
}, 20_000);

test("when its process is told to stop, or is killed outright", async () => {
  const { cli, rooms, state } = place("killed");
  await cli({}, "open", start);
  const first = state();
  process.kill(first.pid, "SIGTERM");
  expect(await until(() => !isAlive(first.pid) && !isAlive(first.chromePid) && !rooms().length)).toBe(true);
  await cli({}, "open", start);
  const second = state();
  process.kill(second.pid, "SIGKILL");
  await until(() => !isAlive(second.pid));
  // Nobody could tidy up then. Whoever looks next does.
  expect((await cli({}, "run", "true")).said).toContain("No room is open");
  expect(await until(() => !isAlive(second.chromePid))).toBe(true);
  expect(rooms()).toEqual([]);
  expect((await cli({}, "open", start)).code).toBe(0);
  await cli({}, "close");
}, 30_000);

test("when it never opened, and then the next one opens", async () => {
  const { cli, rooms } = place("never");
  const none = await cli({ BELLJAR_CHROME_PATH: "/usr/bin/false" }, "open", start);
  expect(none.code).toBe(2);
  expect(none.said).toStartWith("The room did not open: ");
  expect(none.said).not.toContain(".ts:");
  expect(rooms()).toEqual([]);
  expect((await cli({}, "open", start)).code).toBe(0);
  await cli({}, "close");
  expect(rooms()).toEqual([]);
}, 30_000);
