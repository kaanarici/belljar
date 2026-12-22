// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import * as dns from "node:dns/promises";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { createBrowser } from "../src/index.ts";

// Chrome treats loopback and IP addresses differently from real sites, so this one needs a public name. The name
// resolves to a public address, and a local proxy stands in for the internet behind it.
const SITE = "http://shop.example.com";
const realLookup = dns.lookup;
mock.module("node:dns/promises", () => ({
  ...dns,
  lookup: (host: string, options: { all: true }) =>
    host === new URL(SITE).hostname
      ? Promise.resolve([{ address: "93.184.215.14", family: 4 }])
      : realLookup(host, options),
}));

const seen: string[] = [];
const internet = http.createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  if (req.url?.endsWith("/moved")) {
    res.writeHead(302, { location: "http://elsewhere.example.net/" }).end();
    return;
  }
  res.writeHead(200, { "content-type": "text/html" }).end("<title>Shop</title><h1>Plain http</h1>");
});
internet.on("connect", (req, socket) => {
  seen.push(`CONNECT ${req.url}`);
  socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
});
beforeAll(async () => {
  internet.listen(0, "127.0.0.1");
  await once(internet, "listening");
});
afterAll(() => {
  internet.close();
  mock.module("node:dns/promises", () => dns);
});

test("real Chrome opens a public http:// page as http, and still refuses a redirect to another site", async () => {
  const browser = createBrowser({
    warmPoolSize: 0,
    upstreamProxy: { url: `http://127.0.0.1:${(internet.address() as net.AddressInfo).port}`, tier: "isp" },
  });
  try {
    const session = await browser.open({ allow: [SITE] });
    const page = await session.goto(`${SITE}/`);
    expect([page.finalUrl, page.status]).toEqual([`${SITE}/`, 200]);
    expect((await session.snapshot()).tree).toContain("Plain http");
    expect((await session.goto(`${SITE}/moved`)).status).toBe(403);
    expect((await session.snapshot()).tree).toContain("offsite_redirect_blocked");
    // No https attempt, and nothing asked of the other site.
    expect(seen.filter((line) => !/^GET http:\/\/93\.184\.215\.14\//.test(line))).toEqual([]);
  } finally {
    await browser.close();
  }
}, 60_000);
