// SPDX-License-Identifier: Apache-2.0
// Saved logins on a server someone starts themselves, by running the README examples as they are printed.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
      headers: cookie ? headers : { ...headers, "set-cookie": "login=ada; Max-Age=3600; HttpOnly" },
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
      stderr: "ignore",
    },
  );
  let out = "";
  for await (const chunk of daemon.stdout) {
    out += new TextDecoder().decode(chunk);
    if (out.includes("\n")) break;
  }
  const stop = async () => {
    daemon.kill("SIGTERM");
    await daemon.exited;
  };
  return { url: JSON.parse(out).url as string, [Symbol.asyncDispose]: stop };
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
    expect(cookies).toEqual(["", "login=ada"]);
  }
  const files = readdirSync(profiles);
  expect(files).toContain("master.key");
  expect(statSync(profiles).mode & 0o777).toBe(0o700);
  for (const file of files) {
    expect([file, statSync(join(profiles, file)).mode & 0o777]).toEqual([file, 0o600]);
    expect(readFileSync(join(profiles, file), "utf8")).not.toContain("ada");
  }
  // Another server on the same host, whose sessions run in helpers that each open the folder themselves.
  await using server = await start(["--owner-dir", join(root, "o")]);
  await run(["python3", "-c", reopen(server.url)]);
  expect(cookies.at(-1)).toBe("login=ada");
}, 90_000);

test("the Go README example saves and reopens a login", async () => {
  cookies.length = 0;
  await using server = await start([], { BELLJAR_HOME: join(root, "go-home") });
  writeFileSync(
    goExample,
    `package main\n\nimport (\n\t"context"\n\t"fmt"\n\t"log"\n\n\t"github.com/kaanarici/belljar/sdks/go"\n)\n\nfunc main() {\nctx := context.Background()\n${example("go", "go", server.url)}}\n`,
  );
  await run(["go", "run", "."], join(root, "go"));
  expect(cookies).toEqual(["", "login=ada"]);
}, 90_000);

test("behind a router, saved logins stay off until a folder is chosen", async () => {
  const reasonOn = async (args: string[]) => {
    await using server = await start(args, {
      BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN: "router-token-0123456789",
    });
    const res = await fetch(`${server.url}/v1/leases`, {
      method: "POST",
      headers: {
        authorization: "Bearer dev-secret",
        "content-type": "application/json",
        "idempotency-key": "k",
      },
      body: JSON.stringify({ ttlMs: 10_000, profileId: "never-saved" }),
    });
    return ((await res.json()) as { error: { reason: string } }).error.reason;
  };
  expect(await reasonOn([])).toBe("profile_store_unavailable");
  expect(await reasonOn(["--profile-dir", join(root, "shared")])).toBe("profile_not_found");
}, 60_000);

test("processes that race to create the key all get the same one", async () => {
  const keyFile = join(root, "race/master.key");
  const script = `import { loadOrCreateProfileKey } from ${JSON.stringify(join(repo, "packages/daemon/src/profile-dir.ts"))};
    console.log(Buffer.from(loadOrCreateProfileKey(${JSON.stringify(keyFile)}).key).toString("hex"));`;
  const keys = await Promise.all(
    Array.from({ length: 8 }, () => new Response(Bun.spawn([process.execPath, "-e", script]).stdout).text()),
  );
  expect(new Set(keys).size).toBe(1);
  expect(keys[0]).toMatch(/^[0-9a-f]{64}\n$/);
  expect(readdirSync(join(root, "race"))).toEqual(["master.key"]);
}, 30_000);
