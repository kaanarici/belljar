// SPDX-License-Identifier: Apache-2.0
// The errors of the command line, and the room as an assistant without a shell uses it.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, newBase, person } from "./help.ts";

const base = newBase();
const env = { ...process.env, BELLJAR_HOME: join(base, "home") };
const elsewhere = "http://elsewhere.example";
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: ({ url }) =>
    new Response(
      `<title>Site</title><h1>hello</h1>${url.endsWith("/parts") ? `<img src="${elsewhere}/logo.png">` : ""}`,
      { headers: { "content-type": "text/html" } },
    ),
});
const start = `http://127.0.0.1:${site.port}/`;
afterAll(() => site.stop(true));

async function said(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn([CLI, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const err = (await new Response(child.stderr).text()).trim();
  return `${await child.exited} ${err}`;
}

test("a room does not open in a folder that contains the home folder or Belljar's own data", async () => {
  mkdirSync(join(base, "home"));
  // The home folder may be reached through a symbolic link, as /tmp is on macOS.
  const link = `${base}-link`;
  symlinkSync(base, link);
  const linked = { ...env, HOME: link, BELLJAR_HOME: join(tmpdir(), "belljar-elsewhere") };
  const child = Bun.spawn([CLI, "open", start], { cwd: base, env: linked, stderr: "pipe" });
  expect(await new Response(child.stderr).text()).toContain("would give its programs your whole home folder");
  unlinkSync(link);
  for (const folder of ["/", homedir(), join(homedir(), ".."), base])
    expect(await said(folder, "open", start)).toMatch(
      /^2 A room in .* would give its programs your whole home folder/,
    );
  const onPath = join(base, "on-path");
  mkdirSync(onPath);
  const shell = { ...env, PATH: `${onPath}:${process.env.PATH}` };
  const there = Bun.spawn([CLI, "open", start], { cwd: onPath, env: shell, stderr: "pipe" });
  expect(await new Response(there.stderr).text()).toContain("is on your PATH");
  expect(await said(join(import.meta.dir, ".."), "open", start)).toMatch(
    /^2 A room in .* would let its programs change Belljar itself/,
  );
}, 30_000);

test("a room reports what it can read, its limits and why it ended, and leaves no caches behind", async () => {
  const at = join(base, "told");
  const outside = join(base, "outside");
  for (const folder of [at, outside]) mkdirSync(folder);
  writeFileSync(join(outside, "theirs"), "theirs");
  writeFileSync(join(at, ".env"), "KEY=made-up");
  const all = async (...args: string[]) => {
    const child = Bun.spawn([CLI, ...args], { cwd: at, env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return out + err;
  };
  const opened = await all("open", start, "--requests", "9");
  expect(opened).toContain("[room] Programs in it can read what was in this folder: .env");
  expect(opened).toMatch(/may send 9 requests in all\./);
  await all("run", "bun", "-e", 'import "belljar"; process.exit()');
  await all("run", `mkdir .tmp/some; ln -s ${outside} .tmp/some/out; ln -s ${outside} .tmp/.out`);
  expect(await all("close")).toBe("Closed. requests.jsonl says what left the room.\n");
  expect(readdirSync(join(at, ".tmp")).sort()).toEqual(["opening.lock", "room.lock"]);
  expect(readdirSync(at).sort()).toEqual([".env", ".tmp", "downloads", "node_modules", "requests.jsonl"]);
  expect(readdirSync(outside)).toEqual(["theirs"]);
  expect(await all("run", "true")).toBe(
    "The room of this folder is closed: it was asked to close. `belljar open <url>` opens one.\n",
  );
  expect(await all("open", start)).not.toContain("[room]");
  await all("close");
}, 30_000);

test("a room does not overwrite the user's files, and continues a log that is already there", async () => {
  const at = join(base, "yours");
  mkdirSync(at);
  for (const [name, text] of [
    ["requests.jsonl", '{"song": "Low"}\n'],
    ["requests.jsonl", "notes"],
  ] as const) {
    writeFileSync(join(at, name), text);
    expect(await said(at, "open", start)).toMatch(
      /^2 .* is not a room's, and a room writes there\. Open it in another folder$/,
    );
    expect(readFileSync(join(at, name), "utf8")).toBe(text);
    unlinkSync(join(at, name));
  }
  const numbers = () =>
    readFileSync(join(at, "requests.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ method }) => method)
      .map(({ n }) => n);
  await said(at, "open", start);
  await said(at, "close");
  const before = numbers();
  await said(at, "open", start);
  await said(at, "close");
  expect(numbers().slice(0, before.length)).toEqual(before);
  expect(numbers()).toEqual([...new Set(numbers())].sort((a, b) => a - b));
  expect(numbers().length).toBeGreaterThan(before.length);
}, 30_000);

test("a desktop app can start it by its path, without the PATH of a shell", async () => {
  const bun = join(base, "bun");
  mkdirSync(join(bun, "bin"), { recursive: true });
  symlinkSync(process.execPath, join(bun, "bin/bun"));
  const { cli } = person(join(base, "app"), { BUN_INSTALL: bun, PATH: "/usr/bin:/bin" });
  expect(await cli("--help")).toMatchObject({ code: 0, err: "" });
});

test("an invalid command gets an error that says what is wrong", async () => {
  const at = join(base, "wrong");
  mkdirSync(at);
  expect(await said(at, "open", "news.ycombinator.com")).toBe(
    "2 Not an address: news.ycombinator.com. It begins with https:// or http://",
  );
  expect(await said(at, "open", start, "--secret", "NOPE@https://x.example")).toBe(
    "2 The variable NOPE is not set",
  );
  expect(await said(at, "open", start, "--secret", "NOPE")).toBe(
    "2 --secret takes the name of a variable and an address with https:// or http://: PASSWORD@https://site",
  );
  expect(await said(at, "open", start, "--minutes", "soon")).toBe(
    "2 --minutes soon: it has to be a number above 0",
  );
  expect(await said(at, "open", start, "--requests", "1.5")).toBe(
    "2 --requests 1.5: it has to be a whole number above 0",
  );
  expect(await said(at, "run", "true")).toBe(
    "2 No room is open in this folder. `belljar open <url>` opens one.",
  );
}, 30_000);

test("the active Python works in a room with its packages, and makes no other files readable", async () => {
  // A home folder that is laid out like a Python installation, with a python3 in its bin.
  const theirs = join(base, "theirs");
  const active = join(base, "active");
  for (const place of ["bin", "lib/python3.99"]) mkdirSync(join(theirs, place), { recursive: true });
  symlinkSync(Bun.which("python3") ?? "", join(theirs, "bin/python3"));
  writeFileSync(join(theirs, "letter.txt"), "for nobody");
  Bun.spawnSync(["python3", "-m", "venv", "--without-pip", active]);
  const [packages = ""] = [
    ...new Bun.Glob("lib/python3*/site-packages").scanSync({ cwd: active, onlyFiles: false }),
  ];
  writeFileSync(join(active, packages, "greeting.py"), 'text = "from a package"');
  const read = `python3 -c 'import greeting; print(greeting.text)'; cat ${theirs}/letter.txt`;
  const tried = async (name: string, bin: string) => {
    const { cli, run } = person(join(base, name), { HOME: theirs, PATH: `${bin}:${process.env.PATH}` });
    await run("open", start);
    const { out } = await cli("run", read);
    await run("close");
    return out;
  };
  expect(await tried("with-active", join(active, "bin"))).toBe("from a package");
  expect(await tried("with-theirs", join(theirs, "bin"))).toBe("");
}, 30_000);

test("an assistant without a shell can use a room, sees pictures, and leaves nothing behind", async () => {
  const at = join(base, "mcp");
  const child = Bun.spawn([CLI, "mcp", `${start}parts`, "--folder", at], {
    cwd: "/",
    env,
    stdin: "pipe",
    stdout: "pipe",
  });
  const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  let last = 0;
  // biome-ignore lint/suspicious/noExplicitAny: the type depends on the method
  const ask = async (method: string, params: object = {}): Promise<any> => {
    last += 1;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: last, method, params })}\n`);
    for (;;) {
      const [line, ...more] = rest.split("\n");
      if (line && more.length) {
        rest = more.join("\n");
        const { id, result, error } = JSON.parse(line);
        expect(id).toBe(last);
        return result ?? error;
      }
      rest += (await lines.read()).value;
    }
  };
  const run = (command: string, seconds?: number) =>
    ask("tools/call", { name: "run", arguments: { command, seconds } });
  expect((await ask("initialize", { protocolVersion: "2025-06-18" })).protocolVersion).toBe("2025-06-18");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const { tools } = await ask("tools/list");
  expect(tools.map(({ name }: { name: string }) => name)).toEqual(["run"]);
  expect(tools[0].description).toContain(`The browser starts at ${start}`);
  writeFileSync(
    join(at, "a.ts"),
    'import { page } from "belljar"; console.log(await page.title()); await page.screenshot({ path: "a.png" })',
  );
  const first = await run("bun a.ts");
  expect(first.isError).toBe(false);
  expect(first.content[0].text).toStartWith("Site\n");
  // The summary covers the opening of the room too, and one request of the first page was refused.
  expect(first.content[0].text).toContain(`refused: ${elsewhere} (not a site of this room)`);
  const [image] = (await run("cat a.png")).content;
  expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
  // However much a command prints, the assistant gets the beginning and the end.
  const [{ text }] = (await run("echo first; head -c 2000000 /dev/zero | tr '\\0' x; echo; echo last"))
    .content;
  expect(text).toStartWith("first\nxxx");
  expect(text).toContain("xxx\n… (1970012 characters left out");
  expect(text).toContain("xxx\nlast\n");
  // Playwright under both of its package names, in every runtime that is installed.
  for (const runtime of ["bun", "node"].filter((name) => Bun.which(name)))
    for (const from of ["playwright", "playwright-core"]) {
      const script = `import { chromium } from "${from}"; import { page } from "belljar"; console.log(chromium.name(), await page.title())`;
      writeFileSync(join(at, "b.mjs"), script);
      expect((await run(`${runtime} b.mjs`)).content[0].text).toStartWith("chromium Site\n");
    }
  // A script exits when it has nothing more to do, even without awaiting its main function. Errors are reported.
  const late =
    'import { page } from "belljar"; const main = async () => { await new Promise((r) => setTimeout(r, 300)); await page.waitForTimeout(300); console.log(await page.title()); }; main();';
  const wrong = 'import { page } from "belljar"; await page.click("#nope", { timeout: 200 });';
  for (const runtime of ["bun", "node"].filter((name) => Bun.which(name))) {
    writeFileSync(join(at, "c.mjs"), late);
    expect((await run(`${runtime} c.mjs`, 5)).content[0].text).toStartWith("Site\n");
    const waits = `import { page } from "belljar"; await page.goto(page.url()); const last = performance.now(); process.on("exit", () => console.log(performance.now() - last < 250));`;
    writeFileSync(join(at, "e.mjs"), waits);
    expect((await run(`${runtime} e.mjs`)).content[0].text).toStartWith("true\n");
    writeFileSync(join(at, "d.mjs"), wrong);
    expect((await run(`${runtime} d.mjs`, 5)).content[0].text).toContain("Exit code 1.");
  }
  expect((await run("cat /etc/hostname-of-nobody; exit 3")).content[0].text).toContain("Exit code 3.");
  expect((await run("sleep 30", 1)).content[0].text).toStartWith("Stopped after 1 s.");
  expect((await run("yes | head -c 100000")).content[0].text.length).toBeLessThan(31_000);
  expect((await ask("prompts/list")).message).toBe("No method prompts/list");
  // Assistants may kill their MCP servers without warning.
  child.kill("SIGKILL");
  for (let i = 0; i < 150 && readdirSync(join(base, "home", "rooms")).length; i++) await Bun.sleep(20);
  expect(readdirSync(join(base, "home", "rooms"))).toEqual([]);
  expect(existsSync(join(at, "requests.jsonl"))).toBe(true);
}, 30_000);

test("an assistant can neither use nor close a room that is not its own, and has none once its time is over", async () => {
  const at = join(base, "not-its-own");
  mkdirSync(at);
  const ask = async (more: string[], ...commands: (string | number)[]) => {
    const child = Bun.spawn([CLI, "mcp", start, "--folder", at, ...more], {
      env,
      stdin: "pipe",
      stdout: "pipe",
    });
    for (const [id, command] of commands.entries())
      if (typeof command === "number") await Bun.sleep(command);
      else
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "run", arguments: { command } } })}\n`,
        );
    await Bun.sleep(300);
    child.stdin.end();
    const lines = (await new Response(child.stdout).text()).trim().split("\n").filter(Boolean);
    return lines.map((line) => JSON.parse(line).result.content[0].text.split("\n")[0]);
  };
  await said(at, "open", start);
  expect(await ask([])).toEqual([]);
  expect(await ask([], "echo mine")).toEqual(["This folder has a room already. `belljar close` ends it"]);
  expect(await said(at, "run", "true")).toStartWith("0 ");
  await said(at, "close");
  // An invalid line gets an error response, and the next line is still read.
  const typo = Bun.spawn([CLI, "mcp", start, "--folder", at], { env, stdin: "pipe", stdout: "pipe" });
  typo.stdin.write('{\nnull\n{"id":7}\n{"id":8,"method":"no/such"}\n{"id":9,"method":"ping"}\n');
  typo.stdin.end();
  const answers = (await new Response(typo.stdout).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(answers.map(({ id, error }) => [id, error?.code])).toEqual([
    [null, -32700],
    [null, -32600],
    [7, -32600],
    [8, -32601],
    [9, undefined],
  ]);
  // A command that is cancelled while the room is still opening does not run.
  const hasty = Bun.spawn([CLI, "mcp", start, "--folder", at], { env, stdin: "pipe", stdout: "pipe" });
  const send = (message: object) => hasty.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "tools/call", params: { name: "run", arguments: { command: "touch hasty" } } });
  send({ method: "notifications/cancelled", params: { requestId: 1 } });
  await Bun.sleep(3_000);
  hasty.stdin.end();
  expect(await new Response(hasty.stdout).text()).toContain("Cancelled before it began");
  expect(existsSync(join(at, "hasty"))).toBe(false);
  expect(answers.at(-1)).toMatchObject({ result: {} });
  expect(await ask(["--minutes", "0.1"], "echo one", 9_000, "echo two")).toEqual([
    "one",
    "The room is closed: its minutes are over. --minutes in the settings gives it more",
  ]);
}, 60_000);
