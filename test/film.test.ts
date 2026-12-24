// SPDX-License-Identifier: Apache-2.0
// The film of a room, watched in a browser of its own, from a folder and from a server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";
import { CLI, newBase } from "./help.ts";

const base = newBase();
const folder = join(base, "room");
mkdirSync(folder);
const KEY = "a-key-for-the-film";
const env = { ...process.env, BELLJAR_HOME: join(base, "home"), BELLJAR_KEY: KEY };
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) =>
    new Response(`<title>x</title><h1 style="font-size:90px">${new URL(request.url).pathname}</h1>`, {
      headers: { "content-type": "text/html" },
    }),
});
const start = `http://127.0.0.1:${site.port}`;
async function cli(...args: string[]): Promise<string> {
  const child = Bun.spawn(["bun", CLI, ...args], { cwd: folder, env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (await child.exited) throw new Error(out + err);
  return out.trim();
}
/** Three pages, long enough on each to be filmed, and an order on the second. */
const WORK = `import { page } from "belljar"; for (const at of ["one", "two", "three"]) { await page.goto("${start}/" + at); await page.waitForTimeout(700); if (at === "two") await page.evaluate(() => fetch("/order", { method: "POST", body: "2 lamps" })); }`;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ channel: "chrome" });
}, 30_000);
afterAll(async () => {
  await browser.close();
  site.stop(true);
}, 30_000);

/** What somebody sees who opens it, plays it to the end, and then clicks the order. */
async function watch(address: string) {
  const page = await browser.newPage();
  const wrong: string[] = [];
  page.on("pageerror", ({ message }) => wrong.push(message));
  await page.goto(address);
  const listed = await page.locator("#list li").allInnerTexts();
  await page.getByRole("button", { name: "Play" }).click();
  await page.getByRole("button", { name: "Play" }).waitFor({ timeout: 8_000 });
  const last = await page.locator("#address").textContent();
  await page.getByRole("button", { name: /order/ }).click();
  const atOrder = await page.locator("#address").textContent();
  const isShown = await page
    .locator("#picture")
    .evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth > 500));
  await page.close();
  return { listed: listed.map((line) => line.replace(/\s+/g, " ")), last, atOrder, isShown, wrong };
}

test("a film from a folder shows each page, and what was sent when", async () => {
  await cli("open", `${start}/`, "--film");
  await cli("run", "bun", "-e", WORK);
  await expect(cli("run", "echo mine > film/index.html")).rejects.toThrow();
  await cli("close");
  const seen = await watch(`file://${folder}/film/index.html`);
  expect(seen).toEqual({
    listed: [
      `Room opened at ${start}/`,
      `POST 127.0.0.1:${site.port}/order 200`,
      "Room closed: it was told to",
    ],
    last: `${start}/three`,
    atOrder: expect.stringMatching(/two|three/),
    isShown: true,
    wrong: [],
  });
  // A second room goes on with it, and one that does not film leaves it alone.
  const before = readdirSync(join(folder, "film")).length;
  await cli("open", `${start}/four`, "--film");
  await cli("run", "bun", "-e", 'import { page } from "belljar"; await page.waitForTimeout(700);');
  await cli("close");
  expect(readdirSync(join(folder, "film")).length).toBeGreaterThan(before);
  await cli("open", `${start}/five`);
  await expect(cli("run", "echo mine > film/index.html")).rejects.toThrow();
  await cli("close");
  expect((await watch(`file://${folder}/film/index.html`)).last).toBe(`${start}/four`);
}, 60_000);

test("a film goes on after its last picture, whatever else is there", async () => {
  // One of its own, further on, and one that only looks like it.
  const strange = join(folder, "film", "1700000000000000000.jpg");
  writeFileSync(strange, "a picture of yours");
  const [first, late, next] = ["000001", "999999999", "1000000000"].map((name) =>
    join(folder, "film", `${name}.jpg`),
  ) as [string, string, string];
  copyFileSync(first, late);
  // Twice, as the second goes on after numbers that grew by a digit.
  for (const at of ["more", "again"]) {
    await cli("open", `${start}/${at}`, "--film");
    await cli("close");
  }
  expect(readFileSync(late).equals(readFileSync(first))).toBe(true);
  expect(existsSync(next)).toBe(true);
  expect(readFileSync(strange, "utf8")).toBe("a picture of yours");
}, 30_000);

test("the last picture is of the end, and no two are closer than half a second", async () => {
  await cli("open", `${start}/end`, "--film");
  // Something new all the time, and then a page that is there for a moment only.
  await cli(
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; await page.evaluate(() => { setInterval(() => { document.body.style.background = "hsl(" + performance.now() + " 90% 60%)"; }, 16); }); await page.waitForTimeout(2600); await page.goto("${start}/result");`,
  );
  await cli("close");
  const { pictures } = new Function(
    `${readFileSync(join(folder, "film", "pictures.js"), "utf8")}; return { pictures };`,
  )() as { pictures: [string, number, string][] };
  const mine = pictures.slice(pictures.findIndex(([, , url]) => url.endsWith("/end")));
  expect(mine.at(-1)?.[2]).toBe(`${start}/result`);
  const gaps = mine.slice(1, -1).map(([, at], i) => at - (mine[i]?.[1] ?? 0));
  expect(gaps.length).toBeGreaterThan(3);
  // The picture of the end comes when it comes, and is the only one that may be sooner.
  expect(Math.min(...gaps)).toBeGreaterThan(450);
}, 30_000);

test("a film on a server is watched while it is made and after, and no program in the room can pass for it", async () => {
  const port = 30_000 + Math.floor(Math.random() * 9_000);
  const server = Bun.spawn(["bun", CLI, "serve", "--port", String(port), "--private"], {
    env,
    stdout: "ignore",
  });
  while (!(await fetch(`http://127.0.0.1:${port}`).catch(() => undefined))) await Bun.sleep(20);
  const open = async (film: boolean) => {
    const answer = await fetch(`http://127.0.0.1:${port}/rooms`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ start: `${start}/`, film }),
    });
    return ((await answer.json()) as { link: string }).link;
  };
  const [link, plain] = await Promise.all([open(true), open(false)]);
  await (
    await fetch(`${link}/run?command=${encodeURIComponent(`bun -e '${WORK}'`)}`, { method: "POST" })
  ).text();
  const during = await watch(`${link}/film`);
  expect([during.last, during.wrong, during.isShown]).toEqual([`${start}/three`, [], true]);
  await fetch(link, { method: "DELETE" });
  expect((await watch(`${link}/film`)).last).toBe(`${start}/three`);
  await fetch(`${plain}/files/film/index.html`, { method: "PUT", body: "<script>alert(1)</script>" });
  expect((await fetch(`${plain}/film/`)).status).toBe(404);
  await fetch(plain, { method: "DELETE" });
  // Done with for good, it is gone too.
  await fetch(`${link}/files`, { method: "DELETE" });
  expect((await fetch(`${link}/film/`)).status).toBe(404);
  expect(existsSync(join(base, "home", "films")) && readdirSync(join(base, "home", "films"))).toEqual([]);
  server.kill();
}, 60_000);
