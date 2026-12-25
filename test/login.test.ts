// SPDX-License-Identifier: Apache-2.0
// Staying signed in: one room signs in, and later rooms are signed in too, like a browser that is closed and reopened.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLI, newBase, newHome } from "./help.ts";

const base = newBase();
const PAGE = `<!doctype html><title>Account</title><script>
const db = () => new Promise((yes) => { const r = indexedDB.open("d", 1); r.onupgradeneeded = () => r.result.createObjectStore("s"); r.onsuccess = () => yes(r.result); });
const put = async (v) => { const t = (await db()).transaction("s", "readwrite"); t.objectStore("s").put(v, "k"); await new Promise((yes) => { t.oncomplete = yes; }); };
const get = async () => { const r = (await db()).transaction("s").objectStore("s").get("k"); await new Promise((yes) => { r.onsuccess = yes; }); return r.result; };
</script>`;
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/who") return new Response(request.headers.get("cookie") ?? "nobody");
    const page = new Response(PAGE, { headers: { "content-type": "text/html" } });
    if (pathname !== "/sign-in") return page;
    page.headers.append("set-cookie", "session=ada; Path=/; HttpOnly; SameSite=Lax");
    page.headers.append("set-cookie", "remember=ada; Path=/; Max-Age=86400");
    return page;
  },
});
const start = `http://127.0.0.1:${site.port}/`;
afterAll(() => site.stop(true));

function folder(name: string) {
  const at = join(base, name);
  mkdirSync(at);
  return async (...args: string[]) => {
    const child = Bun.spawn([CLI, ...args], {
      cwd: at,
      env: { ...process.env, BELLJAR_HOME: newHome(join(base, "home")) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (await child.exited) throw new Error(out + err);
    return out.trim();
  };
}
const SEE = `bun -e 'import { page } from "belljar"; console.log(await page.evaluate(async () => [await (await fetch("/who")).text(), localStorage.who, await get()].join(" | ")))'`;
const SIGN_IN = `bun -e 'import { page } from "belljar"; await page.goto("${start}sign-in"); await page.evaluate(async () => { localStorage.who = "ada"; await put("ada"); })'`;

/** Saves the login of the first test under another name, without a room that signs in once more. */
const copyLogin = (name: string) =>
  cpSync(join(base, "home/logins/ada"), join(base, "home/logins", name), { recursive: true });

test("a login is passed on to later rooms, but only to those that ask for it", async () => {
  const [one, two, three] = [folder("one"), folder("two"), folder("three")];
  await one("open", start, "--login", "ada");
  expect(await one("run", SEE)).toBe("nobody |  |");
  await one("run", SIGN_IN);
  await one("close");
  const [opened] = await Promise.all([two("open", start, "--login", "ada"), three("open", start)]);
  expect(opened).toContain('It starts from the saved login "ada"');
  expect(await two("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  expect(await three("run", SEE)).toBe("nobody |  |");
  await Promise.all([two("close"), three("close")]);
  // Whoever can read these files is signed in, so only this user may read them.
  const place = join(base, "home", "logins", "ada");
  expect(
    [place, join(place, "cookies.json")].map((path) => (statSync(path).mode & 0o777).toString(8)),
  ).toEqual(["700", "600"]);
}, 60_000);

test("a room ends when its browser is killed, and the saved login does not change", async () => {
  copyLogin("ben");
  const room = folder("after");
  await room("open", start, "--login", "ben");
  writeFileSync(
    join(base, "after", "a.ts"),
    `import { context, page } from "belljar"; await context.clearCookies()`,
  );
  await room("run", "bun a.ts");
  const { chromePid } = JSON.parse(await Bun.$`cat ${join(base, "home", "rooms")}/*/room.json`.text());
  process.kill(chromePid, "SIGKILL");
  for (let i = 0; i < 200 && (await room("run", "true").catch(() => undefined)) !== undefined; i++)
    await Bun.sleep(20);
  await room("open", start, "--login", "ben");
  expect(await room("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  await room("close");
}, 60_000);

test("if several rooms use one login, the first saves it, and the others say when they open that they do not", async () => {
  const [one, two, three] = [folder("first"), folder("second"), folder("third")];
  expect(await one("open", start, "--login", "eve")).toContain('There is no saved login "eve" yet');
  const second = await two("open", start, "--login", "eve");
  expect(second).toContain('Another open room has the login "eve" too and will save it');
  await one("run", SIGN_IN);
  await one("close");
  // Nobody signed in here, and this room ends last.
  await two("close");
  const log = readFileSync(join(base, "second", "requests.jsonl"), "utf8")
    .trim()
    .split("\n");
  expect(JSON.parse(log.at(-1) ?? "").login).toEqual({
    ...{ name: "eve", isSaved: false },
    why: "another room was opened with it before",
  });
  await three("open", start, "--login", "eve");
  expect(await three("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  await three("close");
}, 60_000);

test("a login is restored if saving it was interrupted between the old and the new version", async () => {
  copyLogin("zoe");
  const one = folder("cut");
  const place = join(base, "home", "logins", "zoe");
  renameSync(place, `${place}.old~`);
  await one("open", start, "--login", "zoe");
  expect(await one("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  await one("close");
}, 60_000);

test("a login that could not be saved is reported, and the previous version stays", async () => {
  copyLogin("kim");
  const one = folder("full");
  await one("open", start, "--login", "kim");
  const logins = join(base, "home", "logins");
  chmodSync(logins, 0o500);
  await expect(one("close")).rejects.toThrow("The login was not saved");
  chmodSync(logins, 0o700);
  await one("open", start, "--login", "kim");
  expect(await one("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  await one("close");
}, 60_000);

test("the name of a login cannot be a path", async () => {
  const one = folder("name");
  for (const name of ["../x", "a/b", "."])
    await expect(one("open", start, "--login", name)).rejects.toThrow("Not a valid name for a login");
}, 30_000);
