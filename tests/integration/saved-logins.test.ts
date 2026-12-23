// SPDX-License-Identifier: Apache-2.0
// Saved logins on a server someone starts themselves, from Python and Go.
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
    const { pathname } = new URL(req.url);
    const signedIn = "login=ada-lovelace; Path=/; Max-Age=3600; HttpOnly";
    if (req.method === "POST")
      return new Response(null, { status: 303, headers: { location: "/account", "set-cookie": signedIn } });
    if (pathname !== "/" && pathname !== "/account") return new Response(null, { status: 404 });
    const cookie = req.headers.get("cookie") ?? "";
    cookies.push(cookie);
    const form = `<form method=post><label>Email <input name=email></label><label>Password <input type=password name=pw></label><button>Sign in</button></form>`;
    if (pathname === "/account" && !cookie)
      return new Response(form, { headers: { "content-type": "text/html" } });
    const headers = { "content-type": "text/html" };
    return new Response("<h1>Account</h1>", {
      headers: cookie ? headers : { ...headers, "set-cookie": signedIn },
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
      env: { ...process.env, BELLJAR_API_KEY: "dev-secret", BELLJAR_HOME: home, ...env },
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
  const crash = async () => {
    daemon.kill("SIGKILL");
    await daemon.exited;
  };
  return { url: JSON.parse(out).url as string, errors: () => errors, crash, [Symbol.asyncDispose]: stop };
}

const PYTHON = `
import os
from belljar import create_browser

site = "${site.url.origin}"
with create_browser() as browser:
    with browser.open(allow=[site], profile="acct") as session:
        session.goto(f"{site}/account")
        if session.profile.is_new:
            session.register_secret("pw", os.environ.get("PW"), allowed_origins=[site])
            session.act({"op": "fill", "target": {"name": "Email"}, "value": "ada@example.com"})
            session.act({"op": "fill", "target": {"name": "Password"}, "secret": "pw"})
            session.act({"op": "click", "target": {"role": "button", "name": "Sign in"}})
            session.save_profile()
`;
const GO = `
site := "${site.url.origin}"
session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{site}, Profile: "acct"})
if err != nil {
	log.Fatal(err)
}
defer session.Close(ctx, "")
if _, err := session.Goto(ctx, site+"/account", nil); err != nil {
	log.Fatal(err)
}
if session.Profile.IsNew() {
	secret := belljar.SecretOptions{AllowedOrigins: []string{site}}
	if _, err := session.RegisterSecret(ctx, "pw", os.Getenv("PW"), secret); err != nil {
		log.Fatal(err)
	}
	for _, step := range []map[string]any{
		{"op": "fill", "target": map[string]any{"name": "Email"}, "value": "ada@example.com"},
		{"op": "fill", "target": map[string]any{"name": "Password"}, "secret": "pw"},
		{"op": "click", "target": map[string]any{"role": "button", "name": "Sign in"}},
	} {
		if _, err := session.Act(ctx, step, nil); err != nil {
			log.Fatal(err)
		}
	}
	if _, err := session.SaveProfile(ctx, belljar.SaveProfileOptions{}); err != nil {
		log.Fatal(err)
	}
}
`;

/** The server is only named in the environment, as for the examples. */
const clientEnv = (url: string) => ({
  ...process.env,
  ...{ BELLJAR_ENDPOINT: url, BELLJAR_API_KEY: "dev-secret", PW: "correct horse" },
  PYTHONPATH: join(repo, "sdks/python/src"),
  GOFLAGS: "-mod=mod",
  GOPROXY: "off",
});
async function run(url: string, cmd: string[], cwd = root): Promise<void> {
  const env = {
    ...clientEnv(url),
  };
  const child = Bun.spawn(cmd, { cwd, env, stdout: "ignore", stderr: "pipe" });
  const stderr = await new Response(child.stderr).text();
  expect([await child.exited, stderr]).toEqual([0, ""]);
}

const REOPEN = `
from belljar import create_browser
with create_browser() as browser:
    with browser.open(allow=["${site.url.origin}"], profile="acct") as session:
        assert not session.profile.is_new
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

test("a Python program saves a login that later sessions and restarted servers open with", async () => {
  cookies.length = 0;
  {
    await using server = await start();
    // Starting a server writes nothing: the folder and its key appear with the first saved login.
    expect(existsSync(profiles)).toBe(false);
    await run(server.url, ["python3", "-c", PYTHON]);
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
  await run(server.url, ["python3", "-c", REOPEN]);
  expect(cookies.at(-1)).toBe("login=ada-lovelace");
}, 90_000);

const goProgram = (body: string) => `package main

import (
\t"context"
\t"log"
\t"os"

\t"github.com/kaanarici/belljar/sdks/go"
)

func main() {
\tctx := context.Background()
\tbrowser := belljar.CreateBrowser(belljar.Options{})
\tdefer browser.Close()
${body}}
`;
test("a Go program saves and reopens a login", async () => {
  cookies.length = 0;
  await using server = await start([], { BELLJAR_HOME: join(root, "go-home") });
  writeFileSync(goExample, goProgram(GO));
  for (let i = 0; i < 2; i++) await run(server.url, ["go", "run", "."], join(root, "go"));
  expect(cookies).toEqual(["", "login=ada-lovelace", "login=ada-lovelace"]);
}, 90_000);

test("a server that also takes a router keeps logins, and nodes that share a folder share them", async () => {
  const shared = ["--profile-dir", join(root, "shared")];
  mkdirSync(join(root, "shared"));
  const router = { BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN: "router-token-0123456789" };
  await using one = await start(shared, router);
  await run(one.url, ["python3", "-c", PYTHON]);
  await using two = await start(shared, router);
  await run(two.url, ["python3", "-c", REOPEN]);
  expect(cookies.at(-1)).toBe("login=ada-lovelace");
}, 90_000);

/** Runs `step` in a session with the login `id`; what it prints, or the reason a login was refused. */
async function visit(url: string, id: string, step: string): Promise<string> {
  const script = `
from belljar import create_browser
from belljar.errors import BelljarHttpError
SITE = "${site.url.origin}"
try:
    with create_browser() as browser:
        with browser.open(allow=[SITE], profile="${id}") as session:
            session.goto(SITE)
            ${step}
except BelljarHttpError as error:
    print(error.reason.removeprefix("profile_"))
`;
  const child = Bun.spawn(["python3", "-c", script], {
    env: clientEnv(url),
    stdout: "pipe",
    stderr: "inherit",
  });
  return (await new Response(child.stdout).text()).trim();
}
const save = (url: string, id: string) => visit(url, id, 'session.save_profile(); print("saved")');
const open = (url: string, id: string) =>
  visit(url, id, 'print("new" if session.profile.is_new else "opened")');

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

test("a key that is not right is named to the caller and the operator, and costs nothing saved", async () => {
  const dir = join(root, "trouble");
  const keyFile = join(root, "trouble-key");
  mkdirSync(dir);
  writeFileSync(keyFile, `${"5a".repeat(32)}\n`, { mode: 0o600 });
  await using server = await start(["--profile-dir", dir, "--profile-key-file", keyFile]);
  await run(server.url, ["python3", "-c", PYTHON]);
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
  await using restarted = await start(["--profile-dir", dir, "--profile-key-file", keyFile]);
  expect(await open(restarted.url, "acct")).toBe("opened");
}, 90_000);

describe("a session that outlives its server", () => {
  const settings = (base: string, name: string): string[] => {
    const dir = join(base, name);
    mkdirSync(dir);
    writeFileSync(join(base, `${name}.key`), `${(name === "a" ? "5a" : "6b").repeat(32)}\n`, { mode: 0o600 });
    return ["--profile-dir", dir, "--profile-key-file", join(base, `${name}.key`)];
  };
  /** A session that stays open while its server changes, and saves when told the next server's address. */
  const hold = (url: string) => {
    const child = Bun.spawn(["python3", "-u", "-c", HOLDING], {
      env: clientEnv(url),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    const output = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let unread = "";
    const line = async (): Promise<string> => {
      while (!unread.includes("\n")) {
        const { value, done } = await output.read();
        if (done) return unread;
        unread += value;
      }
      const end = unread.indexOf("\n");
      const text = unread.slice(0, end);
      unread = unread.slice(end + 1);
      return text;
    };
    return { child, line };
  };
  const HOLDING = `
from belljar import create_browser
from belljar.errors import BelljarHttpError
SITE = "${site.url.origin}"
with create_browser() as browser:
    with browser.open(allow=[SITE], profile="held") as session:
        session.goto(SITE)
        print("ready")
        while input():
            try:
                session.save_profile()
                print("saved")
            except BelljarHttpError as error:
                print(error.reason, error)
`;
  const cases = [
    { name: "a restart with another folder after a crash", other: { principal: false } },
    { name: "a restart for another principal after a crash", other: { principal: true } },
  ];
  test.each(cases)(
    "$name: what it calls saved, the new server opens",
    async ({ other }) => {
      const base = mkdtempSync(join(root, "s-"));
      const [a, b] = [settings(base, "a"), settings(base, "b")];
      const owner = ["--owner-dir", join(base, "o")];
      const first = await start([...owner, ...a], { BELLJAR_HOME: base });
      const port = new URL(first.url).port;
      const session = hold(first.url);
      try {
        expect(await session.line()).toBe("ready");
        session.child.stdin.write("before\n");
        expect(await session.line()).toBe("saved");
        await first.crash();
        const next = other.principal ? a : b;
        const env = {
          BELLJAR_HOME: base,
          ...(other.principal ? { BELLJAR_DAEMON_PRINCIPAL: "someone" } : {}),
        };
        await using second = await start([...owner, "--port", port, ...next], env);
        expect(second.url).toBe(first.url);
        session.child.stdin.write("moved\n");
        const said = await session.line();
        expect([said, await open(second.url, "held")]).toEqual([
          expect.stringMatching(/profile_other_server.*Open a new session/),
          "new",
        ]);
        // A new session on the same server saves and opens.
        expect(await save(second.url, "fresh")).toBe("saved");
        expect(await open(second.url, "fresh")).toBe("opened");
        // Back where it started, the same session saves again.
        await second.crash();
        await using third = await start([...owner, "--port", port, ...a], { BELLJAR_HOME: base });
        session.child.stdin.write("back\n");
        expect(await session.line()).toBe("saved");
        expect(await open(third.url, "held")).toBe("opened");
        session.child.stdin.write("\n");
        await session.child.exited;
      } finally {
        session.child.kill();
        await first[Symbol.asyncDispose]();
      }
    },
    90_000,
  );
});

describe("a save that would sign nobody in", () => {
  test("is refused in each client, and the login saved before still opens", async () => {
    const base = mkdtempSync(join(root, "bad-"));
    await using server = await start([], { BELLJAR_HOME: base });
    expect(await save(server.url, "acct")).toBe("saved");
    const partial = site.url.host;
    const attempt = (origin: string, id = "acct") =>
      visit(server.url, id, `session.save_profile(allowed_origins=["${origin}"]); print("saved")`);
    for (const origin of [partial, "example.com", "ftp://example.com", "https://*.example.com"])
      expect([origin, await attempt(origin)]).toEqual([origin, "invalid_origin"]);
    // A full address the session holds nothing for.
    expect(await attempt("https://elsewhere.test")).toBe("empty");
    expect(await attempt("https://elsewhere.test", "other")).toBe("empty");

    const refused = async (cmd: string[], cwd = root) => {
      const child = Bun.spawn(cmd, { cwd, env: clientEnv(server.url), stdout: "ignore", stderr: "pipe" });
      const stderr = await new Response(child.stderr).text();
      expect([await child.exited, stderr]).toEqual([1, expect.stringContaining("is not a full address")]);
    };
    const python = PYTHON.replace('"acct"', '"partial"');
    await refused([
      "python3",
      "-c",
      python.replace("save_profile()", `save_profile(allowed_origins=["${partial}"])`),
    ]);
    const go = GO.replace('"acct"', '"partial"');
    const bad = go.replace(
      "SaveProfileOptions{}",
      `SaveProfileOptions{AllowedOrigins: []string{"${partial}"}}`,
    );
    writeFileSync(goExample, goProgram(bad));
    await refused(["go", "run", "."], join(root, "go"));

    cookies.length = 0;
    expect(await open(server.url, "acct")).toBe("opened");
    expect(cookies).toEqual(["login=ada-lovelace"]);
  }, 90_000);

  test("before any page was visited says so", async () => {
    await using server = await start([], { BELLJAR_HOME: mkdtempSync(join(root, "early-")) });
    const early = `
from belljar import create_browser
with create_browser() as browser:
    with browser.open(allow=["${site.url.origin}"], profile="acct") as session:
        session.save_profile()
`;
    await expect(run(server.url, ["python3", "-c", early])).rejects.toThrow(
      "Open the site and sign in first",
    );
  }, 60_000);
});
