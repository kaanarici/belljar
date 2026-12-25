// SPDX-License-Identifier: Apache-2.0
// Playwright is compiled after the first room has opened, and from then on rooms load the compiled one.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { compilePlaywright, newBase, person, until } from "./help.ts";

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

test("the first room compiles Playwright, later rooms load it, and both behave the same", async () => {
  const [first, second] = ["first", "second"].map((name) =>
    person(join(base, name), { BELLJAR_HOME: join(base, "home") }),
  ) as [ReturnType<typeof person>, ReturnType<typeof person>];
  const placeIn = (folder: string) => realpathSync(join(folder, "node_modules/playwright-core"));
  const say = async ({ folder, run }: typeof first) => {
    writeFileSync(join(folder, "a.mjs"), SCRIPT);
    return [await run("run", "bun", "a.mjs"), await run("run", "node", "a.mjs")].map((said) =>
      JSON.parse(said),
    );
  };
  await first.run("open", start);
  const compiled = join(first.home, "playwright");
  const names = () => (existsSync(compiled) ? readdirSync(compiled) : []);
  expect(await until(() => names().some((name) => /bun-[\d.]+$/.test(name)), 30_000)).toBe(true);
  await second.run("open", start);
  expect(dirname(placeIn(second.folder))).toBe(realpathSync(compiled));

  const [before, after] = [await say(first), await say(second)];
  for (const one of before)
    expect(one).toMatchObject({
      title: "Shop",
      isTheirs: true,
      error: expect.stringMatching(/^(?:page\.)?click: /),
    });
  expect(after).toEqual(before);
  const loaded = 'console.log(require.resolve("playwright-core"))';
  expect(await second.run("run", "bun", "-e", loaded)).toEndWith("/lib/compiled.js");

  // A folder that an earlier room was in gets the compiled one too.
  await first.run("close");
  await first.run("open", start);
  expect(placeIn(first.folder)).toBe(placeIn(second.folder));
  for (const { run } of [first, second]) await run("close");
}, 90_000);

test("what a compiler that was killed has left is replaced", () => {
  const home = join(base, "killed");
  compilePlaywright(home);
  const [name = ""] = readdirSync(join(home, "playwright")).filter((one) => !one.endsWith(".lock"));
  const other = join(base, "killed-too");
  mkdirSync(join(other, "playwright", `${name}.new`, "lib/compiled.js"), { recursive: true });
  compilePlaywright(other);
  expect(readdirSync(join(other, "playwright")).sort()).toEqual([name, `${name}.lock`]);
}, 30_000);
