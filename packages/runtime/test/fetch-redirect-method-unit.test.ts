// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fetchPage } from "../src/index.ts";

const landed: Array<{ method: string; body: string }> = [];
let server: http.Server;
let origin = "";

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const status = Number(/^\/redirect\/(\d{3})$/.exec(req.url ?? "")?.[1]);
    if (status) {
      res.writeHead(status, { location: "/land" });
      return res.end();
    }
    landed.push({ method: req.method ?? "", body });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("full representation");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const cases: Array<[method: string, status: number, finalMethod: string, keepsBody: boolean]> = [
  ["HEAD", 303, "HEAD", false],
  ["GET", 303, "GET", false],
  ["POST", 303, "GET", false],
  ["PUT", 303, "GET", false],
  ["POST", 302, "GET", false],
  ["POST", 301, "GET", false],
  ["PUT", 302, "PUT", true],
  ["POST", 307, "POST", true],
  ["POST", 308, "POST", true],
];

for (const [method, status, finalMethod, keepsBody] of cases)
  test(`${method} through ${status} arrives as ${finalMethod}${keepsBody ? " with its body" : ""}`, async () => {
    landed.length = 0;
    const withBody = method !== "GET" && method !== "HEAD";
    const result = await fetchPage(`${origin}/redirect/${status}`, {
      allowLoopbackOrigins: [origin],
      method,
      format: "text",
      ...(withBody
        ? { body: "payload=1", headers: { "content-type": "application/x-www-form-urlencoded" } }
        : {}),
    });
    expect(result.redirectCount).toBe(1);
    expect(landed).toEqual([{ method: finalMethod, body: keepsBody ? "payload=1" : "" }]);
    if (finalMethod === "HEAD") expect([result.content, result.bytes]).toEqual(["", 0]);
    else expect(result.content).toContain("full representation");
  });
