// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type { CapturedApiExchange } from "@belljar/contracts";
import { exportApiSpec } from "../src/api-spec.ts";
import { shownHeaders } from "../src/redaction.ts";

test("a header whose name says it authenticates is redacted at capture, however plain its value", () => {
  const names = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "x-authorization",
    "x-auth",
    "X-Csrf",
    "x-xsrf",
    "x-user-jwt",
    "x-signature",
    "x-authentication-id",
  ];
  const left = new Set<string>();
  const headers = shownHeaders(Object.fromEntries(names.map((n) => [n, "secretword"])), left);
  expect(JSON.stringify(headers)).not.toContain("secretword");
  const [endpoint] = exportApiSpec([call(headers)], "https://shop.test/").endpoints;
  expect(endpoint?.omittedHeaders).toEqual(names.map((n) => n.toLowerCase()).sort());
  expect([...left].sort()).toEqual(names.map((n) => `header:${n.toLowerCase()}`).sort());
  const plain = { "x-author": "Ada", "x-authors": "Ada, Bo", "x-author-id": "7", "x-storefront": "web" };
  expect(shownHeaders(plain, left)).toEqual(plain);
});

const call = (requestHeaders: Record<string, string>): CapturedApiExchange => ({
  requestId: "r",
  method: "GET",
  url: "https://shop.test/api/catalog?page=1",
  origin: "https://shop.test",
  pathname: "/api/catalog",
  queryParams: { page: "1" },
  requestHeaders,
  responseHeaders: {},
  responseBody: { items: [] },
  responseBytes: 12,
  status: 200,
  contentType: "application/json",
  durationMs: 1,
  authRequired: false,
  capturedAtMs: 0,
});

test("an exported endpoint keeps what the site's code needs and names what it leaves out", () => {
  const browser = { "User-Agent": "Chrome", "sec-ch-ua": "x", Referer: "https://shop.test/", Accept: "*/*" };
  const secret = "9f8e7d6c5b4a39281706f5e4";
  const page = {
    ...browser,
    "X-Storefront": "web",
    "X-Api-Version": "2026-10-01",
    "X-Client-Token": "[REDACTED]",
    "X-Csrf": secret,
    "X-Visitor": "3f2b8c1e-7a4d-4e9b-9c55-0d6f1a2b3c4d",
  };
  const [endpoint] = exportApiSpec(
    [call({ ...page, "X-Trace": "1" }), call({ ...page, "X-Trace": "2" })],
    "https://shop.test/",
  ).endpoints;
  expect(endpoint?.replayHeaders).toEqual({
    accept: "*/*",
    "x-storefront": "web",
    "x-api-version": "2026-10-01",
  });
  expect(endpoint?.omittedHeaders).toEqual(["x-client-token", "x-csrf", "x-trace", "x-visitor"]);
  expect(JSON.stringify(endpoint)).not.toContain(secret);

  const [plain] = exportApiSpec([call(browser)], "https://shop.test/").endpoints;
  expect(plain?.replayHeaders).toEqual({ accept: "*/*" });
  expect(plain && "omittedHeaders" in plain).toBe(false);
});
