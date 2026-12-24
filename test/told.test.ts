// SPDX-License-Identifier: Apache-2.0
// What a room reports after a command, and logs, about secrets, downloads and people: things that whoever works in the
// room could not find out otherwise.
import { afterAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { newBase, person } from "./help.ts";

const AUTHENTICATOR = "otpauth://totp/Shop:me?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const VALUE = "correct-horse-7";
const base = newBase();
const got: string[] = [];
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method === "POST") got.push(await request.text());
    if (pathname === "/report")
      return new Response("a,b\n", {
        headers: { "content-disposition": 'attachment; filename="report.csv"' },
      });
    if (pathname === "/odd")
      return new Response("odd", { headers: { "content-disposition": 'attachment; filename="../../.odd"' } });
    return new Response(
      `<title>Shop</title><form method=post action=/in enctype=multipart/form-data><input id=pw name=pw type=password><input id=code name=code><input id=f name=f type=file><button>Sign in</button></form>
<a id=report href=/report>report</a> <a id=odd href=/odd>odd</a>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});
const start = `http://127.0.0.1:${site.port}`;
afterAll(() => site.stop(true));
const env = { PW: VALUE, CODE: AUTHENTICATOR };
const script = (body: string) => [
  "run",
  "bun",
  "-e",
  `import { page } from "belljar";\n${body}\nprocess.exit();`,
];

test("a sign-in form that includes a file gets its secrets, and the log says which", async () => {
  const { run, record } = person(join(base, "form"), env);
  await run("open", start, "--secret", `PW@${start}`, "--secret", `CODE@${start}/in`);
  await run(
    ...script(
      `await Bun.write("up.txt", "a file"); await page.setInputFiles("#f", "up.txt"); await page.fill("#pw", process.env.PW); await page.fill("#code", process.env.CODE); await page.click("form button"); await page.waitForURL("**/in");`,
    ),
  );
  expect(got.at(-1)).toContain(VALUE);
  expect(got.at(-1)).toContain("a file");
  expect(record().findLast(({ method }) => method === "POST").secrets).toEqual(["$PW", "$CODE"]);
  await run("close");
}, 40_000);

test("a download is in downloads/ under its own name, however it was started, and the room reports where", async () => {
  const { folder, cli, run, record } = person(join(base, "files"));
  await run("open", start);
  const clicked = await cli(
    ...script(
      `const get = async (page, id) => { const [download] = await Promise.all([page.waitForEvent("download"), page.click(id)]); await download.path(); };
await get(page, "#report"); await get(page, "#odd");
const apart = await (await page.context().browser().newContext()).newPage(); await apart.goto("${start}"); await get(apart, "#report");`,
    ),
  );
  const names = readdirSync(join(folder, "downloads")).sort();
  expect(names).toHaveLength(3);
  expect(names).toContain("report.csv");
  expect(names).toContain("report (1).csv");
  expect(names.every((name) => /^[^./][^/]*$/.test(name))).toBe(true);
  expect(clicked.err).toContain("[room] Downloaded: downloads/report.csv, downloads/");
  expect(readFileSync(join(folder, "downloads", "report (1).csv"), "utf8")).toBe("a,b\n");
  expect(record().find(({ download }) => download)).toMatchObject({
    download: "downloads/report.csv",
    url: `${start}/report`,
  });
  // No program has to wait for the download, and none can change it.
  await run(...script(`await page.click("#report");`));
  expect((await cli("run", "echo x > downloads/report.csv")).code).not.toBe(0);
  await run("close");
  expect(existsSync(join(folder, "downloads", "report.csv"))).toBe(true);
}, 40_000);

test("a program that had to wait for a person is told so", async () => {
  const { cli, run, state } = person(join(base, "person"));
  await run("open", start);
  const them = new WebSocket(state().personAddress);
  await new Promise((ready) => {
    them.onopen = ready;
  });
  const working = cli(...script(`await page.waitForTimeout(500); console.log(await page.title());`));
  await Bun.sleep(300);
  them.send('{"hold":true}');
  await Bun.sleep(1_500);
  them.send('{"hold":false}');
  const { out, err } = await working;
  expect(out).toBe("Shop");
  expect(err).toContain("[room] A person had the browser meanwhile.");
  them.close();
  expect((await cli("run", "true")).err).not.toContain("A person");
  await run("close");
}, 30_000);

test("a room reports problems when it is opened that would otherwise only show later", async () => {
  const { cli, run } = person(join(base, "before"), env);
  const { code, err } = await cli("open", start, "--secret", "PW@https://bank.example");
  expect([code, err]).toEqual([
    2,
    "The room did not open: PW is for https://bank.example, which is not a site of this room: allow that site too",
  ]);
  expect((await cli("open", "localhost:4517")).err).toBe(
    "Not an address: localhost:4517. It begins with https:// or http://",
  );
  // The user may have typed the password itself.
  expect((await cli("open", start, "--secret", `${VALUE}@localhost:4517`)).err).not.toContain(VALUE);
  expect(await run("open", start, "--login", "shop")).toContain('There is no saved login "shop" yet');
  await run("close");
  expect(await run("open", start, "--login", "shop")).toContain('It starts from the saved login "shop"');
  await run("close");
}, 40_000);
