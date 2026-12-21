// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CreateReply,
  type GraduatedReadPlan,
  HTTP_V1_ROUTES,
  type RegisteredWebhook,
  sealGraduatedReadPlan,
  verifyWebhookSignature,
  type WebhookDeadLetter,
  type WebhookPayload,
} from "@belljar/contracts";
import type { AuditSqlClient } from "@belljar/contracts/audit";
import { SqliteControlStore } from "@belljar/contracts/control-store";
import { runRouterMain } from "../src/main.ts";
import { createFleetRouterServer, type FleetRouterServer } from "../src/router.ts";
import { readRouterFlags } from "../src/router-options.ts";

const ROUTE_SECRET = "fleet-control-store-test-route-secret-0123456789";
const KEY_A = "belljar_sk_control_a_0123456789abcdef";
const KEY_B = "belljar_sk_control_b_0123456789abcdef";
const AUTH_TOKENS = [
  { key: KEY_A, principalId: "tenant-a", keyId: "ka" },
  { key: KEY_B, principalId: "tenant-b", keyId: "kb" },
];

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "belljar-fleet-cs-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeDaemon {
  server: ReturnType<typeof Bun.serve>;
  setReadMode(mode: "ok" | "drift"): void;
  getReadCalls(): number;
}

function startFakeDaemon(): FakeDaemon {
  let readMode: "ok" | "drift" = "ok";
  let readCalls = 0;
  const leases = new Map<string, { leaseId: string; deadlineMs: number }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/capacity")) {
        return Response.json({
          nodeId: "node-1",
          bootId: "boot-1",
          sampledAtMs: Date.now(),
          state: "accepting",
          engineDigest: "sha256:fake",
          isolation: "process_single_use",
          renderModes: ["headless-new"],
          warmSlots: 0,
          activeSlots: 0,
          maxActiveSlots: 8,
          freeMemoryMiB: 8000,
          freeCores: 4,
          coldCost: { memoryMiB: 256, cores: 0.5 },
          warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
        });
      }
      if (path === "/v1/leases" && req.method === "POST") {
        const key = req.headers.get("idempotency-key") ?? randomUUID();
        const lease = leases.get(key) ?? { leaseId: randomUUID(), deadlineMs: Date.now() + 60_000 };
        leases.set(key, lease);
        return Response.json(
          {
            bootId: "boot-1",
            handle: lease.leaseId,
            acquired: {
              ok: true,
              requestId: key,
              leaseId: lease.leaseId,
              generation: 1,
              principalId: "tenant-a",
              state: "pending",
              acquiredAtMs: Date.now(),
              deadlineMs: lease.deadlineMs,
            },
            status: { leaseId: lease.leaseId, generation: 1, state: "pending", deadlineMs: lease.deadlineMs },
          },
          { status: 201 },
        );
      }
      if (req.method === "POST" && /^\/v1\/leases\/[^/]+\/live\/recording\/stop$/.test(path)) {
        return Response.json(
          { ok: true, recording: { active: false, frames: 3 } },
          { status: 200, headers: { "x-belljar-recording-event": "recording.ready" } },
        );
      }
      if (req.method === "POST" && path === HTTP_V1_ROUTES.graduatedReadRun) {
        readCalls++;
        const body = (await req.json()) as { plan: GraduatedReadPlan; params?: Record<string, string> };
        if (readMode === "drift") {
          return Response.json({
            ok: false,
            reason: "schema_drift",
            detail: "rows changed from array to object",
            quarantine: true,
            planDigest: body.plan.planDigest,
            durationMs: 2,
          });
        }
        return Response.json({
          ok: true,
          planDigest: body.plan.planDigest,
          durationMs: 1,
          bytesReceived: 42,
          steps: [{ seq: 1, url: "http://127.0.0.1/api", status: 200, durationMs: 1, data: { ok: true } }],
          auditRequested: false,
        });
      }
      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
  });
  return {
    server,
    setReadMode(mode) {
      readMode = mode;
    },
    getReadCalls: () => readCalls,
  };
}

function makePlan(origin: string, planId = "durable_search"): GraduatedReadPlan {
  return sealGraduatedReadPlan({
    version: 1,
    planId,
    traceId: "trace-durable",
    createdAtIso: "2026-12-21T00:00:00.000Z",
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
        urlTemplate: `${origin}/api/items?q={{q}}`,
        origin,
        expectedStatus: 200,
        expectedSchema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
        },
        predicate: { requiredKeys: ["ok"], equals: { ok: true } },
        paramNames: ["q"],
      },
    ],
  });
}

async function api(
  origin: string,
  method: string,
  path: string,
  key: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

function startRouter(
  daemonOrigin: string,
  controlStore: SqliteControlStore,
  routerId: string,
): FleetRouterServer {
  return createFleetRouterServer({
    nodes: [{ nodeId: "node-1", origin: daemonOrigin, capacityKey: "fixture" }],
    authTokens: AUTH_TOKENS,
    intentsDbPath: ":memory:",
    routeSecret: ROUTE_SECRET,
    routerId,
    pollIntervalMs: 60_000,
    controlStore,
    allowLoopbackWebhooks: true,
    allowLoopbackGraduatedReads: true,
    webhookPolicy: () => ({ allowPublicInternet: false, allowAnyLoopback: true }),
    maxAttempts: 2,
    retryBackoffMs: 20,
    dlqPollIntervalMs: 20,
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting for condition");
}

describe("FleetRouter durable control store", () => {
  test("durable webhooks survive router restart with encrypted secrets", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "control.sqlite");
    const encryptionKey = randomBytes(32);
    const daemon = startFakeDaemon();
    const hits: { raw: string; sig: string | null; payload: WebhookPayload }[] = [];
    const sink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        hits.push({ raw, sig: req.headers.get("x-belljar-signature-256"), payload: JSON.parse(raw) });
        return new Response(null, { status: 204 });
      },
    });
    const store1 = new SqliteControlStore(dbPath, { encryptionKey });
    const router1 = startRouter(daemon.server.url.origin, store1, "r1");
    let store2: SqliteControlStore | undefined;
    let router2: FleetRouterServer | undefined;
    try {
      await router1.router.pool.pollAllNow();
      await router1.router.ready();
      const reg = await api(router1.origin, "POST", "/v1/webhooks", KEY_A, {
        url: sink.url.href,
        events: ["lease.created"],
      });
      expect(reg.status).toBe(201);
      const { secret } = reg.body as unknown as RegisteredWebhook;
      await router1.close();
      await store1.close();

      store2 = new SqliteControlStore(dbPath, { encryptionKey });
      router2 = startRouter(daemon.server.url.origin, store2, "r2");
      await router2.router.pool.pollAllNow();
      await router2.router.ready();

      const lease = await api(
        router2.origin,
        "POST",
        "/v1/leases",
        KEY_A,
        { ttlMs: 60_000 },
        { "idempotency-key": "after-restart" },
      );
      expect(lease.status).toBe(201);
      const { handle } = lease.body as unknown as CreateReply;
      await waitFor(() => hits.length >= 1);
      expect(hits).toHaveLength(1);
      const hit = hits[0];
      expect(hit).toBeDefined();
      if (!hit) throw new Error("missing webhook hit");
      expect(verifyWebhookSignature(hit.raw, hit.sig, secret)).toBe(true);
      expect(hit.payload.event).toBe("lease.created");
      expect(hit.payload.leaseId).toBe(handle);
    } finally {
      await router2?.close();
      await store2?.close();
      await daemon.server.stop(true);
      await sink.stop(true);
    }
  });

  test("DLQ captures failed deliveries, enforces tenant isolation, and replays on retry", async () => {
    const dir = makeTempDir();
    const store = new SqliteControlStore(join(dir, "control.sqlite"), { encryptionKey: randomBytes(32) });
    const daemon = startFakeDaemon();
    let mode: "fail" | "ok" = "fail";
    const delivered: { raw: string; sig: string | null; payload: WebhookPayload }[] = [];
    const sink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        if (mode === "fail") return new Response("boom", { status: 500 });
        delivered.push({ raw, sig: req.headers.get("x-belljar-signature-256"), payload: JSON.parse(raw) });
        return new Response(null, { status: 200 });
      },
    });
    const router = startRouter(daemon.server.url.origin, store, "r-dlq");
    try {
      await router.router.pool.pollAllNow();
      await router.router.ready();
      const reg = await api(router.origin, "POST", "/v1/webhooks", KEY_A, {
        url: sink.url.href,
        events: ["lease.created"],
      });
      expect(reg.status).toBe(201);
      const { secret } = reg.body as unknown as RegisteredWebhook;

      const lease = await api(
        router.origin,
        "POST",
        "/v1/leases",
        KEY_A,
        { ttlMs: 60_000 },
        { "idempotency-key": "dlq-lease" },
      );
      expect(lease.status).toBe(201);

      let letters: WebhookDeadLetter[] = [];
      await waitFor(async () => {
        const res = await api(router.origin, "GET", "/v1/webhooks/dlq", KEY_A);
        letters = (res.body as { deliveries: WebhookDeadLetter[] }).deliveries ?? [];
        return letters.length === 1;
      });
      const letter = letters[0];
      expect(letter).toBeDefined();
      if (!letter) throw new Error("missing dead letter");
      expect(letter.status).toBe("dead_letter");
      expect(letter.lastStatus).toBe(500);

      const bList = await api(router.origin, "GET", "/v1/webhooks/dlq", KEY_B);
      expect(bList.status).toBe(200);
      expect(bList.body).toEqual({ deliveries: [] });
      const bRetry = await api(router.origin, "POST", `/v1/webhooks/dlq/${letter.deliveryId}/retry`, KEY_B);
      expect(bRetry.status).toBe(404);

      mode = "ok";
      const aRetry = await api(router.origin, "POST", `/v1/webhooks/dlq/${letter.deliveryId}/retry`, KEY_A);
      expect(aRetry.status).toBe(202);
      await waitFor(() => delivered.length === 1);
      const hit = delivered[0];
      expect(hit).toBeDefined();
      if (!hit) throw new Error("missing retried delivery");
      expect(verifyWebhookSignature(hit.raw, hit.sig, secret)).toBe(true);
      expect(hit.payload.deliveryId).toBe(letter.deliveryId);
      await waitFor(async () => {
        const res = await api(router.origin, "GET", "/v1/webhooks/dlq", KEY_A);
        return ((res.body as { deliveries: WebhookDeadLetter[] }).deliveries ?? []).length === 0;
      });
    } finally {
      await router.close();
      await store.close();
      await daemon.server.stop(true);
      await sink.stop(true);
    }
  });

  test("forwards x-belljar-recording-event from /live/recording/stop as signed recording.ready webhook", async () => {
    const dir = makeTempDir();
    const store = new SqliteControlStore(join(dir, "control.sqlite"), { encryptionKey: randomBytes(32) });
    const daemon = startFakeDaemon();
    const hits: { raw: string; sig: string | null; payload: WebhookPayload }[] = [];
    const sink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        hits.push({ raw, sig: req.headers.get("x-belljar-signature-256"), payload: JSON.parse(raw) });
        return new Response(null, { status: 204 });
      },
    });
    const router = startRouter(daemon.server.url.origin, store, "r-rec");
    try {
      await router.router.pool.pollAllNow();
      await router.router.ready();
      const reg = await api(router.origin, "POST", "/v1/webhooks", KEY_A, {
        url: sink.url.href,
        events: ["recording.ready"],
      });
      expect(reg.status).toBe(201);
      const { secret } = reg.body as unknown as RegisteredWebhook;
      const lease = await api(
        router.origin,
        "POST",
        "/v1/leases",
        KEY_A,
        { ttlMs: 60_000 },
        { "idempotency-key": "rec-lease" },
      );
      expect(lease.status).toBe(201);
      const { handle } = lease.body as unknown as CreateReply;
      const stop = await api(
        router.origin,
        "POST",
        `/v1/leases/${encodeURIComponent(handle)}/live/recording/stop`,
        KEY_A,
        {},
      );
      expect(stop.status).toBe(200);
      await waitFor(() => hits.length === 1);
      const hit = hits[0];
      expect(hit).toBeDefined();
      if (!hit) throw new Error("missing recording.ready webhook");
      expect(verifyWebhookSignature(hit.raw, hit.sig, secret)).toBe(true);
      expect(hit.payload.event).toBe("recording.ready");
      expect(hit.payload.leaseId).toBe(handle);
    } finally {
      await router.close();
      await store.close();
      await daemon.server.stop(true);
      await sink.stop(true);
    }
  });

  test("graduated reads, hits, corrupt-row skipping, and quarantine persist across restarts", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "control.sqlite");
    const daemon = startFakeDaemon();
    const plan = makePlan(daemon.server.url.origin);
    const execPath = HTTP_V1_ROUTES.graduatedReadExecute(plan.planId);

    const store1 = new SqliteControlStore(dbPath);
    const router1 = startRouter(daemon.server.url.origin, store1, "r1");
    let store2: SqliteControlStore | undefined;
    let router2: FleetRouterServer | undefined;
    let store3: SqliteControlStore | undefined;
    let router3: FleetRouterServer | undefined;
    try {
      await router1.router.pool.pollAllNow();
      expect(
        (await api(router1.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, { plan, auditEveryN: 2 }))
          .status,
      ).toBe(201);
      const ok1 = await api(router1.origin, "POST", execPath, KEY_A, { params: { q: "one" } });
      expect(ok1.status).toBe(200);
      expect(ok1.body?.auditRequested).toBe(false);
      await router1.close();
      await store1.saveGraduatedPlan({
        principalId: "tenant-a",
        planId: "corrupt_plan",
        planJson: "{not-json",
        planDigest: "0".repeat(64),
        auditEveryN: 0,
        hits: 0,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      });
      await store1.close();

      store2 = new SqliteControlStore(dbPath);
      router2 = startRouter(daemon.server.url.origin, store2, "r2");
      await router2.router.pool.pollAllNow();
      const listed = await api(router2.origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_A);
      expect(listed.status).toBe(200);
      expect(listed.body?.plans).toEqual([
        expect.objectContaining({ planId: plan.planId, hits: 1, quarantined: false }),
      ]);
      daemon.setReadMode("drift");
      const drift = await api(router2.origin, "POST", execPath, KEY_A, { params: { q: "two" } });
      expect(drift.status).toBe(409);
      expect(drift.body?.error).toMatchObject({
        code: "graduated_read_quarantined",
        reason: "schema_drift",
      });
      await router2.close();
      await store2.close();

      const callsBefore = daemon.getReadCalls();
      store3 = new SqliteControlStore(dbPath);
      router3 = startRouter(daemon.server.url.origin, store3, "r3");
      await router3.router.pool.pollAllNow();
      const blocked = await api(router3.origin, "POST", execPath, KEY_A, { params: { q: "three" } });
      expect(blocked.status).toBe(409);
      expect(blocked.body?.error).toMatchObject({
        code: "graduated_read_quarantined",
        reason: "plan_quarantined",
      });
      expect(daemon.getReadCalls()).toBe(callsBefore);
    } finally {
      await router3?.close();
      await store3?.close();
      await daemon.server.stop(true);
    }
  });

  test("multi-replica routers share newly registered plans and quarantines immediately", async () => {
    const dir = makeTempDir();
    const sharedStore = new SqliteControlStore(join(dir, "shared.sqlite"));
    const daemon = startFakeDaemon();
    const routerA = startRouter(daemon.server.url.origin, sharedStore, "replica-a");
    const routerB = startRouter(daemon.server.url.origin, sharedStore, "replica-b");
    const plan = makePlan(daemon.server.url.origin, "ha_plan");
    const execPath = HTTP_V1_ROUTES.graduatedReadExecute(plan.planId);
    try {
      await Promise.all([routerA.router.pool.pollAllNow(), routerB.router.pool.pollAllNow()]);
      expect((await api(routerA.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, { plan })).status).toBe(
        201,
      );
      const runB = await api(routerB.origin, "POST", execPath, KEY_A, { params: { q: "b1" } });
      expect(runB.status).toBe(200);
      daemon.setReadMode("drift");
      const driftB = await api(routerB.origin, "POST", execPath, KEY_A, { params: { q: "b2" } });
      expect(driftB.status).toBe(409);
      const callsBefore = daemon.getReadCalls();
      const blockedA = await api(routerA.origin, "POST", execPath, KEY_A, { params: { q: "a1" } });
      expect(blockedA.status).toBe(409);
      expect(blockedA.body?.error).toMatchObject({ reason: "plan_quarantined" });
      expect(daemon.getReadCalls()).toBe(callsBefore);
    } finally {
      await routerA.close();
      await routerB.close();
      await sharedStore.close();
      await daemon.server.stop(true);
    }
  });

  test("router CLI refuses --control-encryption-key on argv and accepts file flags", async () => {
    const origErr = console.error;
    const origLog = console.log;
    const errors: string[] = [];
    const logs: string[] = [];
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      expect(readRouterFlags(["--control-encryption-key", "abc"])).toBe(1);
      expect(readRouterFlags(["--control-encryption-key=abc"])).toBe(1);
      expect(errors.some((line) => line.includes("--control-encryption-key"))).toBe(true);

      const dir = makeTempDir();
      const dbPath = join(dir, "control.sqlite");
      const keyFile = join(dir, "control.key");
      const apiKeysFile = join(dir, "api-keys");
      writeFileSync(keyFile, randomBytes(32).toString("hex"));
      chmodSync(keyFile, 0o600);
      writeFileSync(apiKeysFile, `tenant-a:ka:${KEY_A}\n`);
      chmodSync(apiKeysFile, 0o600);

      let controlKind: string | undefined;
      const code = await runRouterMain(
        [
          "--port",
          "0",
          "--nodes",
          "node-1=http://127.0.0.1:1",
          "--allow-ephemeral-intents",
          "--allow-ephemeral-secret",
          "--api-keys-file",
          apiKeysFile,
          "--control-db",
          dbPath,
          "--control-encryption-key-file",
          keyFile,
        ],
        {},
        {
          onServerReady: async (server, shutdown) => {
            controlKind = server.router.controlStore?.kind;
            await shutdown();
          },
        },
      );
      expect(code).toBe(0);
      expect(controlKind).toBe("sqlite");
      expect(logs.some((line) => line.includes('"controlStore":"sqlite"'))).toBe(true);
    } finally {
      console.error = origErr;
      console.log = origLog;
    }
  });

  test("FleetRouter defaults to PostgresControlStore without closing caller postgresClient", async () => {
    let closed = 0;
    const fakePg: AuditSqlClient = {
      query: async () => ({ rows: [] }),
      connect: async () => ({
        query: async () => ({ rows: [] }),
        release: () => undefined,
      }),
      close: async () => {
        closed++;
      },
    };
    const router = createFleetRouterServer({
      nodes: [{ nodeId: "node-1", origin: "http://127.0.0.1:1", capacityKey: "fixture" }],
      authTokens: AUTH_TOKENS,
      intentsDbPath: ":memory:",
      routeSecret: ROUTE_SECRET,
      pollIntervalMs: 60_000,
      postgresClient: fakePg,
    });
    expect(router.router.controlStore?.kind).toBe("postgres");
    await router.close();
    expect(closed).toBe(0);
  });

  test("allows DLQ retry without webhookPolicy and forwards controlEncryptionKey on FleetRouter", async () => {
    const dir = makeTempDir();
    const store = new SqliteControlStore(join(dir, "dlq-nopolicy.sqlite"));
    const daemon = startFakeDaemon();
    const key = randomBytes(32);
    let hits = 0;
    const sink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++;
        return new Response(null, { status: 204 });
      },
    });
    // Router configured WITHOUT webhookPolicy: POST /v1/webhooks is 403, but DLQ retry must work (P2-14).
    const router = createFleetRouterServer({
      nodes: [{ nodeId: "node-1", origin: daemon.server.url.origin, capacityKey: "fixture" }],
      authTokens: AUTH_TOKENS,
      intentsDbPath: ":memory:",
      routeSecret: ROUTE_SECRET,
      pollIntervalMs: 60_000,
      allowLoopbackWebhooks: true,
      controlStore: store,
      controlEncryptionKey: key,
      dlqPollIntervalMs: 15,
    });
    try {
      await router.router.ready();
      const createDenied = await api(router.origin, "POST", "/v1/webhooks", KEY_A, {
        url: sink.url.href,
        events: ["lease.created"],
      });
      expect(createDenied.status).toBe(403);
      // Seed an existing webhook and dead-letter delivery in the shared store.
      await store.saveWebhook({
        id: "wh-seeded",
        principalId: "tenant-a",
        url: sink.url.href,
        events: ["lease.created"],
        secret: "seeded-secret-0123456789abcdef",
        createdAtMs: Date.now(),
      });
      await store.enqueueDelivery({
        deliveryId: "dlq-retry-1",
        webhookId: "wh-seeded",
        principalId: "tenant-a",
        event: "lease.created",
        leaseId: "lease-1",
        occurredAtMs: Date.now(),
        payloadJson: JSON.stringify({ event: "lease.created", deliveryId: "dlq-retry-1" }),
        status: "pending",
        attempts: 0,
        maxAttempts: 1,
        nextAttemptAtMs: Date.now() + 60_000,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      });
      await store.moveDeliveryToDlq("dlq-retry-1", { attempts: 1, lastError: "http_500" });
      const retry = await api(router.origin, "POST", "/v1/webhooks/dlq/dlq-retry-1/retry", KEY_A);
      expect(retry.status).toBe(202);
      await waitFor(() => hits === 1);
    } finally {
      await router.close();
      await store.close();
      await daemon.server.stop(true);
      await sink.stop(true);
    }
  });
});
