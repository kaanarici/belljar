// SPDX-License-Identifier: Apache-2.0
// Stay signed in: one room signs in, later ones find themselves signed in, as in a browser closed and opened again.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newBase } from "./help.ts";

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
    const child = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], {
      cwd: at,
      env: { ...process.env, BELLJAR_HOME: join(base, "home") },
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

test("a login goes from room to room, and only to those that ask for it", async () => {
  const [one, two, three] = [folder("one"), folder("two"), folder("three")];
  await one("open", start, "--login", "ada");
  expect(await one("run", SEE)).toBe("nobody |  |");
  await one("run", SIGN_IN);
  await one("close");
  await Promise.all([two("open", start, "--login", "ada"), three("open", start)]);
  expect(await two("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  expect(await three("run", SEE)).toBe("nobody |  |");
  await Promise.all([two("close"), three("close")]);
  // Whoever reads it is signed in: that is this user only.
  const place = join(base, "home", "logins", "ada");
  expect(
    [place, join(place, "cookies.json")].map((path) => (statSync(path).mode & 0o777).toString(8)),
  ).toEqual(["700", "600"]);
}, 60_000);

test("a room whose browser dies ends, and the login is as it was", async () => {
  const [one, two] = [folder("dies"), folder("after")];
  await one("open", start, "--login", "ben");
  await one("run", SIGN_IN);
  await one("close");
  await two("open", start, "--login", "ben");
  writeFileSync(
    join(base, "after", "a.ts"),
    `import { context, page } from "belljar"; await context.clearCookies()`,
  );
  await two("run", "bun a.ts");
  const { chromePid } = JSON.parse(await Bun.$`cat ${join(base, "home", "rooms")}/*/room.json`.text());
  process.kill(chromePid, "SIGKILL");
  for (let i = 0; i < 200 && (await two("run", "true").catch(() => undefined)) !== undefined; i++)
    await Bun.sleep(20);
  await two("open", start, "--login", "ben");
  expect(await two("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  await two("close");
}, 60_000);

test("of two rooms with one login at once, the one that did nothing does not undo the other's sign-in", async () => {
  const [one, two, three] = [folder("signs-in"), folder("looks-on"), folder("finds")];
  await Promise.all([one("open", start, "--login", "eve"), two("open", start, "--login", "eve")]);
  await one("run", SIGN_IN);
  await one("close");
  await two("close");
  const last =
    readFileSync(join(base, "looks-on", "record.jsonl"), "utf8")
      .trim()
      .split("\n")
      .at(-1) ?? "";
  expect(JSON.parse(last).login).toBe(
    "saved as eve, with the page storage of another room that saved it meanwhile",
  );
  await three("open", start, "--login", "eve");
  expect(await three("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  // Signing out is something done.
  await three(
    "run",
    `bun -e 'import { context } from "belljar"; await context.clearCookies({ name: "session" });'`,
  );
  await three("close");
  await one("open", start, "--login", "eve");
  expect(await one("run", SEE)).toBe("remember=ada | ada | ada");
  await one("close");
}, 60_000);

test("rooms that end at the same moment all save what they changed", async () => {
  const names = ["a", "b", "c", "d", "e"];
  const all = names.map((name) => folder(`same-${name}`));
  await Promise.all(all.map((one) => one("open", start, "--login", "many")));
  await Promise.all(
    all.map((one, i) =>
      one(
        "run",
        `bun -e 'import { page } from "belljar"; await page.evaluate(() => { document.cookie = "from-${names[i]}=1; max-age=9999"; });'`,
      ),
    ),
  );
  await Promise.all(all.map((one) => one("close")));
  const last = folder("same-last");
  await last("open", start, "--login", "many");
  expect((await last("run", SEE)).split(" | ")[0]?.split("; ").sort()).toEqual(
    names.map((name) => `from-${name}=1`),
  );
  await last("close");
}, 60_000);

test("a login whose saving was cut off between old and new is whole again", async () => {
  const one = folder("cut");
  await one("open", start, "--login", "zoe");
  await one("run", SIGN_IN);
  await one("close");
  const place = join(base, "home", "logins", "zoe");
  renameSync(place, `${place}.before~`);
  await one("open", start, "--login", "zoe");
  expect(await one("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  await one("close");
}, 60_000);

test("a login that could not be saved is said, and the one before stays", async () => {
  const one = folder("full");
  await one("open", start, "--login", "kim");
  await one("run", SIGN_IN);
  await one("close");
  await one("open", start, "--login", "kim");
  const logins = join(base, "home", "logins");
  chmodSync(logins, 0o500);
  await expect(one("close")).rejects.toThrow("The login was not saved");
  chmodSync(logins, 0o700);
  await one("open", start, "--login", "kim");
  expect(await one("run", SEE)).toBe("session=ada; remember=ada | ada | ada");
  await one("close");
}, 60_000);

test("a name for a login is a name, not a path", async () => {
  const one = folder("name");
  for (const name of ["../x", "a/b", ".", ""])
    await expect(one("open", start, "--login", name)).rejects.toThrow("Not a name for a login");
}, 30_000);
