// SPDX-License-Identifier: Apache-2.0
// Where the daemon that `browse` starts is kept, which the Python and Go clients have to know, too.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runtimeDir } from "../src/local-daemon.ts";
import { SavedSessions } from "../src/saved-sessions.ts";
import { run, scratch } from "./cli-harness.ts";

const dir = scratch();

test("the most specific variable says where it is", () => {
  const names = ["BELLJAR_RUNTIME_DIR", "BELLJAR_HOME", "XDG_RUNTIME_DIR"] as const;
  const before = names.map((name) => process.env[name]);
  const at = (...values: (string | undefined)[]) => {
    names.forEach((name, i) => {
      if (values[i] === undefined) delete process.env[name];
      else process.env[name] = values[i];
    });
    return runtimeDir();
  };
  try {
    expect(at(" /rt ", "/bh", "/xdg")).toBe("/rt");
    expect(at(" ", "/bh", "/xdg")).toBe(join("/bh", "run"));
    expect(at(undefined, undefined, "/xdg")).toBe(join("/xdg", "belljar"));
    expect(at()).toBe(join(homedir(), ".belljar", "run"));
  } finally {
    at(...before);
  }
});

test("a daemon that died is not taken for one that runs, and its sessions say so", async () => {
  const env = { BELLJAR_RUNTIME_DIR: dir };
  expect(await run(["daemon", "status"], env)).toEqual({ code: 1, out: "Local daemon not running" });
  // Its number belongs to another program by now: this one.
  const locator = { url: "http://127.0.0.1:9", pid: process.pid, startedAtMs: 1 };
  writeFileSync(join(dir, "daemon.json"), JSON.stringify(locator));
  const saved = new SavedSessions(dir);
  const session = {
    handle: "h",
    leaseId: "l",
    generation: 1,
    token: "t",
    readOnly: false,
    seen: {} as never,
  };
  const until = { ...session, deadlineMs: Date.now() + 60_000 };
  saved.write("here", { session: { ...until, endpoint: locator.url, isLocal: true } });
  saved.write("there", { session: { ...until, endpoint: "https://router.test", isLocal: false } });
  const { code, out } = await run(["daemon", "status", "--json"], env);
  expect([code, JSON.parse(out)]).toMatchObject([1, { running: false, stale: true, pid: process.pid }]);
  expect(await run(["daemon", "stop", "--json"], env)).toMatchObject({ code: 0 });
  expect(saved.list().map(({ name }) => name)).toEqual(["there"]);
  expect(saved.read("here")).toEqual({ isLost: true });
  expect((await run(["daemon", "dance"], env)).code).toBe(1);
});
