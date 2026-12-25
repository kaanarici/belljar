// SPDX-License-Identifier: Apache-2.0
// A person watches the room's browser from their own, takes it over and hands it back.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import { readLog } from "../src/storage/request-log.ts";
import { CLI, newBase, newHome } from "./help.ts";

const base = newBase();
const folder = join(base, "room");
mkdirSync(folder);
const env = { ...process.env, BELLJAR_HOME: newHome(join(base, "home")) };
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) =>
    new Response(
      `<!doctype html><title>${new URL(request.url).pathname}</title><style>body{margin:0;height:3000px}input,button{position:fixed;left:100px;width:300px;height:60px}#a{top:100px}#b{top:200px}</style><input id="a"><button id="b" onclick="this.textContent = 'pressed'">Press</button>`,
      { headers: { "content-type": "text/html" } },
    ),
});
const start = `http://127.0.0.1:${site.port}/one`;
const spawn = (...args: string[]) =>
  Bun.spawn([CLI, ...args], { cwd: folder, env, stdout: "pipe", stderr: "pipe" });
async function ran(script: string): Promise<{ out: string; err: string }> {
  const file = `s${Bun.randomUUIDv7()}.ts`;
  writeFileSync(join(folder, file), `import { context, page } from "belljar";\n${script}\nprocess.exit();`);
  const child = spawn("run", "bun", file);
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (await child.exited) throw new Error(err);
  return { out: out.trim(), err };
}
const run = async (script: string) => (await ran(script)).out;
/** Every character of an English keyboard. The codes of some are also the numbers of keys such as Delete. */
const ASCII = String.fromCharCode(...Array.from({ length: 95 }, (_, i) => 32 + i));
const VALUES = `console.log(await page.evaluate(() => [a.value, b.textContent, Math.round(scrollY)].join("|")))`;
const values = () => run(VALUES);

let theirs: Browser;
beforeAll(async () => {
  [theirs] = await Promise.all([chromium.launch({ channel: "chrome" }), spawn("open", start).exited]);
}, 30_000);
afterAll(async () => {
  await Promise.all([theirs.close(), spawn("close").exited]);
  site.stop(true);
}, 30_000);

async function visit(): Promise<{
  page: Page;
  at: (x: number, y: number) => Promise<[number, number]>;
  said: Promise<string>;
  ended: Promise<number>;
}> {
  const child = spawn("show");
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  const page = await theirs.newPage({ viewport: { width: 900, height: 700 } });
  await page.addInitScript(() => {
    const Original = WebSocket;
    window.WebSocket = class extends Original {
      constructor(...given: ConstructorParameters<typeof WebSocket>) {
        super(...given);
        Object.assign(window, { cut: () => this.close() });
      }
    };
  });
  await page.goto(new TextDecoder().decode(value).trim());
  await page.waitForFunction(() => (document.querySelector("#view") as HTMLImageElement).naturalWidth > 0);
  // Converts a point on the room's page, which is 1280 wide, to its position in the person's window.
  const at = async (x: number, y: number): Promise<[number, number]> => {
    const box = (await page.locator("#view").boundingBox())!;
    const scale = box.width / 1280;
    return [box.x + x * scale, box.y + y * scale];
  };
  const said = (async () => new TextDecoder().decode((await reader.read()).value).trim())();
  return { page, at, said, ended: child.exited };
}

test("a person watches without affecting the page, takes over while programs wait, and hands the browser back", async () => {
  const { page, at, said, ended } = await visit();
  expect(await page.locator("#address").inputValue()).toBe(start);
  await page.mouse.click(...(await at(250, 230)));
  await page.keyboard.type("no");
  expect(await values()).toBe("|Press|0");

  await page.getByRole("button", { name: "Take over" }).click();
  let isBack = false;
  const program = ran(VALUES).then((seen) => {
    expect(isBack).toBe(true);
    return seen;
  });
  await page.mouse.click(...(await at(250, 130)));
  await page.keyboard.type(`Zoë ${ASCII}9`);
  await page.keyboard.press("Backspace");
  // How a German keyboard makes this character: with the Option key, and L.
  await page.locator("#keys").evaluate((keys) => {
    const event = { key: "@", code: "KeyL", keyCode: 76, altKey: true };
    for (const type of ["keydown", "keyup"]) keys.dispatchEvent(new KeyboardEvent(type, event));
  });
  // The way an input method inserts a word.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.insertText", { text: "日本" });
  await page.mouse.click(...(await at(250, 230)));
  await page.mouse.wheel(0, 400);
  await Bun.sleep(1_000);
  isBack = true;
  await page.getByRole("button", { name: "Hand back" }).click();
  const { out, err } = await program;
  expect(out).toBe(`Zoë ${ASCII}@日本|pressed|400`);
  expect(err).toContain("[room] A person had the browser meanwhile.");
  expect((await ran(VALUES)).err).not.toContain("A person");
  expect(await said).toBe("They have handed the browser back.");
  expect(await ended).toBe(0);
  const record = readFileSync(join(folder, "requests.jsonl"), "utf8");
  expect(record).toMatch(/"person":"took over"[\s\S]*"person":"handed back"/);
  await page.close();
}, 40_000);

test("the live view shows the page that opened last, and programs continue when a person's connection is lost", async () => {
  const { page, ended } = await visit();
  await run(`const next = await context.newPage(); await next.goto("${start.replace("one", "two")}");`);
  await page.waitForFunction(() =>
    (document.querySelector("#address") as HTMLInputElement).value.endsWith("/two"),
  );
  await page.getByRole("button", { name: "Take over" }).click();
  await page.waitForFunction(() => document.querySelector(".mine"));
  // As a phone does while its owner is in another app: it cuts the connection, and the page learns that it is back.
  await page.evaluate(() => (window as unknown as { cut: () => void }).cut());
  await page.getByText("the connection was lost").waitFor();
  // Scripts get the page that opened last as `page` too.
  expect(await values()).toBe("|Press|0");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("You are watching").waitFor();
  // Nobody has said that they are done, so whoever waits for that still does.
  expect(await Promise.race([ended, Bun.sleep(1_000)])).toBeUndefined();
  await page.getByRole("button", { name: "Take over" }).click();
  await page.getByRole("button", { name: "Hand back" }).click();
  expect(await ended).toBe(0);
  const people = readLog(join(folder, "requests.jsonl")).flatMap(({ person = [] }) => person);
  expect(people.slice(-4)).toEqual(["took over", "was cut off", "took over", "handed back"]);
  await page.close();
  await run("await context.pages().find((one) => one !== page)!.reload();");
  expect(await run("console.log(new URL(page.url()).pathname)")).toBe("/one");
}, 40_000);

test("a person who has taken over answers a page's dialogs, and the room answers them while they only watch", async () => {
  await run(`await page.goto("${start}"); await page.evaluate(() => {
  b.onclick = () => { b.textContent = prompt("Who?", "nobody"); };
  setTimeout(() => { a.value = String(confirm("Sure?")); }, 1500); });`);
  const { page, at, ended } = await visit();
  const asked: string[] = [];
  page.on("dialog", (one) => {
    asked.push(one.message());
    void one.accept("Zoë");
  });
  await Bun.sleep(2_000);
  expect(await values()).toBe("false|Press|0");
  await page.getByRole("button", { name: "Take over" }).click();
  await page.mouse.click(...(await at(250, 230)));
  while (!asked.length) await Bun.sleep(20);
  await page.getByRole("button", { name: "Hand back" }).click();
  expect(await values()).toBe("false|Zoë|0");
  expect(asked).toEqual(["Who?"]);
  await page.close();
  await ended;
}, 40_000);

test("the live view ends with its room and says why, so that nobody waits forever", async () => {
  const child = spawn("show");
  await child.stdout.getReader().read();
  await spawn("close").exited;
  expect(await child.exited).toBe(2);
  expect((await new Response(child.stderr).text()).trim()).toStartWith(
    "The room of this folder is closed: it was asked to close",
  );
}, 20_000);
