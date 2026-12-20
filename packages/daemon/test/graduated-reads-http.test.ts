// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  type GraduatedReadPlan,
  type HostBackend,
  HTTP_V1_ROUTES,
  sealGraduatedReadPlan,
} from "@belljar/contracts";
import { executeGraduatedRead } from "@belljar/runtime";
import type { DaemonHttpServer } from "../src/http-request.ts";
import { DaemonGraduatedReadStore, startDaemon } from "../src/index.ts";

const KEY_A = "belljar_sk_graduated_tenant_a_0123456789";
const KEY_B = "belljar_sk_graduated_tenant_b_0123456789";
const KEY_RESTRICTED = "belljar_sk_graduated_restricted_0123456";
const API_KEYS = [
  { keyId: "a", key: KEY_A, principalId: "tenant-a", allowAnyLoopback: true },
  { keyId: "b", key: KEY_B, principalId: "tenant-b", allowAnyLoopback: true },
  {
    keyId: "r",
    key: KEY_RESTRICTED,
    principalId: "tenant-r",
    allowPublicInternet: false,
    allowedOrigins: ["https://docs.acme.test"],
    allowAnyLoopback: false,
  },
];

let mode: "ok" | "drift" = "ok";
let upstreamRequests = 0;
let fixture: http.Server;
let upstream = "";
let acquireCalls = 0;
let store: DaemonGraduatedReadStore;
let daemon: DaemonHttpServer;
let strictDaemon: DaemonHttpServer;

/** A backend that refuses to open a browser: any lease attempt is a test failure. */
function noBrowserBackend(nodeId: string): HostBackend {
  const refuse = async (): Promise<never> => {
    acquireCalls++;
    throw new Error("graduated reads must not open a browser lease");
  };
  return {
    provider: { acquire: refuse, ready: refuse, openControl: refuse, end: refuse },
    status: () => undefined,
    capacity: () => ({
      nodeId,
      bootId: `boot-${nodeId}`,
      sampledAtMs: Date.now(),
      state: "accepting",
      engineDigest: "sha256:test",
      isolation: "process_single_use",
      renderModes: ["headless-new"],
      warmSlots: 0,
      activeSlots: 0,
      maxActiveSlots: 2,
      freeMemoryMiB: 4096,
      freeCores: 4,
      coldCost: { memoryMiB: 256, cores: 0.5 },
      warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
    }),
    stopRefill: () => undefined,
    close: async () => undefined,
  };
}

function planFor(origin: string, planId = "f1_search"): GraduatedReadPlan {
  return sealGraduatedReadPlan({
    version: 1,
    planId,
    traceId: "trace-f1",
    createdAtIso: "2026-12-15T00:00:00.000Z",
    policy: {
      allowedOrigins: [],
      allowLoopbackOrigins: [origin],
      maxResponseBytes: 1024 * 1024,
      timeoutMs: 5_000,
      maxRedirects: 0,
    },
    steps: [
      {
        seq: 1,
        urlTemplate: `${origin}/api/search?q={{q}}`,
        origin,
        expectedStatus: 200,
        expectedSchema: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            rows: { type: "array", items: { type: "object", properties: { driver: { type: "string" } } } },
          },
        },
        predicate: { requiredKeys: ["ok", "rows"], nonEmptyArrayPath: "rows", equals: { ok: true } },
        paramNames: ["q"],
      },
    ],
  });
}

async function call(origin: string, method: string, path: string, key: string, body?: unknown) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const stripTiming = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (key, v) => (key === "durationMs" ? 0 : v)));

beforeAll(async () => {
  fixture = http.createServer((req, res) => {
    upstreamRequests++;
    const q = new URL(req.url ?? "/", "http://x").searchParams.get("q") ?? "";
    const rows = mode === "drift" ? "gone" : [{ driver: "Verstappen" }];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rows, q }));
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  upstream = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
  store = new DaemonGraduatedReadStore({ allowLoopback: true });
  const common = { hostname: "127.0.0.1", port: 0, apiKeys: API_KEYS };
  daemon = startDaemon({ ...common, customBackend: noBrowserBackend("gr-1"), graduatedReads: store });
  strictDaemon = startDaemon({ ...common, customBackend: noBrowserBackend("gr-strict") });
});

afterAll(async () => {
  await Promise.all([daemon.close(), strictDaemon.close()]);
  await new Promise<void>((resolve) => fixture.close(() => resolve()));
});

describe("daemon pre-lease graduated reads over HTTP v1", () => {
  test("register, execute with JSON parity, list, without any lease", async () => {
    const plan = planFor(upstream);
    const reg = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, {
      plan,
      auditEveryN: 2,
    });
    expect(reg.status).toBe(201);
    expect(reg.body.plan).toMatchObject({ planId: plan.planId, planDigest: plan.planDigest, auditEveryN: 2 });

    const route = HTTP_V1_ROUTES.graduatedReadExecute(plan.planId);
    const first = await call(daemon.origin, "POST", route, KEY_A, { params: { q: "monaco" } });
    expect(first.status).toBe(200);
    const local = await executeGraduatedRead(plan, { params: { q: "monaco" } });
    expect(stripTiming(first.body)).toEqual(stripTiming(local) as Record<string, unknown>);
    const second = await call(daemon.origin, "POST", route, KEY_A, { params: { q: "spa" } });
    expect(second.body).toMatchObject({ ok: true, auditRequested: true });

    expect(daemon.manager.activeLeaseCount()).toBe(0);
    expect(daemon.manager.getCapacity().activeSlots).toBe(0);
    expect(acquireCalls).toBe(0);

    const list = await call(daemon.origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_A);
    expect(list.status).toBe(200);
    expect(list.body.plans).toEqual([
      expect.objectContaining({ planId: plan.planId, hits: 2, quarantined: false }),
    ]);
  });

  test("another tenant cannot see, run or delete the plan", async () => {
    const id = "f1_search";
    const run = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReadExecute(id), KEY_B, {});
    expect(run.status).toBe(404);
    expect(run.body.error).toMatchObject({ code: "graduated_read_not_found" });
    const missing = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReadExecute("nope"), KEY_B, {});
    expect(missing.body.error).toMatchObject({ code: "graduated_read_not_found", reason: "plan_not_found" });
    expect((await call(daemon.origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_B)).body.plans).toEqual([]);
    expect((await call(daemon.origin, "DELETE", HTTP_V1_ROUTES.graduatedRead(id), KEY_B)).status).toBe(404);
    const anon = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.graduatedReads}`);
    expect(anon.status).toBe(401);
  });

  test("fails closed on loopback by default, tampered digests and bad options", async () => {
    const plan = planFor(upstream, "loopback_plan");
    const strict = await call(strictDaemon.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, { plan });
    expect(strict.status).toBe(403);
    expect(strict.body.error).toMatchObject({ code: "forbidden", reason: "loopback_origin_forbidden" });
    const run = await call(strictDaemon.origin, "POST", HTTP_V1_ROUTES.graduatedReadRun, KEY_A, { plan });
    expect(run.status).toBe(403);

    const tampered = { ...plan, traceId: "edited" };
    const bad = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, { plan: tampered });
    expect(bad.body.error).toMatchObject({ code: "bad_request", reason: "plan_digest_mismatch" });
    expect(bad.status).toBe(400);
    const polluted = JSON.parse(`{"plan":${JSON.stringify(plan)},"__proto__":{"x":1}}`);
    expect((await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, polluted)).status).toBe(
      400,
    );
    const extra = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, { plan, extra: 1 });
    expect(extra.body.error).toMatchObject({ reason: "unknown_field:extra" });
    const route = HTTP_V1_ROUTES.graduatedReadExecute("f1_search");
    const conc = await call(daemon.origin, "POST", route, KEY_A, { params: { q: "x" }, concurrency: 9 });
    expect(conc.body.error).toMatchObject({ reason: "invalid_concurrency" });
    const badId = await call(daemon.origin, "DELETE", "/v1/graduated-reads/bad%20id", KEY_A);
    expect(badId.body.error).toMatchObject({ reason: "invalid_planId" });
  });

  test("live upstream drift quarantines the plan and stops further upstream calls", async () => {
    const route = HTTP_V1_ROUTES.graduatedReadExecute("f1_search");
    mode = "drift";
    const drift = await call(daemon.origin, "POST", route, KEY_A, { params: { q: "monaco" } });
    mode = "ok";
    expect(drift.status).toBe(409);
    expect(drift.body.error).toMatchObject({ code: "graduated_read_quarantined", reason: "schema_drift" });
    expect(drift.body.result).toMatchObject({ ok: false, quarantine: true, reason: "schema_drift" });
    const before = upstreamRequests;
    const again = await call(daemon.origin, "POST", route, KEY_A, { params: { q: "monaco" } });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ reason: "plan_quarantined" });
    expect(upstreamRequests).toBe(before);
    const list = await call(daemon.origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_A);
    expect(list.body.plans).toEqual([
      expect.objectContaining({ quarantined: true, quarantineReason: "schema_drift" }),
    ]);
  });

  test("stateless run returns every outcome as a 200 result", async () => {
    const plan = planFor(upstream, "stateless");
    const ok = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReadRun, KEY_B, {
      plan,
      params: { q: "imola" },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, auditRequested: false });
    const missing = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReadRun, KEY_B, { plan });
    expect(missing.status).toBe(200);
    expect(missing.body).toMatchObject({ ok: false, reason: "missing_param", quarantine: false });
  });

  test("delete removes the plan, then 404; metrics expose the counters", async () => {
    const del = await call(daemon.origin, "DELETE", HTTP_V1_ROUTES.graduatedRead("f1_search"), KEY_A);
    expect(del).toEqual({ status: 200, body: { ok: true, deleted: true, planId: "f1_search" } });
    expect(
      (await call(daemon.origin, "DELETE", HTTP_V1_ROUTES.graduatedRead("f1_search"), KEY_A)).status,
    ).toBe(404);
    expect(store.counters).toEqual({
      registered: 1,
      executedOk: 3,
      executedQuarantined: 1,
      executedFailed: 1,
    });
    const metrics = await (await fetch(`${daemon.origin}${HTTP_V1_ROUTES.metrics}`)).text();
    expect(metrics).toContain('belljar_daemon_graduated_reads_total{outcome="registered"} 1');
    expect(metrics).toContain('belljar_daemon_graduated_reads_total{outcome="executed_ok"} 3');
    expect(metrics).toContain('belljar_daemon_graduated_reads_total{outcome="executed_quarantined"} 1');
    expect(metrics).toContain("belljar_daemon_graduated_reads_plans 0");
    expect(daemon.manager.activeLeaseCount()).toBe(0);
    expect(acquireCalls).toBe(0);

    // Per-key egress ceiling + dot-segment planId refusal (P1/P2 regressions).
    const deniedLoopback = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_RESTRICTED, {
      plan: planFor(upstream, "loopback_denied"),
    });
    expect(deniedLoopback.status).toBe(403);
    expect(deniedLoopback.body.error).toMatchObject({ reason: "loopback_forbidden_by_policy" });
    const deniedRun = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReadRun, KEY_RESTRICTED, {
      plan: planFor(upstream, "loopback_denied_run"),
      params: { q: "x" },
    });
    expect(deniedRun.status).toBe(403);
    const { planDigest: _ignored, ...basePublic } = planFor(upstream, "public_escape");
    const publicPlan = sealGraduatedReadPlan({
      ...basePublic,
      policy: {
        allowedOrigins: ["https://other.example.com"],
        maxResponseBytes: 1024 * 1024,
        timeoutMs: 5_000,
        maxRedirects: 0,
      },
      steps: [
        {
          ...basePublic.steps[0]!,
          urlTemplate: "https://other.example.com/api/search?q={{q}}",
          origin: "https://other.example.com",
        },
      ],
    });
    const deniedPublic = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_RESTRICTED, {
      plan: publicPlan,
    });
    expect(deniedPublic.status).toBe(403);
    expect(deniedPublic.body.error).toMatchObject({ reason: "origin_exceeds_policy_ceiling" });
    const badDot = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, {
      plan: planFor(upstream, ".."),
    });
    expect(badDot.status).toBe(400);
    expect(badDot.body.error).toMatchObject({ reason: "invalid_planId" });
  });
});
