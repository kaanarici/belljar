// SPDX-License-Identifier: Apache-2.0
// The recording of a room, played in a separate browser, from a folder and from a server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";
import { CLI, newBase, newHome, until } from "./help.ts";

const base = newBase();
const folder = join(base, "room");
mkdirSync(folder);
const KEY = "a-key-for-these-tests";
const env = { ...process.env, BELLJAR_HOME: newHome(join(base, "home")), BELLJAR_KEY: KEY };
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/book") return new Response("ledger locked", { status: 500 });
    return new Response(
      `<title>x</title>${pathname === "/again" ? "<script>sessionStorage.n = Number(sessionStorage.n ?? 0) + 1; if (sessionStorage.n < 30) setTimeout(() => location.reload(), 30)</script>" : ""}<body style="background:white"><h1 style="font-size:90px">${pathname}</h1>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});
const start = `http://127.0.0.1:${site.port}`;
async function cli(...args: string[]): Promise<string> {
  const child = Bun.spawn([CLI, ...args], { cwd: folder, env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (await child.exited) throw new Error(out + err);
  return out.trim();
}
/** Visits three pages, each long enough to have a picture, and sends an order from the second. */
const WORK = `import { page } from "belljar"; for (const at of ["one", "two", "three"]) { await page.goto("${start}/" + at); await page.waitForTimeout(700); if (at === "two") await page.evaluate(() => fetch("/order", { method: "POST", body: "2 lamps" })); } await page.evaluate(() => fetch("/book", { method: "POST" }));`;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ channel: "chrome" });
}, 30_000);
afterAll(async () => {
  await browser.close();
  site.stop(true);
}, 30_000);

/** Opens the recording, plays it or moves its slider to the end, and then clicks the order. Returns what a person would
 * see. */
async function watch(address: string, how: "play" | "slide" = "play") {
  const page = await browser.newPage();
  const wrong: string[] = [];
  page.on("pageerror", ({ message }) => wrong.push(message));
  await page.goto(address);
  const first = await page.locator("#address").textContent();
  const listed = await page.locator("#list li").allInnerTexts();
  const failed = await page.locator("#list li.failed").allInnerTexts();
  if (how === "play") {
    await page.getByRole("button", { name: "Play" }).click();
    await page.getByRole("button", { name: "Play" }).waitFor({ timeout: 8_000 });
  } else await page.getByRole("slider", { name: "Time" }).press("End");
  const last = await page.locator("#address").textContent();
  await page.getByRole("button", { name: /order/ }).click();
  const atOrder = await page.locator("#address").textContent();
  const isShown = await page
    .locator("#picture")
    .evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth > 500));
  await page.close();
  const inOneLine = (texts: string[]) => texts.map((text) => text.replace(/\s+/g, " "));
  return { first, listed: inOneLine(listed), failed: inOneLine(failed), last, atOrder, isShown, wrong };
}

test("a recording that is opened from a folder shows each page, and what was sent at what time", async () => {
  await cli("open", `${start}/`, "--recording");
  // However soon the first program leaves the page, there is a picture of it.
  expect(readFileSync(join(folder, "recording", "pictures.js"), "utf8")).toContain(`"${start}/"`);
  await cli("run", "bun", "-e", WORK);
  await expect(cli("run", "echo mine > recording/index.html")).rejects.toThrow();
  await cli("close");
  const seen = await watch(`file://${folder}/recording/index.html`);
  const failed = `POST 127.0.0.1:${site.port}/book 500 ledger locked`;
  expect(seen).toEqual({
    first: `${start}/`,
    failed: [failed],
    listed: [
      `Room opened 127.0.0.1:${site.port}/`,
      `POST 127.0.0.1:${site.port}/order 200`,
      failed,
      "Room closed it was asked to close",
    ],
    last: `${start}/three`,
    atOrder: expect.stringMatching(/two|three/),
    isShown: true,
    wrong: [],
  });
  // A second recorded room continues the recording, and a room without one does not change it.
  const before = readdirSync(join(folder, "recording")).length;
  await cli("open", `${start}/four`, "--recording");
  await cli("run", "bun", "-e", 'import { page } from "belljar"; await page.waitForTimeout(700);');
  await cli("close");
  expect(readdirSync(join(folder, "recording")).length).toBeGreaterThan(before);
  await cli("open", `${start}/five`);
  await expect(cli("run", "echo mine > recording/index.html")).rejects.toThrow();
  expect(await cli("close")).toBe("Closed. requests.jsonl says what left the room.");
  expect((await watch(`file://${folder}/recording/index.html`, "slide")).last).toBe(`${start}/four`);
}, 60_000);

test("a page is recorded at most twice a second and once as it was left, even if it keeps reloading", async () => {
  await cli("open", `${start}/end`, "--recording");
  // A page that changes all the time, and then one that is open only briefly.
  await cli(
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; await page.evaluate(() => { setInterval(() => { document.body.style.background = "hsl(" + performance.now() + " 90% 60%)"; }, 16); });`,
  );
  const count = () => readdirSync(join(folder, "recording")).length;
  const before = count();
  expect(await until(() => count() >= before + 4, 10_000)).toBe(true);
  await cli(
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; await page.goto("${start}/again"); await page.waitForFunction(() => Number(sessionStorage.n) === 30); await page.waitForLoadState(); await page.goto("${start}/result");`,
  );
  await cli("close");
  const { pictures } = new Function(
    `${readFileSync(join(folder, "recording", "pictures.js"), "utf8")}; return { pictures };`,
  )() as { pictures: [string, number, string][] };
  const mine = pictures.slice(pictures.findIndex(([, , url]) => url.endsWith("/end")));
  expect(mine.at(-1)?.[2]).toBe(`${start}/result`);
  const moving = mine.filter(([, , url]) => url.endsWith("/end"));
  const gaps = moving.slice(1, -1).map(([, at], i) => at - (moving[i]?.[1] ?? 0));
  expect(gaps.length).toBeGreaterThan(1);
  expect(Math.min(...gaps)).toBeGreaterThan(450);
  const again = mine.filter(([, , url]) => url.endsWith("/again"));
  expect(again.length).toBeGreaterThan(1);
  const seconds = ((again.at(-1)?.[1] ?? 0) - (again[0]?.[1] ?? 0)) / 1_000;
  expect(again.length).toBeLessThanOrEqual(seconds * 2.2 + 2);
}, 30_000);

test("nothing is recorded while a person has taken over the browser", async () => {
  await cli("open", `${start}/shared`, "--recording");
  await cli(
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; await page.evaluate(() => { setInterval(() => { document.body.style.background = "hsl(" + performance.now() + " 90% 60%)"; }, 50); });`,
  );
  const [file = ""] = [...new Bun.Glob("home/rooms/*/room.json").scanSync(base)];
  const them = new WebSocket(JSON.parse(readFileSync(join(base, file), "utf8")).personAddress);
  await new Promise((ready) => {
    them.onopen = ready;
  });
  const pictures = () => readdirSync(join(folder, "recording")).length;
  them.send('{"hold":true}');
  await Bun.sleep(300);
  const before = pictures();
  await Bun.sleep(1_500);
  expect(pictures()).toBe(before);
  them.send('{"hold":false}');
  expect(await until(() => pictures() > before)).toBe(true);
  them.close();
  await cli("close");
}, 30_000);

test("a recording on a server can be watched while the room is open and afterwards, and no program can fake it", async () => {
  const port = 30_000 + Math.floor(Math.random() * 9_000);
  const server = Bun.spawn([CLI, "serve", "--port", String(port), "--private"], {
    env,
    stdout: "ignore",
  });
  while (!(await fetch(`http://127.0.0.1:${port}`).catch(() => undefined))) await Bun.sleep(20);
  const open = async (recording: boolean) => {
    const answer = await fetch(`http://127.0.0.1:${port}/rooms`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ start: `${start}/`, recording }),
    });
    return ((await answer.json()) as { link: string }).link;
  };
  const [link, plain] = await Promise.all([open(true), open(false)]);
  await (
    await fetch(`${link}/run?command=${encodeURIComponent(`bun -e '${WORK}'`)}`, { method: "POST" })
  ).text();
  const during = await watch(`${link}/recording`);
  expect([during.last, during.wrong, during.isShown]).toEqual([`${start}/three`, [], true]);
  await fetch(link, { method: "DELETE" });
  // A power failure can cut off a line. Everything before it is still shown.
  const [log = ""] = [...new Bun.Glob("home/folders/*/requests.jsonl").scanSync(base)].filter((file) =>
    readFileSync(join(base, file), "utf8").includes("/three"),
  );
  appendFileSync(join(base, log), '{"at":"');
  const after = await watch(`${link}/recording`, "slide");
  expect([after.last, after.wrong, after.listed.length]).toEqual([
    `${start}/three`,
    [],
    during.listed.length + 1,
  ]);
  await fetch(`${plain}/files/recording/index.html`, { method: "PUT", body: "<script>alert(1)</script>" });
  expect((await fetch(`${plain}/recording/`)).status).toBe(404);
  await fetch(plain, { method: "DELETE" });
  // The recording is deleted with the room's files.
  await fetch(`${link}/files`, { method: "DELETE" });
  expect((await fetch(`${link}/recording/`)).status).toBe(404);
  expect(
    existsSync(join(base, "home", "recordings")) && readdirSync(join(base, "home", "recordings")),
  ).toEqual([]);
  server.kill();
}, 60_000);
