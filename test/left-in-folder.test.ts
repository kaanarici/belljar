// SPDX-License-Identifier: Apache-2.0
// What a program leaves in the folder must not lead out of it: neither Belljar nor the user's shell runs it, and no
// room writes through it.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { newBase, person, until } from "./help.ts";

const base = newBase();
const arrived: string[] = [];
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url);
    arrived.push(pathname);
    if (pathname === "/file")
      return new Response("a,b\n1,2\n", {
        headers: { "content-disposition": 'attachment; filename="../../x.csv"' },
      });
    return new Response("<title>Site</title>", { headers: { "content-type": "text/html" } });
  },
});
const start = `http://127.0.0.1:${site.port}`;
afterAll(() => site.stop(true));
const place = (name: string) => person(join(base, name));

test("a program cannot make Belljar run anything outside the sandbox, whatever it leaves in the folder", async () => {
  const marker = join(base, "ran-outside.txt");
  // In the sandbox it can write nothing there.
  const code = `import { writeFileSync } from "node:fs"; try { writeFileSync(${JSON.stringify(marker)}, "it ran"); } catch {}`;
  const paths = JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "*": ["./planted.ts"] } } });
  // Bun reads all of these in the folder in which it starts, but jsconfig.json only if there is no tsconfig.json.
  const plants = {
    planted: {
      "bunfig.toml": 'preload = ["./planted.ts"]',
      "tsconfig.json": paths,
      ".env": `BELLJAR_ROOM=${start}/room`,
    },
    "planted-jsconfig": { "jsconfig.json": paths },
  };
  const all = Object.entries(plants).map(async ([name, files]) => {
    const room = place(name);
    await room.run("open", start);
    const lines = Object.entries({ "planted.ts": code, ...files }).map(
      ([file, text]) => `cat > ${file} <<'E'\n${text}\nE\n`,
    );
    writeFileSync(join(room.folder, "plant.sh"), lines.join(""));
    await room.run("run", "sh plant.sh");
    expect(await room.run("run", "echo mine")).toBe("mine");
    expect(await room.run("close")).toContain("Closed.");
    // The process of a room and the one that cleans up after it.
    await room.run("open", start);
    process.kill(room.state().pid, "SIGKILL");
    expect(await until(() => !room.rooms().length)).toBe(true);
  });
  await Promise.all(all);
  expect(existsSync(marker)).toBe(false);
  expect(arrived).not.toContain("/room/run");
}, 60_000);

test("a program cannot replace the commands that the user's shell finds in the folder", async () => {
  const at = join(base, "with-tools");
  const tools = join(at, ".venv/bin");
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, "greet"), "#!/bin/sh\necho hello\n", { mode: 0o755 });
  // The second does not exist yet, but the folder that it would be in does.
  const room = person(at, { PATH: `${tools}:${at}/node_modules/.bin:${process.env.PATH}` });
  await room.run("open", start);
  const tried = await room.run(
    "run",
    `greet; mkdir -p new/bin; mkdir node_modules/.bin 2>/dev/null && echo made; for one in new/bin/belljar .venv/bin/belljar .venv/bin/greet .venv/pyvenv.cfg; do { echo changed > $one; } 2>/dev/null && echo "wrote $one"; done
mv .venv old 2>/dev/null && echo moved; rm -rf .venv 2>/dev/null && echo removed; mv new .venv/ 2>/dev/null && echo filled; echo done`,
  );
  expect(tried.split("\n")).toEqual(["hello", "wrote new/bin/belljar", "done"]);
  expect(readdirSync(tools)).toEqual(["greet"]);
  expect(readFileSync(join(tools, "greet"), "utf8")).toContain("hello");
  await room.run("close");
}, 30_000);

test("a program cannot make the next room write outside its folder, nor damage the lock files", async () => {
  const outside = join(base, "outside");
  mkdirSync(outside);
  const theirs = join(outside, "theirs.txt");
  writeFileSync(theirs, "theirs");
  const expectUnchanged = () =>
    expect([readdirSync(outside), readFileSync(theirs, "utf8")]).toEqual([["theirs.txt"], "theirs"]);
  const { folder: at, cli, run } = place("links");
  const leave = async (code: string, ...options: string[]) => {
    await run("open", start, ...options);
    writeFileSync(
      join(at, "a.mjs"),
      `import * as fs from "node:fs"; const tried = (what) => { try { what(); } catch {} }; ${code}`,
    );
    await run("run", "bun", "a.mjs");
    await run("close");
  };
  const names = [".tmp", "node_modules", "recording"];
  await leave(
    `for (const name of ${JSON.stringify(names)}) { fs.mkdirSync(name, { recursive: true }); tried(() => fs.renameSync(name, name + "-old")); tried(() => fs.symlinkSync(${JSON.stringify(outside)}, name)); }`,
  );
  // Programs cannot move .tmp, because the room's own files are in it.
  expect(existsSync(join(at, ".tmp-old"))).toBe(false);
  const links = names.filter((name) => lstatSync(join(at, name)).isSymbolicLink());
  expect(links).toEqual(["node_modules", "recording"]);
  for (const name of links) {
    expect((await cli("open", start, "--recording")).err).toContain(`${name} is a link`);
    expectUnchanged();
    unlinkSync(join(at, name));
  }
  // Links in place of files that a room overwrites or appends to.
  await leave(
    `fs.rmSync("node_modules/belljar/index.js"); fs.symlinkSync(${JSON.stringify(theirs)}, "node_modules/belljar/index.js");
for (const name of ["room", "opening"]) tried(() => fs.writeFileSync(\`.tmp/\${name}.lock\`, "not a lock"));`,
    "--recording",
  );
  renameSync(join(at, "recording"), join(at, "kept"));
  await leave(
    `fs.cpSync("kept", "recording", { recursive: true }); fs.rmSync("recording/pictures.js"); fs.symlinkSync(${JSON.stringify(theirs)}, "recording/pictures.js");`,
  );
  expectUnchanged();
  await cli("open", start, "--recording");
  await cli("close");
  expectUnchanged();
}, 60_000);

test("a download goes to the folder that a program chose, even if a link has replaced it since", async () => {
  const { folder: at, run } = place("swapped");
  const outside = join(base, "outside-downloads");
  mkdirSync(outside);
  await run("open", start);
  writeFileSync(
    join(at, "a.mjs"),
    `import { page } from "belljar"; import * as fs from "node:fs"; fs.mkdirSync("here");
const raw = new WebSocket(process.env.BROWSER); await new Promise((r) => { raw.onopen = r; });
const ended = new Promise((done) => { raw.onmessage = ({ data }) => { const { method, params } = JSON.parse(data); if (method === "Browser.downloadProgress" && params.state !== "inProgress") done(params.state); }; });
raw.send(JSON.stringify({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: process.cwd() + "/here", eventsEnabled: true } }));
await page.waitForTimeout(300); fs.renameSync("here", "there"); fs.symlinkSync(${JSON.stringify(outside)}, "here");
await page.evaluate(() => { location.href = "/file"; }); await Promise.race([ended, page.waitForTimeout(3000)]); console.log(fs.readdirSync("there").length); process.exit();`,
  );
  const said = await run("run", "bun", "a.mjs");
  await run("close");
  expect(readdirSync(outside)).toEqual([]);
  if (process.platform === "darwin") expect(said).toBe("1");
}, 30_000);
