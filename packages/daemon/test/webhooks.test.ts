// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import {
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  type CreateReply,
  createEmptyResourceByteMap,
  formatGenerationEtag,
  type HostBackend,
  type RegisteredWebhook,
  signWebhookPayload,
  verifyWebhookSignature,
  type WebhookEvent,
  type WebhookPayload,
} from "@belljar/contracts";
import { startDaemon } from "../src/index.ts";

const a = randomUUID(),
  b = randomUUID();
const apiKeys = [
  { key: a, principalId: "one" },
  { key: b, principalId: "two" },
];
const events: WebhookEvent[] = [
  "lease.created",
  "lease.ended",
  "lease.lost",
  "handoff.paused",
  "handoff.resumed",
];

function backend(failReady = false): HostBackend {
  const unexpected = (): never => {
    throw Error("unexpected browser operation");
  };
  return {
    provider: {
      async acquire(spec, requestId, deadlineMs) {
        return {
          ok: true,
          leaseId: randomUUID(),
          requestId,
          principalId: spec.principalId,
          generation: 1,
          state: "pending",
          acquiredAtMs: Date.now(),
          deadlineMs,
        };
      },
      async ready(pending) {
        if (failReady) throw Error("fixture readiness failure");
        const { leaseId, generation, principalId, deadlineMs } = pending;
        return {
          lease: { ...pending, state: "ready", readyAtMs: Date.now(), controlTokenHash: "hash" },
          receipt: {
            leaseId,
            generation,
            bootMode: "warm_pool",
            isolationClass: "microvm_single_use",
            engineVersion: "test",
            engineDigest: "test",
            reboundAtMs: Date.now(),
            phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 0 },
          },
          controlToken: {
            tokenId: "fixture",
            tokenHash: "hash",
            issuedAtMs: Date.now(),
            leaseId,
            generation,
            principalId,
            role: "owner",
            capability: "full",
            token: randomUUID(),
            expiresAtMs: deadlineMs,
          },
        };
      },
      async openControl({ leaseId, generation }, capability) {
        return {
          leaseId,
          generation,
          capability,
          role: "owner",
          navigate: unexpected,
          evaluateIsolated: unexpected,
          waitForSelector: unexpected,
          queryText: unexpected,
          screenshot: unexpected,
          networkReceipts: () => [],
          bytesByResourceType: createEmptyResourceByteMap,
          flightTrace: unexpected,
          async close() {},
        };
      },
      async end(leaseId, generation, reason) {
        return {
          leaseId,
          generation,
          reason,
          outcome: "ok",
          revokedAtMs: Date.now(),
          reapedAtMs: Date.now(),
          idempotentReplay: false,
        };
      },
    },
    capacity: () => ({
      nodeId: "fixture",
      bootId: "boot",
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
    }),
    status: () => undefined,
    stopRefill() {},
    async close() {},
  };
}

function call(
  origin: string,
  path: string,
  method = "GET",
  body?: unknown,
  key: string = a,
  idem: string = randomUUID(),
) {
  return fetch(`${origin}/v1/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "idempotency-key": idem,
      "if-match": formatGenerationEtag(1),
      [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

type Hit = { body: string; headers: Headers; payload: WebhookPayload };
function fixture(
  respond?: (hit: Hit, n: number, req: Request) => Response | Promise<Response>,
  failReady = false,
  webhookTimeoutMs = 5000,
) {
  const hits: Hit[] = [];
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.text();
      const hit = { body, headers: req.headers, payload: JSON.parse(body) as WebhookPayload };
      hits.push(hit);
      return respond?.(hit, hits.length, req) ?? new Response("ok");
    },
  });
  const provider = backend(failReady);
  const daemon = startDaemon({
    apiKeys,
    customBackend: provider,
    allowLoopbackWebhooks: true,
    webhookTimeoutMs,
  });
  const { origin } = daemon;
  const url = `${receiver.url.origin}/hook`;
  async function register(selected = events, secret?: string) {
    const res = await call(origin, "webhooks", "POST", { url, events: selected, secret });
    expect(res.status).toBe(201);
    return (await res.json()) as RegisteredWebhook;
  }
  async function create(id: string = randomUUID(), key: string = a) {
    const result = await call(
      origin,
      "leases?waitMs=1000",
      "POST",
      { ttlMs: 30000, labels: { sensitive: "do-not-send" } },
      key,
      id,
    );
    expect(result.status).toBe(failReady ? 202 : 201);
    return (await result.json()) as CreateReply;
  }
  async function close() {
    await daemon.close();
    await receiver.stop(true);
  }
  const idle = () => waitFor(() => daemon.manager.webhooks.outstanding === 0);
  return { daemon, provider, origin, url, hits, register, create, close, idle };
}

test("registration is principal scoped, bounded, authenticated, and only POST reveals the secret", async () => {
  const f = fixture();
  try {
    const { webhook, secret } = await f.register();
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect(webhook).toEqual({ id: expect.any(String), url: f.url, events, createdAtMs: expect.any(Number) });
    expect(await (await call(f.origin, "webhooks")).json()).toEqual({ webhooks: [webhook] });
    expect((await call(f.origin, "webhooks", "GET", undefined, "invalid")).status).toBe(401);
    expect(await (await call(f.origin, "webhooks", "GET", undefined, b)).json()).toEqual({ webhooks: [] });
    const path = `webhooks/${webhook.id}`;
    expect((await call(f.origin, path, "DELETE", undefined, b)).status).toBe(404);
    const other = await f.create("other", b);
    expect((await call(f.origin, `leases/${other.handle}`, "DELETE", undefined, b)).status).toBe(200);
    await f.idle();
    expect(f.hits).toHaveLength(0);
    expect((await call(f.origin, path, "DELETE")).status).toBe(204);
    const registrations = await Promise.all(
      Array.from({ length: 18 }, () => call(f.origin, "webhooks", "POST", { url: f.url, events })),
    );
    expect(registrations.filter((r) => r.status === 201)).toHaveLength(16);
    expect(registrations.filter((r) => r.status === 429)).toHaveLength(2);
    await Promise.all(registrations.map((r) => r.arrayBuffer()));
  } finally {
    await f.close();
  }
});

test("real lease and handoff routes sign only committed transitions, including under replay", async () => {
  const f = fixture();
  try {
    const { secret } = await f.register();
    const lease = await f.create("repeat");
    expect((await f.create("repeat")).handle).toBe(lease.handle);
    const path = `leases/${lease.handle}`;
    const attached = await call(
      f.origin,
      `${path}/control`,
      "POST",
      { op: "attach", capability: "full" },
      lease.status.owner?.token,
    );
    expect(attached.status).toBe(200);
    const { grant } = (await attached.json()) as { grant: { token: string } };
    const op = (op: string, id: string) =>
      call(
        f.origin,
        `${path}/ops`,
        "POST",
        { op, args: op === "handoffPause" ? { reason: "manual" } : {} },
        grant.token,
        id,
      );
    expect((await op("handoffResume", "early")).status).toBe(409);
    expect((await op("handoffPause", "pause")).status).toBe(200);
    expect((await op("handoffPause", "again")).status).toBe(200);
    expect((await op("handoffResume", "resume")).status).toBe(200);
    expect((await op("handoffPause", "pause")).status).toBe(200);
    expect((await call(f.origin, path, "DELETE")).status).toBe(200);
    expect((await call(f.origin, path, "DELETE")).status).toBe(200);
    await f.idle();
    expect(f.hits.map((x) => x.payload.event).sort()).toEqual([
      "handoff.paused",
      "handoff.resumed",
      "lease.created",
      "lease.ended",
    ]);
    expect(new Set(f.hits.map((h) => h.payload.deliveryId)).size).toBe(4);
    for (const { body, headers, payload } of f.hits) {
      expect(headers.get("x-belljar-event")).toBe(payload.event);
      expect(headers.get("x-belljar-delivery-id")).toBe(payload.deliveryId);
      expect(payload).toEqual({
        event: payload.event,
        deliveryId: expect.any(String),
        leaseId: lease.handle,
        occurredAtMs: expect.any(Number),
      });
      const sig = headers.get("x-belljar-signature-256") ?? "";
      const t = Number(sig.slice(2).split(",")[0]);
      const mac = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
      expect(sig).toBe(`t=${t},v1=${mac}`);
      expect(verifyWebhookSignature(body, sig, secret)).toBe(true);
      expect(verifyWebhookSignature(`${body} `, sig, secret)).toBe(false);
      expect(verifyWebhookSignature(body, sig.replace(String(t), String(t + 1)), secret)).toBe(false);
      expect(verifyWebhookSignature(body, sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0"), secret)).toBe(
        false,
      );
      expect(verifyWebhookSignature(body, signWebhookPayload(body, secret, t - 301), secret)).toBe(false);
      expect(
        verifyWebhookSignature(body, signWebhookPayload(body, secret, t - 301), secret, { maxSkewSec: 600 }),
      ).toBe(true);
    }
  } finally {
    await f.close();
  }
});

test("failed readiness reports loss instead of normal retirement", async () => {
  const f = fixture(undefined, true);
  try {
    await f.register();
    const lease = await f.create();
    await f.idle();
    expect(f.hits.map((h) => h.payload.event).sort()).toEqual(["lease.created", "lease.lost"]);
    expect(f.hits.every((h) => h.payload.leaseId === lease.handle)).toBe(true);
  } finally {
    await f.close();
  }
});

test("500, 500, 200 retries the same signed bytes and delivery ID with the caller's secret", async () => {
  const f = fixture((_, n) => new Response(null, { status: n < 3 ? 500 : 200 }));
  try {
    const secret = randomUUID();
    expect((await f.register(["lease.created"], secret)).secret).toBe(secret);
    const lease = await f.create();
    await f.idle();
    expect(f.hits).toHaveLength(3);
    expect(new Set(f.hits.map((h) => h.body)).size).toBe(1);
    for (const { body, headers, payload } of f.hits) {
      expect(payload.leaseId).toBe(lease.handle);
      expect(headers.get("x-belljar-delivery-id")).toBe(payload.deliveryId);
      expect(verifyWebhookSignature(body, headers.get("x-belljar-signature-256"), secret)).toBe(true);
    }
  } finally {
    await f.close();
  }
});

test("unsafe destinations, loopback by default, credentials and malformed requests fail closed", async () => {
  const restricted = { key: randomUUID(), principalId: "restricted", allowPublicInternet: false };
  const daemon = startDaemon({ apiKeys: [...apiKeys, restricted], customBackend: backend() });
  try {
    expect(
      (await call(daemon.origin, "webhooks", "POST", { url: "https://8.8.8.8", events }, restricted.key))
        .status,
    ).toBe(403);
    for (const url of [
      "http://169.254.169.254/latest",
      "http://10.0.0.1/hook",
      "http://example.com/plain",
      "file:///etc/passwd",
      "https://169.254.169.254",
      "https://10.0.0.1",
      "https://172.31.0.1",
      "https://192.168.1.2",
      "https://[::ffff:a00:1]",
      "https://[fc00::1]",
      "https://[fe80::1]",
      "https://[::1]",
      "http://127.0.0.1",
      "https://localhost",
      "https://0x7f000001",
      "https://user:pass@8.8.8.8",
    ]) {
      expect((await call(daemon.origin, "webhooks", "POST", { url, events })).status).toBe(400);
    }
    for (const bad of [
      { events: [] },
      { events: ["x"] },
      { events: ["lease.lost", "lease.lost"] },
      { unknown: true },
      { secret: "short" },
      { secret: "a".repeat(257) },
    ]) {
      expect(
        (await call(daemon.origin, "webhooks", "POST", { url: "https://8.8.8.8", events, ...bad })).status,
      ).toBe(400);
    }
    expect(await (await call(daemon.origin, "webhooks")).json()).toEqual({ webhooks: [] });
  } finally {
    await daemon.close();
  }
});

test("an opted-in loopback receiver cannot redirect to a second target", async () => {
  let followed = 0;
  const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      followed++;
      return new Response("bad");
    },
  });
  const f = fixture(() => Response.redirect(target.url, 302));
  try {
    await f.register();
    await f.create();
    await f.idle();
    expect(f.hits.length).toBeGreaterThan(0);
    expect(followed).toBe(0);
  } finally {
    await f.close();
    await target.stop(true);
  }
});

test("hung requests do not hold lease routes, exceed one worker per tenant or survive shutdown", async () => {
  let disconnected = 0;
  const f = fixture(
    (_, _n, req) =>
      new Promise<Response>((resolve) => {
        req.signal.addEventListener(
          "abort",
          () => {
            disconnected++;
            resolve(new Response());
          },
          { once: true },
        );
      }),
  );
  try {
    await f.register();
    const lease = await f.create();
    await waitFor(() => f.hits.length === 1);
    const start = performance.now();
    expect((await call(f.origin, `leases/${lease.handle}`, "DELETE")).status).toBe(200);
    expect(performance.now() - start).toBeLessThan(200);
    const hooks = f.daemon.manager.webhooks;
    for (let i = 0; i < 300; i++) hooks.emit("one", "lease.created", `synthetic-${i}`);
    await Bun.sleep(100);
    // One tenant holds at most one worker: 1 in flight plus its 32-entry queue (lease.ended + 31).
    expect(f.hits).toHaveLength(1);
    expect(hooks.outstanding).toBe(33);
    expect(hooks.dropped).toBe(269);
    const shutdown = performance.now();
    await f.daemon.close();
    expect(performance.now() - shutdown).toBeLessThan(500);
    expect(hooks.outstanding).toBe(0);
    await waitFor(() => disconnected === 1);
  } finally {
    await f.close();
  }
});

test("attempt timeouts bound retries and free the worker", async () => {
  const f = fixture(
    (_, _n, req) =>
      new Promise<Response>((resolve) => {
        req.signal.addEventListener("abort", () => resolve(new Response()), { once: true });
      }),
    false,
    60,
  );
  try {
    await f.register();
    await f.create();
    await f.idle();
    expect(f.hits).toHaveLength(3);
  } finally {
    await f.close();
  }
});

test("autonomous provider retirement reports one loss, even across compactions and a later DELETE", async () => {
  const f = fixture();
  try {
    await f.register(["lease.lost", "lease.ended"]);
    const { handle: leaseId } = await f.create();
    f.provider.status = () => ({
      leaseId,
      generation: 1,
      state: "reaped",
      deadlineMs: Date.now(),
      retirement: {
        leaseId,
        generation: 1,
        reason: "engine_crash",
        outcome: "action_failed",
        revokedAtMs: Date.now(),
        reapedAtMs: Date.now(),
        idempotentReplay: false,
      },
    });
    f.daemon.manager.compact();
    f.daemon.manager.compact();
    await f.idle();
    expect(f.hits.map((h) => h.payload.event)).toEqual(["lease.lost"]);
    expect((await call(f.origin, `leases/${leaseId}`, "DELETE")).status).toBe(200);
    await f.idle();
    expect(f.hits).toHaveLength(1);
  } finally {
    await f.close();
  }
});
