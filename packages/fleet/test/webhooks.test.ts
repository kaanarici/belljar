// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type CreateReply,
  type RegisteredWebhook,
  verifyWebhookSignature,
  type WebhookPayload,
  WebhookRegistry,
} from "@belljar/contracts";
import { AuditService } from "@belljar/contracts/audit";
import { MemoryControlStore } from "@belljar/contracts/control-store";
import type { AcceptedIntentMeta } from "../src/intent-rules.ts";
import { SqliteCreateIntentStore } from "../src/intents.ts";
import { PostgresCreateIntentStore } from "../src/postgres-intents.ts";
import { createFleetRouterServer } from "../src/router.ts";
import { FleetWebhooks } from "../src/webhook-route.ts";

function nodeFixture() {
  let bootId = "first";
  const leases = new Map<string, { leaseId: string; deadlineMs: number; key: string }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/capacity"))
        return Response.json({
          nodeId: "node",
          bootId,
          sampledAtMs: Date.now(),
          state: "accepting",
          engineDigest: "test",
          isolation: "process_single_use",
          renderModes: ["headless-new"],
          warmSlots: 0,
          activeSlots: 0,
          maxActiveSlots: 8,
          freeMemoryMiB: 8000,
          freeCores: 4,
          coldCost: { memoryMiB: 500, cores: 1 },
          warmPromotionCost: { memoryMiB: 500, cores: 1 },
        });
      const key = req.headers.get("authorization") ?? "";
      if (path === "/v1/leases" && req.method === "POST") {
        const requestId = req.headers.get("idempotency-key") ?? "";
        const lease = leases.get(requestId) ?? { leaseId: randomUUID(), deadlineMs: Date.now() + 60000, key };
        leases.set(requestId, lease);
        const { leaseId, deadlineMs } = lease;
        return Response.json(
          {
            bootId,
            handle: leaseId,
            acquired: {
              ok: true,
              requestId,
              leaseId,
              generation: 1,
              principalId: "owner",
              state: "pending",
              acquiredAtMs: Date.now(),
              deadlineMs,
            },
            status: { leaseId, generation: 1, state: "pending", deadlineMs },
          },
          { status: 201 },
        );
      }
      const lease = Array.from(leases.values()).find(
        (l) => path === `/v1/leases/${l.leaseId}` && key === l.key,
      );
      if (!lease) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      return Response.json({ ok: true, leaseId: lease.leaseId, reaping: false });
    },
  });
  return {
    server,
    reboot() {
      bootId = "next";
      leases.clear();
    },
  };
}

test("Fleet sends signed router handles only for the placing tenant, once across retries and boot loss", async () => {
  const a = randomUUID(),
    b = randomUUID();
  const node = nodeFixture();
  const hits: { raw: string; signature: string | null; payload: WebhookPayload }[] = [];
  const sink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const raw = await req.text();
      hits.push({ raw, signature: req.headers.get("x-belljar-signature-256"), payload: JSON.parse(raw) });
      return new Response(null, { status: 204 });
    },
  });
  const fleet = createFleetRouterServer({
    nodes: [{ nodeId: "node", origin: node.server.url.origin, capacityKey: "fixture" }],
    authTokens: [
      { key: a, principalId: "owner" },
      { key: b, principalId: "other" },
    ],
    intentsDbPath: ":memory:",
    routeSecret: randomUUID(),
    allowLoopbackWebhooks: true,
    webhookPolicy: () => ({ allowPublicInternet: false, allowAnyLoopback: true }),
  });
  const call = (path: string, method = "GET", key: string = a, body?: unknown, idem = "first") =>
    fetch(`${fleet.origin}/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "idempotency-key": idem,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const create = async (idem: string) => {
    const res = await call("leases", "POST", a, { ttlMs: 60000 }, idem);
    expect(res.status).toBe(201);
    return ((await res.json()) as CreateReply).handle;
  };
  try {
    await fleet.router.pool.pollAllNow();
    const reg = await call("webhooks", "POST", a, {
      url: sink.url.href,
      events: ["lease.created", "lease.ended", "lease.lost"],
    });
    expect(reg.status).toBe(201);
    const { webhook, secret } = (await reg.json()) as RegisteredWebhook;
    expect(await (await call("webhooks")).json()).toEqual({ webhooks: [webhook] });
    expect(await (await call("webhooks", "GET", b)).json()).toEqual({ webhooks: [] });
    const path = `webhooks/${webhook.id}`;
    expect((await call(path, "DELETE", b)).status).toBe(404);
    const first = await create("lease1");
    expect(await create("lease1")).toBe(first);
    expect((await call(`leases/${first}`, "DELETE", b)).status).toBe(404);
    expect((await call(`leases/${first}`, "DELETE")).status).toBe(200);
    expect((await call(`leases/${first}`, "DELETE")).status).toBe(200);
    const second = await create("lease2");
    node.reboot();
    await fleet.router.pool.pollAllNow();
    expect((await call(`leases/${second}`)).status).toBe(410);
    const deadline = Date.now() + 1500;
    while ((hits.length < 4 || fleet.router.webhooks.outstanding) && Date.now() < deadline)
      await Bun.sleep(5);
    expect(hits).toHaveLength(4);
    for (const { raw, signature, payload } of hits) {
      expect(verifyWebhookSignature(raw, signature, secret)).toBe(true);
      expect([first, second]).toContain(payload.leaseId);
      expect(raw).not.toContain(fleet.router.owner(payload.leaseId)?.leaseId ?? "");
    }
    const events = (handle: string) =>
      hits
        .filter((h) => h.payload.leaseId === handle)
        .map((h) => h.payload.event)
        .sort();
    expect(events(first)).toEqual(["lease.created", "lease.ended"]);
    expect(events(second)).toEqual(["lease.created", "lease.lost"]);
    expect((await call(path, "DELETE")).status).toBe(204);
    expect(await (await call("webhooks")).json()).toEqual({ webhooks: [] });
  } finally {
    await fleet.close();
    await node.server.stop(true);
    await sink.stop(true);
  }
});

const register = (registry: WebhookRegistry, principal: string, url: string) =>
  registry.handle(
    new Request("http://router/v1/webhooks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, events: ["lease.created"] }),
    }),
    principal,
    randomUUID(),
  );

test("R6 P2-4: the global webhook cap of 4,096 counts registrations and refuses past it", async () => {
  const registry = new WebhookRegistry({ allowLoopbackWebhooks: true });
  try {
    let created = 0;
    let refused = 0;
    // 257 tenants x 16 (the per-tenant cap) = 4,112 attempts.
    for (let tenant = 0; tenant < 257; tenant++)
      for (let i = 0; i < 16; i++) {
        const { status } = await register(registry, `t${tenant}`, "http://127.0.0.1:9/h");
        if (status === 201) created++;
        else if (status === 429) refused++;
      }
    expect(created).toBe(4096);
    expect(refused).toBe(16);
  } finally {
    await registry.close();
  }
});

test("R6 P2-5: a tarpit tenant cannot starve another tenant's deliveries", async () => {
  const release = Promise.withResolvers<void>();
  let fastHits = 0;
  let tarpitHits = 0;
  const tarpit = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      tarpitHits++;
      await release.promise;
      return new Response(null, { status: 204 });
    },
  });
  const fast = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      fastHits++;
      return new Response(null, { status: 204 });
    },
  });
  const registry = new WebhookRegistry({ allowLoopbackWebhooks: true, webhookTimeoutMs: 30_000 });
  try {
    for (let i = 0; i < 16; i++)
      expect((await register(registry, "a", `${tarpit.url.href}t${i}`)).status).toBe(201);
    expect((await register(registry, "b", fast.url.href)).status).toBe(201);
    for (let i = 0; i < 20; i++) registry.emit("a", "lease.created", `lease-a-${i}`);
    registry.emit("b", "lease.created", "lease-b");
    const deadline = Date.now() + 1500;
    while (fastHits === 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(fastHits).toBe(1);
    // A's 320 deliveries overflow only A's own 32-entry queue (1 in flight + 32 queued are kept).
    expect(registry.dropped).toBe(320 - 33);
    expect(tarpitHits).toBe(1);
    // Six more tarpit tenants: the global ceiling of four active deliveries still holds.
    for (let t = 0; t < 6; t++) {
      expect((await register(registry, `slow-${t}`, `${tarpit.url.href}s${t}`)).status).toBe(201);
      registry.emit(`slow-${t}`, "lease.created", `lease-slow-${t}`);
    }
    await Bun.sleep(100);
    expect(tarpitHits).toBe(4);
  } finally {
    release.resolve();
    await registry.close();
    await tarpit.stop(true);
    await fast.stop(true);
  }
});

test("R6 P2-6: fleet webhooks apply the tenant's egress policy and fail closed without one", async () => {
  const node = nodeFixture();
  const [open, barred, loop] = [randomUUID(), randomUUID(), randomUUID()];
  const make = (withPolicy: boolean) =>
    createFleetRouterServer({
      nodes: [{ nodeId: "node", origin: node.server.url.origin, capacityKey: "fixture" }],
      authTokens: [
        { key: open, principalId: "open" },
        { key: barred, principalId: "barred" },
        { key: loop, principalId: "loop" },
      ],
      intentsDbPath: ":memory:",
      routeSecret: randomUUID(),
      allowLoopbackWebhooks: true,
      ...(withPolicy
        ? {
            webhookPolicy: (actor: { principalId: string }) =>
              actor.principalId === "barred"
                ? { allowPublicInternet: false }
                : actor.principalId === "loop"
                  ? { allowPublicInternet: false, allowAnyLoopback: true }
                  : { allowPublicInternet: true },
          }
        : {}),
    });
  const post = (origin: string, key: string, url: string) =>
    fetch(`${origin}/v1/webhooks`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ url, events: ["lease.created"] }),
    });
  const noPolicy = make(false);
  const fleet = make(true);
  try {
    const refused = await post(noPolicy.origin, open, "https://hooks.example.com/x");
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { reason: string } }).error.reason).toBe(
      "webhook_egress_policy_required",
    );
    const barredRes = await post(fleet.origin, barred, "https://hooks.example.com/x");
    expect(barredRes.status).toBe(403);
    expect(((await barredRes.json()) as { error: { reason: string } }).error.reason).toBe(
      "webhook_origin_forbidden",
    );
    expect((await post(fleet.origin, barred, "http://127.0.0.1:9/h")).status).toBe(403);
    expect((await post(fleet.origin, loop, "http://127.0.0.1:9/h")).status).toBe(201);
  } finally {
    await noPolicy.close();
    await fleet.close();
    await node.server.stop(true);
  }
});

test("R6 P2-7: intent eviction drops terminal entries first and counts evictions", () => {
  const hooks = new FleetWebhooks({ maxTrackedIntents: 4 });
  const actor = { principalId: "p", credentialId: "k" };
  const placed = (key: string, handle: string, failureCode?: string) =>
    hooks.placed(actor, key, {
      ok: true,
      status: 201,
      reply: {
        handle,
        acquired: { deadlineMs: Date.now() + 60_000 },
        status: failureCode ? { failureCode } : {},
      },
    } as never);
  placed("live-1", "h-live-1");
  placed("dead-1", "h-dead-1", "boot_lost");
  placed("live-2", "h-live-2");
  placed("live-3", "h-live-3");
  placed("live-4", "h-live-4");
  expect(hooks.isTracked("h-live-1")).toBe(true);
  expect(hooks.isTracked("h-dead-1")).toBe(false);
  placed("live-5", "h-live-5");
  expect(hooks.evictions).toBe(2);
  expect(hooks.evictedLive).toBe(1);
  expect(hooks.isTracked("h-live-1")).toBe(false);
  expect(hooks.isTracked("h-live-5")).toBe(true);

  // A session in use all day stays tracked, however many open after it.
  for (let i = 0; i < 20; i++) {
    hooks.observeOps("h-live-5", "/ops", fetch);
    placed(`later-${i}`, `h-later-${i}`);
  }
  expect(hooks.isTracked("h-live-5")).toBe(true);
});

test("two routers sharing their stores report one created and one terminal event per lease", async () => {
  const key = randomUUID();
  const node = nodeFixture();
  const hits: WebhookPayload[] = [];
  const sink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      hits.push((await req.json()) as WebhookPayload);
      return new Response(null, { status: 204 });
    },
  });
  const intentStore = new SqliteCreateIntentStore(":memory:");
  const auditService = new AuditService({ nodeId: "shared" });
  const controlStore = new MemoryControlStore();
  const shared = {
    nodes: [{ nodeId: "node", origin: node.server.url.origin, capacityKey: "fixture" }],
    authTokens: [{ key, principalId: "owner" }],
    intentStore,
    auditService,
    controlStore,
    routeSecret: randomUUID(),
    allowLoopbackWebhooks: true,
    dlqPollIntervalMs: 10,
    webhookPolicy: () => ({ allowPublicInternet: false, allowAnyLoopback: true }),
  };
  const [a, b] = [createFleetRouterServer(shared), createFleetRouterServer(shared)];
  const call = (origin: string, path: string, method: string, body?: unknown) =>
    fetch(`${origin}/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "idempotency-key": "same",
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  try {
    await Promise.all([a, b].map((r) => r.router.pool.pollAllNow()));
    const events = ["lease.created", "lease.ended", "lease.lost"];
    expect((await call(a.origin, "webhooks", "POST", { url: sink.url.href, events })).status).toBe(201);
    const replies = await Promise.all(
      [a, b, a, b].map(
        async (r) =>
          (await (await call(r.origin, "leases", "POST", { ttlMs: 60_000 })).json()) as CreateReply,
      ),
    );
    const handle = replies[0]?.handle ?? "";
    expect(new Set(replies.map((r) => r.handle))).toEqual(new Set([handle]));

    // A replica that never placed the lease still reports its end.
    const c = createFleetRouterServer(shared);
    await c.router.pool.pollAllNow();
    for (const r of [c, a, b, c])
      expect((await call(r.origin, `leases/${handle}`, "DELETE")).status).toBe(200);
    const deadline = Date.now() + 2_000;
    const idle = () => [a, b, c].every((r) => r.router.webhooks.outstanding === 0);
    while ((new Set(hits.map((h) => h.event)).size < 2 || !idle()) && Date.now() < deadline)
      await Bun.sleep(5);
    await auditService.flush();
    const audit = (await auditService.query({ principalId: "owner" })).events;
    const lease = audit.filter((e) => e.event.startsWith("lease."));
    expect(lease.map((e) => [e.event, e.leaseId])).toEqual([
      ["lease.created", replies[0]?.acquired.leaseId],
      ["lease.ended", replies[0]?.acquired.leaseId],
    ]);
    const distinct = new Map(hits.map((h) => [h.deliveryId, h.event]));
    expect([...distinct.values()].sort()).toEqual(["lease.created", "lease.ended"]);
    await c.close();
  } finally {
    await Promise.all([a.close(), b.close()]);
    await auditService.close();
    await controlStore.close();
    await intentStore.close();
    await node.server.stop(true);
    await sink.stop(true);
  }
});

test("a database that accepts queries but never answers reads as unhealthy and holds one query", async () => {
  let queries = 0;
  const never = () => {
    queries++;
    return new Promise<never>(() => {});
  };
  const store = new PostgresCreateIntentStore({ query: never, connect: never });
  const started = performance.now();
  const answers = await Promise.all(Array.from({ length: 200 }, () => store.isHealthy()));
  expect(answers.some(Boolean)).toBe(false);
  expect(performance.now() - started).toBeLessThan(4_500);
  expect(queries).toBe(1);
  // The abandoned check must not be reused, or a recovered database would stay unhealthy.
  void store.isHealthy();
  expect(queries).toBe(2);
});

test("an unseen lost lease is credited only to its recorded owner, with one lookup per caller", async () => {
  const lookups: string[] = [];
  const events: string[][] = [];
  let fail = true;
  const hooks = new FleetWebhooks({
    onLeaseEvent: (event, info) => void events.push([event, info.principalId, info.leaseId]),
    findLeaseOwner: async ({ leaseId }) => {
      lookups.push(leaseId);
      if (fail) throw new Error("database is down");
      return leaseId === "known" ? { principalId: "owner", credentialId: "k" } : null;
    },
  });
  const gone = async (leaseId: string, principalId: string | null, bootChanged = true) => {
    const actor = principalId === null ? null : { principalId, credentialId: "k" };
    const lease = { nodeId: "n", bootId: "b", leaseId };
    hooks.observed(`h-${leaseId}`, new Response(null, { status: 410 }), false, actor, bootChanged, lease);
    await Bun.sleep(0);
  };
  await gone("known", "owner");
  expect(events).toEqual([]);
  fail = false;
  await gone("known", null, false);
  await gone("known", "stranger");
  await gone("known", "stranger");
  await gone("unknown", "owner");
  await gone("unknown", "owner");
  expect(events).toEqual([]);
  await gone("known", "owner");
  await gone("known", "owner");
  expect(events).toEqual([["lease.lost", "owner", "known"]]);
  // Failed, stranger, unknown, owner: repeats of each cost nothing.
  expect(lookups).toEqual(["known", "known", "unknown", "known"]);
  await hooks.close();
});

test("the SQLite store names a lease's owner only for its exact node, boot and lease", async () => {
  const store = new SqliteCreateIntentStore(":memory:");
  const key = { principalId: "owner", credentialId: "k", idempotencyKey: "i-1" };
  const reserved = await store.reserveOrGet({ ...key, bodyHash: "h" });
  if (reserved.kind !== "reserved") throw new Error(reserved.kind);
  const { incarnationId, attemptSeq: expectedAttemptSeq } = reserved.record;
  const attempt = { nodeId: "n", bootId: "b", attemptId: "a-1" };
  await store.bindAttempt({ ...key, incarnationId, expectedAttemptSeq, attempt });
  const acquired = { leaseId: "lease-1", generation: 1, deadlineMs: Date.now() + 60_000 };
  const meta = {
    nodeId: "n",
    bootId: "b",
    daemonLeaseId: "lease-1",
    routeKeyId: "k1",
    acquired,
    statusSummary: { ...acquired, state: "active" },
  } as unknown as AcceptedIntentMeta;
  expect(await store.markAccepted({ ...key, incarnationId, attemptId: "a-1", status: 201, meta })).toBe(true);
  const find = (nodeId: string, bootId: string, leaseId: string) =>
    store.findLeaseOwner({ nodeId, bootId, leaseId });
  expect(await find("n", "b", "lease-1")).toMatchObject({ principalId: "owner", credentialId: "k" });
  const misses = [
    ["x", "b", "lease-1"],
    ["n", "x", "lease-1"],
    ["n", "b", "lease"],
    ["n", "b", "lease_1"],
  ] as const;
  for (const [nodeId, bootId, leaseId] of misses) expect(await find(nodeId, bootId, leaseId)).toBeNull();
  await store.close();
});
