// SPDX-License-Identifier: Apache-2.0
// What new users tripped over in their first ten minutes with the README.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createBrowser } from "@belljar/sdk";
import { startShop } from "../../examples/shop.ts";
import { spawned } from "../../packages/cli/test/cli-harness.ts";

const repo = resolve(import.meta.dir, "../..");
// Short, because Chrome keeps a socket below it.
const root = mkdtempSync("/tmp/bj-ten-");
const shop = startShop();
const site = `http://127.0.0.1:${shop.port}`;
const homes: Record<string, string>[] = [];
/** A user of their own, with a private server of their own. */
function user(name: string): Record<string, string> {
  const env = {
    BELLJAR_HOME: join(root, name),
    BELLJAR_RUNTIME_DIR: join(root, name, "run"),
    BELLJAR_ENDPOINT: "",
    BELLJAR_API_KEY: "",
    BELLJAR_BIN: "",
    PYTHONPATH: join(repo, "sdks/python/src"),
  };
  homes.push(env);
  return env;
}
afterAll(async () => {
  await Promise.all(homes.map((env) => spawned(["daemon", "stop"], env)));
  shop.stop(true);
  rmSync(root, { recursive: true, force: true });
}, 60_000);

async function program(command: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(command, {
    ...{ cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" },
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}
const python = (code: string, env: Record<string, string>) =>
  program(["python3", "-B", "-c", `import os\nfrom belljar import create_browser\n${code}`], root, env);

const GO = join(root, "go");
mkdirSync(GO);
writeFileSync(
  join(GO, "go.mod"),
  `module ten\n\ngo 1.25\n\nrequire github.com/kaanarici/belljar/sdks/go v0.0.0\n\nreplace github.com/kaanarici/belljar/sdks/go => ${join(repo, "sdks/go")}\n`,
);
writeFileSync(
  join(GO, "main.go"),
  `package main

import (
	"context"
	"fmt"

	belljar "github.com/kaanarici/belljar/sdks/go"
)

func main() {
	browser := belljar.CreateBrowser(belljar.Options{})
	defer browser.Close()
	_, err := browser.Open(context.Background(), belljar.OpenOptions{Allow: []string{"${site}"}})
	fmt.Println(err)
}
`,
);

test("one command adds the SDK to a project outside the clone, and again after an update", async () => {
  // Bun looks for a package.json further up, so there is one that must stay as it is.
  const outer = join(root, "outer");
  mkdirSync(outer);
  writeFileSync(join(outer, "package.json"), "{}\n");
  const project = join(outer, "my project");
  const env = { BUN_INSTALL_CACHE_DIR: join(root, "cache") };
  for (const _ of ["first", "again"]) {
    const { code, err } = await program([process.execPath, "run", "add-to", project], repo, env);
    expect([code, code === 0 ? "" : err]).toEqual([0, ""]);
  }
  expect(readFileSync(join(outer, "package.json"), "utf8")).toBe("{}\n");
  writeFileSync(
    join(project, "first.ts"),
    `import { createBrowser } from "@belljar/sdk";
await using browser = createBrowser();
await using session = await browser.open({ allow: ["${site}"] });
await session.goto("${site}");
console.log((await session.snapshot()).tree);
console.log(import.meta.resolve("@belljar/sdk"));`,
  );
  const { out, err, code } = await program([process.execPath, "first.ts"], project, env);
  expect([code, err]).toEqual([0, ""]);
  expect(out).toContain('page "Practice shop"');
  // Not the sources of the clone.
  expect(out).toContain("/@belljar/sdk/dist/index.js");
}, 90_000);

test("a variable that the running server does not follow is refused, in every client", async () => {
  const env = user("settings");
  expect((await spawned(["browse", "open", site], env)).code).toBe(0);
  const mine = join(root, "my-logins");
  mkdirSync(mine);
  const more = { ...env, BELLJAR_PROFILE_DIR: mine };
  const said = await Promise.all([
    spawned(["browse", "open", site, "--session", "b"], more).then((ran) => ran.stderr),
    python(`create_browser().open(allow=["${site}"], profile="acct")`, more).then((ran) => ran.err),
    program(["go", "run", "."], GO, more).then((ran) => ran.out + ran.err),
  ]);
  for (const words of said) {
    expect(words).toContain("was started without this BELLJAR_PROFILE_DIR, so it would ignore it");
    expect(words).toContain('"belljar daemon stop"');
  }
  // What is open already goes on, and can be closed.
  expect((await spawned(["browse", "close"], more)).code).toBe(0);

  // One that was started with it follows it, also when it is written as a relative path.
  await spawned(["daemon", "stop"], env);
  const save = `
with create_browser() as browser, browser.open(allow=["${site}"], profile="acct") as session:
    session.goto("${site}")
    session.act({"op": "eval", "fn": "() => localStorage.setItem('login', 'ada')"})
    session.save_profile()`;
  expect(await python(save, { ...more, BELLJAR_PROFILE_DIR: "my-logins" })).toMatchObject({
    code: 0,
    err: "",
  });
  expect(await python(save, more)).toMatchObject({ code: 0, err: "" });
  expect(existsSync(join(mine, "master.key"))).toBe(true);
}, 120_000);

test("a private server says itself what is wrong with its logins", async () => {
  const missing = join(root, "not-there");
  const env = { ...user("log"), BELLJAR_PROFILE_DIR: missing };
  const inPython = await python(`create_browser().open(allow=["${site}"], profile="acct")`, env);
  const inShell = await spawned(["browse", "open", site, "--profile", "acct"], env);
  for (const words of [inPython.err, inShell.stderr])
    expect(words).toContain(`Saved logins (folder_missing): ${missing} is not there`);
}, 60_000);

test("a private server that cannot start says why", async () => {
  const env = { ...user("start"), BELLJAR_PROFILE_KEY: "short" };
  const { code, stderr } = await spawned(["browse", "open", site], env);
  expect([code, stderr]).toEqual([
    expect.any(Number),
    expect.stringContaining("BELLJAR_PROFILE_KEY is not 32 bytes in hex or base64"),
  ]);
  expect(code).not.toBe(0);
}, 60_000);

test("Python goes on after its private server was stopped", async () => {
  const env = user("stopped");
  const stop = `subprocess.run(["${process.execPath}", "${repo}/packages/cli/src/cli.ts", "daemon", "stop"], check=True, capture_output=True)`;
  const { out, err, code } = await python(
    `import subprocess
browser = create_browser()
session = browser.open(allow=["${site}"])
${stop}
try:
    session.snapshot()
except Exception as error:
    print(type(error).__name__, error.code, error)
session.close()
with browser.open(allow=["${site}"]) as another:
    another.goto("${site}")
    print(another.snapshot()["tree"].splitlines()[0])
    ${stop}
browser.close()
print("closed")`,
    env,
  );
  expect([code, err]).toEqual([0, ""]);
  const [gone = "", page, closed] = out.trim().split("\n");
  expect(gone).toMatch(
    /lease_lost The Belljar server at \S+ is gone, so this session ended\. Open a new one$/,
  );
  expect([page, closed]).toEqual([`page "Practice shop" (${site}/)`, "closed"]);
}, 90_000);

test("a selector that finds nothing is an error, and a list of nothing is a list", async () => {
  const env = user("text");
  const text = (...args: string[]) => spawned(["browse", "text", ...args], env);
  expect((await spawned(["browse", "open", site], env)).code).toBe(0);
  const none = await text("#nothing");
  expect([none.code, none.stdout]).toEqual([1, ""]);
  expect(none.stderr).toContain("Nothing on the page matches the CSS selector #nothing");
  expect(none.stderr).toContain('"belljar browse snapshot"');
  expect(await text("#nothing", "--all")).toMatchObject({ code: 0, stdout: "[]\n" });
  expect(await text("h1")).toMatchObject({ code: 0, stdout: "Practice shop\n" });
}, 60_000);

describe("a name that DNS does not find", () => {
  const LOST = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  const open = async (answers: (() => Promise<unknown>)[]) => {
    const asked = spyOn(dns, "lookup").mockImplementation((() =>
      (answers.shift() ?? answers[0])?.()) as never);
    try {
      await using browser = createBrowser({ warmPoolSize: 0 });
      const reply = await browser.fetch("http://shop.test/", { allowedOrigins: ["http://shop.test"] }).then(
        () => "",
        (error: Error) => error.message,
      );
      return { reply, count: asked.mock.calls.length };
    } finally {
      asked.mockRestore();
    }
  };
  test("is asked about once more, and then said to be not found, not to be nowhere", async () => {
    const no = () => Promise.reject(LOST);
    const { reply, count } = await open([no, no]);
    expect([reply, count]).toEqual([
      expect.stringContaining("DNS found no address for shop.test, asked twice"),
      2,
    ]);
    expect(reply).toContain("If both are right, try again");
  });
  test("is gone to when the second answer has it", async () => {
    // Refused for what the answer says, so it was used.
    const { reply, count } = await open([
      () => Promise.reject(LOST),
      async () => [{ address: "10.0.0.1", family: 4 }],
    ]);
    expect([reply, count]).toEqual([expect.stringContaining("ssrf_private_ip_blocked"), 2]);
  });
});
