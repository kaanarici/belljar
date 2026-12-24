// SPDX-License-Identifier: Apache-2.0
// A customer's month, from outside and over HTTP and CDP only: the same export from the same portal, again and again.
// Every step is one that another service does for them today, and each answer is checked against the portal itself.
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { CLI, newBase } from "./help.ts";

const PASSWORD = "correct-horse-7";
const base = newBase();
const env = { ...process.env, BELLJAR_HOME: join(base, "home"), BELLJAR_KEY: "a-key-for-these-tests" };

/** What the portal knows. A statement is another one each time, and always called statement.csv. */
const portal = {
  sessions: new Set<string>(),
  signIns: 0,
  statements: new Map<string, string>(),
  isDown: false,
};
const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const [, session = ""] = /session=(\w+)/.exec(request.headers.get("cookie") ?? "") ?? [];
    if (pathname === "/sign-in" && request.method === "POST") {
      const form = await request.formData();
      if (form.get("password") !== PASSWORD) return new Response("wrong password", { status: 403 });
      portal.signIns += 1;
      const mine = crypto.randomUUID().replaceAll("-", "");
      portal.sessions.add(mine);
      const cookie = `session=${mine}; HttpOnly; Path=/; Max-Age=86400`;
      return new Response(null, { status: 303, headers: { location: "/", "set-cookie": cookie } });
    }
    if (!portal.sessions.has(session))
      return html(
        "<title>Sign in</title><form method=post action=/sign-in><input name=password type=password><button>Sign in</button></form>",
      );
    if (pathname === "/statement") {
      if (portal.isDown) return new Response("try later", { status: 503 });
      const account = searchParams.get("account") ?? "";
      const text = `account,amount\n${account},${1 + Math.floor(Math.random() * 1e9)}\n`;
      portal.statements.set(account, text);
      // It takes its time over them.
      await Bun.sleep(150);
      return new Response(text, {
        headers: { "content-disposition": 'attachment; filename="statement.csv"' },
      });
    }
    return html(
      `<title>Accounts</title>${["north", "south"].map((name) => `<a id=${name} href="/statement?account=${name}">${name}</a>`).join(" ")}`,
    );
  },
});
const start = `http://127.0.0.1:${site.port}/`;
const port = 20_000 + Math.floor(Math.random() * 20_000);
const at = `http://127.0.0.1:${port}`;

const serve = async () => {
  const child = Bun.spawn(["bun", CLI, "serve", "--port", String(port), "--private"], { env });
  for (let i = 0; i < 200; i++) {
    if (await fetch(at).catch(() => undefined)) return child;
    await Bun.sleep(20);
  }
  throw new Error("The server did not start");
};
let server = await serve();
afterAll(() => {
  server.kill();
  site.stop(true);
});

interface Room {
  readonly link: string;
  readonly browser: string;
  readonly secrets: { readonly PORTAL: string };
}
const open = async (): Promise<Room> => {
  const answer = await fetch(`${at}/rooms`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.BELLJAR_KEY}` },
    body: JSON.stringify({
      ...{ start, login: "portal", minutes: 5 },
      secrets: [{ name: "PORTAL", site: `${start}sign-in`, value: PASSWORD }],
    }),
  });
  if (answer.status !== 201) throw new Error(await answer.text());
  return answer.json() as Promise<Room>;
};
const connect = async ({ browser }: Room) => {
  const far = await chromium.connectOverCDP(browser);
  const page = far.contexts()[0]?.pages()[0];
  if (!page) throw new Error("The room has no page");
  return { page, leave: () => far.close() };
};
const file = async ({ link }: Room, path: string) => (await fetch(`${link}/files/${path}`)).text();
/** As docs/moving.md has it. */
async function statement(room: Room, page: Page, account: string): Promise<string> {
  const [download] = await Promise.all([page.waitForEvent("download"), page.click(`#${account}`)]);
  expect(await download.failure()).toBeNull();
  return file(room, `downloads/${encodeURIComponent(download.suggestedFilename())}`);
}

test("the same export every month: signed in once, each statement the right one, and what failed can be told", async () => {
  const first = await open();
  const one = await connect(first);
  await one.page.fill("[name=password]", first.secrets.PORTAL);
  await one.page.click("button");
  await one.page.waitForSelector("#north");
  for (const account of ["north", "south", "north"])
    expect(await statement(first, one.page, account)).toBe(portal.statements.get(account) ?? "");
  await one.leave();
  await fetch(first.link, { method: "DELETE" });

  // Next month nobody types a password, and the server is restarted in the middle of it.
  const second = await open();
  const two = await connect(second);
  expect(await two.page.title()).toBe("Accounts");
  const before = await statement(second, two.page, "south");
  expect(before).toBe(portal.statements.get("south") ?? "");
  server.kill();
  await server.exited;
  server = await serve();
  const three = await connect(second);
  expect(await three.page.title()).toBe("Accounts");
  expect(await file(second, "downloads/statement.csv")).toBe(before);
  expect(await statement(second, three.page, "north")).toBe(portal.statements.get("north") ?? "");

  // The portal is down for one statement: the script hears of it, and the record says why, also afterwards.
  portal.isDown = true;
  await three.page.click("#south");
  await three.page.waitForURL("**/statement?account=south");
  expect(await three.page.textContent("body")).toBe("try later");
  await three.leave();
  await fetch(second.link, { method: "DELETE" });
  const record = (await file(second, "record.jsonl")).trim().split("\n");
  const lines = record.map((line) => JSON.parse(line));
  const asked = lines.findLast(({ url }) => url === `${start}statement?account=south`);
  expect(lines.find(({ n, answer }) => n === asked.n && answer)?.answer).toBe(503);
  expect(lines.flatMap(({ download }) => download ?? [])).toEqual([
    "downloads/statement.csv",
    "downloads/statement (1).csv",
  ]);
  expect(portal.signIns).toBe(1);
  expect(record.join()).not.toContain(PASSWORD);
}, 60_000);
