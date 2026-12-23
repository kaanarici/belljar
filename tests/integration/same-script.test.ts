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
