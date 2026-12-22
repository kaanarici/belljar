// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as dns from "node:dns/promises";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowser } from "../src/index.ts";

// Chrome treats loopback and IP addresses differently from real sites, so this one needs a public name. The name
// resolves to a public address, and a local proxy stands in for the internet behind it.
const SITE = "http://shop.example.com";
const SECURE = "https://shop.example.com";
// Every .dev name is on the list of sites Chrome only opens over https.
const HTTPS_ONLY = "shop.example.dev";
const ADDRESS = "93.184.215.14";
const realLookup = dns.lookup;
const lookup = (host: string, options: { all: true }) =>
  host === new URL(SITE).hostname || host === HTTPS_ONLY
    ? Promise.resolve([{ address: ADDRESS, family: 4 }])
    : realLookup(host, options);
mock.module("node:dns/promises", () => ({ ...dns, lookup, default: { ...dns, lookup } }));

const dir = mkdtempSync(join(tmpdir(), "belljar-plain-http-"));
const file = (name: string) => join(dir, name);
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;
const seen: string[] = [];
const redirects: Record<string, string> = {
  "/moved": "http://elsewhere.example.net/",
  "/to-https": `${SECURE}/`,
  "/to-other-port": `${SECURE}:8443/`,
  "/to-http": `${SITE}/`,
};
const answer =
  (scheme: string): http.RequestListener =>
  (req, res) => {
    const { pathname } = new URL(req.url ?? "/", SITE);
    if (pathname !== "/favicon.ico") seen.push(`${scheme} ${pathname}`);
    const location = redirects[pathname];
    if (location) res.writeHead(302, { location });
    // A site cannot pass its answer off as Belljar's.
    else res.writeHead(200, { "content-type": "text/html", "x-belljar-egress": "made_up" });
    res.end(`<title>Shop</title><h1>Over ${scheme}</h1>`);
  };
const internet = http.createServer(answer("http"));
let secure!: https.Server;
internet.on("connect", (req, socket: net.Socket) => {
  if (req.url !== `${ADDRESS}:443`) {
    seen.push(`CONNECT ${req.url}`);
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    return;
  }
  const site = net.connect(portOf(secure), "127.0.0.1", () => {
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    socket.pipe(site).pipe(socket);
  });
  for (const end of [socket, site]) end.on("error", () => socket.destroy());
});

beforeAll(async () => {
  const openssl = (...args: string[]) => {
    const { status, stderr } = spawnSync("openssl", args, { encoding: "utf8" });
    if (status !== 0) throw new Error(stderr);
  };
  writeFileSync(
    file("ext"),
    "basicConstraints=CA:FALSE\nsubjectAltName=DNS:shop.example.com,DNS:shop.example.dev\nextendedKeyUsage=serverAuth\n",
  );
  const key = ["-nodes", "-newkey", "rsa:2048", "-subj"];
  openssl(
    "req",
    "-x509",
    "-days",
    "2",
    ...key,
    "/CN=Belljar Test CA",
    "-keyout",
    file("ca.key"),
    "-out",
    file("ca.pem"),
  );
  openssl("req", ...key, "/CN=shop.example.com", "-keyout", file("key"), "-out", file("csr"));
  openssl(
    "x509",
    "-req",
    "-days",
    "2",
    "-in",
    file("csr"),
    "-CA",
    file("ca.pem"),
    "-CAkey",
    file("ca.key"),
    "-CAcreateserial",
    "-extfile",
    file("ext"),
    "-out",
    file("crt"),
  );
  const cert = readFileSync(file("crt"), "utf8") + readFileSync(file("ca.pem"), "utf8");
  secure = https.createServer({ key: readFileSync(file("key")), cert }, answer("https"));
  for (const server of [internet, secure]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
});
afterAll(() => {
  internet.close();
  secure?.close();
  mock.module("node:dns/promises", () => dns);
  rmSync(dir, { recursive: true, force: true });
});

test("real Chrome opens a public http site, and follows it to its own https address and nowhere else", async () => {
  const browser = createBrowser({
    warmPoolSize: 0,
    caBundlePem: readFileSync(file("ca.pem"), "utf8"),
    upstreamProxy: { url: `http://127.0.0.1:${portOf(internet)}`, tier: "isp" },
  });
  const visit = async (allow: string[], url: string, followOffsiteRedirects?: boolean) => {
    const session = await browser.open({ allow, egressPolicy: { followOffsiteRedirects } });
    seen.length = 0;
    try {
      return await session.goto(url).then(
        (page) => `opened ${page.finalUrl}`,
        (error) => `${error.name}: ${error.message}`,
      );
    } finally {
      await session.close();
    }
  };
  try {
    const session = await browser.open({ allow: [SITE] });
    const page = await session.goto(`${SITE}/`);
    expect([page.finalUrl, page.status, seen]).toEqual([`${SITE}/`, 200, ["http /"]]);
    expect((await session.snapshot()).tree).toContain("Over http");
    await session.close();

    const both = await browser.open({ allow: [SITE, SECURE] });
    seen.length = 0;
    const secured = await both.goto(`${SITE}/to-https`);
    expect([secured.finalUrl, secured.status, seen]).toEqual([
      `${SECURE}/`,
      200,
      ["http /to-https", "https /"],
    ]);
    expect((await both.snapshot()).tree).toContain("Over https");
    await both.close();
    expect(await visit([`http://${HTTPS_ONLY}`, `https://${HTTPS_ONLY}`], `http://${HTTPS_ONLY}/`)).toBe(
      `opened https://${HTTPS_ONLY}/`,
    );

    // Belljar's refusals are its own, by name, and nothing is asked of the address behind the redirect.
    const cases: Array<[allow: string[], url: string, reason: string, ...asked: string[]]> = [
      [[`http://${HTTPS_ONLY}`], `http://${HTTPS_ONLY}/`, "redirect_origin_not_allowed"],
      [[SITE], `${SITE}/to-https`, "redirect_origin_not_allowed", "http /to-https"],
      [[SITE, SECURE], `${SITE}/moved`, "offsite_redirect_blocked", "http /moved"],
      [
        [SITE, SECURE, `${SECURE}:8443`],
        `${SITE}/to-other-port`,
        "offsite_redirect_blocked",
        "http /to-other-port",
      ],
      [[SITE, SECURE], `${SECURE}/to-http`, "offsite_redirect_blocked", "https /to-http"],
    ];
    for (const [allow, url, reason, ...asked] of cases) {
      const said = await visit(allow, url, reason === "offsite_redirect_blocked" ? false : undefined);
      expect(said).toStartWith("EgressRefusedError: ");
      expect(said).toContain(reason);
      expect(seen).toEqual(asked);
    }
  } finally {
    await browser.close();
  }
}, 90_000);
