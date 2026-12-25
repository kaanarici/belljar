// SPDX-License-Identifier: Apache-2.0
// A server as its clients see it: only over HTTP and CDP, and running in a separate process.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "playwright-core";
import { CLI, hasBegun, newBase, newHome, newSleep } from "./help.ts";

const KEY = "a-key-for-these-tests";
const VALUE = "correct-horse-7";
const base = newBase();
// Through a symbolic link, as a home folder can be one: the sandbox works with real paths.
mkdirSync(join(base, "real"));
symlinkSync(join(base, "real"), join(base, "home"));
const env = { ...process.env, BELLJAR_HOME: newHome(join(base, "home")), BELLJAR_KEY: KEY };
const got: string[] = [];
let reports = 0;
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method === "POST") got.push(await request.text());
    // A new report each time, always with the same file name.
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
/** The public address of the server, which its links use. */
const named = `http://localhost:${port}`;
const authorization = `Bearer ${KEY}`;

async function serve(port: number, ...more: string[]) {
  const child = Bun.spawn([CLI, "serve", "--port", String(port), "--rooms", "2", ...more], {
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
  readonly folder: string;
  readonly show: string;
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
/** Waits until a room has ended by itself, and returns what the server says about it then. */
async function ended(link: string): Promise<unknown> {
  for (const until = Date.now() + 10_000; Date.now() < until; await Bun.sleep(50)) {
    const answer = await fetch(link);
    if (answer.status === 410) return answer.json();
  }
  throw new Error("The room is still open");
}

let server = await serve(port, "--private", "--address", `${named}/`);
/** Closes all rooms, so that a test that failed does not leave the next one without free rooms. */
afterEach(async () => {
  const headers = { authorization };
  const { rooms } = (await (await fetch(`${at}/rooms`, { headers })).json()) as { rooms: { id: string }[] };
  await Promise.all(rooms.map(({ id }) => fetch(`${at}/rooms/${id}`, { method: "DELETE", headers })));
}, 30_000);
afterAll(() => {
  server.kill();
  site.stop(true);
});

test("a remote program controls the room's browser with Playwright, and never sees the secret", async () => {
  const room = await opened({ secrets: [{ name: "PASSWORD", site: start, value: VALUE }] });
  const { link, browser: address } = room;
  expect([link.startsWith(`${named}/r/`), address.startsWith(named.replace("http", "ws"))]).toEqual([
    true,
    true,
  ]);
  const { out: placeholder, err } = await run(link, "printf %s $PASSWORD");
  expect(placeholder + err).toMatch(/^PASSWORD_\w+$/);
  // The response has the placeholder too, for remote programs.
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
  // The next program finds the page as this one left it.
  const again = await run(link, `bun -e 'import { page } from "belljar"; console.log(await page.title())'`);
  expect(again.out).toBe("Site /\n");
  expect(again.exit).toBe(0);
  await end(link);
}, 30_000);

test("a remote script can upload its own files and fetch what the browser downloaded", async () => {
  const { link, browser, folder } = await opened();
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
  // The file is there as soon as the script is told so, under the name it is told, and is the one just requested.
  const report = async () => {
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("a")]);
    expect(await download.failure()).toBeNull();
    const name = download.suggestedFilename();
    return [name, await (await fetch(`${link}/files/downloads/${encodeURIComponent(name)}`)).text()];
  };
  expect(await report()).toEqual(["report.csv", "report 1"]);
  expect(await report()).toEqual(["report (1).csv", "report 2"]);
  expect(await report()).toEqual(["report (2).csv", "report 3"]);
  // Two simultaneous downloads have different names from the start.
  const both: string[] = [];
  page.on("download", (download) => both.push(download.suggestedFilename()));
  await page.evaluate((url) => {
    for (const id of ["a", "b"])
      document.body.append(Object.assign(document.createElement("iframe"), { id, src: url }));
  }, `${start}report`);
  for (let i = 0; i < 100 && both.length < 2; i++) await Bun.sleep(50);
  expect(both.sort()).toEqual(["report (3).csv", "report (4).csv"]);

  // A script in the room uploads what is too large for Playwright to send from elsewhere.
  const upload = `import { chromium } from "playwright";
const browser = await chromium.connectOverCDP(process.env.BROWSER!, { isLocal: true });
const page = browser.contexts()[0].pages()[0];
await Bun.write("big.bin", new Uint8Array(53e6));
await page.setContent("<input type=file>");
await page.setInputFiles("input", "big.bin");
process.exit();`;
  await fetch(`${link}/files/upload.ts`, { method: "PUT", body: upload });
  expect(await run(link, "bun upload.ts")).toMatchObject({ exit: 0, err: "" });
  const size = () => page.locator("input").evaluate((input: HTMLInputElement) => input.files?.[0]?.size);
  expect(await size()).toBe(53e6);
  // Puppeteer names a file in the room by its path.
  await fetch(`${link}/files/small.txt`, { method: "PUT", body: "four" });
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "input" });
  await cdp.send("DOM.setFileInputFiles", { nodeId, files: [`${folder}/small.txt`] });
  expect(await size()).toBe(4);
  await far.close();
  await end(link);
}, 30_000);

test("files can be written and read over HTTP, but only those that a program in the room could access", async () => {
  const { link } = await opened();
  const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251);
  expect((await fetch(`${link}/files/in/a%20b.bin`, { method: "PUT", body: bytes })).status).toBe(204);
  expect(new Uint8Array(await (await fetch(`${link}/files/in/a%20b.bin`)).arrayBuffer())).toEqual(bytes);
  expect(await (await fetch(`${link}/files/`)).text()).toContain("in/\n");
  expect(await (await fetch(`${link}/files/requests.jsonl`)).text()).toContain(start);
  expect((await fetch(`${link}/files/none`)).status).toBe(404);
  // A client that sends the command as the body would otherwise believe that it ran.
  const nothing = await fetch(`${link}/run`, { method: "POST", body: "echo hi" });
  expect([nothing.status, await nothing.text()]).toEqual([400, expect.stringContaining("/run?command=")]);
  // At most, a program sees the names of the folders above its own.
  expect((await fetch(`${link}/files/..%2F..%2Frooms`)).status).toBe(404);
  const above = await fetch(
    `${link}/files/${encodeURIComponent(`../../../../../../../../../..${base}/home`)}`,
  );
  expect((await above.text()).trim()).not.toContain("rooms");
  expect((await fetch(`${link}/files/requests.jsonl`, { method: "PUT", body: "gone" })).status).toBe(409);
  // Reading a named pipe would never end.
  await run(link, "mkfifo pipe");
  expect((await fetch(`${link}/files/pipe`)).status).toBe(404);
  expect((await run(link, "wc -c", "12345")).out.trim()).toBe("5");
  const failed = await run(link, "echo no >&2; exit 3");
  expect([failed.err, failed.exit]).toEqual(["no\n", 3]);
  await end(link);
}, 30_000);

test("a link gives access to its own room only, and only the key can open new rooms", async () => {
  const [one, two] = await Promise.all([opened(), opened()]);
  expect((await open()).status).toBe(503);
  await fetch(`${one.link}/files/mine.txt`, { method: "PUT", body: "one" });
  expect((await fetch(`${two.link}/files/mine.txt`)).status).toBe(404);
  const id = one.link.split("/").at(-1);
  // Programs in the other room can see neither the files nor the processes of this one.
  const sleep = newSleep();
  const sleeping = run(one.link, sleep).catch(() => "cut off");
  expect(await hasBegun(sleep)).toBe(true);
  const { out } = await run(
    two.link,
    `ls -R ${base}/home 2>&1 | grep -c mine.txt; ps -axww -o command= 2>/dev/null | grep -cx "${sleep}"`,
  );
  expect(out).toBe("0\n0\n");
  const refused = await Promise.all([
    fetch(`${at}/rooms`),
    fetch(`${at}/rooms`, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" }),
    fetch(`${at}/rooms`, { headers: { authorization: `Bearer ${id}` } }),
  ]);
  expect(refused.map(({ status }) => status)).toEqual([401, 401, 401]);
  expect((await fetch(`${at}/r/none`)).status).toBe(404);
  await Promise.all([end(one.link), end(two.link), sleeping]);
  expect((await fetch(one.link)).status).toBe(410);
}, 30_000);

test("the address for a person gives them the browser, and nothing else of the room", async () => {
  const { link, show } = await opened();
  expect(await (await fetch(show)).text()).toContain("<title>Browser of a room</title>");
  const secret = show.slice(show.lastIndexOf("/") + 1);
  for (const address of [`${show}/run?command=id`, `${show}/files/requests.jsonl`, `${named}/r/${secret}`])
    for (const method of ["GET", "POST"]) {
      const answer = await fetch(address, { method });
      expect([address, answer.status, await answer.text()]).toEqual([address, 404, expect.any(String)]);
    }
  // The id of a room is no secret, so it is not enough.
  for (const wrong of ["", "x", secret.slice(1)])
    expect((await fetch(show.replace(secret, wrong))).status).toBe(404);
  await end(link);
  expect((await fetch(show)).status).toBe(404);
}, 30_000);

test("rooms cannot reach the server's own computer or network unless it was started with --private", async () => {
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
    "502 The room did not open: 169.254.169.254 is inside this network. A server started with --private lets rooms reach it",
    "502 The room did not open: 10.0.0.1 is inside this network. A server started with --private lets rooms reach it",
  ]);
}, 30_000);

test("an invalid request for a room gets an error that says what is wrong", async () => {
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
  expect(await said({ allowsPrivate: true })).toStartWith('A room has no "allowsPrivate"');
}, 30_000);

test("the files of a closed room can be read but not changed, until they are deleted", async () => {
  const { link } = await opened();
  await fetch(`${link}/files/result.csv`, { method: "PUT", body: "1,2" });
  expect((await fetch(`${link}/files`, { method: "DELETE" })).status).toBe(409);
  // Closing a room several times does no harm.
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
      { error: "This room is closed: it was asked to close. Its files can still be read" },
    ]);
  }
  expect((await fetch(`${link}/files/result.csv`, { method: "DELETE" })).status).toBe(410);
  expect(await (await fetch(`${link}/files/result.csv`)).text()).toBe("1,2");
  expect((await fetch(`${link}/files`, { method: "DELETE" })).status).toBe(204);
  expect((await fetch(`${link}/files/result.csv`)).status).toBe(404);
  // Deleted right after its end, a room is not remembered either.
  const { link: brief } = await opened();
  await end(brief);
  await fetch(`${brief}/files`, { method: "DELETE" });
  const closed = await fetch(`${at}/rooms/closed`, { headers: { authorization } });
  expect(await closed.text()).not.toContain(brief);
  // Without a valid link, the response does not even reveal that a room existed.
  expect((await fetch(`${at}/r/none`)).status).toBe(404);
}, 30_000);

test("open rooms can be found by their notes, and a closed one says why it ended", async () => {
  const headers = { authorization };
  const [mine, late] = await Promise.all([opened({ note: "job 17" }), opened({ minutes: 0.03 })]);
  const { rooms, most } = (await (await fetch(`${at}/rooms`, { headers })).json()) as {
    rooms: { id: string; link: string; note?: string }[];
    most: number;
  };
  expect([rooms.length, most]).toEqual([2, 2]);
  expect(rooms.map(({ link }) => link).sort()).toEqual([mine.link, late.link].sort());
  const full = await open();
  expect([full.status, full.headers.get("retry-after")]).toEqual([503, "10"]);
  const { id } = rooms.find(({ note }) => note === "job 17")!;
  expect((await fetch(`${at}/rooms/${id}`, { method: "DELETE", headers })).status).toBe(204);
  expect((await fetch(mine.link)).status).toBe(410);
  expect(await ended(late.link)).toEqual({
    error: "This room is closed: its minutes are over. Its files can still be read",
  });
  expect((await fetch(at)).status).toBe(200);
}, 30_000);

test("an unused room ends, and one that is in use does not", async () => {
  const [used, left] = await Promise.all([opened({ idle: 0.02 }), opened({ idle: 0.02 })]);
  // A command that takes longer than the idle limit.
  expect((await run(used.link, "sleep 2; echo through")).out).toBe("through\n");
  // Commands that are too short to be seen running count as use too.
  for (let i = 0; i < 3; i++) {
    await run(used.link, "true");
    await Bun.sleep(700);
  }
  const browser = await chromium.connectOverCDP(used.browser);
  await Bun.sleep(1_600);
  expect(await ended(left.link)).toEqual({
    error: "This room is closed: nobody used it for 0.02 minutes. Its files can still be read",
  });
  expect((await fetch(used.link)).status).toBe(200);
  await browser.close();
  await ended(used.link);
}, 30_000);

test("saved logins can be listed and deleted only with the key, and not deleted while a room will save them again", async () => {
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

test("rooms survive a restart of the server, which deletes the files of old rooms", async () => {
  const { link } = await opened();
  await fetch(`${link}/files/kept.txt`, { method: "PUT", body: "still here" });
  // Two rooms from the past: one ended eight days ago, the other six.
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

test("a server knows how each room ended, even if that was while the server was not running", async () => {
  const headers = { authorization };
  const { link } = await opened({ note: "night job", minutes: 0.05 });
  server.kill("SIGKILL");
  await server.exited;
  await Bun.sleep(3_500);
  server = await serve(port, "--private", "--address", `${named}/`);
  const closed = async () => {
    const answer = await fetch(`${at}/rooms/closed`, { headers });
    return ((await answer.json()) as { rooms: { link: string }[] }).rooms;
  };
  const [last] = await closed();
  expect(last).toMatchObject({
    link,
    note: "night job",
    site: start.slice(0, -1),
    why: "its minutes are over",
  });
  expect((await fetch(`${at}/rooms/closed`)).status).toBe(401);
  const said = new TextDecoder().decode((await server.stdout.getReader().read()).value);
  // The first line is for people. There may be another for the room of the test before, if it ended just as recently.
  const events = said
    .split("\n")
    .slice(1)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  expect(events.find(({ note }) => note === "night job")).toMatchObject({
    event: "closed",
    why: "its minutes are over",
  });
  // The log can go anywhere, so it must not have what gives access to a room.
  expect(said).not.toContain(link.split("/").at(-1));
  expect((await fetch(`${link}/files`, { method: "DELETE" })).status).toBe(204);
  expect((await closed()).some((room) => room.link === link)).toBe(false);
}, 30_000);

test("with --close-rooms, a server that is stopped closes its rooms and saves their logins first", async () => {
  const other = await serve(port + 2, "--private", "--close-rooms");
  const headers = { authorization };
  const answer = await fetch(`http://127.0.0.1:${port + 2}/rooms`, {
    method: "POST",
    headers,
    body: JSON.stringify({ start, login: "night" }),
  });
  const { link, login } = (await answer.json()) as { link: string; login: object };
  expect(login).toEqual({ isNew: true, isSavedHere: true });
  other.kill("SIGTERM");
  expect(await other.exited).toBe(0);
  expect((await fetch(link.replace(String(port + 2), String(port)))).status).toBe(410);
  expect(await (await fetch(`${at}/logins`, { headers })).json()).toEqual({ logins: ["night"] });
  await fetch(`${at}/logins/night`, { method: "DELETE", headers });
}, 30_000);

test("the output of a command arrives unchanged, even if it is binary", async () => {
  const { link } = await opened();
  const picture = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256);
  const text = "é😀x".repeat(30_000);
  await fetch(`${link}/files/a.png`, { method: "PUT", body: picture });
  await fetch(`${link}/files/a.txt`, { method: "PUT", body: text });
  const printed = (command: string) => {
    const child = Bun.spawn([CLI, "run", command], {
      env: { ...env, BELLJAR_ROOM: link },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    return new Response(child.stdout).bytes();
  };
  expect(Buffer.compare(await printed("cat a.png"), picture)).toBe(0);
  expect(Buffer.from(await printed("cat a.txt")).toString()).toBe(text);
  const lines = await (
    await fetch(`${link}/run?command=printf%20'caf%5C303%5C251'`, { method: "POST" })
  ).text();
  expect(lines).not.toContain("base64");
  await end(link);
}, 30_000);

test("the command line works with a room on a server as it does with a local one", async () => {
  const { link, show: address } = await opened();
  const child = Bun.spawn([CLI, "run", "cat > in.txt; wc -c < in.txt; exit 4"], {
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

  const handedBack = async () => ((await (await fetch(link)).json()) as { handedBack: string }).handedBack;
  expect(await handedBack()).toBeNull();
  const show = Bun.spawn([CLI, "show"], { env: { ...env, BELLJAR_ROOM: link }, stdout: "pipe" });
  const said = new Response(show.stdout).text();
  const them = new WebSocket(address.replace(/^http/, "ws"));
  await new Promise((open) => (them.onopen = open));
  them.send('{"hold": true}');
  await Bun.sleep(1_000);
  expect(await handedBack()).toBeNull();
  expect(show.exitCode).toBeNull();
  them.send('{"hold": false}');
  expect(await said).toBe(`${address}\nThey have handed the browser back.\n`);
  expect(Date.parse(await handedBack())).toBeCloseTo(Date.now(), -4);
  them.close();
  await end(link);
}, 30_000);
