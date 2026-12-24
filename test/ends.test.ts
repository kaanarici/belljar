// SPDX-License-Identifier: Apache-2.0
// However a room ends, its browser and its programs end with it, and nothing of it stays but the folder.

import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync } from "node:fs";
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

/** Until the program of a test is really on its way: one that never began proves nothing about its end. */
const begun = async (folder: string) =>
  expect(await until(() => existsSync(join(folder, "begun")), 10_000)).toBe(true);

test("when its time is up", async () => {
  const { cli, run, rooms, state, record } = place("time");
  await run("open", start, "--minutes", "0.05");
  const { pid, chromePid } = state();
  expect(await until(() => !isAlive(pid) && !isAlive(chromePid) && !rooms().length)).toBe(true);
  expect(record().at(-1)).toMatchObject({ room: "closed", why: "its minutes are over" });
  expect((await cli("run", "true")).err).toContain(
    "The room of this folder is closed: its minutes are over.",
  );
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
  // It could not tidy up then. Its guard does, whether anybody looks or not.
  expect((await cli("run", "true")).err).toContain("`belljar open <url>` opens one.");
  expect(await until(() => !isAlive(second.chromePid) && !rooms().length)).toBe(true);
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
  // With a login the room takes a moment to close, in which its programs have ended already.
  await run("open", start, "--login", "programs");
  const child = begin("run", "(sleep 3; touch late-child) & touch begun; sleep 3; touch late");
  await begun(folder);
  await run("close");
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stderr).text()).toContain("[room] The room is closed: it was told to.");
  await Bun.sleep(3_000);
  expect(["late", "late-child"].filter((name) => existsSync(join(folder, name)))).toEqual([]);
}, 30_000);

test("a program ends with a signal that is meant for it, and the room does not", async () => {
  const { folder, start: begin, run } = place("signal");
  await run("open", start);
  const child = begin("run", "touch begun; sleep 2; touch late");
  await begun(folder);
  child.kill("SIGINT");
  await child.exited;
  await Bun.sleep(2_000);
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

test("of many that open a room in one folder at once, from different homes, one gets it, each time", async () => {
  const all = Array.from({ length: 6 }, (_, i) =>
    place("race", { BELLJAR_HOME: join(base, `race-home-${i}`) }),
  );
  for (let round = 0; round < 3; round++) {
    const opened = await Promise.all(all.map(({ cli }) => cli("open", start)));
    expect(opened.filter(({ code }) => code === 0).length).toBe(1);
    await all[opened.findIndex(({ code }) => code === 0)]?.run("close");
  }
  const opens = all[0]
    ?.record()
    .filter(({ room }) => room && room !== "closing")
    .map(({ room }) => room);
  expect(opens).toEqual(["opened", "closed", "opened", "closed", "opened", "closed"]);
}, 60_000);

test("a database of yours under the name of a lock stays as it is, with what is beside it", async () => {
  const { folder, cli } = place("own-database");
  const file = join(folder, ".tmp", "room.lock");
  await Bun.write(join(folder, ".tmp", "x"), "");
  const yours = new Database(file, { create: true });
  yours.run("PRAGMA journal_mode = WAL");
  yours.run("CREATE TABLE songs (name TEXT)");
  yours.run("INSERT INTO songs VALUES ('Low')");
  expect((await cli("open", start)).err).toContain("room.lock is yours. A room writes there");
  expect(yours.query("SELECT name FROM songs").all()).toEqual([{ name: "Low" }]);
  expect(yours.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  yours.close();
}, 30_000);

test("a room killed outright takes its browser and its programs along, though nobody looks", async () => {
  const { folder, start: begin, run, rooms, state, record } = place("outright");
  await run("open", start);
  const { pid, chromePid } = state();
  const child = begin("run", "touch begun; sleep 3; touch late");
  await begun(folder);
  process.kill(pid, "SIGKILL");
  expect(await until(() => !isAlive(chromePid) && !rooms().length)).toBe(true);
  expect(await child.exited).not.toBe(0);
  await Bun.sleep(3_000);
  expect(existsSync(join(folder, "late"))).toBe(false);
  expect(record().at(-1)).toMatchObject({ room: "closed", why: "it was killed" });
}, 30_000);

test("a killed room is cleared away also while others open the folder, and theirs is not", async () => {
  for (const [round, home] of ["another", "the same"].entries()) {
    const one = place(`overlap-${round}`);
    const next =
      home === "another"
        ? place(`overlap-${round}`, { BELLJAR_HOME: join(base, `overlap-home-${round}`) })
        : one;
    await one.run("open", start);
    const { pid, chromePid } = one.state();
    const child = one.start("run", "touch begun; sleep 4; touch late");
    await begun(one.folder);
    process.kill(pid, "SIGKILL");
    // Again and again, as somebody does whose room went away, and on a page that keeps the opening busy.
    let opened = await next.cli("open", `${start}slow`);
    for (let i = 0; i < 20 && opened.code; i++) opened = await next.cli("open", `${start}slow`);
    expect([opened.code, opened.err]).toEqual([0, ""]);
    expect(await until(() => !isAlive(chromePid), 2_000)).toBe(true);
    expect(await child.exited).not.toBe(0);
    await Bun.sleep(3_000);
    expect(existsSync(join(one.folder, "late"))).toBe(false);
    expect(await next.run("run", "echo mine")).toBe("mine");
    await next.run("close");
    const said = one
      .record()
      .filter(({ room }) => room && room !== "closing")
      .map(({ room, why }) => why ?? room);
    expect(said).toEqual(["opened", "it was killed", "opened", "it was told to"]);
    expect(one.rooms()).toEqual([]);
  }
}, 60_000);

test("a room is cleared away though whoever began that was killed right after", async () => {
  const { folder, start: begin, run, rooms, state } = place("half-cleared");
  await run("open", start);
  const { pid, chromePid, home } = state();
  const child = begin("run", "touch begun; sleep 3; touch late");
  await begun(folder);
  // As they leave it who get no further: its Chrome has ended, and its home is renamed as in supervision/rooms.ts.
  process.kill(pid, "SIGSTOP");
  process.kill(-chromePid, "SIGKILL");
  await Bun.sleep(300);
  renameSync(home, `${home}.removed-1`);
  process.kill(pid, "SIGKILL");
  expect(await until(() => !isAlive(chromePid) && !rooms().length)).toBe(true);
  expect(await child.exited).not.toBe(0);
  await Bun.sleep(3_000);
  expect(existsSync(join(folder, "late"))).toBe(false);
}, 30_000);

test("a file of yours under the name of a lock stays, and nothing opens over it", async () => {
  for (const name of ["room.lock", "opening.lock"]) {
    const { folder, cli } = place(`own-${name}`);
    await Bun.write(join(folder, ".tmp", name), "my own words, longer than any number");
    expect((await cli("open", start)).err).toContain(`${name} is yours. A room writes there`);
    expect(await Bun.file(join(folder, ".tmp", name)).text()).toBe("my own words, longer than any number");
  }
}, 30_000);

test("a room whose opener is killed before it could hand it over ends by itself", async () => {
  const { start: begin, rooms, run, record } = place("orphan");
  const opener = begin("open", `${start}slow`);
  await until(() => rooms().length > 0);
  await Bun.sleep(300);
  opener.kill("SIGKILL");
  expect(await until(() => !rooms().length, 15_000)).toBe(true);
  expect(record().at(-1)).toMatchObject({ room: "closed", why: "whoever opened it is gone" });
  await run("open", start);
  await run("close");
}, 40_000);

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

test("the process of a room has no secret in its environment, and an hour if nobody says otherwise", async () => {
  const value = "correct-horse-7";
  const { run, state } = person(join(base, "environment"), { PASSWORD: value });
  await run("open", start, "--secret", `PASSWORD@${start}`);
  const { pid, until: end } = state();
  const environment =
    process.platform === "linux"
      ? readFileSync(`/proc/${pid}/environ`, "utf8")
      : await Bun.$`ps -wwE -o command= -p ${pid}`.text();
  expect(environment).toContain("PATH=");
  expect(environment).not.toContain(value);
  expect(Math.round((end - Date.now()) / 60_000)).toBe(60);
  await run("close");
}, 20_000);
