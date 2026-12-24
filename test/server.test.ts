// SPDX-License-Identifier: Apache-2.0
// A server as its callers see it: over HTTP and CDP only, from a process of its own.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "playwright-core";
import { CLI, newBase } from "./help.ts";

const KEY = "a-key-for-these-tests";
const VALUE = "correct-horse-7";
const base = newBase();
// By a link, as a home folder can be one: the walls go by real paths.
mkdirSync(join(base, "real"));
symlinkSync(join(base, "real"), join(base, "home"));
const env = { ...process.env, BELLJAR_HOME: join(base, "home"), BELLJAR_KEY: KEY };
const got: string[] = [];
let reports = 0;
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method === "POST") got.push(await request.text());
    // Another one each time, under one name.
    if (pathname === "/report")
      return new Response(`report ${++reports}`, {
        headers: { "content-disposition": 'attachment; filename="report.csv"' },
      });
    return new Response(`<title>Site ${pathname}</title><p>hello</p>`, {
      headers: { "content-type": "text/html" },
    });
  },
});
const start = `http://127.0.0.1:${site.port}/`;
const port = 20_000 + Math.floor(Math.random() * 20_000);
const at = `http://127.0.0.1:${port}`;
/** The name others know it by, which its links have. */
const named = `http://localhost:${port}`;
const authorization = `Bearer ${KEY}`;

async function serve(port: number, ...more: string[]) {
  const child = Bun.spawn(["bun", CLI, "serve", "--port", String(port), "--rooms", "2", ...more], {
    env,
    stderr: "inherit",
  });
  for (let i = 0; i < 200; i++) {
    if (await fetch(`http://127.0.0.1:${port}`).catch(() => undefined)) return child;
    await Bun.sleep(20);
  }
  throw new Error("The server did not start");
}
interface Opened {
  readonly secrets: Record<string, string>;
  readonly link: string;
  readonly browser: string;
}
const open = (body: object = {}) =>
  fetch(`${at}/rooms`, {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ start, ...body }),
  });
const opened = async (body?: object): Promise<Opened> => {
  const answer = await open(body);
  if (answer.status !== 201) throw new Error(await answer.text());
  return answer.json() as Promise<Opened>;
};
async function run(link: string, command: string, body?: string) {
  const answer = await fetch(`${link}/run?command=${encodeURIComponent(command)}`, { method: "POST", body });
  const lines = (await answer.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const all = (name: string) => lines.map((line) => line[name] ?? "").join("");
  return { out: all("out"), err: all("err"), ...lines.at(-1) } as {
    out: string;
    err: string;
    exit: number;
    room: string;
  };
}
const end = (link: string) => fetch(link, { method: "DELETE" });

let server = await serve(port, "--private", "--address", `${named}/`);
/** One test that fails must not take the rooms of the next. */
afterEach(async () => {
  const headers = { authorization };
  const { rooms } = (await (await fetch(`${at}/rooms`, { headers })).json()) as { rooms: { id: string }[] };
  await Promise.all(rooms.map(({ id }) => fetch(`${at}/rooms/${id}`, { method: "DELETE", headers })));
});
afterAll(() => {
  server.kill();
  site.stop(true);
});

test("a program elsewhere drives the room's browser with Playwright, and its secret stays out of reach", async () => {
  const room = await opened({ secrets: [{ name: "PASSWORD", site: start, value: VALUE }] });
  const { link, browser: address } = room;
  expect([link.startsWith(`${named}/r/`), address.startsWith(named.replace("http", "ws"))]).toEqual([
    true,
    true,
  ]);
  const { out: placeholder, err } = await run(link, "printf %s $PASSWORD");
  expect(placeholder + err).toMatch(/^PASSWORD_\w+$/);
  // Whoever types from elsewhere has it from the answer.
  expect(room.secrets).toEqual({ PASSWORD: placeholder });
  const browser = await chromium.connectOverCDP(address);
  const page = browser.contexts()[0]!.pages()[0]!;
  expect(await page.title()).toBe("Site /");
  await page.evaluate(
    (password) => fetch("/in", { method: "POST", body: new URLSearchParams({ password }) }),
    placeholder,
  );
  expect(got.at(-1)).toBe(`password=${VALUE}`);
  await browser.close();
  // The page is as it was left, for whoever comes next.
  const again = await run(link, `bun -e 'import { page } from "belljar"; console.log(await page.title())'`);
  expect(again.out).toBe("Site /\n");
  expect(again.exit).toBe(0);
  await end(link);
}, 30_000);

test("a script elsewhere uploads its files and gets what the browser downloaded", async () => {
  const { link, browser } = await opened();
  const far = await chromium.connectOverCDP(browser);
  const page = far.contexts()[0]?.pages()[0];
  if (!page) throw new Error("The room has no page");
  await page.setContent(`<input type=file><a href="${start}report">report</a>`);
  const mine = join(base, "mine.txt");
  writeFileSync(mine, "from here");
  await page.setInputFiles("input", mine);
  expect(await page.locator("input").evaluate((input: HTMLInputElement) => input.files?.[0]?.text())).toBe(
    "from here",
  );
  // As soon as the script hears that it is there, by the name it hears: each time the one it asked for.
  const report = async () => {
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("a")]);
    expect(await download.failure()).toBeNull();
    const name = download.suggestedFilename();
    return [name, await (await fetch(`${link}/files/downloads/${encodeURIComponent(name)}`)).text()];
  };
  expect(await report()).toEqual(["report.csv", "report 1"]);
  expect(await report()).toEqual(["report (1).csv", "report 2"]);
  expect(await report()).toEqual(["report (2).csv", "report 3"]);
  // Two at once have two names from the start.
  const both: string[] = [];
  page.on("download", (download) => both.push(download.suggestedFilename()));
  await page.evaluate((url) => {
    for (const id of ["a", "b"])
      document.body.append(Object.assign(document.createElement("iframe"), { id, src: url }));
  }, `${start}report`);
  for (let i = 0; i < 100 && both.length < 2; i++) await Bun.sleep(50);
  expect(both.sort()).toEqual(["report (3).csv", "report (4).csv"]);
  await far.close();
  await end(link);
}, 30_000);

test("files go in and out, and only those a program in the room could reach", async () => {
  const { link } = await opened();
  const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251);
  expect((await fetch(`${link}/files/in/a%20b.bin`, { method: "PUT", body: bytes })).status).toBe(204);
  expect(new Uint8Array(await (await fetch(`${link}/files/in/a%20b.bin`)).arrayBuffer())).toEqual(bytes);
  expect(await (await fetch(`${link}/files/`)).text()).toContain("in/\n");
  expect(await (await fetch(`${link}/files/requests.jsonl`)).text()).toContain(start);
  expect((await fetch(`${link}/files/none`)).status).toBe(404);
  // Whoever sends the command as the body would otherwise hear that all went well.
  const nothing = await fetch(`${link}/run`, { method: "POST", body: "echo hi" });
  expect([nothing.status, await nothing.text()]).toEqual([400, expect.stringContaining("/run?command=")]);
  // Of the way to its folder a room sees the names at most.
  expect((await fetch(`${link}/files/..%2F..%2Frooms`)).status).toBe(404);
  const above = await fetch(
    `${link}/files/${encodeURIComponent(`../../../../../../../../../..${base}/home`)}`,
  );
  expect((await above.text()).trim()).not.toContain("rooms");
  expect((await fetch(`${link}/files/requests.jsonl`, { method: "PUT", body: "gone" })).status).toBe(409);
  // A pipe never ends by itself: whoever reads it would wait for good.
  await run(link, "mkfifo pipe");
  expect((await fetch(`${link}/files/pipe`)).status).toBe(404);
  expect((await run(link, "wc -c", "12345")).out.trim()).toBe("5");
  const failed = await run(link, "echo no >&2; exit 3");
  expect([failed.err, failed.exit]).toEqual(["no\n", 3]);
  await end(link);
}, 30_000);

test("a link opens its own room only, and only the key opens new ones", async () => {
  const [one, two] = await Promise.all([opened(), opened()]);
  expect((await open()).status).toBe(503);
  await fetch(`${one.link}/files/mine.txt`, { method: "PUT", body: "one" });
  expect((await fetch(`${two.link}/files/mine.txt`)).status).toBe(404);
  const id = one.link.split("/").at(-1);
  // The neighbour is not there for programs in the other room, neither its files nor its browser.
  const { out } = await run(
    two.link,
    `ls -R ${base}/home 2>&1 | grep -c mine.txt; ps ax 2>/dev/null | grep -c ${id}x`,
  );
  expect(out.trim().split("\n")[0]).toBe("0");
  const refused = await Promise.all([
    fetch(`${at}/rooms`),
    fetch(`${at}/rooms`, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" }),
    fetch(`${at}/rooms`, { headers: { authorization: `Bearer ${id}` } }),
  ]);
  expect(refused.map(({ status }) => status)).toEqual([401, 401, 401]);
  expect((await fetch(`${at}/r/none`)).status).toBe(404);
  await Promise.all([end(one.link), end(two.link)]);
  expect((await fetch(one.link)).status).toBe(410);
}, 30_000);

test("a server's own computer and network are no site of its rooms unless it says so", async () => {
  const careful = await serve(port + 1);
  const said: string[] = [];
  for (const place of [start, "http://localhost:22/", "http://169.254.169.254/latest", "http://10.0.0.1/"]) {
    const answer = await fetch(`http://127.0.0.1:${port + 1}/rooms`, {
      method: "POST",
      headers: { authorization },
      body: JSON.stringify({ start: place, allow: ["10.0.0.1", "169.254.169.254", "*"] }),
    });
    said.push(`${answer.status} ${((await answer.json()) as { error: string }).error}`);
  }
  careful.kill();
  expect(said).toEqual([
    "502 The room did not open: 127.0.0.1 is this computer. A server started with --private lets rooms reach it",
    "502 The room did not open: localhost is this computer. A server started with --private lets rooms reach it",
    "502 The room did not open: 169.254.169.254 is inside this network",
    "502 The room did not open: 10.0.0.1 is inside this network",
  ]);
}, 30_000);

test("what is wrong with a request for a room is said in a sentence", async () => {
  const said = async (body: object) => ((await (await open(body)).json()) as { error: string }).error;
  expect(await said({ start: "news.ycombinator.com" })).toBe(
    '"start" has to be an address that begins with https:// or http://',
  );
  expect(await said({ sites: ["https://x.example"] })).toBe(
    'A room has no "sites". It has: start, allow, secrets, login, recording, minutes, idle, requests, proxy, extension, note',
  );
  expect(await said({ allow: "https://x.example" })).toBe(
    '"allow" has to be a list such as ["https://cdn.example"]',
  );
  expect(await said({ secrets: [{ name: "PW", site: start }] })).toBe('The secret PW has no "value"');
  expect(await said({ minutes: 0 })).toBe('"minutes" has to be a number above 0');
  expect(await said({ requests: 1.5 })).toBe('"requests" has to be a whole number above 0');
  expect(await said({ secrets: [null] })).toBe('Each of "secrets" needs a "name" of letters, digits and _');
  expect(await said({ mayBePrivate: true })).toStartWith('A room has no "mayBePrivate"');
});

test("what a room left can be read after it, not changed, until somebody is done with it", async () => {
  const { link } = await opened();
  await fetch(`${link}/files/result.csv`, { method: "PUT", body: "1,2" });
  expect((await fetch(`${link}/files`, { method: "DELETE" })).status).toBe(409);
  // A service that always closes does no harm, however often it does.
  for (let i = 0; i < 3; i++) expect((await end(link)).status).toBe(204);
  expect(await (await fetch(`${link}/files/result.csv`)).text()).toBe("1,2");
  expect(await (await fetch(`${link}/files/`)).text()).toContain("requests.jsonl\n");
  for (const [path, method] of [
    ["/files/result.csv", "PUT"],
    ["/run?command=true", "POST"],
    ["", "GET"],
  ] as const) {
    const answer = await fetch(`${link}${path}`, { method });
    expect([answer.status, await answer.json()]).toEqual([
      410,
      { error: "This room is closed: it was told to. Its files can still be read" },
    ]);
  }
  expect((await fetch(`${link}/files/result.csv`, { method: "DELETE" })).status).toBe(410);
  expect(await (await fetch(`${link}/files/result.csv`)).text()).toBe("1,2");
  expect((await fetch(`${link}/files`, { method: "DELETE" })).status).toBe(204);
  expect((await fetch(`${link}/files/result.csv`)).status).toBe(404);
  // Whoever has no link learns nothing, not even that there was a room.
  expect((await fetch(`${at}/r/none`)).status).toBe(404);
});

test("whoever opened rooms finds them again by their notes, and learns why one is over", async () => {
  const headers = { authorization };
  const [mine, late] = await Promise.all([opened({ note: "job 17" }), opened({ minutes: 0.03 })]);
  const { rooms, most } = (await (await fetch(`${at}/rooms`, { headers })).json()) as {
    rooms: { id: string; note?: string }[];
    most: number;
  };
  expect([rooms.length, most]).toEqual([2, 2]);
  const full = await open();
  expect([full.status, full.headers.get("retry-after")]).toEqual([503, "10"]);
  const { id } = rooms.find(({ note }) => note === "job 17")!;
  expect((await fetch(`${at}/rooms/${id}`, { method: "DELETE", headers })).status).toBe(204);
  expect((await fetch(mine.link)).status).toBe(410);
  await Bun.sleep(2_500);
  expect(await (await fetch(late.link)).json()).toEqual({
    error: "This room is closed: its minutes are over. Its files can still be read",
  });
  expect((await fetch(at)).status).toBe(200);
}, 30_000);

test("a room nobody uses ends, and one that is used does not", async () => {
  // One command that takes longer than the room may be idle.
  const { link: busy } = await opened({ idle: 0.02 });
  expect((await run(busy, "sleep 3; echo through")).out).toBe("through\n");
  await end(busy);
  const [used, left] = await Promise.all([opened({ idle: 0.02 }), opened({ idle: 0.02 })]);
  // Commands so short that nobody sees them run count as well.
  for (let i = 0; i < 4; i++) {
    await run(used.link, "true");
    await Bun.sleep(700);
  }
  const browser = await chromium.connectOverCDP(used.browser);
  await Bun.sleep(1_600);
  expect(await (await fetch(left.link)).json()).toEqual({
    error: "This room is closed: nobody used it for 0.02 minutes. Its files can still be read",
  });
  expect((await fetch(used.link)).status).toBe(200);
  await browser.close();
  await Bun.sleep(2_600);
  expect((await fetch(used.link)).status).toBe(410);
}, 30_000);

test("saved logins are listed and forgotten with the key only, and not while a room would save them again", async () => {
  const headers = { authorization };
  const { link } = await opened({ login: "ada@shop" });
  const early = await fetch(`${at}/logins`, { headers });
  expect(await early.json()).toEqual({ logins: [] });
  await end(link);
  const { link: later } = await opened({ login: "ada@shop" });
  const busy = await fetch(`${at}/logins/ada%40shop`, { method: "DELETE", headers });
  expect([busy.status, await busy.text()]).toEqual([
    409,
    expect.stringContaining("An open room has this login"),
  ]);
  await end(later);
  expect(await (await fetch(`${at}/logins`, { headers })).json()).toEqual({ logins: ["ada@shop"] });
  expect((await fetch(`${at}/logins`)).status).toBe(401);
  for (const [name, status] of [
    ["none", 404],
    ["..%2Frooms", 404],
    ["ada%40shop", 204],
  ] as const)
    expect((await fetch(`${at}/logins/${name}`, { method: "DELETE", headers })).status).toBe(status);
  expect(await (await fetch(`${at}/logins`, { headers })).json()).toEqual({ logins: [] });
}, 30_000);

test("rooms outlast the server", async () => {
  const { link } = await opened();
  await fetch(`${link}/files/kept.txt`, { method: "PUT", body: "still here" });
  // Of rooms long gone, one ended eight days ago and one six.
  for (const days of [8, 6]) {
    const record = join(base, "real", "folders", `ended-${days}`, "requests.jsonl");
    mkdirSync(dirname(record));
    writeFileSync(record, "");
    utimesSync(record, new Date(), new Date(Date.now() - days * 24 * 3_600_000));
  }
  server.kill("SIGKILL");
  await server.exited;
  server = await serve(port, "--private", "--address", `${named}/`);
  expect(await (await fetch(`${link}/files/kept.txt`)).text()).toBe("still here");
  expect(readdirSync(join(base, "real", "folders")).filter((name) => name.startsWith("ended"))).toEqual([
    "ended-6",
  ]);
  const { out } = await run(link, `bun -e 'import { page } from "belljar"; console.log(await page.title())'`);
  expect(out).toBe("Site /\n");
  await end(link);
}, 30_000);

test("what a command prints arrives byte by byte, a picture too", async () => {
  const { link } = await opened();
  const picture = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256);
  const text = "é😀x".repeat(30_000);
  await fetch(`${link}/files/a.png`, { method: "PUT", body: picture });
  await fetch(`${link}/files/a.txt`, { method: "PUT", body: text });
  const printed = (command: string) => {
    const child = Bun.spawn(["bun", CLI, "run", command], {
      env: { ...env, BELLJAR_ROOM: link },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    return new Response(child.stdout).bytes();
  };
  expect(Buffer.compare(await printed("cat a.png"), picture)).toBe(0);
  expect(Buffer.from(await printed("cat a.txt")).toString()).toBe(text);
  await end(link);
}, 30_000);

test("the command line works in a room of a server as in one here", async () => {
  const { link } = await opened();
  const child = Bun.spawn(["bun", CLI, "run", "cat > in.txt; wc -c < in.txt; exit 4"], {
    env: { ...env, BELLJAR_ROOM: link },
    stdin: new Blob(["four"]),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect((await new Response(child.stdout).text()).trim()).toBe("4");
  expect(await child.exited).toBe(4);
  expect(await new Response(child.stderr).text()).toMatch(
    /^\[room\] While this ran, the browser sent \d requests/,
  );
  await end(link);
}, 30_000);
