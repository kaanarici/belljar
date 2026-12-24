// SPDX-License-Identifier: Apache-2.0
// The request log, and the limit that goes by it: what a crash, a slow site or a careless reader could make of them.
import { afterAll, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { newBase, person, until } from "./help.ts";

const base = newBase();
const got: string[] = [];
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/favicon.ico") got.push(`${request.method} ${pathname}`);
    if (pathname === "/slow")
      return new Response(
        new ReadableStream({
          async start(to) {
            to.enqueue(new TextEncoder().encode("order 7 is taken"));
            await Bun.sleep(5_000);
            to.close();
          },
        }),
        { headers: { "content-type": "text/plain" } },
      );
    if (pathname === "/broken") return new Response("try later", { status: 503 });
    if (pathname === "/order") return Response.json({ order: 7 });
    if (pathname === "/moved")
      return new Response("moved", {
        status: 303,
        headers: { location: "/form", "content-type": "text/plain" },
      });
    if (pathname === "/long")
      return new Response("w".repeat(3_000_000), { headers: { "content-type": "text/plain" } });
    if (pathname === "/form")
      return new Response("<title>Thanks</title>order 8", { headers: { "content-type": "text/html" } });
    return new Response("<title>Shop</title><form method=post action=/form><button>Buy</button></form>", {
      headers: { "content-type": "text/html" },
    });
  },
});
const start = `http://127.0.0.1:${site.port}/`;
afterAll(() => site.stop(true));
const page = (script: string) => `import { page } from "belljar"; ${script}`;

test("an answer is written down when it begins, and the page has it as it comes", async () => {
  const { run, record } = person(join(base, "slow"));
  await run("open", start);
  const seen = await run(
    "run",
    "bun",
    "-e",
    page(`console.log(await page.evaluate(async () => { const stop = new AbortController(); const t = performance.now();
const { body } = await fetch("/slow", { method: "POST", signal: stop.signal }); const { value } = await body.getReader().read(); stop.abort();
return new TextDecoder().decode(value) + (performance.now() - t < 1500); }));`),
  );
  expect(seen).toBe("order 7 is takentrue");
  const { n } = record().find(({ url }) => url === `${start}slow`);
  expect(record().find((one) => one.n === n && one.status)?.status).toBe(200);
  await run("close");
}, 30_000);

test("a read that failed says so, and one that did not is one line", async () => {
  const { cli, run, record } = person(join(base, "failed"));
  const nobody = "http://127.0.0.1:9";
  await run("open", start, "--allow", nobody);
  await run(
    "run",
    "bun",
    "-e",
    page(`await page.evaluate(async (nobody) => { for (const url of ["/order", "/broken", nobody]) await fetch(url).catch(() => {}); }, "${nobody}");
const worker = (url) => page.evaluate((url) => new Promise((done) => { new Worker(URL.createObjectURL(new Blob(["fetch('" + url + "').then(() => postMessage(1))"]))).onmessage = done; }).then(() => {}), url);
await worker("${start}broken?worker"); await page.goto("${start}broken?page"); await page.waitForTimeout(200);`),
  );
  // Whoever ran it hears of it at once, though it was no write.
  const { err } = await cli(
    "run",
    "bun",
    "-e",
    page(`await page.goto("${start}broken?again"); await page.waitForTimeout(200);`),
  );
  expect(err).toContain(`Failed: GET ${start}broken?again (503)`);
  await run("close");
  const answers = (path: string) => {
    const { n } = record().find(({ url }) => url === path);
    return record().flatMap((one) => (one.n === n && one.status !== undefined ? [one.status] : []));
  };
  expect(answers(`${start}order`)).toEqual([]);
  expect(answers(`${start}broken`)).toEqual([503]);
  expect(answers(`${start}broken?worker`)).toEqual([503]);
  expect(answers(`${start}broken?page`)).toEqual([503]);
  expect(answers(`${nobody}/`)).toEqual([expect.stringMatching(/^none: net::ERR_/)]);
}, 30_000);

test("what the site said to a write is in the log too, by script and by form", async () => {
  const { run, record } = person(join(base, "said"));
  await run("open", start);
  await run(
    "run",
    "bun",
    "-e",
    page(
      `await page.evaluate(() => fetch("/order", { method: "POST" }).then((r) => r.text())); await page.click("button"); await page.waitForURL("**/form");`,
    ),
  );
  const textOf = (path: string) => {
    const { n } = record().find(({ url, method }) => url === `${start}${path}` && method === "POST");
    return record().find((one) => one.n === n && one.text)?.text;
  };
  await until(() => Boolean(textOf("order") && textOf("form")), 2_000);
  expect([textOf("order"), textOf("form")]).toEqual(['{"order":7}', "<title>Thanks</title>order 8"]);
  // A long one is cut, and one that leads elsewhere does not get the words of the page it leads to.
  await run(
    "run",
    "bun",
    "-e",
    page(
      `await page.evaluate(async () => { for (const path of ["/long", "/moved"]) await fetch(path, { method: "POST" }).then((r) => r.text()); });`,
    ),
  );
  await until(() => Boolean(textOf("long")), 2_000);
  expect(textOf("long")).toBe(`${"w".repeat(2_000)}…`);
  const { n } = record().find(({ url }) => url === `${start}moved`);
  expect(record().filter((one) => one.n === n && !one.method)).toEqual([
    { at: expect.any(String), n, status: 303 },
  ]);
  await run("close");
}, 30_000);

test("the last request of a budget still goes, and the one after it does not", async () => {
  const { run, cli } = person(join(base, "budget"));
  await run("open", start, "--requests", "3");
  // The page and its icon are the first two.
  await until(() => got.length > 0);
  got.length = 0;
  const { out, err } = await cli(
    "run",
    "bun",
    "-e",
    page(`await page.waitForTimeout(300);
for (const path of ["/order", "/order"]) console.log(await page.evaluate((path) => fetch(path, { method: "POST" }).then((r) => r.status, () => "refused"), path));`),
  );
  expect(out).toBe("200\nrefused");
  expect(got).toEqual(["POST /order"]);
  expect(err).toContain("all 3 requests are used");
  await run("close");
}, 30_000);

test("a log goes on after a line that was cut off, or has no end", async () => {
  const { folder, run, record } = person(join(base, "torn"));
  await run("open", start);
  await run("close");
  const file = join(folder, "requests.jsonl");
  const last = Math.max(...record().map(({ n }) => n ?? 0));
  for (const piece of ['{"at":"2026-12-24T00:00:00.000Z","person":"no end"}', '{"at":"2026-12-24T00:00:0']) {
    appendFileSync(file, piece);
    await run("open", start);
    await run("close");
  }
  const lines = readFileSync(file, "utf8").split("\n");
  expect(lines).toContain('{"at":"2026-12-24T00:00:00.000Z","person":"no end"}');
  expect(lines.filter((line) => line.includes('"room":"opened"')).length).toBe(3);
  const numbers = lines.flatMap((line) => /"n":(\d+),"method"/.exec(line)?.[1] ?? []).map(Number);
  expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => a - b));
  expect(numbers.at(-1)).toBeGreaterThan(last);
}, 60_000);

test("a package of yours stays, also one that is a link, and one that leads nowhere is made new", async () => {
  const { folder, run } = person(join(base, "packages"));
  const packages = join(folder, "node_modules");
  mkdirSync(join(folder, "store/playwright"), { recursive: true });
  mkdirSync(packages);
  symlinkSync("../store/playwright", join(packages, "playwright"));
  symlinkSync("/nowhere", join(packages, "playwright-core"));
  await run("open", start);
  expect(readlinkSync(join(packages, "playwright"))).toBe("../store/playwright");
  expect(
    await run("run", "bun", "-e", 'import { page } from "belljar"; console.log(await page.title());'),
  ).toBe("Shop");
  await run("close");
}, 30_000);

test("a room writes over nothing of yours", async () => {
  const { folder, cli, rooms } = person(join(base, "yours"));
  const yours = {
    "requests.jsonl": "notes",
    "node_modules/belljar/index.js": "export const mine = 1;",
    "recording/index.html": "<h1>My recording</h1>",
  };
  for (const [name, text] of Object.entries(yours)) {
    const file = join(folder, name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text);
    const { code, err } = await cli("open", start, "--recording");
    expect([code, err]).toEqual([2, expect.stringContaining("is yours. A room writes")]);
    expect(readFileSync(file, "utf8")).toBe(text);
    await Bun.$`mv ${file} ${`${folder}-${name.replaceAll("/", "-")}`} && rm -rf ${join(folder, name.split("/")[0] ?? "x")}`.quiet();
  }
  expect(existsSync(join(folder, "downloads"))).toBe(false);
  expect(rooms()).toEqual([]);
}, 30_000);
