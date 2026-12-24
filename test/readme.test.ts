// SPDX-License-Identifier: Apache-2.0
// The commands of the README, run as they stand there, with a site of this test in the place of the ones it names.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLAYWRIGHT } from "../src/sandbox/index.ts";
import { newBase } from "./help.ts";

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
/** The one block that has these words in it. */
const block = (words: string) => {
  const found = blocks.filter((text) => text.includes(words));
  if (found.length !== 1) throw new Error(`${found.length} blocks have "${words}"`);
  return found[0] as string;
};

const bin = join(base, "bin");
mkdirSync(bin);
// As Bun installs it: with Playwright beside it, not below it.
const packages = join(base, "node_modules");
for (const name of ["package.json", "src", "page"])
  cpSync(join(import.meta.dir, "..", name), join(packages, "belljar", name), { recursive: true });
symlinkSync(PLAYWRIGHT, join(packages, "playwright-core"));
symlinkSync(join(packages, "belljar/src/cli.ts"), join(bin, "belljar"));
// It would open a window here.
writeFileSync(join(bin, "open"), '#!/bin/sh\ncurl -s "$1" | grep -o "<title>.*</title>"\n');
chmodSync(join(bin, "open"), 0o755);
const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, BELLJAR_HOME: join(base, "home") };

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

test("the start", async () => {
  const opened = block("bun add -g")
    .split("\n")
    .filter((line) => line.startsWith("belljar"));
  expect(await shell("start", opened.join("\n"))).toContain(`The browser is at ${start}/, "News"`);
  expect(await shell("start", block("cat > top.ts"))).toBe("First story\n");
  // An editor knows what `page` is.
  const tsc = `${join(import.meta.dir, "../node_modules/.bin/tsc")} --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --lib esnext,dom`;
  await shell("start", `${tsc} top.ts`);
  await shell("start", `echo 'import { page } from "belljar"; page.noSuchThing();' > wrong.ts`);
  await expect(shell("start", `${tsc} wrong.ts`)).rejects.toThrow(
    "'noSuchThing' does not exist on type 'Page'",
  );
  await shell("start", "belljar close");
}, 30_000);

test("signing in", async () => {
  await shell("sign-in", block("--login shop").replace("SHOP_PASSWORD=...", "SHOP_PASSWORD=opensesame"));
  const typed = `import { page } from "belljar"; await page.evaluate((password) => fetch("/", { method: "POST", body: new URLSearchParams({ password }) }), process.env.SHOP_PASSWORD);`;
  await shell("sign-in", `belljar run bun -e '${typed}'; belljar close`);
  expect(signedIn).toEqual(["password=opensesame"]);
  expect(readFileSync(join(base, "home/logins/shop/cookies.json"), "utf8")).toBe("[]");
}, 30_000);

test("an assistant's settings", () => {
  const { command, args } = JSON.parse(block("mcpServers")).mcpServers.belljar;
  expect(command).toBe("belljar");
  expect(args.slice(0, 2)).toEqual(["mcp", start]);
});

test("a server", async () => {
  const port = 41_000 + Math.floor(Math.random() * 9_000);
  // As it stands there, but at a port of this test's, and with sites on this computer.
  const at = (text: string) =>
    text
      .replaceAll("8790", String(port))
      .replace("belljar serve &", `belljar serve --port ${port} --private > /dev/null 2>&1 & echo $! > pid`);
  const wait = `until curl -s localhost:${port} > /dev/null; do sleep 0.05; done`;
  const opened = JSON.parse(
    await shell("server", at([block("belljar serve &"), wait, block("-X POST localhost")].join("\n"))),
  );
  expect(Object.keys(opened)).toEqual(
    expect.arrayContaining(["link", "browser", "instructions", "secrets", "page", "until"]),
  );
  const script = 'import { page } from "belljar"; await Bun.write("result.csv", await page.title());';
  const said = await shell(
    "server",
    `echo '${script}' > job.ts\nLINK=${opened.link}\n${block("curl -T job.ts")}`,
  );
  expect(said).toContain('"exit":0');
  expect(said).toContain("News");
  expect(said).toContain("<title>Browser of a room</title>");
  expect((await fetch(`${opened.link}/files/result.csv`)).status).toBe(404);
  await shell("server", "kill $(cat pid)");
}, 30_000);
