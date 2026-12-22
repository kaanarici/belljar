// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BUILT_IN_BLOCK_LISTS,
  BUILTIN_NAVIGATION_POLICIES,
  createDefaultNavigationPolicyRegistry,
  decodeHtmlEntities,
  EncryptedProfileStore,
  evaluateNavigationPolicy,
  extractHtmlDocument,
  FetchPolicyError,
  FileProfileStorage,
  fetchPage,
  generateProfileMasterKey,
  hostMatchesDomain,
  htmlToMarkdown,
  htmlToText,
  NavigationPolicyRegistry,
  selectCookiesForRequest,
} from "@belljar/sdk";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");

function runBelljarCli(args: readonly string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    delete env[key];
  }
  return new Promise((resolveCmd, rejectCmd) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", rejectCmd);
    child.on("close", (code) => {
      resolveCmd({ status: code ?? 1, stdout, stderr });
    });
  });
}

describe("CLI belljar fetch command", () => {
  let server: http.Server;
  let origin = "";
  let scratchDir = "";

  beforeAll(async () => {
    scratchDir = mkdtempSync(join(tmpdir(), "belljar-fetch-cli-"));
    server = http.createServer((req, res) => {
      const urlPath = req.url ?? "/";
      if (urlPath === "/article") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><title>CLI Fetch Test</title><script>bad()</script></head>` +
            `<body><h1>CLI Heading</h1><p>Check <a href="/next?x=1">Next Page</a></p></body></html>`,
        );
        return;
      }
      if (urlPath === "/auth") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ cookie: req.headers.cookie ?? null }));
        return;
      }
      if (urlPath === "/big") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(2048));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok:${req.method}:${urlPath}`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    if (server) await once(server, "close").catch(() => undefined);
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  });

  test("belljar --help advertises fetch, belljar fetch --help prints options, and @belljar/sdk exports all fetch APIs", async () => {
    expect(typeof fetchPage).toBe("function");
    expect(typeof FetchPolicyError).toBe("function");
    expect(typeof NavigationPolicyRegistry).toBe("function");
    expect(typeof createDefaultNavigationPolicyRegistry).toBe("function");
    expect(typeof evaluateNavigationPolicy).toBe("function");
    expect(typeof hostMatchesDomain).toBe("function");
    expect(typeof htmlToMarkdown).toBe("function");
    expect(typeof htmlToText).toBe("function");
    expect(typeof extractHtmlDocument).toBe("function");
    expect(typeof decodeHtmlEntities).toBe("function");
    expect(typeof selectCookiesForRequest).toBe("function");
    expect(BUILT_IN_BLOCK_LISTS.social.length).toBeGreaterThan(0);
    expect(BUILTIN_NAVIGATION_POLICIES.length).toBeGreaterThan(0);

    const mainHelp = await runBelljarCli(["--help"]);
    expect(mainHelp.status).toBe(0);
    expect(mainHelp.stdout).toContain("fetch <url> --allow <o>");

    const fetchHelp = await runBelljarCli(["fetch", "--help"]);
    expect(fetchHelp.status).toBe(0);
    expect(fetchHelp.stdout).toContain("--format");
    expect(fetchHelp.stdout).toContain("--policy");
    expect(fetchHelp.stdout).toContain("--block-host");
    expect(fetchHelp.stdout).toContain("--block-category");
    expect(fetchHelp.stdout).toContain("--profile");
    expect(fetchHelp.stdout).toContain("--profile-dir");
    expect(fetchHelp.stdout).toContain("--profile-key-file");
    expect(fetchHelp.stdout).toContain("--max-bytes");
    expect(fetchHelp.stdout).toContain("--json");
  });

  test("fetches markdown, text, html, json, enforces deny-by-default, policies, and max-bytes without Chrome", async () => {
    // Markdown default
    const mdRes = await runBelljarCli(["fetch", `${origin}/article`, "--allow", origin]);
    expect(mdRes.status).toBe(0);
    expect(mdRes.stdout).toContain("# CLI Heading");
    expect(mdRes.stdout).toContain("[Next Page](/next?x=1)");
    expect(mdRes.stdout).not.toContain("bad()");

    // Plain text mode
    const txtRes = await runBelljarCli(["fetch", `${origin}/article`, "--allow", origin, "--format", "text"]);
    expect(txtRes.status).toBe(0);
    expect(txtRes.stdout).toContain("CLI Heading");
    expect(txtRes.stdout).not.toContain("[Next Page](");

    // Raw HTML mode
    const htmlRes = await runBelljarCli([
      "fetch",
      `${origin}/article`,
      "--allow",
      origin,
      "--format",
      "html",
    ]);
    expect(htmlRes.status).toBe(0);
    expect(htmlRes.stdout).toContain("<h1>CLI Heading</h1>");

    // JSON envelope
    const jsonRes = await runBelljarCli(["fetch", `${origin}/article`, "--allow", origin, "--json"]);
    expect(jsonRes.status).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      ok: boolean;
      title?: string;
      status: number;
      content: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.title).toBe("CLI Fetch Test");
    expect(parsed.status).toBe(200);

    // Deny by default without --allow
    const denied = await runBelljarCli(["fetch", `${origin}/article`, "--json"]);
    expect(denied.status).toBe(1);
    const deniedJson = JSON.parse(denied.stdout) as { ok: boolean; code: string };
    expect(deniedJson.ok).toBe(false);
    expect(deniedJson.code).toBe("ssrf_blocked");

    // Built-in category block overrides --allow "*"
    const socialBlocked = await runBelljarCli([
      "fetch",
      "https://x.com/home",
      "--allow",
      "*",
      "--block-category",
      "social",
      "--json",
    ]);
    expect(socialBlocked.status).toBe(1);
    expect((JSON.parse(socialBlocked.stdout) as { code: string }).code).toBe("policy_blocked");

    // Explicit --block-host overrides --allow
    const hostBlocked = await runBelljarCli([
      "fetch",
      `${origin}/article`,
      "--allow",
      origin,
      "--block-host",
      "127.0.0.1",
      "--json",
    ]);
    expect(hostBlocked.status).toBe(1);
    expect((JSON.parse(hostBlocked.stdout) as { code: string }).code).toBe("policy_blocked");

    // Built-in named policy strict-read-only blocks POST
    const roBlocked = await runBelljarCli([
      "fetch",
      `${origin}/submit`,
      "--allow",
      origin,
      "--policy",
      "strict-read-only",
      "--method",
      "POST",
      "--json",
    ]);
    expect(roBlocked.status).toBe(1);
    expect((JSON.parse(roBlocked.stdout) as { code: string }).code).toBe("read_only_blocked");

    // Custom --policy-file
    const policyFile = join(scratchDir, "policies.json");
    writeFileSync(
      policyFile,
      JSON.stringify({
        name: "custom-deny",
        allowLoopbackOrigins: [origin],
        blockedPatterns: ["/blocked/*"],
      }),
    );
    const patBlocked = await runBelljarCli([
      "fetch",
      `${origin}/blocked/item`,
      "--policy",
      "custom-deny",
      "--policy-file",
      policyFile,
      "--json",
    ]);
    expect(patBlocked.status).toBe(1);
    expect((JSON.parse(patBlocked.stdout) as { code: string }).code).toBe("policy_blocked");

    // --max-bytes enforcement
    const tooBig = await runBelljarCli([
      "fetch",
      `${origin}/big`,
      "--allow",
      origin,
      "--max-bytes",
      "64",
      "--json",
    ]);
    expect(tooBig.status).toBe(1);
    expect((JSON.parse(tooBig.stdout) as { code: string }).code).toBe("response_too_large");
  });

  test("injects decrypted cookies from --profile and fails closed when key file is missing", async () => {
    const profileDir = join(scratchDir, "profiles");
    const keyFile = join(scratchDir, "master.key");
    const key = generateProfileMasterKey();
    writeFileSync(keyFile, `${Buffer.from(key).toString("hex")}\n`, { mode: 0o600 });

    const store = new EncryptedProfileStore({
      masterKey: key,
      storage: new FileProfileStorage(profileDir),
    });
    store.save({
      principalId: "local-user",
      profileId: "cli-auth",
      allowedOrigins: [origin],
      data: {
        cookies: [{ name: "cli_sid", value: "from-encrypted-profile", domain: "127.0.0.1", path: "/" }],
        origins: [],
        savedAtMs: Date.now(),
      },
    });

    const authRes = await runBelljarCli([
      "fetch",
      `${origin}/auth`,
      "--allow",
      origin,
      "--format",
      "json",
      "--profile",
      "cli-auth",
      "--profile-dir",
      profileDir,
      "--profile-key-file",
      keyFile,
    ]);
    expect(authRes.status).toBe(0);
    expect(JSON.parse(authRes.stdout)).toEqual({ cookie: "cli_sid=from-encrypted-profile" });

    // Missing key file fails closed and never creates the key file
    const missingKey = join(scratchDir, "does-not-exist.key");
    const failsWith = async (dir: string) => {
      const res = await runBelljarCli([
        "fetch",
        `${origin}/auth`,
        "--allow",
        origin,
        "--profile",
        "cli-auth",
        "--profile-dir",
        dir,
        "--profile-key-file",
        missingKey,
        "--json",
      ]);
      expect(res.status).toBe(1);
      return res.stdout + res.stderr;
    };
    expect(await failsWith(profileDir)).toContain('"key_missing"');
    // A missing folder is named, not the key.
    expect(await failsWith(join(scratchDir, "no-folder"))).toContain('"folder_missing"');
    expect(existsSync(missingKey)).toBe(false);
  });
});
