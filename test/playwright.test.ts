// SPDX-License-Identifier: Apache-2.0
// Playwright is compiled after the first room has opened. From then on scripts load the compiled one, and see no other
// difference than the time it takes.
import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { compilePlaywright, newBase, person, until } from "./help.ts";

const REPO = join(import.meta.dir, "..");
const INSTALLED = realpathSync(join(REPO, "node_modules/playwright-core"));
const base = newBase();
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => new Response("<title>Shop</title>", { headers: { "content-type": "text/html" } }),
});
const start = `http://127.0.0.1:${site.port}/`;
afterAll(() => site.stop(true));

const SCRIPT = `import { page } from "belljar"; import playwright, { devices, errors } from "playwright-core";
const error = await page.click("nothing", { timeout: 1 }).catch((error) => error);
console.log(JSON.stringify({
  title: await page.title(), error: error.message, isTheirs: error instanceof errors.TimeoutError,
  names: Object.keys(playwright).sort(), devices: Object.keys(devices).length,
}));`;
const linkIn = (folder: string) => join(folder, "node_modules/playwright-core");
const compiledIn = (home: string) => {
  const place = join(home, "playwright");
  return existsSync(place) ? readdirSync(place).filter((name) => name.endsWith(".compiled")) : [];
};

test("scripts do the same with the compiled Playwright, and a user's own link to the installed one stays", async () => {
  const home = join(base, "home");
  const [ours, theirs] = ["ours", "theirs"].map((name) => person(join(base, name), { BELLJAR_HOME: home }));
  if (!ours || !theirs) throw new Error("two people");
  for (const { folder } of [ours, theirs]) mkdirSync(join(folder, "node_modules"));
  symlinkSync(INSTALLED, linkIn(theirs.folder));
  // Another link of the user's, and a broken one, which is replaced.
  const theirStore = join(theirs.folder, "node_modules/playwright");
  mkdirSync(join(theirs.folder, "store/playwright"), { recursive: true });
  symlinkSync("../store/playwright", theirStore);
  symlinkSync("/nowhere", linkIn(ours.folder));
  for (const { folder, run } of [ours, theirs]) {
    writeFileSync(join(folder, "a.mjs"), SCRIPT);
    await run("open", start);
  }
  expect(await until(() => realpathSync(linkIn(ours.folder)).endsWith(".compiled"), 30_000)).toBe(true);
  expect(readlinkSync(linkIn(theirs.folder))).toBe(INSTALLED);
  expect(readlinkSync(theirStore)).toBe("../store/playwright");
  const loaded = 'console.log(import.meta.resolve("playwright-core"))';
  expect(await ours.run("run", "bun", "-e", loaded)).toEndWith("/lib/compiled.js");
  expect(await theirs.run("run", "bun", "-e", loaded)).not.toContain("compiled");
  for (const runtime of ["bun", "node"]) {
    const [installed, compiled] = [theirs, ours].map(({ run }) => run("run", runtime, "a.mjs"));
    const said = JSON.parse((await installed) ?? "");
    expect(said).toMatchObject({
      title: "Shop",
      isTheirs: true,
      error: expect.stringMatching(/^(?:page\.)?click: /),
    });
    expect(JSON.parse((await compiled) ?? "")).toEqual(said);
  }
  // What a script that fails prints is what an agent reads.
  const fail = 'import { page } from "belljar"; await page.click("nothing", { timeout: 1 });';
  const [short, long] = [
    await theirs.cli("run", "bun", "-e", fail),
    await ours.cli("run", "bun", "-e", fail),
  ];
  expect(short.err).toContain("Timeout 1ms exceeded");
  expect(long.err).toContain("Timeout 1ms exceeded");
  expect(long.err.length).toBeLessThan(short.err.length + 1_000);
  for (const { run } of [ours, theirs]) await run("close");

  // The programs of a room with another home could not read what the link of the last room leads to.
  const elsewhere = person(ours.folder, { BELLJAR_HOME: join(base, "another-home") });
  await elsewhere.run("open", start);
  expect(JSON.parse(await elsewhere.run("run", "bun", "a.mjs"))).toMatchObject({ title: "Shop" });
  await elsewhere.run("close");
}, 90_000);

test("two installations share a home folder, what a compiler that was killed has left is replaced, and one can be removed", async () => {
  const home = join(base, "shared-home");
  const install = (name: string) => {
    const place = join(base, name);
    for (const part of ["package.json", "bin", "src", "page"])
      cpSync(join(REPO, part), join(place, part), { recursive: true });
    cpSync(INSTALLED, join(place, "node_modules/playwright-core"), { recursive: true });
    compilePlaywright(home, place);
    return place;
  };
  const one = install("one");
  const files = () => readdirSync(join(home, "playwright")).sort();
  const whole = files();
  const [name = ""] = compiledIn(home);
  rmSync(join(home, "playwright", name), { recursive: true });
  mkdirSync(join(home, "playwright", name.replace("compiled", "new"), "lib/compiled.js"), {
    recursive: true,
  });
  compilePlaywright(home, one);
  expect(files()).toEqual(whole);
  const two = install("two");
  expect(compiledIn(home)).toHaveLength(2);
  rmSync(one, { recursive: true });
  const folder = join(base, "by-two");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.mjs"), SCRIPT);
  const cli = async (...args: string[]) => {
    const env = { ...process.env, BELLJAR_HOME: home };
    const child = Bun.spawn([join(two, "bin/belljar"), ...args], { cwd: folder, env, stderr: "pipe" });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (await child.exited) throw new Error(err);
    return out;
  };
  await cli("open", start);
  expect(JSON.parse(await cli("run", "bun", "a.mjs"))).toMatchObject({ title: "Shop", isTheirs: true });
  await cli("close");
}, 90_000);
