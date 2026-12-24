// SPDX-License-Identifier: Apache-2.0
// However a room ends, its browser and its programs end with it, and nothing of it stays but the folder.
import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isAlive, newBase, person, until } from "./help.ts";

const base = newBase();
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (request.url.endsWith("/slow")) await Bun.sleep(700);
    return new Response(`<title>${new URL(request.url).pathname}</title>`, {
      headers: { "content-type": "text/html" },
    });
  },
});
const start = `http://127.0.0.1:${site.port}/`;
afterAll(() => site.stop(true));
const place = (name: string, env = {}) => person(join(base, name), env);

test("when its time is up", async () => {
  const { cli, run, rooms, state, record } = place("time");
  await run("open", start, "--minutes", "0.05");
  const { pid, chromePid } = state();
  expect(await until(() => !isAlive(pid) && !isAlive(chromePid) && !rooms().length)).toBe(true);
  expect(record().at(-1)).toMatchObject({ room: "closed", why: "its minutes are over" });
  expect((await cli("run", "true")).err).toContain("No room is open");
}, 20_000);

test("when its process is told to stop, or is killed outright", async () => {
  const { cli, run, rooms, state } = place("killed");
  await run("open", start);
  const first = state();
  process.kill(first.pid, "SIGTERM");
  expect(await until(() => !isAlive(first.pid) && !isAlive(first.chromePid) && !rooms().length)).toBe(true);
  await run("open", start);
  const second = state();
  process.kill(second.pid, "SIGKILL");
  await until(() => !isAlive(second.pid));
  // Nobody could tidy up then. Whoever looks next does.
  expect((await cli("run", "true")).err).toContain("No room is open");
  expect(await until(() => !isAlive(second.chromePid))).toBe(true);
  expect(rooms()).toEqual([]);
  await run("open", start);
  await run("close");
}, 30_000);

test("when it never opened, and then the next one opens", async () => {
  const none = await place("never", { BELLJAR_CHROME_PATH: "/usr/bin/false" }).cli("open", start);
  expect(none.code).toBe(2);
  expect(none.err).toStartWith("The room did not open: ");
  expect(none.err).not.toContain(".ts:");
  const { run, rooms } = place("never");
  expect(rooms()).toEqual([]);
  await run("open", start);
  await run("close");
  expect(rooms()).toEqual([]);
}, 30_000);

test("its programs do not outlive it, nor what they started", async () => {
  const { folder, start: begin, run } = place("programs");
  await run("open", start);
  const child = begin("run", "(sleep 1.5; touch late-child) & sleep 1.5; touch late");
  await Bun.sleep(400);
  await run("close");
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stderr).text()).toContain("[room] The room is closed: it was told to.");
  await Bun.sleep(1_600);
  expect(["late", "late-child"].filter((name) => existsSync(join(folder, name)))).toEqual([]);
}, 30_000);

test("a program ends with a signal that is meant for it, and the room does not", async () => {
  const { folder, start: begin, run } = place("signal");
  await run("open", start);
  const child = begin("run", "sleep 1; touch late");
  await Bun.sleep(300);
  child.kill("SIGINT");
  await child.exited;
  await Bun.sleep(1_000);
  expect(existsSync(join(folder, "late"))).toBe(false);
  expect(await run("run", "echo still here")).toBe("still here");
  await run("close");
}, 30_000);

test("what a command leaves running ends with the command", async () => {
  const { folder, run } = place("background");
  await run("open", start);
  await run("run", "(sleep 1; touch late) > /dev/null 2>&1 & echo done");
  await Bun.sleep(1_300);
  expect(existsSync(join(folder, "late"))).toBe(false);
  await run("close");
}, 30_000);

test("a folder has one room, whatever home it goes by", async () => {
  const [one, two] = [place("shared"), place("shared", { BELLJAR_HOME: join(base, "another-home") })];
  await one.run("open", start);
  expect((await two.cli("open", start)).err).toContain(
    "This folder has a room already, under another BELLJAR_HOME",
  );
  expect(await one.run("run", "echo untouched")).toBe("untouched");
  await one.run("close");
  await two.run("open", start);
  await two.run("close");
}, 30_000);

test("two that open a room in one folder at once get one room", async () => {
  const { cli, run, record } = place("both");
  const both = await Promise.all([cli("open", `${start}slow`), cli("open", `${start}other`)]);
  expect(both.map(({ code }) => code).sort()).toEqual([0, 2]);
  expect(both.map(({ err }) => err).join("")).toMatch(
    /being opened in this folder already|has a room already/,
  );
  expect(record().filter(({ room }) => room === "opened").length).toBe(1);
  await run("close");
}, 30_000);
