// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { HTTP_V1_ROUTES, type WireErrorBody } from "@belljar/contracts";
import type { CreateIntentStore } from "../src/intent-rules.ts";
import { SqliteCreateIntentStore } from "../src/intents.ts";
import { isCatalogUnavailableError } from "../src/proxy.ts";
import { createFleetRouterServer } from "../src/router.ts";
import { type RouterCore, serveFleetRouter } from "../src/router-server.ts";

function withCode(message: string, code: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe("isCatalogUnavailableError", () => {
  test("matches SQLite, Postgres, and network outage errors (including cause chain)", () => {
    const positive: unknown[] = [
      withCode("database is locked", "SQLITE_BUSY"),
      withCode("snapshot busy", "SQLITE_BUSY_SNAPSHOT"),
      withCode("disk I/O", "SQLITE_IOERR_READ"),
      withCode("cannot open", "SQLITE_CANTOPEN"),
      withCode("readonly", "SQLITE_READONLY"),
      withCode("corrupt", "SQLITE_CORRUPT"),
      withCode("conn failure", "08006"),
      withCode("too many connections", "53300"),
      withCode("admin shutdown", "57P01"),
      withCode("cannot connect now", "57P03"),
      withCode("closed", "ERR_POSTGRES_CONNECTION_CLOSED"),
      withCode("refused", "ECONNREFUSED"),
      new Error("PostgreSQL query client is closed"),
      new Error("database has closed"),
      new Error("outer wrapper", { cause: withCode("reset", "ECONNRESET") }),
    ];
    for (const err of positive) {
      expect(isCatalogUnavailableError(err)).toBe(true);
    }
  });

  test("does not match unrelated application or validation errors", () => {
    const negative: unknown[] = [
      new TypeError("Cannot read properties of undefined"),
      new RangeError("Invalid array length"),
      withCode("unique violation", "23505"),
      withCode("syntax error", "42601"),
      new Error("invalid_profileId"),
      null,
      undefined,
    ];
    for (const err of negative) {
      expect(isCatalogUnavailableError(err)).toBe(false);
    }
  });
});

describe("fleet ingress catalog-loss error mapping", () => {
  const apiKey = `belljar_sk_unit_${randomBytes(12).toString("hex")}`;
  const adminToken = `belljar_adm_unit_${randomBytes(12).toString("hex")}`;
  const routeSecret = randomBytes(32).toString("hex");

  test("mid-flight reserveOrGet throw returns bounded JSON 503 with 0 daemon allocations and preserves unrelated errors", async () => {
    let daemonCreates = 0;
    const mockFetch: typeof globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/capacity")) {
        return Response.json({
          nodeId: "node-1",
          bootId: "boot-1",
          sampledAtMs: Date.now(),
          state: "accepting",
          lifecycleState: "healthy",
          engineDigest: "sha256:test",
          isolation: "process",
          renderModes: ["headless"],
          warmSlots: 0,
          activeSlots: 0,
          maxActiveSlots: 4,
          freeMemoryMiB: 2048,
          freeCores: 4,
          coldCost: { memoryMiB: 256, cores: 1 },
          warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
        });
      }
      if (url.includes("/v1/leases") && init?.method === "POST") {
        daemonCreates += 1;
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof globalThis.fetch;

    const baseStore = new SqliteCreateIntentStore(":memory:");
    let failReserve: Error | null = null;
    let failHealthy: Error | null = null;
    const store: CreateIntentStore = {
      isHealthy: async () => {
        if (failHealthy) throw failHealthy;
        return baseStore.isHealthy();
      },
      reserveOrGet: async (params) => {
        if (failReserve) throw failReserve;
        return baseStore.reserveOrGet(params);
      },
      bindAttempt: (p) => baseStore.bindAttempt(p),
      advanceAttemptOnRefusal: (p) => baseStore.advanceAttemptOnRefusal(p),
      markAccepted: (p) => baseStore.markAccepted(p),
      markTerminalRefusal: (p) => baseStore.markTerminalRefusal(p),
      markTerminalLost: (p) => baseStore.markTerminalLost(p),
      compact: (n) => baseStore.compact(n),
      count: () => baseStore.count(),
      get: (a, b, c) => baseStore.get(a, b, c),
      close: () => baseStore.close(),
    };

    const server = createFleetRouterServer({
      hostname: "127.0.0.1",
      port: 0,
      nodes: [{ nodeId: "node-1", origin: "http://127.0.0.1:19991", capacityKey: "cap" }],
      routeSecret,
      intentStore: store,
      authTokens: [{ keyId: "k1", key: apiKey, principalId: "t1" }],
      adminTokens: [adminToken],
      fetch: mockFetch,
      pollIntervalMs: 60_000,
      reconcileIntervalMs: 0,
    });
    await server.router.pool.pollAllNow();

    try {
      // Mid-flight Postgres disconnect on reserveOrGet after isHealthy() returned true
      failReserve = withCode("connection terminated unexpectedly", "08006");
      const createRes = await fetch(`${server.origin}${HTTP_V1_ROUTES.leases}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "unit-midflight-1",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      const createText = await createRes.text();
      expect(createRes.status).toBe(503);
      expect(createRes.headers.get("content-type")).toContain("application/json");
      expect(createRes.headers.get("retry-after")).toBe("1");
      expect(createText.length).toBeLessThan(4096);
      const createBody = JSON.parse(createText) as WireErrorBody;
      expect(createBody.error.code).toBe("service_unavailable");
      expect(createBody.error.reason).toBe("intent_store_unavailable");
      expect(createBody.error.retryable).toBe(true);
      expect(createBody.error.retryAfterMs).toBe(1000);
      expect(createBody.error.traceId).toBe(createBody.error.requestId);
      expect(createRes.headers.get("x-trace-id")).toBe(createBody.error.traceId ?? null);
      expect(daemonCreates).toBe(0);
      expect(server.router.getMetricsSnapshot().createsErrored).toBe(1);

      // Throwing isHealthy() -> /readyz 503 JSON, /livez 200, /metrics 200 with ready=0
      failHealthy = withCode("database is locked", "SQLITE_BUSY");
      const readyRes = await fetch(`${server.origin}${HTTP_V1_ROUTES.readyz}`);
      const readyText = await readyRes.text();
      expect(readyRes.status).toBe(503);
      expect(readyRes.headers.get("retry-after")).toBe("1");
      expect(readyText.length).toBeLessThan(4096);
      const readyBody = JSON.parse(readyText) as {
        ok: boolean;
        state: string;
        error: WireErrorBody["error"];
      };
      expect(readyBody.ok).toBe(false);
      expect(readyBody.state).toBe("not_ready");
      expect(readyBody.error.code).toBe("service_unavailable");
      expect(readyBody.error.retryable).toBe(true);
      expect(readyBody.error.traceId).toBeTruthy();

      expect((await fetch(`${server.origin}${HTTP_V1_ROUTES.livez}`)).status).toBe(200);
      const metricsRes = await fetch(`${server.origin}${HTTP_V1_ROUTES.metrics}`);
      expect(metricsRes.status).toBe(200);
      expect(await metricsRes.text()).toContain("belljar_router_ready 0");

      // Unrelated statuses preserved
      expect(
        (
          await fetch(`${server.origin}${HTTP_V1_ROUTES.leases}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "content-type": "text/plain",
              "idempotency-key": "unit-ct",
            },
            body: "hi",
          })
        ).status,
      ).toBe(415);

      // Draining state returns typed 503 with state=draining
      failHealthy = null;
      failReserve = null;
      const drainRes = await fetch(`${server.origin}${HTTP_V1_ROUTES.adminDrain}`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(drainRes.status).toBe(202);
      const drainReady = await fetch(`${server.origin}${HTTP_V1_ROUTES.readyz}`);
      expect(drainReady.status).toBe(503);
      const drainBody = (await drainReady.json()) as {
        ok: boolean;
        state: string;
        error: WireErrorBody["error"];
      };
      expect(drainBody.state).toBe("draining");
      expect(drainBody.error.reason).toBe("host_draining");
    } finally {
      await server.close();
      await baseStore.close();
    }
  });

  test("unrelated unexpected exception at ingress returns bounded JSON 500 without leaking HTML or message", async () => {
    const throwingCore: RouterCore = {
      isDraining: () => false,
      setDraining: () => {},
      isHealthy: async () => true,
      getMetricsSnapshot: () => ({
        draining: false,
        createsAccepted: 0,
        createsReplayed: 0,
        createsRefused: 0,
        createsErrored: 0,
        admissionRefusalsByReason: {},
      }),
      intentStore: { count: async () => 0 },
      pool: { getNodeCapacity: () => undefined },
      owner: () => null,
      place: async () => {
        throw new TypeError("SUPER_SECRET_INTERNAL_BUG_STRING");
      },
      buildDaemonAuthHeaders: () => ({}),
      close: async () => {},
    };
    const srv = serveFleetRouter(throwingCore, { hostname: "127.0.0.1", port: 0 }, () => ({
      principalId: "t1",
      credentialId: "k1",
    }));
    try {
      const res = await fetch(`${srv.origin}${HTTP_V1_ROUTES.leases}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "unit-bug",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      const text = await res.text();
      expect(res.status).toBe(500);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(text).not.toContain("SUPER_SECRET_INTERNAL_BUG_STRING");
      expect(text).not.toMatch(/<!doctype html|<html/i);
      const body = JSON.parse(text) as WireErrorBody;
      expect(body.error.code).toBe("internal_error");
      expect(body.error.retryable).toBe(false);
      expect(body.error.traceId).toBeTruthy();
    } finally {
      await srv.close();
    }
  });
});
