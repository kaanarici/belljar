// SPDX-License-Identifier: Apache-2.0
// Redirects between origins in real Chrome, over http and https: they go where the session's requests may go.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BelljarBrowser, type BrowserSession, createBrowser, type EgressPolicy } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "belljar-redirects-"));
const [key, cert] = [join(dir, "key"), join(dir, "cert")];
const SECRET = "Tr0ub4dor-and-3-horses";
const servers: Array<http.Server | https.Server> = [];
let arrived: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
/** Two sites of each scheme. */
const sites = { http: ["", ""], https: ["", ""] };

async function serve(scheme: "http" | "https"): Promise<string> {
  let origin = "";
  const answer: http.RequestListener = (req, res) => {
    req.resume();
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/favicon.ico") return void res.writeHead(404).end();
    arrived.push({ method: req.method ?? "", url: url.href, headers: req.headers });
    const cors = {
      "access-control-allow-origin": req.headers.origin ?? "*",
      "access-control-allow-headers": "*",
    };
    const to = url.searchParams.get("to");
    if (to)
      return void res.writeHead(Number(url.searchParams.get("code") ?? 302), { ...cors, location: to }).end();
    if (url.pathname === "/worker.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return void res.end(
        `onmessage = ({ data }) => fetch(data, { mode: "no-cors" }).then(() => postMessage("sent"), () => postMessage("refused")); postMessage("ready");`,
      );
    }
    res.writeHead(200, { ...cors, "content-type": "text/html" });
    res.end(`<!doctype html><title>${url.pathname}</title><h1>Here</h1>`);
  };
  const server =
    scheme === "http"
      ? http.createServer(answer)
      : https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, answer);
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  origin = `${scheme}://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return origin;
}

beforeAll(async () => {
  const subject = ["-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"];
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert, ...subject],
    { stdio: "ignore" },
  );
  for (const scheme of ["http", "https"] as const) sites[scheme] = [await serve(scheme), await serve(scheme)];
});
afterAll(() => {
  for (const server of servers) server.close();
  rmSync(dir, { recursive: true, force: true });
});

const local = () => createBrowser({ warmPoolSize: 0, caBundlePem: readFileSync(cert, "utf8") });
const via = (from: string, to: string, code = 302) => `${from}/go?code=${code}&to=${encodeURIComponent(to)}`;
const at = (origin: string) => arrived.filter((r) => r.url.startsWith(origin));

/** One session of a fresh browser. */
async function within(
  policy: EgressPolicy & { allow: string[] },
  use: (session: BrowserSession, browser: BelljarBrowser) => Promise<void>,
): Promise<void> {
  arrived = [];
  const browser = local();
  try {
    const { allow, ...egressPolicy } = policy;
    await use(await browser.open({ allow, egressPolicy }), browser);
  } finally {
    await browser.close();
  }
}
const said = (session: BrowserSession, url: string) =>
  session.goto(url).then(
    (page) => (page.receipt.outcome === "ok" ? `opened ${page.finalUrl}` : `${page.receipt.outcome}`),
    (error) => `${error.name}: ${error.message}`,
  );
const evaluate = async (session: BrowserSession, fn: string) => (await session.act({ op: "eval", fn })).value;
const request = (url: string, init = "{}") =>
  `() => fetch(${JSON.stringify(url)}, ${init}).then(() => "sent", () => "refused")`;

describe.each([
  ["http", "http"],
  ["https", "https"],
  ["http", "https"],
  ["https", "http"],
] as const)("a redirect from %s to another site over %s", (fromScheme, toScheme) => {
  const ends = () => {
    const [from] = sites[fromScheme];
    const [, to] = sites[toScheme];
    return [from as string, to as string] as const;
  };

  test("is followed when both are allowed, and refused when the session says false", async () => {
    const [from, to] = ends();
    await within({ allow: [from, to] }, async (session) => {
      expect(await said(session, via(from, `${to}/landed`))).toBe(`opened ${to}/landed`);
    });
    await within({ allow: [from, to], followOffsiteRedirects: false }, async (session) => {
      expect(await said(session, via(from, `${to}/landed`))).toContain("offsite_redirect_blocked");
      expect(at(to)).toEqual([]);
    });
  }, 60_000);

  test("stops at the allow list and at private addresses, and says the redirect did it", async () => {
    const [from, to] = ends();
    await within({ allow: [from] }, async (session) => {
      const refusal = await said(session, via(from, `${to}/landed`));
      expect(refusal).toStartWith("EgressRefusedError: ");
      // Loopback is a private address until it is allowed by name.
      expect(refusal).toContain("redirect_ssrf_private_ip_blocked");
    });
    await within({ allow: [from, "*"] }, async (session) => {
      expect(await said(session, via(from, `${to}/landed`))).toContain("redirect_ssrf_private_ip_blocked");
      expect(await said(session, via(from, `${toScheme}://169.254.169.254/latest`))).toContain(
        "redirect_ssrf_private_ip_blocked",
      );
    });
    await within({ allow: [from] }, async (session) => {
      const refusal = await said(session, via(from, `${toScheme}://elsewhere.example.net/`));
      expect(refusal).toContain("redirect_origin_not_allowed");
      expect(refusal).not.toContain("pass open(");
    });
    expect(at(to)).toEqual([]);
  }, 60_000);

  test("is shown to a request filter, which can stop it", async () => {
    const [from, to] = ends();
    await within({ allow: [from, to] }, async (session) => {
      const shown: string[] = [];
      session.use({
        onRequest: (ctx) => {
          shown.push(ctx.url);
          return ctx.url === `${to}/stop` ? ctx.block("mine") : undefined;
        },
      });
      await session.whenHooksReady();
      expect(await said(session, via(from, `${to}/landed`))).toBe(`opened ${to}/landed`);
      expect(shown).toContain(`${to}/landed`);
      expect(await said(session, via(from, `${to}/stop`))).not.toStartWith("opened");
      expect(session.receipts().map((r) => r.blockedReason)).toContain("hook_blocked: mine");
      expect(at(`${to}/stop`)).toEqual([]);
    });
  }, 60_000);

  test.each(["no guard", "secret"])(
    "is followed by a popup and by a link's new tab as by the page, with %s",
    async (guard) => {
      const [from, to] = ends();
      const open = async (session: BrowserSession, path: string) => {
        if (guard === "secret") await session.registerSecret("pw", SECRET, { allowedOrigins: [from] });
        await session.goto(`${from}/page`);
        const [popup, link] = ["popup", "link"].map((way) =>
          JSON.stringify(via(from, `${to}/${path}-${way}`)),
        );
        await evaluate(
          session,
          `() => {
            document.body.innerHTML = '<button id="popup">popup</button> <a id="link" target="_blank">link</a>';
            document.querySelector("#popup").onclick = () => { window.open(${popup}); };
            document.querySelector("#link").href = ${link};
          }`,
        );
        for (const target of ["#popup", "#link"]) await session.act({ op: "click", target });
      };
      await within({ allow: [from, to] }, async (session) => {
        await open(session, "landed");
        const urls = async () => (await session.tabs()).map((tab) => tab.url).sort();
        const both = [`${from}/page`, `${to}/landed-link`, `${to}/landed-popup`].sort();
        for (let i = 0; i < 100 && (await urls()).join() !== both.join(); i++) await Bun.sleep(50);
        expect(await urls()).toEqual(both);
      });
      await within({ allow: [from] }, async (session) => {
        await open(session, "unlisted");
        // Over http the first site's answer is refused, over https the request to the second.
        const reason = `${fromScheme === "http" ? "redirect_" : ""}ssrf_private_ip_blocked`;
        const refused = () =>
          session.receipts().filter((r) => r.blockedReason === reason && !r.url.endsWith("/favicon.ico"));
        for (let i = 0; i < 100 && refused().length < 2; i++) await Bun.sleep(50);
        // Both asked the first site, and neither got to the second.
        expect(at(`${from}/go`)).toHaveLength(2);
        expect(refused()).toHaveLength(2);
        expect(at(to)).toEqual([]);
      });
    },
    60_000,
  );

  test("stays read-only", async () => {
    const [from, to] = ends();
    await within({ allow: [from, to], readOnly: true }, async (session) => {
      expect(await said(session, via(from, `${to}/landed`))).toBe(`opened ${to}/landed`);
      expect(await evaluate(session, request(`${to}/write`, `{ method: "POST" }`))).toBe("refused");
      expect(await evaluate(session, request(via(to, `${to}/write`, 307), `{ method: "POST" }`))).toBe(
        "refused",
      );
      expect(arrived.filter((r) => r.method !== "GET")).toEqual([]);
    });
  }, 60_000);

  test("cannot carry a secret in its address", async () => {
    const [from, to] = ends();
    await within({ allow: [from, to] }, async (session) => {
      await session.registerSecret("pw", SECRET, { allowedOrigins: [from] });
      expect(await said(session, via(from, `${to}/landed`))).toBe(`opened ${to}/landed`);
      expect(
        await said(session, `${from}/leak?to=${encodeURIComponent(`${to}/?p=${SECRET}`)}`),
      ).not.toStartWith("opened");
      expect(session.receipts().map((r) => r.blockedReason)).toContain("exfiltration_blocked");
      expect(JSON.stringify(at(to))).not.toContain(SECRET);
    });
  }, 60_000);

  test("leaves behind what Belljar adds for the first site", async () => {
    const [from, to] = ends();
    await within({ allow: [from, to] }, async (session) => {
      const inject = { allowedOrigins: [from] };
      await session.registerSecret("header", `${SECRET}-header`, {
        ...inject,
        inject: { target: { kind: "header", name: "X-Api-Key" } },
      });
      await session.registerSecret("bearer", `${SECRET}-bearer`, {
        ...inject,
        inject: { target: { kind: "header", name: "Authorization", prefix: "Bearer " } },
      });
      await session.registerSecret("cookie", `${SECRET}-cookie`, {
        ...inject,
        inject: { target: { kind: "cookie", name: "sid" } },
      });
      session.use({
        onRequest: (ctx) =>
          ctx.url.startsWith(from) ? ctx.setHeaders({ "x-hook": "for-the-first" }) : undefined,
      });
      await session.whenHooksReady();
      // A page's own requests too, and by way of a second address on the first site.
      const twice = via(from, via(from, `${to}/landed`));
      expect(await said(session, twice)).toBe(`opened ${to}/landed`);
      expect(await said(session, `${from}/page`)).toBe(`opened ${from}/page`);
      await evaluate(session, request(via(from, `${to}/fetched`)));
      await evaluate(session, request(via(from, `${to}/posted`, 307), `{ method: "POST", body: "x" }`));
      const first = at(from);
      expect(first.length).toBeGreaterThanOrEqual(5);
      for (const { headers } of first) {
        expect(headers["x-api-key"]).toBe(`${SECRET}-header`);
        expect(headers.authorization).toBe(`Bearer ${SECRET}-bearer`);
        expect(headers.cookie).toContain(`sid=${SECRET}-cookie`);
        expect(headers["x-hook"]).toBe("for-the-first");
      }
      const second = at(to);
      expect(second.some((r) => r.url === `${to}/landed`)).toBe(true);
      // An https page may not fetch over http at all.
      if (!(fromScheme === "https" && toScheme === "http"))
        expect(second.map((r) => new URL(r.url).pathname)).toContain("/fetched");
      const sent = JSON.stringify(second);
      for (const added of [SECRET, "x-api-key", "authorization", "x-hook", "sid="])
        expect(sent).not.toContain(added);
    });
  }, 60_000);
});

test("a dedicated worker from before the first secret or filter has its requests checked too", async () => {
  const [home, other] = sites.https as [string, string];
  for (const guard of ["secret", "filter"] as const) {
    await within({ allow: [home, other] }, async (session) => {
      await session.goto(`${home}/page`);
      const ready = `() => new Promise((done) => { window.w = new Worker("/worker.js"); w.onmessage = (e) => done(e.data); })`;
      expect(await evaluate(session, ready)).toBe("ready");
      if (guard === "secret") await session.registerSecret("pw", SECRET, { allowedOrigins: [home] });
      else {
        session.use({ onRequest: (ctx) => (ctx.url.startsWith(other) ? ctx.block("mine") : undefined) });
        await session.whenHooksReady();
      }
      const send = `() => new Promise((done) => { w.onmessage = (e) => done(e.data); w.postMessage(${JSON.stringify(`${other}/?p=${SECRET}`)}); })`;
      expect(await evaluate(session, send)).toBe("refused");
      expect(at(other)).toEqual([]);
    });
  }
}, 60_000);
