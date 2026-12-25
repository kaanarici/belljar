// SPDX-License-Identifier: Apache-2.0
// However a room ends, its browser and its programs end with it, and only its folder remains.

import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { hasBegun, isAlive, isGone, newBase, newHome, newSleep, person, until } from "./help.ts";

const base = newBase();
const CHROME =
  process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/google-chrome-stable";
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

/** The folder that Chrome creates among the temporary files, outside its profile. */
const socketFolder = (home: string) => dirname(readlinkSync(join(home, "profile/SingletonSocket")));

test("a room ends when its time is over", async () => {
  const { cli, run, rooms, state, record } = place("time");
  await run("open", start, "--minutes", "0.05");
  const { pid, chromePid } = state();
  expect(await until(() => !isAlive(pid) && !isAlive(chromePid) && !rooms().length)).toBe(true);
  expect(record().at(-1)).toMatchObject({ room: "closed", why: "its minutes are over" });
  expect((await cli("run", "true")).err).toContain(
    "The room of this folder is closed: its minutes are over.",
  );
}, 20_000);

test("a room ends when its process receives a signal to stop, and when it is killed", async () => {
  const { cli, run, rooms, state } = place("killed");
  await run("open", start);
  const first = state();
  const sockets = [socketFolder(first.home)];
  process.kill(first.pid, "SIGTERM");
  expect(await until(() => !isAlive(first.pid) && !isAlive(first.chromePid) && !rooms().length)).toBe(true);
  await run("open", start);
  const second = state();
  sockets.push(socketFolder(second.home));
  // Chrome notices that the room is gone and begins to tidy up. The guard may end it when only this link is removed.
  unlinkSync(join(second.home, "profile/SingletonSocket"));
  process.kill(second.pid, "SIGKILL");
  await until(() => !isAlive(second.pid));
  // A killed process cannot clean up. Its guard does, whether or not another command looks for the room.
  expect((await cli("run", "true")).err).toContain("`belljar open <url>` opens one.");
  expect(await until(() => !isAlive(second.chromePid) && !rooms().length)).toBe(true);
  expect(sockets.filter((folder) => existsSync(folder))).toEqual([]);
}, 30_000);

test("a Chrome that never starts is given up after the last try, with what it said and nothing left behind, and the next one opens", async () => {
  const chrome = join(base, "broken-chrome", "chrome");
  mkdirSync(join(base, "broken-chrome"));
  const script =
    '#!/bin/sh\n[ "$1" = --version ] && echo "Chrome 159.0" && exit\necho "no such luck" >&2\nexit 9\n';
  writeFileSync(chrome, script, { mode: 0o755 });
  const began = Date.now();
  // The second is not even a Chrome.
  const [none, never] = await Promise.all([
    place("broken", { BELLJAR_CHROME_PATH: chrome }).cli("open", start),
    place("never", { BELLJAR_CHROME_PATH: "/usr/bin/false" }).cli("open", start),
  ]);
  expect([none.code, none.err]).toEqual([2, "The room did not open: Chrome did not start.\nno such luck"]);
  expect(never.code).toBe(2);
  expect(never.err).toStartWith("The room did not open: ");
  expect(never.err).not.toContain(".ts:");
  // The pauses between the three tries take 4 seconds. A try that hangs takes 20.
  expect(Date.now() - began).toBeLessThan(15_000);
  expect(place("broken").rooms()).toEqual([]);
  const { run, rooms } = place("never");
  expect(rooms()).toEqual([]);
  await run("open", start);
  await run("close");
  expect(rooms()).toEqual([]);
}, 30_000);

// On Linux the sandbox has only the real Chrome in it, and not a script in its place.
test.skipIf(process.platform === "linux")(
  "a room opens although Chrome cannot start at first, as while it updates itself, and keeps its login",
  async () => {
    const { folder, run } = place("updating");
    await run("open", start, "--login", "updating");
    await run(
      "run",
      "bun",
      "-e",
      `import { page } from "belljar"; await page.evaluate(() => { localStorage.who = "ada"; }); process.exit();`,
    );
    await run("close");
    // Fails the first two times that it is run, whatever for.
    const chrome = join(base, "updating-chrome");
    writeFileSync(
      chrome,
      `#!/bin/sh\nn=$(cat "$0.runs" 2>/dev/null || echo 0); echo $((n + 1)) > "$0.runs"\n[ "$n" -lt 2 ] && exit 9\nexec "${CHROME}" "$@"\n`,
      { mode: 0o755 },
    );
    const later = person(folder, { BELLJAR_CHROME_PATH: chrome });
    await later.run("open", start, "--login", "updating");
    const who = `import { page } from "belljar"; console.log(await page.evaluate(() => localStorage.who)); process.exit();`;
    expect(await later.run("run", "bun", "-e", who)).toBe("ada");
    await later.run("close");
  },
  40_000,
);

test("a room's programs end with it, and so do their child processes", async () => {
  const { folder, start: begin, run } = place("programs");
  // With a login the room takes a moment to close, in which its programs have ended already.
  await run("open", start, "--login", "programs");
  const [own, childs] = [newSleep(), newSleep()];
  const child = begin("run", `(${childs}; touch late-child) & ${own}; touch late`);
  expect([await hasBegun(own), await hasBegun(childs)]).toEqual([true, true]);
  await run("close");
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stderr).text()).toContain(
    "[room] The room is closed: it was asked to close.",
  );
  expect([await isGone(own), await isGone(childs)]).toEqual([true, true]);
  expect(["late", "late-child"].filter((name) => existsSync(join(folder, name)))).toEqual([]);
}, 30_000);

test("a signal to a program ends the program but not the room", async () => {
  const { folder, start: begin, run } = place("signal");
  await run("open", start);
  const sleep = newSleep();
  const child = begin("run", `${sleep}; touch late`);
  expect(await hasBegun(sleep)).toBe(true);
  child.kill("SIGINT");
  await child.exited;
  expect(await isGone(sleep)).toBe(true);
  expect(existsSync(join(folder, "late"))).toBe(false);
  expect(await run("run", "echo still here")).toBe("still here");
  await run("close");
}, 30_000);

test("background processes that a command leaves running end with the command", async () => {
  const { folder, start: begin, run } = place("background");
  await run("open", start);
  const sleep = newSleep();
  const child = begin(
    "run",
    `(${sleep}; touch late) > /dev/null 2>&1 & until [ -e go ]; do sleep 0.01; done`,
  );
  expect(await hasBegun(sleep)).toBe(true);
  writeFileSync(join(folder, "go"), "");
  expect(await child.exited).toBe(0);
  expect(await isGone(sleep)).toBe(true);
  expect(existsSync(join(folder, "late"))).toBe(false);
  await run("close");
}, 30_000);

test("a folder can have only one room, even with another BELLJAR_HOME", async () => {
  const [one, two] = [
    place("shared"),
    place("shared", { BELLJAR_HOME: newHome(join(base, "another-home")) }),
  ];
  await one.run("open", start);
  expect((await two.cli("open", start)).err).toContain(
    "This folder has a room already, under another BELLJAR_HOME",
  );
  expect(await one.run("run", "echo untouched")).toBe("untouched");
  await one.run("close");
  await two.run("open", start);
  await two.run("close");
}, 30_000);

test("when several processes with different homes open a room in one folder at once, exactly one succeeds", async () => {
  const all = Array.from({ length: 6 }, (_, i) =>
    place("race", { BELLJAR_HOME: newHome(join(base, `race-home-${i}`)) }),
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

test("a database of the user's with the name of a lock file is not changed, nor are the files next to it", async () => {
  const { folder, cli } = place("own-database");
  const file = join(folder, ".tmp", "room.lock");
  await Bun.write(join(folder, ".tmp", "x"), "");
  const yours = new Database(file, { create: true });
  yours.run("PRAGMA journal_mode = WAL");
  yours.run("CREATE TABLE songs (name TEXT)");
  yours.run("INSERT INTO songs VALUES ('Low')");
  expect((await cli("open", start)).err).toContain("room.lock is not a room's, and a room writes there");
  expect(yours.query("SELECT name FROM songs").all()).toEqual([{ name: "Low" }]);
  expect(yours.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  yours.close();
}, 30_000);

test("when a room is killed, its browser and programs end even if no other command runs", async () => {
  const { folder, start: begin, run, rooms, state, record } = place("outright");
  await run("open", start);
  const { pid, chromePid } = state();
  const sleep = newSleep();
  const child = begin("run", `${sleep}; touch late`);
  expect(await hasBegun(sleep)).toBe(true);
  process.kill(pid, "SIGKILL");
  expect(await until(() => !isAlive(chromePid) && !rooms().length)).toBe(true);
  expect(await child.exited).not.toBe(0);
  expect(await isGone(sleep)).toBe(true);
  expect(existsSync(join(folder, "late"))).toBe(false);
  expect(record().at(-1)).toMatchObject({ room: "closed", why: "it was killed" });
}, 30_000);

test("a killed room is cleaned up even while others open the folder, and their room is not affected", async () => {
  for (const [round, home] of ["another", "the same"].entries()) {
    const one = place(`overlap-${round}`);
    const next =
      home === "another"
        ? place(`overlap-${round}`, { BELLJAR_HOME: newHome(join(base, `overlap-home-${round}`)) })
        : one;
    await one.run("open", start);
    const { pid, chromePid } = one.state();
    const sleep = newSleep();
    const child = one.start("run", `${sleep}; touch late`);
    expect(await hasBegun(sleep)).toBe(true);
    process.kill(pid, "SIGKILL");
    // Retry, as someone would whose room has disappeared, and with a slow page, so that opening takes a while.
    let opened = await next.cli("open", `${start}slow`);
    for (let i = 0; i < 20 && opened.code; i++) opened = await next.cli("open", `${start}slow`);
    expect([opened.code, opened.err]).toEqual([0, ""]);
    expect(await until(() => !isAlive(chromePid), 2_000)).toBe(true);
    expect(await child.exited).not.toBe(0);
    expect(await isGone(sleep)).toBe(true);
    expect(existsSync(join(one.folder, "late"))).toBe(false);
    expect(await next.run("run", "echo mine")).toBe("mine");
    await next.run("close");
    const said = one
      .record()
      .filter(({ room }) => room && room !== "closing")
      .map(({ room, why }) => why ?? room);
    expect(said).toEqual(["opened", "it was killed", "opened", "it was asked to close"]);
    expect(one.rooms()).toEqual([]);
  }
}, 60_000);

test("a killed room is cleaned up even if the process that began the cleanup is killed too", async () => {
  const { folder, start: begin, run, rooms, state } = place("half-cleared");
  await run("open", start);
  const { pid, chromePid, home } = state();
  const sleep = newSleep();
  const child = begin("run", `${sleep}; touch late`);
  expect(await hasBegun(sleep)).toBe(true);
  // The state that such a process leaves: Chrome has ended, and the home is renamed as in supervision/rooms.ts.
  process.kill(pid, "SIGSTOP");
  process.kill(-chromePid, "SIGKILL");
  await Bun.sleep(300);
  renameSync(home, `${home}.removed-1`);
  process.kill(pid, "SIGKILL");
  expect(await until(() => !isAlive(chromePid) && !rooms().length)).toBe(true);
  expect(await child.exited).not.toBe(0);
  expect(await isGone(sleep)).toBe(true);
  expect(existsSync(join(folder, "late"))).toBe(false);
}, 30_000);

test("a file of the user's with the name of a lock file is not changed, and no room opens", async () => {
  for (const name of ["room.lock", "opening.lock"]) {
    const { folder, cli } = place(`own-${name}`);
    await Bun.write(join(folder, ".tmp", name), "my own words, longer than any number");
    expect((await cli("open", start)).err).toContain(`${name} is not a room's, and a room writes there`);
    expect(await Bun.file(join(folder, ".tmp", name)).text()).toBe("my own words, longer than any number");
  }
}, 30_000);

test("a room ends if the process that opens it is killed before the room is ready", async () => {
  const { start: begin, rooms, run, record } = place("orphan");
  const opener = begin("open", `${start}slow`);
  await until(() => rooms().length > 0);
  await Bun.sleep(300);
  opener.kill("SIGKILL");
  expect(await until(() => !rooms().length, 15_000)).toBe(true);
  expect(record().at(-1)).toMatchObject({ room: "closed", why: "the process that opened it has exited" });
  await run("open", start);
  await run("close");
}, 40_000);

test("two processes that open a room in one folder at once get only one room", async () => {
  const { cli, run, record } = place("both");
  const both = await Promise.all([cli("open", `${start}slow`), cli("open", `${start}other`)]);
  expect(both.map(({ code }) => code).sort()).toEqual([0, 2]);
  expect(both.map(({ err }) => err).join("")).toMatch(
    /being opened in this folder already|has a room already/,
  );
  expect(record().filter(({ room }) => room === "opened").length).toBe(1);
  await run("close");
}, 30_000);

test("the process of a room has no secret in its environment, and a room lasts an hour by default", async () => {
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
