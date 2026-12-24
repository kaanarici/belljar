// SPDX-License-Identifier: Apache-2.0
// A site that cannot be had is said so when the room is opened, and never passes for a page.
import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { newBase, person } from "./help.ts";

const base = newBase();
const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("other") });
const { stdout } =
  await Bun.$`cd ${base} && openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 2 -subj /CN=localhost 2>/dev/null && cat key.pem cert.pem`.quiet();
const [key, cert] = [Bun.file(join(base, "key.pem")), Bun.file(join(base, "cert.pem"))];
const untrusted = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  tls: { key, cert },
  fetch: () => new Response("x"),
});
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request): Response {
    const { pathname } = new URL(request.url);
    if (pathname === "/away") return Response.redirect(`http://127.0.0.1:${other.port}/www`);
    if (pathname === "/busy")
      return new Response(
        "<title>Busy</title><script>for (const end = Date.now() + 25000; Date.now() < end; );</script>",
        { headers: { "content-type": "text/html" } },
      );
    if (pathname === "/asks")
      return new Response(
        `<title>before</title><script>const ask = () => { alert("Welcome"); document.title = "said " + confirm("Sure?"); }; ask();</script>`,
        { headers: { "content-type": "text/html" } },
      );
    if (pathname === "/parts")
      return new Response(
        `<title>Parts</title><img src="${elsewhere}/logo.png"><img src="${elsewhere}/photo.png"><script src="http://localhost:${site.port}/menu.js"></script>`,
        { headers: { "content-type": "text/html" } },
      );
    if (pathname === "/file")
      return new Response("a,b", { headers: { "content-disposition": "attachment" } });
    return new Response("<title>Not here</title>", { status: 404, headers: { "content-type": "text/html" } });
  },
});
const at = `http://127.0.0.1:${site.port}`;
const elsewhere = `http://127.0.0.1:${other.port}`;
afterAll(() => {
  for (const one of [other, untrusted, site]) one.stop(true);
});
const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
const nobody = `http://127.0.0.1:${closed.port}/`;
closed.stop(true);

test.each([
  ["nobody answers", nobody, `${nobody} cannot be had: connect ECONNREFUSED`],
  [
    "its certificate is not trusted",
    `https://127.0.0.1:${untrusted.port}/`,
    "cannot be had: net::ERR_CERT_AUTHORITY_INVALID",
  ],
  [
    "it leads to a site that is not listed",
    `${at}/away`,
    `${at}/away leads to http://127.0.0.1:${other.port}/www, which is not a site of this room: allow it too`,
  ],
])(
  "no room where %s, and the reason",
  async (name, start, reason) => {
    expect(stdout.length).toBeGreaterThan(0);
    const { cli, rooms } = person(join(base, name.replaceAll(" ", "-")));
    const { code, err } = await cli("open", start);
    expect(code).toBe(2);
    expect(err).toContain(reason);
    expect(rooms()).toEqual([]);
  },
  20_000,
);

test("a page that is an error of the site's is a page, and its status is said", async () => {
  const { run, state } = person(join(base, "missing"));
  expect(await run("open", `${at}/missing`)).toContain(`${at}/missing, "Not here", which answered 404.`);
  expect(state().page).toEqual({ url: `${at}/missing`, title: "Not here", status: 404 });
  await run("close");
}, 20_000);

test("a page that is too busy to answer holds nobody up for long", async () => {
  const { run } = person(join(base, "busy"));
  const before = performance.now();
  expect(await run("open", `${at}/busy`)).toContain(
    `The browser is on its way to ${at}/busy: that takes long`,
  );
  expect(performance.now() - before).toBeLessThan(22_000);
  await run("close");
}, 30_000);

test("an address that is a file opens a room all the same", async () => {
  const { run } = person(join(base, "file"));
  expect(await run("open", `${at}/file`)).toContain(
    `The browser is on its way to ${at}/file: that takes long, or is a file.`,
  );
  await run("close");
}, 20_000);

test("a page that shows an alert or asks something keeps nobody out, and a program can still answer it", async () => {
  const { folder, run, state } = person(join(base, "asks"));
  const script = (code: string) => {
    writeFileSync(join(folder, "a.mjs"), `import { page } from "belljar"; ${code}`);
    return run("run", "bun", "a.mjs");
  };
  await run("open", `${at}/asks`);
  expect(state().page).toEqual({ url: `${at}/asks`, title: "said false", status: 200 });
  const answered = `page.on("dialog", (one) => one.accept()); await page.reload(); console.log(await page.title());`;
  expect(await script(answered)).toBe("said true");
  // While nobody is there, and by a program that ends with the question still open.
  expect(await script(`await page.evaluate(() => { setTimeout(ask, 1500); }); console.log("left");`)).toBe(
    "left",
  );
  await Bun.sleep(2_000);
  expect(await script("console.log(await page.title());")).toBe("said false");
  const ends = `page.on("dialog", () => process.exit()); await page.evaluate(() => { document.title = "open"; setTimeout(ask); }); await page.waitForTimeout(5000);`;
  await script(ends);
  expect(await script("console.log(await page.title());")).toBe("said false");
}, 40_000);

test("whoever opens a room hears which sites its first page asked for in vain", async () => {
  const { cli, run, state } = person(join(base, "parts"));
  const menu = `http://localhost:${site.port}`;
  const { err } = await cli("open", `${at}/parts`);
  expect(err).toEndWith(`open the room with them: --allow ${elsewhere} --allow ${menu}`);
  expect(state().refused).toEqual([elsewhere, menu]);
  await run("close");
  expect((await cli("open", `${at}/parts`, "--allow", elsewhere, "--allow", menu)).err).not.toContain(
    "--allow",
  );
  await run("close");
}, 30_000);
