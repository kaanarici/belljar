// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { gzipSync } from "node:zlib";
import {
  BUILT_IN_BLOCK_LISTS,
  decodeHtmlEntities,
  EncryptedProfileStore,
  evaluateNavigationPolicy,
  extractHtmlDocument,
  FetchPolicyError,
  fetchPage,
  generateProfileMasterKey,
  hostMatchesDomain,
  htmlToMarkdown,
  htmlToText,
  NavigationPolicyRegistry,
  selectCookiesForRequest,
} from "../src/index.ts";

interface RecordedReq {
  path: string;
  method: string;
  cookie?: string;
  authorization?: string;
  headers: http.IncomingHttpHeaders;
}

function startFixtureServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; origin: string; localhostOrigin: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}`, localhostOrigin: `http://localhost:${port}` });
    });
  });
}

async function expectFetchError(
  promise: Promise<unknown>,
  expectedCode: FetchPolicyError["code"],
): Promise<FetchPolicyError> {
  try {
    await promise;
    throw new Error(`Expected FetchPolicyError(${expectedCode}) but resolved`);
  } catch (error) {
    expect(error).toBeInstanceOf(FetchPolicyError);
    const fpe = error as FetchPolicyError;
    expect(fpe.code).toBe(expectedCode);
    return fpe;
  }
}

describe("NavigationPolicyRegistry and dot-boundary evaluation", () => {
  test("enforces exact dot-boundary host matching and built-in category block lists", () => {
    expect(hostMatchesDomain("example.com", "example.com")).toBe(true);
    expect(hostMatchesDomain("sub.example.com", "example.com")).toBe(true);
    expect(hostMatchesDomain("EXAMPLE.COM.", "example.com")).toBe(true);
    expect(hostMatchesDomain("evil-example.com", "example.com")).toBe(false);
    expect(hostMatchesDomain("notexample.com", "example.com")).toBe(false);
    expect(hostMatchesDomain("example.com.evil.test", "example.com")).toBe(false);
    expect(BUILT_IN_BLOCK_LISTS.social).toContain("x.com");
    expect(BUILT_IN_BLOCK_LISTS.trackers).toContain("doubleclick.net");
    expect(BUILT_IN_BLOCK_LISTS.file_shares).toContain("dropbox.com");
  });

  test("register/get/list/delete/resolve merges rules deterministically and deny overrides allow", () => {
    const registry = new NavigationPolicyRegistry();
    registry.register({
      name: "corp-web",
      allowedOrigins: ["https://notblocked.test", "https://x.com", "https://sub.blocked.test"],
      blockedHosts: ["blocked.test"],
      blockedPatterns: ["/admin/*", "https://notblocked.test/private/*"],
      categories: ["social", "file_shares"],
    });
    registry.register({ name: "alpha-policy", categories: ["trackers"], readOnly: true });

    expect(registry.has("corp-web")).toBe(true);
    expect(registry.list().map((p) => p.name)).toEqual(["alpha-policy", "corp-web"]);

    const resolved = registry.resolve("corp-web", { blockedHosts: ["extra.test"] });
    for (const h of ["x.com", "dropbox.com", "blocked.test", "extra.test"]) {
      expect(resolved.effectiveBlockedHosts).toContain(h);
    }

    expect(evaluateNavigationPolicy("https://x.com/home", resolved)).toEqual({
      allowed: false,
      reason: "blocked_category:social",
      matchedRule: "social:x.com",
    });
    expect(evaluateNavigationPolicy("https://x.com./home", resolved).allowed).toBe(false);
    expect(evaluateNavigationPolicy("https://sub.blocked.test/path", resolved)).toEqual({
      allowed: false,
      reason: "blocked_host",
      matchedRule: "blocked.test",
    });
    expect(evaluateNavigationPolicy("https://notblocked.test/docs", resolved)).toEqual({ allowed: true });
    expect(evaluateNavigationPolicy("https://notblocked.test/private/keys", resolved)).toEqual({
      allowed: false,
      reason: "blocked_pattern",
      matchedRule: "https://notblocked.test/private/*",
    });
    expect(evaluateNavigationPolicy("https://other.test/", resolved)).toEqual({
      allowed: false,
      reason: "origin_not_allowed",
    });

    expect(registry.delete("alpha-policy")).toBe(true);
    expect(registry.get("alpha-policy")).toBeUndefined();
    expect(() => registry.resolve("missing-policy")).toThrow();
    expect(() => registry.register({ name: "   " })).toThrow();
    expect(() => registry.register({ name: "bad-lb", allowLoopbackOrigins: ["*"] })).toThrow();
    expect(() =>
      registry.register({ name: "bad-lb-remote", allowLoopbackOrigins: ["https://example.com"] }),
    ).toThrow();
    expect(() =>
      registry.register({ name: "bad-origin-path", allowedOrigins: ["https://example.com/path"] }),
    ).toThrow();
  });
});

describe("blockedPatterns path rules see through encoding, case and dot segments", () => {
  test("/%61dmin, /Admin, /admin%2F.., //admin and double encoding all meet a /admin rule", () => {
    const registry = new NavigationPolicyRegistry();
    registry.register({
      name: "no-admin",
      allowedOrigins: ["https://corp.test"],
      blockedPatterns: ["/admin", "https://corp.test/*/export"],
    });
    const policy = registry.resolve("no-admin");
    const blocked = (path: string) => !evaluateNavigationPolicy(`https://corp.test${path}`, policy).allowed;
    for (const path of [
      "/admin",
      "/%61dmin",
      "/Admin",
      "/ADMIN/users",
      "/admin%2F..",
      "/admin%2f..%2fx",
      "//admin",
      "/x/%2e%2e/admin",
      "/%2561dmin",
      "/x%5C..%5Cadmin",
      "/reports/q3/EXPORT",
      "/reports/q3/%65xport",
    ]) {
      expect([path, blocked(path)]).toEqual([path, true]);
    }
    for (const path of ["/", "/administrator", "/docs/admin-guide", "/adm%E0in", "/%zz/admin-x"]) {
      expect([path, blocked(path)]).toEqual([path, false]);
    }
  });
});

describe("HTML to Markdown and plain text extractor", () => {
  test("strips script/style/noscript/template/comments, preserves exact hrefs, decodes entities once", () => {
    expect(decodeHtmlEntities("A &amp; B &lt;tag&gt; &quot;q&quot; &#39;s&#39; &#65; &#x42; &amp;lt;")).toBe(
      "A & B <tag> \"q\" 's' A B &lt;",
    );
    expect(decodeHtmlEntities("foo&nbsp;bar")).toBe("foo bar");

    const html = [
      "<!doctype html><html><head><title>Belljar &amp; Fetch Docs</title>",
      "<style>.hidden { color: red; } /* style leak */</style>",
      '<script>const leak = "<h1>NEVER RENDER</h1>";</script></head><body>',
      "<!-- secret comment --><noscript>Enable JS leak</noscript>",
      "<template><div>Template leak<template>nested leak</template></div></template>",
      "<h1>Welcome &amp; Overview</h1>",
      '<p>Read the <a href="/docs/guide?v=1&amp;lang=en#top">Full Guide</a> or <strong>bold</strong> &amp; <em>italic</em>.</p>',
      "<h2>Steps</h2><ol><li>Install <code>belljar</code></li>",
      "<li>Run fetch<ul><li>Markdown mode</li><li>JSON mode</li></ul></li></ol>",
      '<pre><code class="language-ts">  const ok = 1 &lt; 2;\n  console.log(ok);\n</code></pre>',
      "<blockquote><p>Quoted wisdom &nbsp; here.</p></blockquote>",
      "<table><thead><tr><th>Mode</th><th>Notes</th></tr></thead>",
      "<tbody><tr><td>markdown</td><td>preserves a | b</td></tr></tbody></table></body></html>",
    ].join("");

    const doc = extractHtmlDocument(html);
    expect(doc.title).toBe("Belljar & Fetch Docs");
    for (const s of [
      "NEVER RENDER",
      "style leak",
      "secret comment",
      "Enable JS leak",
      "Template leak",
      "nested leak",
    ]) {
      expect(doc.markdown).not.toContain(s);
    }
    for (const s of [
      "# Welcome & Overview",
      "[Full Guide](/docs/guide?v=1&lang=en#top)",
      "**bold** & *italic*",
      "1. Install `belljar`",
      "  - Markdown mode",
      "```ts\n  const ok = 1 < 2;\n  console.log(ok);\n```",
      "> Quoted wisdom here.",
      "| Mode | Notes |",
      "| markdown | preserves a \\| b |",
    ]) {
      expect(doc.markdown).toContain(s);
    }
    expect(htmlToMarkdown(html)).toBe(doc.markdown);
    expect(htmlToText(html)).toBe(doc.text);
    expect(doc.text).toContain("Welcome & Overview");
    expect(doc.text).toContain("Full Guide");
    expect(doc.text).not.toContain("[Full Guide](");
    expect(doc.text).not.toContain("NEVER RENDER");
  });
});

describe("fetchPage loopback fixture: formats, SSRF, redirects, policies, and authenticated cookies", () => {
  let serverA: http.Server;
  let serverB: http.Server;
  let originA = "";
  let originB = "";
  let localhostOriginB = "";
  const hitsA: RecordedReq[] = [];
  const hitsB: RecordedReq[] = [];

  beforeAll(async () => {
    const rec = (list: RecordedReq[], req: http.IncomingMessage) =>
      list.push({
        path: req.url ?? "/",
        method: req.method ?? "GET",
        cookie: req.headers.cookie,
        authorization: req.headers.authorization,
        headers: req.headers,
      });
    const send = (
      res: http.ServerResponse,
      code: number,
      h: http.OutgoingHttpHeaders,
      b: string | Buffer,
    ) => {
      res.writeHead(code, h);
      res.end(b);
    };

    const b = await startFixtureServer((req, res) => {
      rec(hitsB, req);
      send(
        res,
        200,
        { "content-type": "application/json" },
        JSON.stringify({
          server: "B",
          path: req.url,
          cookie: req.headers.cookie ?? null,
          authorization: req.headers.authorization ?? null,
        }),
      );
    });
    [serverB, originB, localhostOriginB] = [b.server, b.origin, b.localhostOrigin];

    const redirects: Record<string, string> = {
      "/redir-private": "http://169.254.169.254/latest/meta-data/",
      "/redir-unallowed": "https://unallowed.example/target",
      "/redir-file": "file:///etc/passwd",
      "/redir-loop": "/redir-loop",
      "/redir-hop-1": "/page",
      "/app/go-public": "/public",
      "/redir-to-b": `${originB}/land`,
      "/redir-to-localhost-b": `${localhostOriginB}/land`,
    };
    const staticRoutes: Record<string, [http.OutgoingHttpHeaders, string | Buffer]> = {
      "/page": [
        {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "session=super-secret-token; HttpOnly",
          "x-api-key": "raw-secret-header",
          "x-custom": "visible-ok",
        },
        `<!doctype html><html><head><title>Fixture Page</title><script>alert(1)</script></head><body><h1>Hello World</h1><p>Visit <a href="/docs/api?k=1&amp;m=2">API Docs</a>.</p></body></html>`,
      ],
      "/data.json": [{ "content-type": "application/json" }, JSON.stringify({ ok: true, items: [1, 2, 3] })],
      "/bad.json": [{ "content-type": "application/json" }, "{not json"],
      "/large-cl": [{ "content-type": "text/plain", "content-length": "4096" }, "x".repeat(4096)],
      "/gzip-bomb": [
        { "content-type": "text/plain", "content-encoding": "gzip" },
        gzipSync(Buffer.from("z".repeat(8192))),
      ],
      "/secret/token": [{ "content-type": "text/plain" }, "TOP-SECRET"],
    };

    const a = await startFixtureServer((req, res) => {
      const path = req.url ?? "/";
      rec(hitsA, req);
      if (redirects[path]) return send(res, 302, { location: redirects[path] }, "");
      const fixed = staticRoutes[path];
      if (fixed) return send(res, 200, fixed[0], fixed[1]);
      if (path === "/large-chunked") {
        res.writeHead(200, { "content-type": "text/plain", "transfer-encoding": "chunked" });
        for (let i = 0; i < 64; i++) res.write("a".repeat(256));
        res.end();
        return;
      }
      if (path === "/set-cookie-same") {
        return send(res, 302, { "set-cookie": "demo=belljar; Path=/; HttpOnly", location: "/public" }, "");
      }
      if (path === "/set-cookie-cross") {
        return send(
          res,
          302,
          { "set-cookie": "demo=secret-from-a; Path=/", location: `${originB}/land` },
          "",
        );
      }
      if (path === "/require-ua") {
        if (!req.headers["user-agent"]) return send(res, 403, { "content-type": "text/plain" }, "missing UA");
        return send(res, 200, { "content-type": "text/plain" }, `ua=${req.headers["user-agent"]}`);
      }
      if (path === "/app/me" || path === "/public") {
        return send(
          res,
          200,
          { "content-type": "application/json" },
          JSON.stringify({ path, cookie: req.headers.cookie ?? null }),
        );
      }
      send(res, 200, { "content-type": "text/plain" }, `echo ${req.method} ${path}`);
    });
    [serverA, originA] = [a.server, a.origin];
  });

  afterAll(async () => {
    serverA?.close();
    serverB?.close();
    await Promise.all([
      serverA ? once(serverA, "close").catch(() => undefined) : Promise.resolve(),
      serverB ? once(serverB, "close").catch(() => undefined) : Promise.resolve(),
    ]);
  });

  test("extracts markdown, text, html, and json, redacts sensitive headers, and bounds response bytes", async () => {
    const fetchA = (p: string, o?: Parameters<typeof fetchPage>[1]) =>
      fetchPage(`${originA}${p}`, { allowLoopbackOrigins: [originA], ...o });
    const md = await fetchA("/page");
    expect(md.status).toBe(200);
    expect(md.format).toBe("markdown");
    expect(md.title).toBe("Fixture Page");
    expect(md.content).toContain("# Hello World");
    expect(md.content).toContain("[API Docs](/docs/api?k=1&m=2)");
    expect(md.content).not.toContain("alert(1)");
    expect(md.truncated).toBe(false);
    expect(md.redirectCount).toBe(0);
    expect(md.bytes).toBeGreaterThan(0);
    expect(md.headers["set-cookie"]).toBe("[REDACTED]");
    expect(md.headers["x-api-key"]).toBe("[REDACTED]");
    expect(md.headers["x-custom"]).toBe("visible-ok");

    const txt = await fetchA("/page", { format: "text" });
    expect(txt.content).toContain("Hello World");
    expect(txt.content).not.toContain("[API Docs](");

    const rawHtml = await fetchA("/page", { format: "html" });
    expect(rawHtml.content).toContain("<h1>Hello World</h1>");
    expect(rawHtml.title).toBe("Fixture Page");

    expect((await fetchA("/data.json", { format: "json" })).json).toEqual({ ok: true, items: [1, 2, 3] });
    await expectFetchError(fetchA("/bad.json", { format: "json" }), "fetch_failed");
    for (const [p, cap] of [
      ["/large-cl", 512],
      ["/large-chunked", 512],
      ["/gzip-bomb", 1024],
    ] as const) {
      await expectFetchError(fetchA(p, { maxBytes: cap }), "response_too_large");
    }
  });

  test("enforces deny-by-default, SSRF blocks, DNS pinning, redirect validation, and readOnly mode", async () => {
    const fetchA = (p: string, o?: Parameters<typeof fetchPage>[1]) =>
      fetchPage(`${originA}${p}`, { allowLoopbackOrigins: [originA], ...o });
    let dnsCalls = 0;
    await expectFetchError(
      fetchPage("https://unallowed.example/page", {
        allowedOrigins: ["https://allowed.example"],
        lookup: async () => {
          dnsCalls += 1;
          return [{ address: "93.184.216.34", family: 4 }];
        },
      }),
      "origin_not_allowed",
    );
    expect(dnsCalls).toBe(0);

    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://172.16.0.5/",
      "http://192.168.1.1/",
      "http://[::ffff:169.254.169.254]/",
      "http://[fc00::1]/",
      "http://2130706433/",
    ]) {
      await expectFetchError(fetchPage(url, { allowedOrigins: ["*"] }), "ssrf_blocked");
    }

    const beforeDenied = hitsA.length;
    await expectFetchError(fetchPage(`${originA}/page`, { allowedOrigins: [originA] }), "ssrf_blocked");
    expect(hitsA.length).toBe(beforeDenied);

    await expectFetchError(fetchPage("file:///etc/passwd", { allowedOrigins: ["*"] }), "invalid_url");
    await expectFetchError(fetchPage("ftp://example.com/a", { allowedOrigins: ["*"] }), "invalid_url");
    const credErr = await expectFetchError(
      fetchPage(`http://alice:topsecretpw@${originA.replace("http://", "")}/page`, {
        allowLoopbackOrigins: [originA],
      }),
      "invalid_url",
    );
    expect(credErr.message).not.toContain("topsecretpw");
    expect(credErr.url ?? "").not.toContain("topsecretpw");

    await expectFetchError(
      fetchPage("https://rebind.example/test", {
        allowedOrigins: ["https://rebind.example"],
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.42", family: 4 },
        ],
      }),
      "ssrf_blocked",
    );

    let rebindCalls = 0;
    const pinnedRes = await fetchPage(`http://localhost:${originA.split(":")[2]}/data.json`, {
      allowLoopbackOrigins: [`http://localhost:${originA.split(":")[2]}`],
      format: "json",
      lookup: async () => {
        rebindCalls += 1;
        return rebindCalls === 1
          ? [{ address: "127.0.0.1", family: 4 }]
          : [{ address: "169.254.169.254", family: 4 }];
      },
    });
    expect(rebindCalls).toBe(1);
    expect(pinnedRes.status).toBe(200);

    for (const [p, detail] of [
      ["/redir-private", "ssrf_blocked"],
      ["/redir-unallowed", "origin_not_allowed"],
      ["/redir-file", "invalid_url"],
      ["/redir-loop", "max_redirects_exceeded"],
    ] as const) {
      expect((await expectFetchError(fetchA(p), "redirect_blocked")).detail).toBe(detail);
    }

    const validRedir = await fetchA("/redir-hop-1");
    expect(validRedir.redirectCount).toBe(1);
    expect(validRedir.finalUrl).toBe(`${originA}/page`);

    const hitsBeforePost = hitsA.length;
    await expectFetchError(
      fetchA("/submit", { readOnly: true, method: "POST", body: "x=1" }),
      "read_only_blocked",
    );
    expect(hitsA.length).toBe(hitsBeforePost);
    expect((await fetchA("/page", { readOnly: true, method: "HEAD" })).status).toBe(200);

    const registry = new NavigationPolicyRegistry();
    registry.register({
      name: "no-secrets",
      allowLoopbackOrigins: [originA],
      blockedPatterns: ["/secret/*"],
      categories: ["social"],
    });
    const hitsBeforeSecret = hitsA.length;
    const patErr = await expectFetchError(
      fetchPage(`${originA}/secret/token`, { policy: "no-secrets", policyRegistry: registry }),
      "policy_blocked",
    );
    expect(patErr.matchedRule).toBe("/secret/*");
    expect(hitsA.length).toBe(hitsBeforeSecret);
    expect(
      (await fetchPage(`${originA}/page`, { policy: "no-secrets", policyRegistry: registry })).policyName,
    ).toBe("no-secrets");
  });

  test("a cross-origin redirect keeps only safe caller headers; a same-origin one keeps them all", async () => {
    const headers = {
      "x-api-key": "k-secret",
      "x-auth-token": "t-secret",
      authorization: "Bearer a-secret",
      "x-custom": "maybe-secret",
      accept: "application/json",
      "user-agent": "belljar-test",
    };
    const before = hitsB.length;
    const cross = await fetchPage(`${originA}/redir-to-b`, {
      allowLoopbackOrigins: [originA, originB],
      format: "json",
      headers,
    });
    expect(cross.finalUrl).toBe(`${originB}/land`);
    const seen = hitsB[before]?.headers ?? {};
    expect([seen["x-api-key"], seen["x-auth-token"], seen.authorization, seen["x-custom"]]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect([seen.accept, seen["user-agent"]]).toEqual(["application/json", "belljar-test"]);

    const sameBefore = hitsA.length;
    const same = await fetchPage(`${originA}/redir-hop-1`, { allowLoopbackOrigins: [originA], headers });
    expect(same.redirectCount).toBe(1);
    const kept = hitsA[sameBefore + 1]?.headers ?? {};
    expect([kept["x-api-key"], kept["x-auth-token"], kept.authorization]).toEqual([
      "k-secret",
      "t-secret",
      "Bearer a-secret",
    ]);
    expect(hitsA[sameBefore + 1]?.path).toBe("/page");
  });

  test("Authenticated Fetch sends exact profile cookies for origin A and never leaks them across origins", async () => {
    const nowMs = Date.now();
    const [futureSec, pastSec] = [Math.floor(nowMs / 1000) + 3600, Math.floor(nowMs / 1000) - 60];
    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    store.save({
      principalId: "tenant-fetch",
      profileId: "acct-a",
      allowedOrigins: [originA],
      data: {
        cookies: [
          { name: "sid", value: "alpha-token", domain: "127.0.0.1", path: "/app", httpOnly: true },
          { name: "theme", value: "dark", domain: "127.0.0.1", path: "/", expires: futureSec },
          { name: "expired_tok", value: "stale", domain: "127.0.0.1", path: "/", expires: pastSec },
          { name: "admin_only", value: "root", domain: "127.0.0.1", path: "/admin" },
          { name: "https_only", value: "tls-secret", domain: "127.0.0.1", path: "/", secure: true },
        ],
        origins: [],
        savedAtMs: nowMs,
      },
      nowMs,
    });

    const profileA = { store, profileId: "acct-a", principalId: "tenant-fetch", nowMs };
    const fetchAuth = (p: string, o?: Parameters<typeof fetchPage>[1]) =>
      fetchPage(`${originA}${p}`, {
        allowLoopbackOrigins: [originA],
        format: "json",
        profile: profileA,
        ...o,
      });

    expect((await fetchAuth("/app/me")).json).toEqual({
      path: "/app/me",
      cookie: "sid=alpha-token; theme=dark",
    });
    const resSame = await fetchAuth("/app/go-public");
    expect(resSame.redirectCount).toBe(1);
    expect(resSame.json).toEqual({ path: "/public", cookie: "theme=dark" });

    const hitsBBefore = hitsB.length;
    const resCross = await fetchAuth("/redir-to-b", {
      allowLoopbackOrigins: [originA, originB],
      headers: { authorization: "Bearer origin-a-bearer" },
    });
    expect(resCross.redirectCount).toBe(1);
    expect(resCross.finalUrl).toBe(`${originB}/land`);
    expect(resCross.json).toEqual({ server: "B", path: "/land", cookie: null, authorization: null });
    expect(hitsB[hitsBBefore]?.cookie).toBeUndefined();
    expect(hitsB[hitsBBefore]?.authorization).toBeUndefined();

    store.save({
      principalId: "tenant-fetch",
      profileId: "acct-dual",
      allowedOrigins: [originA, localhostOriginB],
      data: {
        cookies: [
          { name: "a_cookie", value: "from-a", domain: "127.0.0.1", path: "/" },
          { name: "b_cookie", value: "from-localhost", domain: "localhost", path: "/" },
        ],
        origins: [],
        savedAtMs: nowMs,
      },
      nowMs,
    });
    const resDual = await fetchAuth("/redir-to-localhost-b", {
      allowLoopbackOrigins: [originA, localhostOriginB],
      profile: { store, profileId: "acct-dual", principalId: "tenant-fetch", nowMs },
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    expect(resDual.json).toEqual({
      server: "B",
      path: "/land",
      cookie: "b_cookie=from-localhost",
      authorization: null,
    });

    expect(
      selectCookiesForRequest(
        [
          { name: "sec", value: "yes", domain: ".example.com", path: "/v1", secure: true },
          { name: "host", value: "exact", domain: "example.com", path: "/" },
        ],
        new URL("https://sub.example.com/v1/items"),
        nowMs,
      ),
    ).toBe("sec=yes");
    expect(
      selectCookiesForRequest(
        [{ name: "sec", value: "yes", domain: ".example.com", path: "/v1", secure: true }],
        new URL("https://evil-example.com/v1/items"),
        nowMs,
      ),
    ).toBeUndefined();

    await expectFetchError(
      fetchAuth("/app/me", {
        profile: { store, profileId: "missing-id", principalId: "tenant-fetch", nowMs },
      }),
      "fetch_failed",
    );
    await expectFetchError(
      fetchAuth("/app/me", { profile: { store, profileId: "acct-a", principalId: "other-tenant", nowMs } }),
      "fetch_failed",
    );
    store.revoke("tenant-fetch", "acct-a", nowMs + 1);
    await expect(
      fetchAuth("/app/me", {
        profile: { store, profileId: "acct-a", principalId: "tenant-fetch", nowMs: nowMs + 2 },
      }),
    ).rejects.toThrow(/revoked/);
  });

  test("fetchPage sends a default User-Agent and forwards Set-Cookie across same-origin redirects without leaking cross-origin", async () => {
    const uaRes = await fetchPage(`${originA}/require-ua`, {
      allowLoopbackOrigins: [originA],
      format: "text",
    });
    expect(uaRes.status).toBe(200);
    expect(uaRes.content).toContain("BelljarFetch/");

    const sameOriginCookie = await fetchPage(`${originA}/set-cookie-same`, {
      allowLoopbackOrigins: [originA],
      format: "json",
    });
    expect(sameOriginCookie.redirectCount).toBe(1);
    expect(sameOriginCookie.json).toEqual({ path: "/public", cookie: "demo=belljar" });

    const hitsBBefore = hitsB.length;
    const crossOriginCookie = await fetchPage(`${originA}/set-cookie-cross`, {
      allowLoopbackOrigins: [originA, originB],
      format: "json",
    });
    expect(crossOriginCookie.redirectCount).toBe(1);
    expect(crossOriginCookie.json).toEqual({ server: "B", path: "/land", cookie: null, authorization: null });
    expect(hitsB[hitsBBefore]?.cookie).toBeUndefined();
  });
});
