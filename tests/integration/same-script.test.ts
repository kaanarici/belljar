// SPDX-License-Identifier: Apache-2.0
// One script for each client, run twice: on this machine and against a server. Only its environment differs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { until } from "../../packages/daemon/test/harness.ts";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "packages/cli/src/cli.ts");
const PW = "correct horse battery";
const KEY = "belljar_sk_same_script";
const FILES: Record<string, string> = { "report.csv": "a,b\n1,2\n", "totals.csv": "total\n3\n" };
const EXPECTED = `signed in: Signed in as ada
not set: true
first time: true
too early: Nothing was saved: the session is on a blank page. Open the site and sign in first
next time: false Signed in as ada
not given: upload_path_refused
uploaded: resume.pdf 9
downloaded: report.csv 8
downloaded: totals.csv 8
`;

const page = (title: string, body = "") =>
  new Response(`<!doctype html><title>${title}</title>${body}`, { headers: { "content-type": "text/html" } });
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/login" && req.method === "POST") {
      const given = (await req.formData()).get("password") === PW;
      const headers = {
        location: "/account",
        "set-cookie": `sid=${given ? "ada" : "nobody"}; Path=/; HttpOnly`,
      };
      return new Response(null, { status: 303, headers });
    }
    if (pathname === "/login")
      return page(
        "Sign in",
        `<form method=post><label>User <input name=user></label><label>Password <input type=password name=password></label><button>Sign in</button></form>`,
      );
    if (pathname === "/account")
      return page(req.headers.get("cookie")?.includes("sid=ada") ? "Signed in as ada" : "Signed out");
    if (pathname === "/files")
      return page(
        "Files",
        `<input type=file onchange="document.title = files[0].name + ' ' + files[0].size">
        <a href="/report.csv">Get CSV</a> <a href="/totals.csv">Get totals</a>`,
      );
    const file = FILES[pathname.slice(1)];
    const headers = { "content-disposition": `attachment; filename="${pathname.slice(1)}"` };
    return file ? new Response(file, { headers }) : new Response("no", { status: 404 });
  },
});

const root = mkdtempSync(join(tmpdir(), "belljar-same-"));
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("BELLJAR_")),
);
let server: ChildProcess;
let remote: Record<string, string>;
let go = "";

beforeAll(async () => {
  go = join(root, "jobs");
  const built = spawnSync("go", ["build", "-o", go, "./testdata/samescript"], {
    cwd: join(ROOT, "sdks/go"),
    encoding: "utf8",
  });
  if (built.status !== 0) throw new Error(built.stderr);
  const locator = join(root, "server.json");
  // As the docs say to start one. The site is on this machine, which a server has to be told to allow.
  const args = [CLI, "daemon", "--port", "0", "--allow-loopback-egress", "--locator-file", locator];
  const env = { ...clean, BELLJAR_API_KEY: KEY, BELLJAR_HOME: join(root, "server") };
  server = spawn(process.execPath, args, { env, stdio: "ignore" });
  await until(() => existsSync(locator), 20_000);
  remote = { BELLJAR_ENDPOINT: JSON.parse(readFileSync(locator, "utf8")).url, BELLJAR_API_KEY: KEY };
}, 180_000);
afterAll(async () => {
  server?.kill();
  site.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const here = join(import.meta.dir, "same-script");
const CLIENTS: [string, () => string[], Record<string, string>][] = [
  ["TypeScript", () => [process.execPath, join(here, "jobs.ts")], {}],
  ["Python", () => ["python3", "-B", join(here, "jobs.py")], { PYTHONPATH: join(ROOT, "sdks/python/src") }],
  ["Go", () => [go], {}],
];

describe.each(CLIENTS)("%s", (name, command, more) => {
  for (const where of ["on this machine", "on a server"])
    test(`signs in, stays signed in and moves files ${where}`, async () => {
      const dir = join(root, `${name} ${where}`);
      const [home, out, resume] = ["home", "out", "resume.pdf"].map((one) => join(dir, one)) as [
        string,
        string,
        string,
      ];
      mkdirSync(out, { recursive: true });
      writeFileSync(resume, "my resume");
      const env = {
        ...clean,
        ...more,
        ...(where === "on a server" ? remote : {}),
        ...{ SITE: site.url.origin, ACCOUNT: `acct-${name}`, PW, RESUME: resume, OUT: out },
        ...{ BELLJAR_HOME: home, BELLJAR_DAEMON_IDLE_MS: "1000" },
      };
      const run = Bun.spawn(command(), { env, stdout: "pipe", stderr: "pipe" });
      const [said, wrong] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
      ]);
      expect([said, wrong]).toEqual([EXPECTED, ""]);
      expect(
        readdirSync(out)
          .sort()
          .map((file) => [file, readFileSync(join(out, file), "utf8")]),
      ).toEqual(Object.entries(FILES));
      // The login stays where the browser ran.
      expect(existsSync(join(home, "profiles", "master.key"))).toBe(where === "on this machine");
    }, 90_000);
});

describe("a login saved in one place is there in the others", () => {
  const origin = site.url.origin;
  for (const where of ["on this machine", "on a server"])
    test(`from the shell to MCP and back ${where}`, async () => {
      const env = {
        ...clean,
        ...(where === "on a server" ? remote : {}),
        ...{ BELLJAR_HOME: join(root, `shell ${where}`), BELLJAR_DAEMON_IDLE_MS: "1000", APP_PW: PW },
      };
      const secrets = join(root, "secrets.json");
      const pw = { name: "pw", env: "APP_PW", allowedOrigins: [origin] };
      writeFileSync(secrets, JSON.stringify({ secrets: [pw] }), { mode: 0o600 });
      const shell = async (...args: string[]) => {
        const run = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
        const said = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
        return said.join("");
      };
      const names = [`shell-${where}`, `agent-${where}`].map((name) => name.replaceAll(" ", "-"));
      const [mine = "", agents = ""] = names;

      const opened = await shell(
        ...["browse", "open", `${origin}/login`, "--profile", mine, "--secrets-file", secrets],
      );
      expect(opened).toContain(
        `Nothing is saved as "${mine}" yet. Sign in, then: belljar browse save-profile`,
      );
      expect(await shell("browse", "save-profile")).toContain("Nothing was saved");
      await shell("browse", "fill", "--name", "User", "ada");
      await shell("browse", "fill", "--name", "Password", "--secret", "pw");
      await shell("browse", "click", "--name", "Sign in");
      expect(await shell("browse", "save-profile")).toContain(`Saved the login of ${origin} as "${mine}"`);
      await shell("browse", "close");
      expect(await shell("browse", "save-profile")).toContain("No active session");
      const again = await shell("browse", "open", `${origin}/account`, "--profile", mine);
      expect(again).not.toContain("Nothing is saved");
      expect(await shell("browse", "snapshot")).toContain("Signed in as ada");
      await shell("browse", "close");

      const flags = ["--allow", origin, "--allow-loopback-egress", "--secrets-file", secrets];
      const mcp = Bun.spawn([process.execPath, CLI, "mcp", ...flags], { env, stdin: "pipe", stdout: "pipe" });
      const lines = mcp.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let rest = "";
      const call = async (name: string, args: object) => {
        const params = { name, arguments: args };
        mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`);
        mcp.stdin.flush();
        for (;;) {
          const end = rest.indexOf("\n");
          if (end < 0) {
            const { value, done } = await lines.read();
            if (done) throw new Error("mcp ended");
            rest += value;
            continue;
          }
          const message = JSON.parse(rest.slice(0, end));
          rest = rest.slice(end + 1);
          if (message.id === 1) return JSON.parse(message.result.content[0].text);
        }
      };
      try {
        const kept = await call("browser_open", { url: `${origin}/account`, profile: mine });
        expect(kept).toMatchObject({ title: "Signed in as ada", profile: { name: mine, isNew: false } });
        const { sessionId, profile } = await call("browser_open", {
          url: `${origin}/login`,
          profile: agents,
        });
        expect(profile).toEqual({ name: agents, isNew: true });
        const steps = [{ op: "fill", target: { name: "User" }, value: "ada" }];
        await call("browser_act", { sessionId, steps });
        await call("browser_fill_secret", {
          ...{ sessionId, target: { name: "Password" }, secret: "pw", submit: true },
        });
        expect(await call("browser_save_profile", { sessionId })).toMatchObject({
          profile: agents,
          version: 1,
        });
        const bare = await call("browser_open", { url: `${origin}/account` });
        expect((await call("browser_save_profile", { sessionId: bare.sessionId })).error.message).toContain(
          "pass profile, a name, to browser_open",
        );
      } finally {
        mcp.stdin.end();
        await mcp.exited;
      }
      await shell("browse", "open", `${origin}/account`, "--profile", agents);
      expect(await shell("browse", "snapshot")).toContain("Signed in as ada");
      await shell("browse", "close");
      if (where === "on this machine") {
        // One page, and gone: with the login, and never as if there were one.
        expect(await shell("open", `${origin}/account`, "--profile", mine)).toContain("Signed in as ada");
        expect(await shell("open", `${origin}/account`, "--profile", "typo")).toContain(
          'Nothing is saved as "typo"',
        );
      }
    }, 120_000);
});
