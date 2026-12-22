// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditSqlCheckedOutClient, AuditSqlClient } from "../src/audit.ts";
import {
  CONTROL_STORE_POSTGRES_ADVISORY_LOCK_KEY,
  type ControlStore,
  ControlStoreCli,
  createControlStore,
  MemoryControlStore,
  PostgresControlStore,
  SqliteControlStore,
  type StoredWebhookDelivery,
} from "../src/control-store.ts";
import {
  decodeGraduatedReadPlan,
  type GraduatedReadPlan,
  sealGraduatedReadPlan,
  summarizeGraduatedReadPlan,
  verifyWebhookSignature,
  type WebhookDeadLetter,
  type WebhookPayload,
  WebhookRegistry,
} from "../src/index.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "belljar-control-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const KEY = new Uint8Array(32).fill(7);
const SECRET = "receiver-secret-0123456789abcdef";

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(10);
  }
}

/** Postgres stand-in over SQLite: `$n` placeholders, async hops, SQL & advisory-lock tracking. */
function fakePostgres() {
  const db = new Database(":memory:");
  const statements: string[] = [];
  const advisoryLocks: string[] = [];
  let closed = 0;
  let holder: object | undefined;
  let waiters: Array<() => void> = [];
  const hop = () => new Promise((r) => setTimeout(r, Math.random() * 2));
  const run = (sql: string, params: readonly unknown[] = []) => {
    statements.push(sql);
    const local = sql.replace(/\$(\d+)/g, "?$1").replace(" FOR UPDATE SKIP LOCKED", "");
    return { rows: db.query(local).all(...(params as never[])) as Record<string, unknown>[] };
  };
  const release = (owner: object) => {
    if (holder !== owner) return;
    holder = undefined;
    const next = waiters;
    waiters = [];
    for (const wake of next) wake();
  };
  const client: AuditSqlClient = {
    async query(sql, params) {
      await hop();
      while (holder) await new Promise<void>((r) => waiters.push(r));
      return run(sql, params) as never;
    },
    async connect(): Promise<AuditSqlCheckedOutClient> {
      const me = {};
      return {
        async query(sql, params) {
          await hop();
          if (sql === "BEGIN") {
            while (holder) await new Promise<void>((r) => waiters.push(r));
            holder = me;
            db.exec("BEGIN");
            return { rows: [] };
          }
          if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
            expect(params).toEqual([CONTROL_STORE_POSTGRES_ADVISORY_LOCK_KEY]);
            advisoryLocks.push(sql);
            return { rows: [] };
          }
          if (sql === "COMMIT" || sql === "ROLLBACK") {
            if (holder === me) db.exec(sql);
            release(me);
            return { rows: [] };
          }
          return run(sql, params) as never;
        },
        release() {
          release(me);
        },
      };
    },
    async close() {
      closed++;
    },
  };
  return { client, statements, advisoryLocks, db, getClosed: () => closed };
}

const delivery = (id: string, over: Partial<StoredWebhookDelivery> = {}): StoredWebhookDelivery => ({
  deliveryId: id,
  webhookId: "hook-1",
  principalId: "alice",
  event: "recording.ready",
  leaseId: "lease-1",
  occurredAtMs: 1000,
  payloadJson: JSON.stringify({ event: "recording.ready", deliveryId: id }),
  status: "pending",
  attempts: 0,
  maxAttempts: 3,
  nextAttemptAtMs: 1000,
  createdAtMs: 1000,
  updatedAtMs: 1000,
  ...over,
});

const hook = (id: string, principalId = "alice") => ({
  id,
  principalId,
  url: "https://hooks.slack.com/services/T0/B0/x",
  events: ["lease.created", "recording.ready"] as const,
  secret: SECRET,
  createdAtMs: 1000,
});

async function exerciseContract(store: ControlStore) {
  await store.saveWebhook(hook("hook-1"));
  await store.saveWebhook({ ...hook("hook-1", "mallory"), url: "https://evil.example" });
  await store.saveWebhook(hook("hook-2", "bob"));
  expect((await store.getWebhook("alice", "hook-1"))?.url).toBe("https://hooks.slack.com/services/T0/B0/x");
  expect(await store.getWebhook("bob", "hook-1")).toBeNull();
  expect((await store.listWebhooks()).map((w) => w.id)).toEqual(["hook-1", "hook-2"]);
  expect((await store.listWebhooks("alice"))[0]).toEqual({
    ...hook("hook-1"),
    events: [...hook("x").events],
  });

  await store.enqueueDelivery(delivery("d1"));
  await store.enqueueDelivery(delivery("d1", { attempts: 9 }));
  await store.enqueueDelivery(delivery("d2", { nextAttemptAtMs: 5000 }));
  const claim = { nowMs: 1000, limit: 10, claimOwner: "a", claimTtlMs: 1000 };
  expect((await store.claimDueDeliveries(claim)).map((d) => [d.deliveryId, d.attempts])).toEqual([["d1", 0]]);
  expect(await store.claimDueDeliveries({ ...claim, nowMs: 1500 })).toEqual([]);
  expect((await store.claimDueDeliveries({ ...claim, nowMs: 2000 })).map((d) => d.deliveryId)).toEqual([
    "d1",
  ]);
  const update = { attempts: 1, nextAttemptAtMs: 3000, lastError: "http_503", lastStatus: 503, nowMs: 2000 };
  await store.rescheduleDelivery("d1", update);
  expect(await store.claimDueDeliveries({ ...claim, nowMs: 2500 })).toEqual([]);
  const due = await store.claimDueDeliveries({ ...claim, nowMs: 6000 });
  expect(due.map((d) => d.deliveryId)).toEqual(["d1", "d2"]);
  expect(due[0]).toMatchObject({ attempts: 1, lastError: "http_503", lastStatus: 503 });
  await store.moveDeliveryToDlq("d1", { attempts: 3, lastError: "http_500", lastStatus: 500, nowMs: 7000 });
  await store.markDeliverySucceeded("d2");
  expect(await store.claimDueDeliveries({ ...claim, nowMs: 99_000 })).toEqual([]);

  const letters = await store.listDeadLetters("alice");
  expect(letters).toEqual([
    {
      deliveryId: "d1",
      webhookId: "hook-1",
      event: "recording.ready",
      leaseId: "lease-1",
      occurredAtMs: 1000,
      status: "dead_letter",
      attempts: 3,
      maxAttempts: 3,
      nextAttemptAtMs: 3000,
      lastError: "http_500",
      lastStatus: 500,
      createdAtMs: 1000,
      updatedAtMs: 7000,
    } satisfies WebhookDeadLetter,
  ]);
  expect(JSON.stringify(letters)).not.toContain(SECRET);
  expect(await store.listDeadLetters("bob")).toEqual([]);
  expect(await store.listDeadLetters("alice", { webhookId: "other" })).toEqual([]);
  expect(await store.retryDeadLetter("bob", "d1")).toBeNull();
  expect(await store.deleteDeadLetter("bob", "d1")).toBe(false);
  expect(await store.retryDeadLetter("alice", "d1", 8000)).toMatchObject({ status: "pending", attempts: 0 });
  expect(await store.retryDeadLetter("alice", "d1", 8000)).toBeNull();
  expect((await store.claimDueDeliveries({ ...claim, nowMs: 8000 })).map((d) => d.deliveryId)).toEqual([
    "d1",
  ]);
  await store.moveDeliveryToDlq("d1", { attempts: 1, lastError: "http_400", lastStatus: 400, nowMs: 9000 });
  expect(await store.deleteDeadLetter("alice", "d1")).toBe(true);
  expect(await store.listDeadLetters("alice")).toEqual([]);

  await store.enqueueDelivery(delivery("d3"));
  expect(await store.deleteWebhook("bob", "hook-1")).toBe(false);
  expect(await store.deleteWebhook("alice", "hook-1")).toBe(true);
  expect(await store.claimDueDeliveries({ ...claim, nowMs: 99_000 })).toEqual([]);

  const plan = {
    principalId: "alice",
    planId: "plan-1",
    planJson: "{}",
    planDigest: "a".repeat(64),
    auditEveryN: 10,
    hits: 0,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
  const firstSave = await store.saveGraduatedPlan(plan);
  expect(firstSave.inserted).toBe(true);
  expect(await store.getGraduatedPlan("bob", "plan-1")).toBeNull();
  expect(await store.recordGraduatedPlanHit("bob", "plan-1")).toBe(0);
  const hits = await Promise.all(
    Array.from({ length: 20 }, () => store.recordGraduatedPlanHit("alice", "plan-1")),
  );
  expect(hits.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  await store.quarantineGraduatedPlan("alice", "plan-1", "schema_drift", 50);
  // Concurrent or duplicate save must never overwrite digest, hits or quarantine_reason.
  const dupSave = await store.saveGraduatedPlan({ ...plan, planDigest: "b".repeat(64), hits: 0 });
  expect(dupSave.inserted).toBe(false);
  expect(dupSave.record).toEqual({ ...plan, hits: 20, quarantineReason: "schema_drift", updatedAtMs: 50 });
  expect(await store.getGraduatedPlan("alice", "plan-1")).toEqual({
    ...plan,
    hits: 20,
    quarantineReason: "schema_drift",
    updatedAtMs: 50,
  });
  expect((await store.listGraduatedPlans()).length).toBe(1);
  expect(await store.listGraduatedPlans("bob")).toEqual([]);
  expect(await store.deleteGraduatedPlan("bob", "plan-1")).toBe(false);
  expect(await store.deleteGraduatedPlan("alice", "plan-1")).toBe(true);
  await store.close();
}

describe("ControlStore implementations", () => {
  test("memory, sqlite and postgres share one contract", async () => {
    await exerciseContract(new MemoryControlStore());
    await exerciseContract(createControlStore({ kind: "sqlite", path: ":memory:", encryptionKey: KEY }));
    await exerciseContract(new PostgresControlStore({ client: fakePostgres().client, encryptionKey: KEY }));
    await exerciseContract(new PostgresControlStore({ client: fakePostgres().client, tablePrefix: "ctl_x" }));
    expect(() => new PostgresControlStore({ client: fakePostgres().client, tablePrefix: "Bad;" })).toThrow();
  });

  test("sqlite file is 0600, survives restart and keeps secrets sealed", async () => {
    const path = join(tempDir(), "nested", "control.db");
    const store = new SqliteControlStore(path, { encryptionKey: KEY });
    await store.saveWebhook(hook("hook-1"));
    await store.enqueueDelivery(delivery("d1"));
    for (const file of [path, `${path}-wal`, `${path}-shm`])
      if (existsSync(file)) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await store.close();

    const raw = new Database(path, { readonly: true });
    const row = raw.query("SELECT secret, secret_iv FROM belljar_webhooks").get() as Record<string, string>;
    raw.close();
    expect(row.secret).not.toContain(SECRET);
    expect(Buffer.from(row.secret_iv ?? "", "base64").byteLength).toBe(12);

    const reopened = new SqliteControlStore(path, { encryptionKey: KEY });
    expect((await reopened.getWebhook("alice", "hook-1"))?.secret).toBe(SECRET);
    const claim = { nowMs: 1000, limit: 5, claimOwner: "b", claimTtlMs: 1000 };
    expect((await reopened.claimDueDeliveries(claim)).map((d) => d.deliveryId)).toEqual(["d1"]);
    await reopened.close();

    const wrongKey = new SqliteControlStore(path, { encryptionKey: new Uint8Array(32).fill(8) });
    await expect(wrongKey.listWebhooks()).rejects.toThrow("control_store_secret_decrypt_failed");
    await wrongKey.close();
    const noKey = new SqliteControlStore(path);
    await expect(noKey.listWebhooks()).rejects.toThrow("control_store_encryption_key_required");
    await noKey.close();
    expect(() => new SqliteControlStore(":memory:", { encryptionKey: new Uint8Array(16) })).toThrow();

    const tampered = new Database(path);
    tampered.exec("UPDATE belljar_webhooks SET principal_id = 'mallory'");
    tampered.close();
    const swapped = new SqliteControlStore(path, { encryptionKey: KEY });
    await expect(swapped.listWebhooks("mallory")).rejects.toThrow("control_store_secret_decrypt_failed");
    await swapped.close();
  });

  test("postgres replicas never claim the same delivery twice, skip advisory locks at runtime, and preserve shared client", async () => {
    const pg = fakePostgres();
    const { client, statements, advisoryLocks } = pg;
    const replicas = ["a", "b", "c"].map(() => new PostgresControlStore({ client }));
    await replicas[0]?.saveWebhook(hook("hook-1"));
    const locksAfterInit = advisoryLocks.length;
    expect(locksAfterInit).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 60; i++) await replicas[i % 3]?.enqueueDelivery(delivery(`d${i}`));
    const claimed: string[] = [];
    await Promise.all(
      replicas.map(async (store, n) => {
        for (;;) {
          const jobs = await store.claimDueDeliveries({
            nowMs: 1000,
            limit: 4,
            claimOwner: `r${n}`,
            claimTtlMs: 60_000,
          });
          if (!jobs.length) return;
          claimed.push(...jobs.map((j) => j.deliveryId));
        }
      }),
    );
    expect(claimed.length).toBe(60);
    expect(new Set(claimed).size).toBe(60);
    expect(statements.some((sql) => sql.includes("FOR UPDATE SKIP LOCKED"))).toBe(true);
    // Runtime claims must NOT serialize on the global schema advisory lock.
    expect(advisoryLocks.length).toBe(locksAfterInit + 2); // at most the other 2 replicas' init()
    const expired = await replicas[1]?.claimDueDeliveries({
      nowMs: 61_000,
      limit: 100,
      claimOwner: "late",
      claimTtlMs: 1000,
    });
    expect(expired?.length).toBe(60);
    // Closing without ownsClient: true never closes the caller's pool.
    await replicas[0]?.close();
    expect(pg.getClosed()).toBe(0);
    const owning = new PostgresControlStore({ client, ownsClient: true });
    await owning.close();
    expect(pg.getClosed()).toBe(1);
  });

  test("enforces atomic webhook quota, pending/DLQ caps, claimOwner fencing, and corrupt-row isolation", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "hardening.db");
    const store = new SqliteControlStore(dbPath, { encryptionKey: KEY });

    // Atomic webhook quota under concurrency (P1-2).
    const attempts = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.saveWebhookIfUnderQuota(hook(`h-${i}`), { maxPerTenant: 3, maxTotal: 4 }),
      ),
    );
    expect(attempts.filter(Boolean).length).toBe(3);
    expect(await store.saveWebhookIfUnderQuota(hook("bob-1", "bob"), { maxPerTenant: 3, maxTotal: 4 })).toBe(
      true,
    );
    expect(await store.saveWebhookIfUnderQuota(hook("bob-2", "bob"), { maxPerTenant: 3, maxTotal: 4 })).toBe(
      false,
    );

    // Pending cap & DLQ eviction beyond 100 per tenant (P1-1).
    expect(
      await store.enqueueDelivery(delivery("cap-1", { webhookId: "h-0" }), { maxPendingPerTenant: 2 }),
    ).toBe(true);
    expect(
      await store.enqueueDelivery(delivery("cap-2", { webhookId: "h-0" }), { maxPendingPerTenant: 2 }),
    ).toBe(true);
    expect(
      await store.enqueueDelivery(delivery("cap-3", { webhookId: "h-0" }), { maxPendingPerTenant: 2 }),
    ).toBe(false);
    // Idempotent duplicate deliveryId stays accepted.
    expect(
      await store.enqueueDelivery(delivery("cap-1", { webhookId: "h-0" }), { maxPendingPerTenant: 2 }),
    ).toBe(true);

    // claimOwner fencing prevents stale Replica A from touching Replica B's reclaimed delivery (P1-5).
    const cA = await store.claimDueDeliveries({
      nowMs: 1000,
      limit: 1,
      claimOwner: "rep-A",
      claimTtlMs: 500,
    });
    expect(cA[0]?.deliveryId).toBe("cap-1");
    const cB = await store.claimDueDeliveries({
      nowMs: 2000,
      limit: 1,
      claimOwner: "rep-B",
      claimTtlMs: 5000,
    });
    expect(cB[0]?.deliveryId).toBe("cap-1");
    await store.moveDeliveryToDlq("cap-1", {
      attempts: 3,
      lastError: "http_500",
      nowMs: 2500,
      claimOwner: "rep-A",
    });
    await store.markDeliverySucceeded("cap-1", "rep-A");
    expect(await store.listDeadLetters("alice")).toEqual([]);
    // Replica B still owns and can settle it cleanly.
    await store.markDeliverySucceeded("cap-1", "rep-B");
    await store.markDeliverySucceeded("cap-2");

    // DLQ retention caps at 100 per tenant (P1-1).
    for (let i = 0; i < 105; i++) {
      await store.enqueueDelivery(delivery(`dlq-${String(i).padStart(3, "0")}`, { webhookId: "h-0" }));
      await store.moveDeliveryToDlq(`dlq-${String(i).padStart(3, "0")}`, {
        attempts: 1,
        lastError: "http_400",
        nowMs: 10_000 + i,
      });
    }
    const kept = await store.listDeadLetters("alice", { limit: 200 });
    expect(kept.length).toBe(100);
    expect(kept[0]?.deliveryId).toBe("dlq-104");
    expect(kept.at(-1)?.deliveryId).toBe("dlq-005");
    await store.close();

    // Corrupt ciphertext on one row must NOT break hydrate, GET, POST, or healthy deliveries (P1-7).
    const raw = new Database(dbPath);
    raw.exec("UPDATE belljar_webhooks SET secret = 'AAAA', secret_iv = 'BBBB' WHERE id = 'h-0'");
    raw.close();

    const rx = receiver();
    const reopened = new SqliteControlStore(dbPath, { encryptionKey: KEY });
    const reg = new WebhookRegistry({
      allowLoopbackWebhooks: true,
      controlStore: reopened,
      dlqPollIntervalMs: Number.NaN, // P2-16: NaN must not spin
    });
    try {
      expect(await reg.hydrate()).toBe(4);
      const listed = await call(reg, "alice", "GET", "/v1/webhooks");
      expect(listed.status).toBe(200);
      const healthyId = await register(reg, rx.url, ["recording.ready"]);
      reg.emit("alice", "recording.ready", "lease-healthy");
      await waitFor(() => rx.hits.length === 1);
      expect(expectSigned(rx.hits[0] as never, "recording.ready").leaseId).toBe("lease-healthy");
      await waitFor(async () =>
        (await deadLetters(reg, "alice", "?webhookId=h-0")).some((d) => d.lastError === "secret_unreadable"),
      );
      expect(healthyId).toBeTruthy();
    } finally {
      await reg.close();
      await reopened.close();
      rx.stop();
    }
  });
});

function receiver() {
  const state = { status: 200 };
  const hits: Array<{ body: string; headers: Headers; status: number }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      hits.push({ body: await req.text(), headers: req.headers, status: state.status });
      return new Response(null, { status: state.status });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/hook?token=abc`,
    hits,
    state,
    stop: () => server.stop(true),
  };
}

const call = (registry: WebhookRegistry, principal: string, method: string, path: string, body?: unknown) =>
  registry.handle(
    new Request(`http://belljar.local${path}`, {
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    }),
    principal,
    "req-1",
  );

async function register(registry: WebhookRegistry, url: string, events = ["recording.ready"]) {
  const res = await call(registry, "alice", "POST", "/v1/webhooks", { url, events, secret: SECRET });
  expect(res.status).toBe(201);
  return ((await res.json()) as { webhook: { id: string } }).webhook.id;
}

const deadLetters = async (registry: WebhookRegistry, principal = "alice", query = "") => {
  const res = await call(registry, principal, "GET", `/v1/webhooks/dlq${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { deliveries: WebhookDeadLetter[] }).deliveries;
};

function expectSigned(hit: { body: string; headers: Headers }, event: string) {
  expect(verifyWebhookSignature(hit.body, hit.headers.get("x-belljar-signature-256"), SECRET)).toBe(true);
  const payload = JSON.parse(hit.body) as WebhookPayload;
  expect(payload.event).toBe(event as WebhookPayload["event"]);
  expect(hit.headers.get("x-belljar-delivery-id")).toBe(payload.deliveryId);
  return payload;
}

describe("durable WebhookRegistry", () => {
  test("subscriptions survive a restart and deliver signed recording.ready", async () => {
    const rx = receiver();
    const path = join(tempDir(), "control.db");
    const first = new WebhookRegistry({
      allowLoopbackWebhooks: true,
      controlStore: new SqliteControlStore(path),
    });
    const id = await register(first, rx.url);
    await first.close();

    const store = new SqliteControlStore(path);
    const second = new WebhookRegistry({
      allowLoopbackWebhooks: true,
      controlStore: store,
      dlqPollIntervalMs: 20,
    });
    expect(await second.hydrate()).toBe(1);
    const listed = await (await call(second, "alice", "GET", "/v1/webhooks")).json();
    expect(listed).toEqual({
      webhooks: [{ id, url: rx.url, events: ["recording.ready"], createdAtMs: expect.any(Number) }],
    });
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect((await (await call(second, "bob", "GET", "/v1/webhooks")).json()).webhooks).toEqual([]);
    second.emit("alice", "lease.created", "lease-0");
    second.emit("alice", "recording.ready", "lease-1");
    await waitFor(() => rx.hits.length === 1 && second.outstanding === 0);
    expect(expectSigned(rx.hits[0] as never, "recording.ready").leaseId).toBe("lease-1");
    expect((await call(second, "bob", "DELETE", `/v1/webhooks/${id}`)).status).toBe(404);
    expect((await call(second, "alice", "DELETE", `/v1/webhooks/${id}`)).status).toBe(204);
    second.emit("alice", "recording.ready", "lease-2");
    await waitFor(() => second.outstanding === 0);
    await Bun.sleep(50);
    expect(rx.hits.length).toBe(1);
    await second.close();
    await store.close();
    rx.stop();
  });

  test("failures dead-letter after maxAttempts, stay tenant-scoped and retry on demand", async () => {
    const rx = receiver();
    rx.state.status = 500;
    const store = new SqliteControlStore(join(tempDir(), "dlq.db"), { encryptionKey: KEY });
    const registry = new WebhookRegistry({
      allowLoopbackWebhooks: true,
      controlStore: store,
      maxAttempts: 3,
      retryBackoffMs: 10,
      dlqPollIntervalMs: 15,
    });
    const id = await register(registry, rx.url);
    registry.emit("alice", "recording.ready", "lease-9");
    await waitFor(async () => (await deadLetters(registry)).length === 1);
    expect(rx.hits.length).toBe(3);
    expect(registry.failed).toBe(1);
    const [letter] = await deadLetters(registry, "alice", `?webhookId=${id}&limit=5`);
    expect(letter).toMatchObject({ webhookId: id, attempts: 3, lastStatus: 500, lastError: "http_500" });
    const deliveryId = letter?.deliveryId ?? "";

    expect(await deadLetters(registry, "bob")).toEqual([]);
    expect((await call(registry, "bob", "POST", `/v1/webhooks/dlq/${deliveryId}/retry`)).status).toBe(404);
    const foreign = await call(registry, "bob", "DELETE", `/v1/webhooks/dlq/${deliveryId}`);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({
      error: { code: "not_found", reason: "webhook_delivery_not_found" },
    });
    expect((await call(registry, "alice", "GET", "/v1/webhooks/dlq?limit=0")).status).toBe(400);
    expect((await call(registry, "alice", "GET", "/v1/webhooks/dlq?cursor=x")).status).toBe(400);

    rx.state.status = 200;
    const retried = await call(registry, "alice", "POST", `/v1/webhooks/dlq/${deliveryId}/retry`);
    expect(retried.status).toBe(202);
    expect(await retried.json()).toMatchObject({
      ok: true,
      delivery: { deliveryId, status: "pending", attempts: 0 },
    });
    await waitFor(() => rx.hits.length === 4 && registry.outstanding === 0);
    expect(expectSigned(rx.hits[3] as never, "recording.ready").deliveryId).toBe(deliveryId);
    await waitFor(async () => (await deadLetters(registry)).length === 0);

    rx.state.status = 410;
    registry.emit("alice", "recording.ready", "lease-10");
    await waitFor(async () => (await deadLetters(registry)).length === 1);
    expect(rx.hits.length).toBe(5);
    const [gone] = await deadLetters(registry);
    expect(gone).toMatchObject({ attempts: 1, lastStatus: 410 });
    expect((await call(registry, "alice", "DELETE", `/v1/webhooks/dlq/${gone?.deliveryId}`)).status).toBe(
      204,
    );
    expect((await call(registry, "alice", "DELETE", `/v1/webhooks/dlq/${gone?.deliveryId}`)).status).toBe(
      404,
    );
    await registry.close();
    await store.close();
    rx.stop();
  });

  test("in-memory DLQ works without a control store", async () => {
    const rx = receiver();
    rx.state.status = 503;
    const registry = new WebhookRegistry({ allowLoopbackWebhooks: true });
    expect(await registry.hydrate()).toBe(0);
    expect(await deadLetters(registry)).toEqual([]);
    await register(registry, rx.url);
    registry.emit("alice", "recording.ready", "lease-3");
    await waitFor(() => registry.outstanding === 0);
    const [letter] = await deadLetters(registry);
    expect(letter).toMatchObject({
      status: "dead_letter",
      attempts: 3,
      lastStatus: 503,
      event: "recording.ready",
    });
    expect(rx.hits.length).toBe(3);
    expect(await deadLetters(registry, "bob")).toEqual([]);
    expect((await call(registry, "bob", "POST", `/v1/webhooks/dlq/${letter?.deliveryId}/retry`)).status).toBe(
      404,
    );
    rx.state.status = 204;
    expect(
      (await call(registry, "alice", "POST", `/v1/webhooks/dlq/${letter?.deliveryId}/retry`)).status,
    ).toBe(202);
    await waitFor(() => rx.hits.length === 4 && registry.outstanding === 0);
    expect(expectSigned(rx.hits[3] as never, "recording.ready").deliveryId).toBe(letter?.deliveryId ?? "");
    expect(await deadLetters(registry)).toEqual([]);
    await registry.close();
    rx.stop();
  });
});

describe("ControlStoreCli", () => {
  test("refuses raw keys on argv and opens stores from 0600 key files or env", async () => {
    expect(ControlStoreCli.refuseSecretArgv(["--control-encryption-key=abc"])).toContain("Refusing secret");
    expect(ControlStoreCli.refuseSecretArgv(["--control-encryption-key", "abc"])).toContain(
      "Refusing secret",
    );
    expect(ControlStoreCli.refuseSecretArgv(["--control-encryption-key-file", "k"])).toBeUndefined();
    const dir = tempDir();
    const db = join(dir, "control.db");
    const keyFile = join(dir, "key");
    writeFileSync(keyFile, `${Buffer.from(KEY).toString("hex")}\n`, { mode: 0o600 });
    const settings = ControlStoreCli.readSettings(
      { "control-encryption-key-file": keyFile },
      { BELLJAR_CONTROL_DB: db },
    );
    expect(settings).toEqual({ "control-db": db, "control-encryption-key-file": keyFile });

    const opened = await ControlStoreCli.openStore(settings, {});
    if (!opened.ok || !opened.store) throw new Error("expected a store");
    expect(opened.store.kind).toBe("sqlite");
    await opened.store.saveWebhook(hook("hook-1"));
    await opened.store.close();
    const sealed = new SqliteControlStore(db, { encryptionKey: KEY });
    expect((await sealed.getWebhook("alice", "hook-1"))?.secret).toBe(SECRET);
    await sealed.close();

    const env = { BELLJAR_CONTROL_ENCRYPTION_KEY: Buffer.from(KEY).toString("base64") };
    const fromEnv = await ControlStoreCli.openStore({ "control-db": db }, env);
    if (!fromEnv.ok || !fromEnv.store) throw new Error("expected a store");
    expect((await fromEnv.store.getWebhook("alice", "hook-1"))?.secret).toBe(SECRET);
    await fromEnv.store.close();

    const pg = await ControlStoreCli.openStore({}, env, { postgresClient: fakePostgres().client });
    expect(pg.ok && pg.store?.kind).toBe("postgres");
    expect(await ControlStoreCli.openStore({ "control-db": ":memory:" }, {})).toEqual({
      ok: true,
      store: undefined,
    });
    expect(await ControlStoreCli.openStore({}, env)).toMatchObject({ ok: false });
    expect(
      await ControlStoreCli.openStore({ "control-db": db }, { BELLJAR_CONTROL_ENCRYPTION_KEY: "short" }),
    ).toMatchObject({
      ok: false,
    });
    chmodSync(keyFile, 0o644);
    const loose = await ControlStoreCli.openStore(settings, {});
    expect(loose).toMatchObject({ ok: false, error: expect.stringContaining("0600") });
    expect(ControlStoreCli.USAGE.join("\n")).toContain("--control-encryption-key-file");
  });
});

describe("graduated-read auth binding", () => {
  const origin = "https://api.github.com";
  const body = (auth: unknown): Omit<GraduatedReadPlan, "planDigest"> =>
    ({
      version: 1,
      planId: "plan-1",
      traceId: "trace-1",
      steps: [
        {
          seq: 0,
          urlTemplate: `${origin}/user/repos`,
          origin,
          expectedStatus: 200,
          expectedSchema: { type: "unknown" },
          predicate: { nonEmptyArrayPath: "items" },
          paramNames: [],
        },
      ],
      policy: {
        allowedOrigins: [origin],
        allowLoopbackOrigins: ["http://127.0.0.1:9000"],
        maxResponseBytes: 1024,
        timeoutMs: 1000,
        maxRedirects: 0,
        ...(auth === undefined ? {} : { auth }),
      },
      createdAtIso: "2026-12-21T00:00:00.000Z",
    }) as Omit<GraduatedReadPlan, "planDigest">;
  const decode = (auth: unknown) => decodeGraduatedReadPlan(sealGraduatedReadPlan(body(auth)));

  test("accepts a profile bound to allowlisted cookie origins", () => {
    const decoded = decode({ profileId: "work.github", cookieOrigins: [origin, "http://127.0.0.1:9000"] });
    if (!decoded.ok) throw new Error(decoded.reason);
    const summary = summarizeGraduatedReadPlan(decoded.value, { hits: 0, auditEveryN: 0 });
    expect(summary.profileId).toBe("work.github");
    expect(JSON.stringify(summary)).not.toContain("cookieOrigins");
    const plain = decode(undefined);
    expect(
      plain.ok && summarizeGraduatedReadPlan(plain.value, { hits: 0, auditEveryN: 0 }).profileId,
    ).toBeUndefined();
  });

  test("rejects unsafe or tampered bindings", () => {
    const reason = (auth: unknown) => {
      const decoded = decode(auth);
      return decoded.ok ? "ok" : decoded.reason;
    };
    expect(reason({ profileId: "p", cookieOrigins: ["https://evil.example"] })).toBe(
      "invalid_policy_auth_origins",
    );
    expect(reason({ profileId: "p", cookieOrigins: [] })).toBe("invalid_policy_auth_origins");
    expect(reason({ profileId: "p", cookieOrigins: [`${origin}/`] })).toBe("plan_digest_mismatch");
    expect(reason({ profileId: "p" })).toBe("invalid_policy_auth_cookieOrigins");
    expect(reason({ profileId: "../etc", cookieOrigins: [origin] })).toBe("invalid_policy_auth_profileId");
    expect(reason({ profileId: "..", cookieOrigins: [origin] })).toBe("invalid_policy_auth_profileId");
    expect(reason({ profileId: "p", cookieOrigins: [origin], cookies: "x" })).toBe(
      "policy_auth.unknown_field:cookies",
    );
    expect(
      reason(JSON.parse('{"profileId":"p","cookieOrigins":["https://api.github.com"],"__proto__":1}')),
    ).toBe("policy_auth.unknown_field:__proto__");
    expect(reason("p")).toBe("invalid_policy_auth");
    const sealed = sealGraduatedReadPlan(body({ profileId: "mine", cookieOrigins: [origin] }));
    const tampered = {
      ...sealed,
      policy: { ...sealed.policy, auth: { profileId: "theirs", cookieOrigins: [origin] } },
    };
    expect(decodeGraduatedReadPlan(tampered)).toEqual({ ok: false, reason: "plan_digest_mismatch" });
    // P2-15: loopback hosts inside allowedOrigins (instead of allowLoopbackOrigins) are refused.
    const loopbackInAllowed = sealGraduatedReadPlan({
      ...body(undefined),
      policy: {
        allowedOrigins: ["http://127.0.0.1:9000"],
        maxResponseBytes: 1024,
        timeoutMs: 1000,
        maxRedirects: 0,
      },
      steps: [
        {
          seq: 0,
          urlTemplate: "http://127.0.0.1:9000/user/repos",
          origin: "http://127.0.0.1:9000",
          expectedStatus: 200,
          expectedSchema: { type: "unknown" },
          predicate: { nonEmptyArrayPath: "items" },
          paramNames: [],
        },
      ],
    });
    expect(decodeGraduatedReadPlan(loopbackInAllowed)).toEqual({
      ok: false,
      reason: "invalid_policy_origins",
    });
  });
});
