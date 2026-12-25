// SPDX-License-Identifier: Apache-2.0
// Runs the commands in the README as they are written there, with this test's own site in place of those they name.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newBase, newHome } from "./help.ts";

const base = newBase();
const signedIn: string[] = [];
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (request.method === "POST") signedIn.push(await request.text());
    return new Response('<title>News</title><p class="titleline"><a href="/">First story</a></p>', {
      headers: { "content-type": "text/html" },
    });
  },
});
const start = `http://127.0.0.1:${site.port}`;
afterAll(() => site.stop(true));

const readme = readFileSync(join(import.meta.dir, "../README.md"), "utf8");
const blocks = [...readme.matchAll(/```(bash|json)\n([\s\S]*?)```/g)].map(([, , text = ""]) =>
  text.replaceAll(/https:\/\/(?:news\.ycombinator\.com|shop\.example)/g, start),
);
/** Returns the one block that contains these words. */
const block = (words: string) => {
  const found = blocks.filter((text) => text.includes(words));
  if (found.length !== 1) throw new Error(`${found.length} blocks have "${words}"`);
  return found[0] as string;
};

const bin = join(base, "bin");
mkdirSync(bin);
// The way Bun installs it: Playwright is next to Belljar, not below it.
const packages = join(base, "node_modules");
for (const name of ["package.json", "bin", "src", "page"])
  cpSync(join(import.meta.dir, "..", name), join(packages, "belljar", name), { recursive: true });
symlinkSync(join(import.meta.dir, "../node_modules/playwright-core"), join(packages, "playwright-core"));
symlinkSync(join(packages, "belljar/bin/belljar"), join(bin, "belljar"));
// The real one would open a browser window on this computer.
writeFileSync(join(bin, "open"), '#!/bin/sh\ncurl -s "$1" | grep -o "<title>.*</title>"\n');
chmodSync(join(bin, "open"), 0o755);
const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, BELLJAR_HOME: newHome(join(base, "home")) };

async function shell(name: string, script: string): Promise<string> {
  const cwd = join(base, name);
  mkdirSync(cwd, { recursive: true });
  const child = Bun.spawn(["bash", "-ec", script], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (await child.exited) throw new Error(`${script}\n${out}${err}`);
  return out;
}

test("the commands under Start work", async () => {
  const opened = block("bun add -g")
    .split("\n")
    .filter((line) => line.startsWith("belljar"));
  expect(await shell("start", opened.join("\n"))).toContain(`The browser is at ${start}/, "News"`);
  expect(await shell("start", block("cat > top.ts"))).toBe("First story\n");
  // An editor knows the type of `page`.
  const tsc = `${join(import.meta.dir, "../node_modules/.bin/tsc")} --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --lib esnext,dom`;
  await shell("start", `echo 'import { page } from "belljar"; page.noSuchThing();' > wrong.ts`);
  const errors = await shell("start", `! ${tsc} top.ts wrong.ts`);
  expect(errors).toMatch(/^wrong\.ts.*'noSuchThing' does not exist on type 'Page'/);
  expect(errors.match(/error TS/g)).toHaveLength(1);
  await shell("start", "belljar close");
}, 30_000);

test("the commands under Signing in work", async () => {
  await shell("sign-in", block("--login shop").replace("SHOP_PASSWORD=...", "SHOP_PASSWORD=opensesame"));
  const typed = `import { page } from "belljar"; await page.evaluate((password) => fetch("/", { method: "POST", body: new URLSearchParams({ password }) }), process.env.SHOP_PASSWORD);`;
  await shell("sign-in", `belljar run bun -e '${typed}'; belljar close`);
  expect(signedIn).toEqual(["password=opensesame"]);
  expect(readFileSync(join(base, "home/logins/shop/cookies.json"), "utf8")).toBe("[]");
}, 30_000);

test("the settings for an assistant are valid", () => {
  const { command, args } = JSON.parse(block("mcpServers")).mcpServers.belljar;
  expect(command).toBe("belljar");
  expect(args.slice(0, 2)).toEqual(["mcp", start]);
});

test("the commands for a server work", async () => {
  const port = 41_000 + Math.floor(Math.random() * 9_000);
  // The commands as written, but with a port of this test's, and with sites on this computer allowed.
  const at = (text: string) =>
    text
      .replaceAll("8790", String(port))
      .replace("belljar serve &", `belljar serve --port ${port} --private > /dev/null 2>&1 & echo $! > pid`);
  const wait = `until curl -s localhost:${port} > /dev/null; do sleep 0.05; done`;
  const opened = JSON.parse(
    await shell("server", at([block("belljar serve &"), wait, block("-X POST localhost")].join("\n"))),
  );
  expect(Object.keys(opened)).toEqual(
    expect.arrayContaining(["link", "browser", "folder", "show", "instructions", "secrets", "page", "until"]),
  );
  expect(await (await fetch(opened.show)).text()).toContain("<title>Browser of a room</title>");
  const script = 'import { page } from "belljar"; await Bun.write("result.csv", await page.title());';
  const said = await shell(
    "server",
    `echo '${script}' > job.ts\nLINK=${opened.link}\n${block("curl -T job.ts")}`,
  );
  expect(said).toContain('"exit":0');
  expect(said).toContain("News");
  expect((await fetch(`${opened.link}/files/result.csv`)).status).toBe(404);
  await shell("server", "kill $(cat pid)");
}, 30_000);
