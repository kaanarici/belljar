// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { decodeGraduatedReadPlan, type SessionCookieState } from "@belljar/contracts";
import {
  executeGraduatedRead,
  type GraduatedReadPlan,
  type GraduatedReadPolicy,
  GraduatedReadRegistry,
  qualifyGraduatedRead,
  verifyGraduatedReadPlanDigest,
} from "../src/graduated-read.ts";
import { buildGraduatedReadCookieHeader } from "../src/graduated-read-cookies.ts";
import type { CompiledStep } from "../src/workflow-model.ts";

const NOW_SEC = 1_700_000_000;
const PREDICATE = {
  requiredKeys: ["ok", "items"],
  nonEmptyArrayPath: "items",
  equals: { ok: true },
} as const;
const SECRET_SID = "secret_session_token_987654321";
const SECRET_SCOPED = "scoped_path_token_abcdef";
const SECRET_SECURE = "https_only_cookie_secret_xyz";
const SECRET_EXPIRED = "expired_cookie_secret_000";
const SECRET_OTHER_DOMAIN = "other_domain_secret_111";
const SECRET_WRONG_PATH = "wrong_path_secret_222";

let srvA: http.Server;
let srvB: http.Server;
let originA: string;
let originB: string;
let requestsA = 0;
let requestsB = 0;
let lastCookieA: string | undefined;
let lastCookieB: string | undefined;
let serverAMode: "ok" | "401" | "redirect_b" | "redirect_same_origin" = "ok";

beforeAll(async () => {
  srvA = http.createServer((req, res) => {
    requestsA++;
    lastCookieA = req.headers.cookie;
    if (serverAMode === "401") {
      res
        .writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (serverAMode === "redirect_b") {
      res.writeHead(302, { location: `${originB}/api/private/landing` }).end();
      return;
    }
    if (serverAMode === "redirect_same_origin" && req.url === "/public") {
      res.writeHead(302, { location: "/api/private/orders" }).end();
      return;
    }
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ ok: true, items: [{ id: 1, authed: Boolean(req.headers.cookie) }] }));
  });
  srvB = http.createServer((req, res) => {
    requestsB++;
    lastCookieB = req.headers.cookie;
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ ok: true, items: [{ id: 2, server: "b" }] }));
  });
  srvA.listen(0, "127.0.0.1");
  srvB.listen(0, "127.0.0.1");
  await Promise.all([once(srvA, "listening"), once(srvB, "listening")]);
  originA = `http://127.0.0.1:${(srvA.address() as net.AddressInfo).port}`;
  originB = `http://127.0.0.1:${(srvB.address() as net.AddressInfo).port}`;
});

afterAll(async () => {
  await Promise.all([
    new Promise<void>((resolve) => srvA.close(() => resolve())),
    new Promise<void>((resolve) => srvB.close(() => resolve())),
  ]);
});

beforeEach(() => {
  serverAMode = "ok";
  lastCookieA = undefined;
  lastCookieB = undefined;
});

function credentialedStep(url: string): CompiledStep {
  return {
    kind: "http_replay",
    seq: 1,
    method: "GET",
    url,
    credentialed: true,
    expectedStatus: 200,
    expectedSchema: { type: "unknown" },
  };
}

function qualifyAuthPlan(policyOverrides: Partial<GraduatedReadPolicy> = {}): GraduatedReadPlan {
  const policy: GraduatedReadPolicy = {
    allowedOrigins: [],
    allowLoopbackOrigins: [originA],
    auth: { profileId: "acct_main", cookieOrigins: [originA] },
    ...policyOverrides,
  };
  const res = qualifyGraduatedRead(
    { traceId: "auth_trace", steps: [credentialedStep(`${originA}/api/private/orders`)] },
    { policy, predicates: { 1: PREDICATE }, planId: "orders_authed" },
  );
  if (!res.ok) throw new Error(`${res.reason}: ${res.detail}`);
  return res.plan;
}

describe("buildGraduatedReadCookieHeader", () => {
  test("enforces RFC 6265 expiry, Secure, domain, IP, path, injection defense, and path ordering", () => {
    const cookies: SessionCookieState[] = [
      { name: "root", value: "1", domain: ".example.com", path: "/" },
      { name: "deep", value: "2", domain: "api.example.com", path: "/v1/orders" },
      { name: "mid", value: "3", domain: "example.com", path: "/v1" },
      { name: "boundary_miss", value: "x", domain: "example.com", path: "/v10" },
      { name: "wrong_sub", value: "x", domain: "notexample.com", path: "/" },
      { name: "expired_eq", value: "x", domain: "example.com", path: "/", expires: NOW_SEC },
      { name: "expired_past", value: "x", domain: "example.com", path: "/", expires: NOW_SEC - 5 },
      { name: "future", value: "4", domain: "example.com", path: "/v1", expires: NOW_SEC + 60 },
      { name: "session", value: "5", domain: "example.com", path: "/", expires: -1 },
      { name: "sec", value: "6", domain: "example.com", path: "/", secure: true },
      { name: "bad\r\nname", value: "x", domain: "example.com", path: "/" },
      { name: "bad_val_nl", value: "a\nb", domain: "example.com", path: "/" },
      { name: "bad_val_nul", value: "a\0b", domain: "example.com", path: "/" },
      { name: "bad_val_semi", value: "a; evil=1", domain: "example.com", path: "/" },
      { name: "bad_val_c0", value: "a\x07b", domain: "example.com", path: "/" },
      { name: "bad_val_del", value: "a\x7fb", domain: "example.com", path: "/" },
      { name: "bad space", value: "x", domain: "example.com", path: "/" },
    ];

    expect(
      buildGraduatedReadCookieHeader(cookies, new URL("https://api.example.com/v1/orders/42"), NOW_SEC),
    ).toBe("deep=2; future=4; mid=3; root=1; sec=6; session=5");

    // Plain HTTP must never receive `secure: true` cookies.
    expect(
      buildGraduatedReadCookieHeader(cookies, new URL("http://api.example.com/v1/orders/42"), NOW_SEC),
    ).toBe("deep=2; future=4; mid=3; root=1; session=5");

    // Suffix boundary: `notexample.com` must never match `example.com`.
    expect(
      buildGraduatedReadCookieHeader(cookies, new URL("https://notexample.com/v1/orders"), NOW_SEC),
    ).toBe("wrong_sub=x");

    // Path boundary: `/v1` must not match `/v10`.
    expect(buildGraduatedReadCookieHeader(cookies, new URL("https://api.example.com/v10"), NOW_SEC)).toBe(
      "boundary_miss=x; root=1; sec=6; session=5",
    );

    // IP addresses reject suffix matches and only accept exact host matches.
    const ipCookies: SessionCookieState[] = [
      { name: "exact_ip", value: "ok", domain: "127.0.0.1", path: "/" },
      { name: "suffix_ip", value: "nope", domain: ".0.0.1", path: "/" },
      { name: "suffix_ip2", value: "nope", domain: "1", path: "/" },
      { name: "ipv6_exact", value: "v6", domain: "::1", path: "/" },
    ];
    expect(buildGraduatedReadCookieHeader(ipCookies, new URL("http://127.0.0.1:8080/api"), NOW_SEC)).toBe(
      "exact_ip=ok",
    );
    expect(buildGraduatedReadCookieHeader(ipCookies, new URL("http://[::1]:8080/api"), NOW_SEC)).toBe(
      "ipv6_exact=v6",
    );
    expect(
      buildGraduatedReadCookieHeader(ipCookies, new URL("http://10.0.0.1/api"), NOW_SEC),
    ).toBeUndefined();
    expect(buildGraduatedReadCookieHeader([], new URL("https://example.com/"), NOW_SEC)).toBeUndefined();
  });
});

describe("authenticated graduated-read qualification", () => {
  test("refuses credentialed workflow without policy.auth", () => {
    const res = qualifyGraduatedRead(
      { traceId: "t1", steps: [credentialedStep(`${originA}/api/private/orders`)] },
      { policy: { allowedOrigins: [], allowLoopbackOrigins: [originA] }, predicates: { 1: PREDICATE } },
    );
    expect(res).toMatchObject({ ok: false, reason: "credentialed_step" });
  });

  test("refuses credentialed workflow when cookieOrigins does not cover step origin", () => {
    const res = qualifyGraduatedRead(
      { traceId: "t2", steps: [credentialedStep(`${originB}/api/private/orders`)] },
      {
        policy: {
          allowedOrigins: [],
          allowLoopbackOrigins: [originA, originB],
          auth: { profileId: "acct_main", cookieOrigins: [originA] },
        },
        predicates: { 1: PREDICATE },
      },
    );
    expect(res).toMatchObject({ ok: false, reason: "auth_origin_not_allowed" });
  });

  test("refuses policy.auth.cookieOrigins outside allowed origins or invalid profileId", () => {
    const step = [credentialedStep(`${originA}/api/private/orders`)];
    const outside = qualifyGraduatedRead(
      { traceId: "t3", steps: step },
      {
        policy: {
          allowedOrigins: [],
          allowLoopbackOrigins: [originA],
          auth: { profileId: "acct_main", cookieOrigins: [originA, originB] },
        },
        predicates: { 1: PREDICATE },
      },
    );
    expect(outside).toMatchObject({ ok: false, reason: "invalid_policy" });

    const badProfile = qualifyGraduatedRead(
      { traceId: "t4", steps: step },
      {
        policy: {
          allowedOrigins: [],
          allowLoopbackOrigins: [originA],
          auth: { profileId: "../escape", cookieOrigins: [originA] },
        },
        predicates: { 1: PREDICATE },
      },
    );
    expect(badProfile).toMatchObject({ ok: false, reason: "invalid_policy" });

    const emptyOrigins = qualifyGraduatedRead(
      { traceId: "t5", steps: step },
      {
        policy: {
          allowedOrigins: [],
          allowLoopbackOrigins: [originA],
          auth: { profileId: "acct_main", cookieOrigins: [] },
        },
        predicates: { 1: PREDICATE },
      },
    );
    expect(emptyOrigins).toMatchObject({ ok: false, reason: "invalid_policy" });
  });

  test("seals policy.auth into planDigest and breaks verification if profileId is mutated", async () => {
    const plan = qualifyAuthPlan();
    expect(plan.policy.auth).toEqual({ profileId: "acct_main", cookieOrigins: [originA] });
    expect(verifyGraduatedReadPlanDigest(plan)).toBe(true);
    expect(decodeGraduatedReadPlan(plan).ok).toBe(true);

    const mutated: GraduatedReadPlan = {
      ...plan,
      policy: { ...plan.policy, auth: { profileId: "acct_other", cookieOrigins: [originA] } },
    };
    expect(verifyGraduatedReadPlanDigest(mutated)).toBe(false);
    const before = requestsA;
    const run = await executeGraduatedRead(mutated, { cookies: [] });
    expect(run).toMatchObject({ ok: false, reason: "plan_digest_mismatch", quarantine: true });
    expect(requestsA).toBe(before);
  });
});

describe("authenticated graduated-read execution", () => {
  const sampleCookies: SessionCookieState[] = [
    { name: "sid", value: SECRET_SID, domain: "127.0.0.1", path: "/", expires: NOW_SEC + 3600 },
    { name: "scoped", value: SECRET_SCOPED, domain: "127.0.0.1", path: "/api/private" },
    { name: "secure_only", value: SECRET_SECURE, domain: "127.0.0.1", path: "/", secure: true },
    { name: "expired", value: SECRET_EXPIRED, domain: "127.0.0.1", path: "/", expires: NOW_SEC - 10 },
    { name: "other_dom", value: SECRET_OTHER_DOMAIN, domain: "example.com", path: "/" },
    { name: "wrong_path", value: SECRET_WRONG_PATH, domain: "127.0.0.1", path: "/api/private2" },
    { name: "inject\r\n", value: "evil", domain: "127.0.0.1", path: "/" },
  ];

  test("fails closed before any HTTP request when options.cookies is omitted", async () => {
    const plan = qualifyAuthPlan();
    const before = requestsA;
    const result = await executeGraduatedRead(plan);
    expect(result).toMatchObject({
      ok: false,
      reason: "auth_cookies_required",
      quarantine: false,
      planDigest: plan.planDigest,
    });
    expect(requestsA).toBe(before);
  });

  test("sends only matching cookies, succeeds, and never leaks cookie values into results", async () => {
    const plan = qualifyAuthPlan();
    const result = await executeGraduatedRead(plan, { cookies: sampleCookies, nowSec: NOW_SEC });
    if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
    expect(lastCookieA).toBe(`scoped=${SECRET_SCOPED}; sid=${SECRET_SID}`);
    expect(result.steps[0]?.data).toEqual({ ok: true, items: [{ id: 1, authed: true }] });

    const serialized = JSON.stringify(result);
    for (const secret of [
      SECRET_SID,
      SECRET_SCOPED,
      SECRET_SECURE,
      SECRET_EXPIRED,
      SECRET_OTHER_DOMAIN,
      SECRET_WRONG_PATH,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  test("strips Cookie header on cross-origin redirect from origin A to origin B", async () => {
    serverAMode = "redirect_b";
    const plan = qualifyAuthPlan({
      allowLoopbackOrigins: [originA, originB],
      maxRedirects: 1,
      auth: { profileId: "acct_main", cookieOrigins: [originA] },
    });
    const beforeB = requestsB;
    const result = await executeGraduatedRead(plan, { cookies: sampleCookies, nowSec: NOW_SEC });
    if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
    expect(lastCookieA).toBe(`scoped=${SECRET_SCOPED}; sid=${SECRET_SID}`);
    expect(requestsB).toBe(beforeB + 1);
    expect(lastCookieB).toBeUndefined();
    expect(result.steps[0]?.data).toEqual({ ok: true, items: [{ id: 2, server: "b" }] });
  });

  test("re-evaluates path-scoped cookies on same-origin redirects", async () => {
    serverAMode = "redirect_same_origin";
    const qualified = qualifyGraduatedRead(
      { traceId: "redir_path", steps: [credentialedStep(`${originA}/public`)] },
      {
        policy: {
          allowedOrigins: [],
          allowLoopbackOrigins: [originA],
          maxRedirects: 1,
          auth: { profileId: "acct_main", cookieOrigins: [originA] },
        },
        predicates: { 1: PREDICATE },
        planId: "redir_same_origin_plan",
      },
    );
    if (!qualified.ok) throw new Error(qualified.reason);
    const result = await executeGraduatedRead(qualified.plan, { cookies: sampleCookies, nowSec: NOW_SEC });
    if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
    // Second hop `/api/private/orders` gets the `/api/private` scoped cookie, not just `/`.
    expect(lastCookieA).toBe(`scoped=${SECRET_SCOPED}; sid=${SECRET_SID}`);
  });

  test("quarantines plan on 401 session expiry until requalify and never leaks cookies on failure", async () => {
    const registry = new GraduatedReadRegistry();
    const plan = qualifyAuthPlan();
    registry.register(plan);
    expect(registry.summaries()[0]?.profileId).toBe("acct_main");

    serverAMode = "401";
    const failed = await registry.execute(plan.planId, { cookies: sampleCookies, nowSec: NOW_SEC });
    expect(failed).toMatchObject({
      ok: false,
      reason: "status_drift",
      quarantine: true,
      status: 401,
    });
    const failedSerialized = JSON.stringify(failed);
    expect(failedSerialized).not.toContain(SECRET_SID);
    expect(failedSerialized).not.toContain(SECRET_SCOPED);
    expect(registry.quarantineReason(plan.planId)).toBe("status_drift");

    // Quarantined plan refuses to run even after upstream recovers.
    serverAMode = "ok";
    const before = requestsA;
    const blocked = await registry.execute(plan.planId, { cookies: sampleCookies, nowSec: NOW_SEC });
    expect(blocked).toMatchObject({ ok: false, reason: "plan_quarantined", quarantine: true });
    expect(requestsA).toBe(before);

    // Requalify lifts quarantine and resumes execution.
    registry.requalify(qualifyAuthPlan());
    const recovered = await registry.execute(plan.planId, { cookies: sampleCookies, nowSec: NOW_SEC });
    expect(recovered.ok).toBe(true);
    expect(JSON.stringify(registry.summaries())).not.toContain(SECRET_SID);
  });
});
