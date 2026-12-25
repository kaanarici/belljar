// SPDX-License-Identifier: Apache-2.0
// A customer's monthly job, over HTTP and CDP only: the same export from the same portal, again and again. Each step is
// one that another service does for customers today, and each result is checked against the portal itself.
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { CLI, newBase, newHome } from "./help.ts";

const PASSWORD = "correct-horse-7";
const base = newBase();
const env = {
  ...process.env,
  BELLJAR_HOME: newHome(join(base, "home")),
  BELLJAR_KEY: "a-key-for-these-tests",
};

/** The state of the portal. Every statement has new content, but its file is always called "Q4#1.csv". */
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
      // The portal takes a moment to generate a statement.
      await Bun.sleep(150);
      return new Response(text, {
        headers: { "content-disposition": 'attachment; filename="Q4#1.csv"' },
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
  const child = Bun.spawn([CLI, "serve", "--port", String(port), "--private"], { env });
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
/** The same steps as in docs/moving.md. */
async function statement(room: Room, page: Page, account: string): Promise<string> {
  const [download] = await Promise.all([page.waitForEvent("download"), page.click(`#${account}`)]);
  expect(await download.failure()).toBeNull();
  return file(room, `downloads/${download.suggestedFilename()}`);
}

test("a monthly export signs in only once, gets the right statement each time, and shows which one failed", async () => {
  const first = await open();
  const one = await connect(first);
  await one.page.fill("[name=password]", first.secrets.PORTAL);
  await one.page.click("button");
  await one.page.waitForSelector("#north");
  for (const account of ["north", "south", "north"])
    expect(await statement(first, one.page, account)).toBe(portal.statements.get(account) ?? "");
  await one.leave();
  await fetch(first.link, { method: "DELETE" });

  // In the next month nobody types a password, and the server restarts in the middle.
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
  expect(await file(second, "downloads/Q4_1.csv")).toBe(before);
  expect(await statement(second, three.page, "north")).toBe(portal.statements.get("north") ?? "");

  // The portal fails for one statement: the script sees that, and the log still shows it after the room has closed.
  portal.isDown = true;
  await three.page.click("#south");
  await three.page.waitForURL("**/statement?account=south");
  expect(await three.page.textContent("body")).toBe("try later");
  await three.leave();
  await fetch(second.link, { method: "DELETE" });
  const record = (await file(second, "requests.jsonl")).trim().split("\n");
  const lines = record.map((line) => JSON.parse(line));
  const asked = lines.findLast(({ url }) => url === `${start}statement?account=south`);
  expect(lines.find(({ n, status }) => n === asked.n && status)?.status).toBe(503);
  expect(lines.flatMap(({ download }) => download ?? [])).toEqual([
    "downloads/Q4_1.csv",
    "downloads/Q4_1 (1).csv",
  ]);
  expect(portal.signIns).toBe(1);
  expect(record.join()).not.toContain(PASSWORD);
}, 60_000);
