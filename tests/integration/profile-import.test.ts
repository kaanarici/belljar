// SPDX-License-Identifier: Apache-2.0
// `belljar profile import`: a login of somebody's own Chrome opens a session that is signed in.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "@belljar/cli";
import { isProcessAlive } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createPipeTransport, inspectChromeBinary, QuietCdpClient } from "@belljar/engine";
import { launchChrome } from "@belljar/engine/internal";
import { LoginFolder } from "@belljar/runtime";
import { createBrowser } from "@belljar/sdk";

const dir = mkdtempSync(join(tmpdir(), "belljar-import-"));
const cookies: Record<string, string[]> = {
  "/alice": ["sid=signed_in_alice; HttpOnly; Max-Age=3600; SameSite=Lax", "csrf=until_chrome_closes"],
  "/bob": ["sid=signed_in_bob; HttpOnly; Max-Age=3600; SameSite=Lax", "theme=dark; Max-Age=3600"],
  "/other": ["foreign=never_import_me; HttpOnly; Max-Age=3600"],
};
const site = Bun.serve({
  port: 0,
  fetch(req) {
    const { pathname } = new URL(req.url);
    const headers = new Headers({ "content-type": "text/html" });
    for (const cookie of cookies[pathname] ?? []) headers.append("set-cookie", `${cookie}; Path=/`);
    const isAlice = req.headers.get("cookie")?.includes("sid=signed_in_alice");
    return new Response(`<h1>${isAlice ? "Hello Alice" : "Signed out"}</h1>`, { headers });
  },
});
const [home, other] = [`http://localhost:${site.port}`, `http://127.0.0.1:${site.port}`];

/** A Chrome profile that has visited these pages. */
async function visited(name: string, ...urls: string[]): Promise<string> {
  const { executablePath, major } = inspectChromeBinary();
  let made = "";
  const chrome = launchChrome({
    ...{ executablePath, major, proxyPort: 1, profile: { mode: "headless-new" as const } },
    extraArgs: ["--no-proxy-server", ...(process.platform === "linux" ? ["--password-store=basic"] : [])],
    prepare(at) {
      made = at;
      // Only then does Chrome write down cookies that end with it.
      writeFileSync(join(at, "Default", "Preferences"), '{"session":{"restore_on_startup":1}}');
    },
  });
  const cdp = new QuietCdpClient(createPipeTransport(chrome.writePipe, chrome.readPipe));
  try {
    for (const url of urls) {
      const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url });
      const params = { targetId, flatten: true };
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", params);
      const look = { expression: "document.querySelector('h1')?.textContent" };
      for (let text: unknown; !text; await Bun.sleep(20))
        text = (await cdp.send<{ result: { value?: string } }>("Runtime.evaluate", look, { sessionId }))
          .result.value;
    }
    await cdp.send("Browser.close");
    for (let i = 0; i < 500 && isProcessAlive(chrome.pid); i++) await Bun.sleep(20);
    cpSync(made, join(dir, name), {
      recursive: true,
      filter: (path) => !/Singleton|\.org\.chromium/.test(path),
    });
  } finally {
    cdp.close();
    await chrome.kill();
  }
  return join(dir, name);
}

const contents = (root: string) =>
  Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
      const path = join(entry.parentPath, entry.name);
      return entry.isFile() ? [[path, createHash("sha256").update(readFileSync(path)).digest("hex")]] : [];
    }),
  );

/** Runs `belljar profile import` with these flags. */
async function imported(from: string, ...flags: string[]) {
  const lines: string[] = [];
  const [log, warn] = [console.log, console.error];
  console.log = console.error = (line: string) => void lines.push(line);
  try {
    const code = await runCli(["profile", "import", "--from-chrome", from, ...flags, "--json"]);
    return { exit: code, ...JSON.parse(lines.join("\n")) };
  } finally {
    [console.log, console.error] = [log, warn];
  }
}

let chrome = "";
beforeAll(async () => {
  chrome = await visited("alice", `${other}/other`, `${home}/alice`);
}, 60_000);
afterAll(async () => {
  await site.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("a login goes into the folder a server opens, and nothing else of that Chrome does", async () => {
  const [store, key] = [join(dir, "logins"), join(dir, "key")];
  const place = ["--store-dir", store, "--key-file", key, "--profile", "mine", "--principal", "tenant"];
  // A folder that somebody names has to be there.
  expect(await imported(chrome, "--domain", "localhost", ...place)).toMatchObject({
    exit: 1,
    code: "folder_missing",
  });
  mkdirSync(store);
  writeFileSync(key, `${"5a".repeat(32)}\n`, { mode: 0o600 });

  const before = contents(chrome);
  expect(Object.keys(before).length).toBeGreaterThan(10);
  expect(await imported(chrome, "--domain", "localhost", ...place)).toMatchObject({
    ...{ exit: 0, ok: true, version: 1, imported: 2, filteredOut: 1, conflicts: [] },
    allowedOrigins: ["http://localhost"],
  });
  expect(contents(chrome)).toEqual(before);
  const written = readdirSync(store).map((name) => readFileSync(join(store, name), "utf8"));
  expect(written.join()).not.toMatch(/signed_in_alice|never_import_me/);

  const login = new LoginFolder({ dir: store, keyFile: key }).store.load({
    ...{ principalId: "tenant", profileId: "mine" },
  });
  // One that Chrome would have dropped as it closed is still one of those.
  const ends = (login?.data.cookies ?? []).map(({ name, expires }) => [name, expires !== undefined]);
  expect(Object.fromEntries(ends)).toEqual({ sid: true, csrf: false });

  // Another value of a cookie that is saved already is told, and does not take its place.
  const again = await imported(await visited("bob", `${home}/bob`), "--domain", "localhost", ...place);
  expect(again).toMatchObject({
    ...{ exit: 0, version: 2, imported: 1 },
    conflicts: [{ name: "sid", domain: "localhost", path: "/", reason: "value_mismatch" }],
  });
  expect(JSON.stringify(again)).not.toMatch(/signed_in_/);

  const apiKey = "belljar_sk_profile_import_0123456789";
  const daemon = startDaemon({
    ...{ hostname: "127.0.0.1", port: 0, profiles: new LoginFolder({ dir: store, keyFile: key }).store },
    apiKeys: [{ keyId: "k", key: apiKey, principalId: "tenant", allowAnyLoopback: true }],
  });
  const browser = createBrowser({ endpoint: daemon.origin, apiKey });
  try {
    for (const [profile, greeting] of [
      [undefined, "Signed out"],
      ["mine", "Hello Alice"],
    ] as const) {
      const session = await browser.open({ allow: [home], profile });
      await session.goto(home);
      expect((await session.snapshot()).tree).toContain(greeting);
      if (profile) {
        const { value } = await session.act({ op: "eval", fn: "() => document.cookie" });
        expect(value).toBe("csrf=until_chrome_closes; theme=dark");
      }
      await session.close();
    }
  } finally {
    await browser.close();
    await daemon.close();
  }
}, 90_000);

test("without a folder it is the server's own, and what cannot work is refused", async () => {
  const before = process.env.BELLJAR_HOME;
  process.env.BELLJAR_HOME = join(dir, "home");
  try {
    expect(await imported(chrome, "--domain", "localhost")).toMatchObject({
      ...{ exit: 0, profileId: "default", principalId: "local-user", version: 1, imported: 2 },
    });
    expect(statSync(join(dir, "home", "profiles", "master.key")).mode & 0o777).toBe(0o600);
    for (const [flags, code] of [
      [[], "bad_request"],
      [["--domain", "localhost", "--profile", "../escape"], "invalid_profile_id"],
      [["--domain", "*.localhost"], "invalid_domain"],
      [["--domain", "localhost", "--origin", "127.0.0.1:60088"], "invalid_origin"],
      [["--domain", "elsewhere.test", "--profile", "new"], "empty"],
      [["--domain", "localhost", "--chrome-path", "/bin/nothing"], "chrome_missing"],
    ] as const)
      expect([code, await imported(chrome, ...flags)]).toMatchObject([code, { exit: 1, ok: false, code }]);
    for (const [from, code] of [
      [join(dir, "nowhere"), "source_not_found"],
      [dir, "cookies_db_not_found"],
    ] as const)
      expect(await imported(from, "--domain", "localhost")).toMatchObject({ exit: 1, code });
    expect(existsSync(join(dir, "home", "profiles"))).toBe(true);
  } finally {
    if (before === undefined) delete process.env.BELLJAR_HOME;
    else process.env.BELLJAR_HOME = before;
  }
}, 60_000);
