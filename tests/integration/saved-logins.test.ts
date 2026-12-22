// SPDX-License-Identifier: Apache-2.0
// Saved logins on a server someone starts themselves, by running the README examples as they are printed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const cli = join(repo, "packages/cli/src/cli.ts");
// Short, because the session helpers put unix sockets under it.
const root = mkdtempSync("/tmp/bj-logins-");
const home = join(root, "home");
const profiles = join(home, "profiles");

const cookies: string[] = [];
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname !== "/") return new Response(null, { status: 404 });
    const cookie = req.headers.get("cookie") ?? "";
    cookies.push(cookie);
    const headers = { "content-type": "text/html" };
    return new Response("<h1>Account</h1>", {
      headers: cookie ? headers : { ...headers, "set-cookie": "login=ada-lovelace; Max-Age=3600; HttpOnly" },
    });
  },
});
afterAll(() => {
  site.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function start(args: string[] = [], env: Record<string, string> = {}) {
  const daemon = Bun.spawn(
    [process.execPath, cli, "daemon", "--port", "0", "--allow-loopback-egress", ...args],
    {
      env: { ...process.env, BELLJAR_DAEMON_API_KEY: "dev-secret", BELLJAR_HOME: home, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let errors = "";
  void (async () => {
    for await (const chunk of daemon.stderr) errors += new TextDecoder().decode(chunk);
  })();
  let out = "";
  for await (const chunk of daemon.stdout) {
    out += new TextDecoder().decode(chunk);
    if (out.includes("\n")) break;
  }
  const stop = async () => {
    daemon.kill("SIGTERM");
    await daemon.exited;
  };
  return { url: JSON.parse(out).url as string, errors: () => errors, [Symbol.asyncDispose]: stop };
}

/** The first block in `language` of an SDK's README that talks to a server, aimed at this test's server and site. */
function example(sdk: string, language: string, url: string): string {
  const readme = readFileSync(join(repo, "sdks", sdk, "README.md"), "utf8");
  const blocks = [...readme.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``, "g"))].map(
    (m) => m[1] ?? "",
  );
  const block = blocks.find((text) => text.includes("http://127.0.0.1:8790"));
  if (!block) throw new Error(`${sdk}: no server example`);
  return block.replaceAll("http://127.0.0.1:8790", url).replaceAll("https://example.com", site.url.origin);
}

async function run(cmd: string[], cwd = root): Promise<void> {
  const env = {
    ...process.env,
    PYTHONPATH: join(repo, "sdks/python/src"),
    GOFLAGS: "-mod=mod",
    GOPROXY: "off",
  };
  const child = Bun.spawn(cmd, { cwd, env, stdout: "ignore", stderr: "pipe" });
  const stderr = await new Response(child.stderr).text();
  expect([await child.exited, stderr]).toEqual([0, ""]);
}

const reopen = (url: string) => `
from belljar import ProfileOptions, create_browser
with create_browser(endpoint="${url}", api_key="dev-secret") as browser:
    saved = ProfileOptions(profile_id="acct", allowed_origins=["${site.url.origin}"])
    with browser.open(allow=["${site.url.origin}"], profile=saved) as session:
        session.goto("${site.url.origin}")
`;

let goExample = "";
beforeAll(async () => {
  mkdirSync(join(root, "go"));
  writeFileSync(
    join(root, "go/go.mod"),
    `module example\n\ngo 1.22\n\nrequire github.com/kaanarici/belljar/sdks/go v0.0.0\n\nreplace github.com/kaanarici/belljar/sdks/go => ${join(repo, "sdks/go")}\n`,
  );
  goExample = join(root, "go/main.go");
});

test("the Python README example saves a login that later sessions and restarted servers open with", async () => {
  cookies.length = 0;
  {
    await using server = await start();
    // Starting a server writes nothing: the folder and its key appear with the first saved login.
    expect(existsSync(profiles)).toBe(false);
    await run(["python3", "-c", example("python", "python", server.url)]);
    expect(cookies).toEqual(["", "login=ada-lovelace"]);
  }
  const files = readdirSync(profiles);
  expect(files).toContain("master.key");
  expect(statSync(profiles).mode & 0o777).toBe(0o700);
  for (const file of files) {
    expect([file, statSync(join(profiles, file)).mode & 0o777]).toEqual([file, 0o600]);
    expect(readFileSync(join(profiles, file), "utf8")).not.toContain("ada-lovelace");
  }
  // Another server on the same host, whose sessions run in helpers that each open the folder themselves.
  await using server = await start(["--owner-dir", join(root, "o")]);
  await run(["python3", "-c", reopen(server.url)]);
  expect(cookies.at(-1)).toBe("login=ada-lovelace");
}, 90_000);

test("the Go README example saves and reopens a login", async () => {
  cookies.length = 0;
  await using server = await start([], { BELLJAR_HOME: join(root, "go-home") });
  writeFileSync(
    goExample,
    `package main\n\nimport (\n\t"context"\n\t"fmt"\n\t"log"\n\t"strings"\n\n\t"github.com/kaanarici/belljar/sdks/go"\n)\n\nfunc main() {\nctx := context.Background()\n${example("go", "go", server.url)}}\n`,
  );
  await run(["go", "run", "."], join(root, "go"));
  expect(cookies).toEqual(["", "login=ada-lovelace"]);
}, 90_000);

test("a server that also takes a router keeps logins, and nodes that share a folder share them", async () => {
  const shared = ["--profile-dir", join(root, "shared")];
  mkdirSync(join(root, "shared"));
  const router = { BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN: "router-token-0123456789" };
  await using one = await start(shared, router);
  await run(["python3", "-c", example("python", "python", one.url)]);
  await using two = await start(shared, router);
  await run(["python3", "-c", reopen(two.url)]);
  expect(cookies.at(-1)).toBe("login=ada-lovelace");
}, 90_000);

/** Runs `step` in a new session; `done`, or the reason a login was refused. */
async function visit(url: string, options: string, step: string, done: string): Promise<string> {
  const script = `
from belljar import ProfileOptions, create_browser
from belljar.errors import BelljarHttpError
SITE = "${site.url.origin}"
try:
    with create_browser(endpoint="${url}", api_key="dev-secret") as browser:
        with browser.open(allow=[SITE]${options}) as session:
            session.goto(SITE)
            ${step}
    print("${done}")
except BelljarHttpError as error:
    print(str(error).split("profile_")[1].split(" ")[0])
`;
  const env = { ...process.env, PYTHONPATH: join(repo, "sdks/python/src") };
  const child = Bun.spawn(["python3", "-c", script], { env, stdout: "pipe", stderr: "inherit" });
  return (await new Response(child.stdout).text()).trim();
}
const save = (url: string, id: string) =>
  visit(url, "", `session.save_profile("${id}", allowed_origins=[SITE])`, "saved");
const open = (url: string, id: string) =>
  visit(url, `, profile=ProfileOptions(profile_id="${id}", allowed_origins=[SITE])`, "pass", "opened");

describe("a server that said a login was saved opens it after a restart", () => {
  const cases: Array<{
    name: string;
    /** On a disk that can be taken away, or where the server keeps them by itself. */
    place: "disk" | "home";
    startsWithout?: true;
    takeAway: (disk: string) => void;
    whileGone: string;
  }> = [
    {
      name: "though the disk was gone for a while",
      place: "disk",
      takeAway: (d) => renameSync(d, `${d}-gone`),
      whileGone: "folder_missing",
    },
    {
      name: "though the disk came after the server",
      place: "disk",
      startsWithout: true,
      takeAway: (d) => renameSync(d, `${d}-gone`),
      whileGone: "folder_missing",
    },
    {
      name: "though the folder was deleted under it",
      place: "home",
      takeAway: (d) => rmSync(d, { recursive: true }),
      whileGone: "saved",
    },
  ];
  test.each(cases)(
    "$name",
    async ({ name, place, startsWithout, takeAway, whileGone }) => {
      const base = mkdtempSync(join(root, "case-"));
      const disk = join(base, place === "disk" ? "disk" : "profiles");
      if (place === "disk") mkdirSync(join(disk, "logins"), { recursive: true });
      const begin = () =>
        start(place === "disk" ? ["--profile-dir", join(disk, "logins")] : [], { BELLJAR_HOME: base });
      const claimed = new Set<string>();
      const claim = async (url: string, id: string) => {
        const said = await save(url, id);
        if (said === "saved") claimed.add(id);
        return said;
      };
      {
        await using before = await begin();
        expect(await claim(before.url, "first")).toBe("saved");
        if (startsWithout) takeAway(disk);
      }
      {
        await using server = await begin();
        if (!startsWithout) {
          expect(await open(server.url, "first")).toBe("opened");
          takeAway(disk);
          // Deleted for good, not away.
          if (place === "home") claimed.delete("first");
        }
        expect([name, await claim(server.url, "while-gone")]).toEqual([name, whileGone]);
        if (existsSync(`${disk}-gone`)) {
          // What a mount does to anything written in its place meanwhile.
          rmSync(disk, { recursive: true, force: true });
          renameSync(`${disk}-gone`, disk);
        }
        expect(await claim(server.url, "after")).toBe("saved");
      }
      await using restarted = await begin();
      for (const id of claimed) expect([id, await open(restarted.url, id)]).toEqual([id, "opened"]);
    },
    90_000,
  );
});

test("one login that no longer opens is named to the caller and the operator, and the others still open", async () => {
  const base = mkdtempSync(join(root, "one-"));
  await using server = await start([], { BELLJAR_HOME: base });
  expect(await save(server.url, "good")).toBe("saved");
  const good = readdirSync(join(base, "profiles"));
  expect(await save(server.url, "bad")).toBe("saved");
  const bad = join(
    base,
    "profiles",
    readdirSync(join(base, "profiles")).find((n) => !good.includes(n)) as string,
  );
  const record = JSON.parse(readFileSync(bad, "utf8"));
  writeFileSync(bad, JSON.stringify({ ...record, authTag: Buffer.alloc(16).toString("base64") }));
  expect(await open(server.url, "bad")).toBe("login_damaged");
  expect(server.errors()).toContain(bad);
  expect(await open(server.url, "good")).toBe("opened");
}, 60_000);

test("a key or a lock that is not right is named to the caller and the operator, and costs nothing saved", async () => {
  const dir = join(root, "trouble");
  const keyFile = join(root, "trouble-key");
  mkdirSync(dir);
  writeFileSync(keyFile, `${"5a".repeat(32)}\n`, { mode: 0o600 });
  await using server = await start(["--profile-dir", dir, "--profile-key-file", keyFile]);
  await run(["python3", "-c", example("python", "python", server.url)]);
  const login = join(dir, readdirSync(dir).find((name) => name.endsWith(".json")) as string);
  const saved = readFileSync(login);
  const key = readFileSync(keyFile);
  for (const [damage, reason] of [
    [() => rmSync(keyFile), "key_missing"],
    [() => writeFileSync(keyFile, ""), "key_damaged"],
    [() => writeFileSync(keyFile, "0".repeat(64)), "key_wrong"],
  ] as const) {
    damage();
    await using restarted = await start(["--profile-dir", dir, "--profile-key-file", keyFile]);
    expect(await open(restarted.url, "acct")).toBe(reason);
    expect(restarted.errors()).toContain(keyFile);
    expect(readFileSync(login).equals(saved)).toBe(true);
  }
  writeFileSync(keyFile, key);

  // While another process is at work on this login, the server still answers everyone else.
  const holder = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60_000)"]);
  await Bun.sleep(50);
  writeFileSync(`${login}.lock`, JSON.stringify({ token: "held", pid: holder.pid, createdAtMs: Date.now() }));
  try {
    const saving = Bun.spawn(["python3", "-c", example("python", "python", server.url)], {
      env: { ...process.env, PYTHONPATH: join(repo, "sdks/python/src") },
      stderr: "pipe",
    });
    let slowest = 0;
    while (saving.exitCode === null) {
      const began = performance.now();
      await fetch(`${server.url}/healthz`);
      slowest = Math.max(slowest, performance.now() - began);
      await Bun.sleep(20);
    }
    expect(await new Response(saving.stderr).text()).toContain("profile_busy");
    expect(slowest).toBeLessThan(2_000);
  } finally {
    holder.kill();
  }
}, 90_000);
