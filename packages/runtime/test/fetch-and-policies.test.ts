// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { gzipSync } from "node:zlib";
import {
  EncryptedProfileStore,
  FetchPolicyError,
  fetchPage,
  generateProfileMasterKey,
} from "../src/index.ts";
import { decodeHtmlEntities, extractHtmlDocument } from "../src/markdown.ts";
import { cookieHeaderFor } from "../src/request.ts";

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

describe("HTML to Markdown and plain text extractor", () => {
  test("strips script/style/noscript/template/comments, preserves exact hrefs, decodes entities once", () => {
    expect(decodeHtmlEntities("A &amp; B &lt;tag&gt; &quot;q&quot; &#39;s&#39; &#65; &#x42; &amp;lt;")).toBe(
      "A & B <tag> \"q\" 's' A B &lt;",
    );
    expect(decodeHtmlEntities("foo&nbsp;bar")).toBe("foo bar");
    // Names that every JavaScript object answers to are names like any other on a page.
    expect(decodeHtmlEntities("a &constructor; b")).toBe("a &constructor; b");
    expect(extractHtmlDocument("<p>a <constructor>b</constructor></p>").text).toBe("a b");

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
    expect(doc.text).toContain("Welcome & Overview");
    expect(doc.text).toContain("Full Guide");
    expect(doc.text).not.toContain("[Full Guide](");
    expect(doc.text).not.toContain("NEVER RENDER");
  });
});

describe("fetchPage", () => {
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
    const lookup = spyOn(dns, "lookup");
    const resolves = (...addresses: string[]) =>
      lookup.mockResolvedValue(addresses.map((address) => ({ address, family: 4 })) as never);
    resolves("93.184.216.34");
    await expectFetchError(
      fetchPage("https://unallowed.example/page", { allowedOrigins: ["https://allowed.example"] }),
      "origin_not_allowed",
    );
    expect(lookup).not.toHaveBeenCalled();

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

    // One private address among several is enough to refuse the name.
    resolves("93.184.216.34", "10.0.0.42");
    await expectFetchError(
      fetchPage("https://rebind.example/test", { allowedOrigins: ["https://rebind.example"] }),
      "ssrf_blocked",
    );
    // The address that was checked is the one that is dialed, whatever the name says next.
    const named = `http://localhost:${originA.split(":")[2]}`;
    lookup.mockReset();
    lookup.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }] as never);
    lookup.mockResolvedValue([{ address: "169.254.169.254", family: 4 }] as never);
    const pinned = await fetchPage(`${named}/data.json`, { allowLoopbackOrigins: [named], format: "json" });
    expect(pinned.status).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockRestore();

    for (const [p, detail] of [
      ["/redir-private", "ssrf_private_ip_blocked"],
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

    const profileA = { store, profileId: "acct-a", principalId: "tenant-fetch" };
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
    const lookup = spyOn(dns, "lookup").mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as never);
    const resDual = await fetchAuth("/redir-to-localhost-b", {
      allowLoopbackOrigins: [originA, localhostOriginB],
      profile: { store, profileId: "acct-dual", principalId: "tenant-fetch" },
    });
    lookup.mockRestore();
    expect(resDual.json).toEqual({
      server: "B",
      path: "/land",
      cookie: "b_cookie=from-localhost",
      authorization: null,
    });

    expect(
      cookieHeaderFor(
        [
          { name: "sec", value: "yes", domain: ".example.com", path: "/v1", secure: true },
          { name: "host", value: "exact", domain: "example.com", path: "/" },
        ],
        new URL("https://sub.example.com/v1/items"),
      ),
    ).toBe("sec=yes");
    expect(
      cookieHeaderFor(
        [{ name: "sec", value: "yes", domain: ".example.com", path: "/v1", secure: true }],
        new URL("https://evil-example.com/v1/items"),
      ),
    ).toBeUndefined();

    await expectFetchError(
      fetchAuth("/app/me", {
        profile: { store, profileId: "missing-id", principalId: "tenant-fetch" },
      }),
      "fetch_failed",
    );
    await expectFetchError(
      fetchAuth("/app/me", { profile: { store, profileId: "acct-a", principalId: "other-tenant" } }),
      "fetch_failed",
    );
    store.revoke("tenant-fetch", "acct-a", nowMs + 1);
    await expect(
      fetchAuth("/app/me", {
        profile: { store, profileId: "acct-a", principalId: "tenant-fetch" },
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
