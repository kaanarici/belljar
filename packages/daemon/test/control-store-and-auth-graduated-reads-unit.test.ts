// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  type CreateReply,
  createEmptyResourceByteMap,
  formatGenerationEtag,
  type GraduatedReadPlan,
  type HostBackend,
  HTTP_V1_ROUTES,
  type RecordingManifest,
  type RegisteredWebhook,
  sealGraduatedReadPlan,
  verifyWebhookSignature,
  type WebhookEvent,
  type WebhookPayload,
} from "@belljar/contracts";
import { AuditService } from "@belljar/contracts/audit";
import { SqliteControlStore } from "@belljar/contracts/control-store";
import { EncryptedProfileStore, generateProfileMasterKey, RuntimeSession } from "@belljar/runtime";
import { daemonUsage } from "../src/daemon-options.ts";
import type { CreateDaemonOptions } from "../src/factory.ts";
import { parseDaemonCliArgs, startDaemon } from "../src/index.ts";

const KEY_A = `belljar_sk_ctrl_a_${randomUUID()}`;
const KEY_B = `belljar_sk_ctrl_b_${randomUUID()}`;
const API_KEYS = [
  { keyId: "a", key: KEY_A, principalId: "tenant-a", allowAnyLoopback: true },
  { keyId: "b", key: KEY_B, principalId: "tenant-b", allowAnyLoopback: true },
];
const COOKIE_SECRET = "tok-secret-999";
const ENCRYPTION_KEY = randomBytes(32);
const dir = mkdtempSync(join(tmpdir(), "belljar-control-store-"));
let dbCount = 0;
const freshDb = () => join(dir, `control-${++dbCount}.db`);
const openStore = (path: string) => new SqliteControlStore(path, { encryptionKey: ENCRYPTION_KEY });

/** Leases without a browser: every op the tests do not use throws. */
function backend(): HostBackend {
  const unexpected = (): never => {
    throw Error("unexpected browser operation");
  };
  return {
    provider: {
      async acquire(spec, requestId, deadlineMs) {
        const base = { requestId, principalId: spec.principalId, generation: 1, deadlineMs };
        return { ok: true, ...base, leaseId: randomUUID(), state: "pending", acquiredAtMs: Date.now() };
      },
      async ready(pending) {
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
        const at = Date.now();
        const receipt = { leaseId, generation, reason, revokedAtMs: at, reapedAtMs: at };
        return { ...receipt, outcome: "ok", idempotentReplay: false };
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

function boot(options: Partial<CreateDaemonOptions> = {}) {
  return startDaemon({
    hostname: "127.0.0.1",
    port: 0,
    apiKeys: API_KEYS,
    customBackend: backend(),
    allowLoopbackWebhooks: true,
    allowLoopbackGraduatedReads: true,
    maxAttempts: 2,
    retryBackoffMs: 20,
    dlqPollIntervalMs: 20,
    ...options,
  });
}

type Letter = { deliveryId: string };
type Body = Record<string, unknown> & { deliveries?: Letter[]; plans?: Record<string, unknown>[] };

async function call(origin: string, method: string, path: string, key: string, body?: unknown) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
      "if-match": formatGenerationEtag(1),
      [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: (text ? JSON.parse(text) : {}) as Body };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await predicate()) && Date.now() < deadline) await Bun.sleep(10);
  expect(await predicate()).toBe(true);
}

type Hit = { body: string; signature: string | null; payload: WebhookPayload; status: number };
function receiver() {
  const state = { failing: false, hits: [] as Hit[] };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.text();
      const status = state.failing ? 500 : 200;
      const payload = JSON.parse(body) as WebhookPayload;
      state.hits.push({ body, signature: req.headers.get("x-belljar-signature-256"), payload, status });
      return new Response(null, { status });
    },
  });
  const delivered = (event: WebhookEvent) =>
    state.hits.filter((h) => h.status === 200 && h.payload.event === event);
  return { state, url: `${server.url.origin}/hook`, delivered, stop: () => server.stop(true) };
}

async function register(origin: string, url: string, events: WebhookEvent[], key = KEY_A) {
  const res = await call(origin, "POST", "/v1/webhooks", key, { url, events });
  expect(res.status).toBe(201);
  return res.body as unknown as RegisteredWebhook;
}

async function createLease(origin: string, key = KEY_A) {
  const res = await call(origin, "POST", "/v1/leases?waitMs=1000", key, { ttlMs: 30_000 });
  expect(res.status).toBe(201);
  return res.body as unknown as CreateReply;
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("durable webhooks on the daemon", () => {
  test("a registration survives a restart on the same store and signs lease.created", async () => {
    const hook = receiver();
    const db = freshDb();
    const store1 = openStore(db);
    const d1 = boot({ controlStore: store1 });
    const { webhook, secret } = await register(d1.origin, hook.url, ["lease.created"]);
    await d1.close();
    // The daemon never closes a caller's store.
    expect((await store1.listWebhooks("tenant-a")).map((w) => w.id)).toEqual([webhook.id]);
    await store1.close();
    for (const file of [db, `${db}-wal`].filter(existsSync))
      expect(readFileSync(file).includes(secret)).toBe(false);

    const store2 = openStore(db);
    const d2 = boot({ controlStore: store2 });
    try {
      expect((await call(d2.origin, "GET", "/v1/webhooks", KEY_A)).body.webhooks).toEqual([webhook]);
      const lease = await createLease(d2.origin);
      await waitFor(() => hook.delivered("lease.created").length === 1);
      const [hit] = hook.delivered("lease.created");
      expect(hit?.payload).toMatchObject({ event: "lease.created", leaseId: lease.handle });
      expect(verifyWebhookSignature(hit?.body ?? "", hit?.signature ?? null, secret)).toBe(true);
    } finally {
      await d2.close();
      await store2.close();
      hook.stop();
    }
  });

  test("failed deliveries dead-letter per tenant and retry delivers the signed body", async () => {
    const hook = receiver();
    hook.state.failing = true;
    const store = openStore(freshDb());
    const daemon = boot({ controlStore: store });
    try {
      const { secret } = await register(daemon.origin, hook.url, ["lease.created"]);
      const lease = await createLease(daemon.origin);
      const dlq = () => call(daemon.origin, "GET", "/v1/webhooks/dlq", KEY_A);
      await waitFor(async () => (await dlq()).body.deliveries?.length === 1);
      const [letter = { deliveryId: "" }] = (await dlq()).body.deliveries ?? [];
      expect(letter).toMatchObject({ event: "lease.created", leaseId: lease.handle, attempts: 2 });
      expect(JSON.stringify(letter)).not.toContain("tenant-a");
      expect((await call(daemon.origin, "GET", "/v1/webhooks/dlq", KEY_B)).body).toEqual({ deliveries: [] });
      const path = `/v1/webhooks/dlq/${letter.deliveryId}`;
      expect((await call(daemon.origin, "POST", `${path}/retry`, KEY_B)).status).toBe(404);
      expect((await call(daemon.origin, "DELETE", path, KEY_B)).status).toBe(404);

      hook.state.failing = false;
      expect((await call(daemon.origin, "POST", `${path}/retry`, KEY_A)).status).toBe(202);
      await waitFor(() => hook.delivered("lease.created").length === 1);
      const [hit] = hook.delivered("lease.created");
      expect(hit?.payload.deliveryId).toBe(letter.deliveryId);
      expect(verifyWebhookSignature(hit?.body ?? "", hit?.signature ?? null, secret)).toBe(true);
      expect((await dlq()).body.deliveries).toEqual([]);
    } finally {
      await daemon.close();
      await store.close();
      hook.stop();
    }
  });

  test("recording.ready fires only when the stopped recording has frames", async () => {
    const hook = receiver();
    const manifest = (frameCount: number) =>
      ({ frameCount, frames: [], tempDir: "/daemon/only" }) as unknown as RecordingManifest;
    const stop = spyOn(RuntimeSession.prototype, "stopRecording");
    const daemon = boot();
    try {
      const { secret } = await register(daemon.origin, hook.url, ["recording.ready"]);
      const lease = await createLease(daemon.origin);
      const owner = lease.status.owner?.token ?? "";
      const route = `/v1/leases/${lease.handle}/live/recording/stop`;
      stop.mockResolvedValueOnce(manifest(3));
      const ready = await call(daemon.origin, "POST", route, owner);
      expect(ready.status).toBe(200);
      expect(ready.headers.get("x-belljar-recording-event")).toBe("recording.ready");
      expect(ready.text).not.toContain("/daemon/only");
      await waitFor(() => hook.delivered("recording.ready").length === 1);
      const [hit] = hook.delivered("recording.ready");
      expect(hit?.payload).toMatchObject({ event: "recording.ready", leaseId: lease.handle });
      expect(verifyWebhookSignature(hit?.body ?? "", hit?.signature ?? null, secret)).toBe(true);

      stop.mockResolvedValueOnce(manifest(0));
      const empty = await call(daemon.origin, "POST", route, owner);
      expect(empty.status).toBe(200);
      expect(empty.headers.get("x-belljar-recording-event")).toBeNull();
      await waitFor(() => daemon.manager.webhooks.outstanding === 0);
      await Bun.sleep(50);
      expect(hook.state.hits).toHaveLength(1);
    } finally {
      stop.mockRestore();
      await daemon.close();
      hook.stop();
    }
  });
});

let upstreamMode: "ok" | "drift" | "deny" = "ok";
let upstreamRequests = 0;
const seenCookies: (string | undefined)[] = [];
let upstream: ReturnType<typeof Bun.serve>;
let apiOrigin = "";
const extraOrigin = "http://127.0.0.1:9";
const foreignOrigin = "http://127.0.0.1:8";

beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      upstreamRequests++;
      const cookie = req.headers.get("cookie") ?? undefined;
      seenCookies.push(cookie);
      const path = new URL(req.url).pathname;
      if (path === "/api/public")
        return Response.json({ ok: true, rows: upstreamMode === "drift" ? "gone" : [{ n: "x" }] });
      if (upstreamMode === "deny" || cookie !== `sid=${COOKIE_SECRET}`)
        return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json({ ok: true, items: ["a"] });
    },
  });
  apiOrigin = upstream.url.origin;
});
afterAll(() => upstream.stop(true));

function publicPlan(planId: string): GraduatedReadPlan {
  return sealGraduatedReadPlan({
    version: 1,
    planId,
    traceId: "trace-public",
    createdAtIso: "2026-12-21T00:00:00.000Z",
    policy: {
      allowedOrigins: [],
      allowLoopbackOrigins: [apiOrigin],
      maxResponseBytes: 65_536,
      timeoutMs: 5_000,
      maxRedirects: 0,
    },
    steps: [
      {
        seq: 1,
        urlTemplate: `${apiOrigin}/api/public`,
        origin: apiOrigin,
        expectedStatus: 200,
        expectedSchema: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            rows: { type: "array", items: { type: "object", properties: { n: { type: "string" } } } },
          },
        },
        predicate: { requiredKeys: ["ok", "rows"], nonEmptyArrayPath: "rows", equals: { ok: true } },
        paramNames: [],
      },
    ],
  });
}

function authPlan(planId: string, profileId: string, cookieOrigins = [apiOrigin]): GraduatedReadPlan {
  const origins = [...new Set([apiOrigin, ...cookieOrigins])];
  return sealGraduatedReadPlan({
    version: 1,
    planId,
    traceId: "trace-auth",
    createdAtIso: "2026-12-21T00:00:00.000Z",
    policy: {
      allowedOrigins: [],
      allowLoopbackOrigins: origins,
      maxResponseBytes: 65_536,
      timeoutMs: 5_000,
      maxRedirects: 0,
      auth: { profileId, cookieOrigins },
    },
    steps: [
      {
        seq: 1,
        urlTemplate: `${apiOrigin}/api/private`,
        origin: apiOrigin,
        expectedStatus: 200,
        expectedSchema: {
          type: "object",
          properties: { ok: { type: "boolean" }, items: { type: "array", items: { type: "string" } } },
        },
        predicate: { requiredKeys: ["ok", "items"], nonEmptyArrayPath: "items", equals: { ok: true } },
        paramNames: [],
      },
    ],
  });
}

const execute = (origin: string, planId: string, key = KEY_A) =>
  call(origin, "POST", HTTP_V1_ROUTES.graduatedReadExecute(planId), key, {});
const registerPlan = async (origin: string, plan: GraduatedReadPlan, key = KEY_A) => {
  const res = await call(origin, "POST", HTTP_V1_ROUTES.graduatedReads, key, { plan });
  expect(res.status).toBe(201);
};

describe("durable graduated reads on the daemon", () => {
  test("hits and quarantine survive restarts on the same control store", async () => {
    upstreamMode = "ok";
    const db = freshDb();
    const run = async (fn: (origin: string) => Promise<void>) => {
      const store = openStore(db);
      const daemon = boot({ controlStore: store });
      try {
        await fn(daemon.origin);
      } finally {
        await daemon.close();
        await store.close();
      }
    };
    await run(async (origin) => {
      await registerPlan(origin, publicPlan("durable_plan"));
      expect((await execute(origin, "durable_plan")).status).toBe(200);
    });
    await run(async (origin) => {
      const list = await call(origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_A);
      expect(list.body.plans).toEqual([expect.objectContaining({ planId: "durable_plan", hits: 1 })]);
      expect((await call(origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_B)).body.plans).toEqual([]);
      upstreamMode = "drift";
      const drift = await execute(origin, "durable_plan");
      upstreamMode = "ok";
      expect(drift.status).toBe(409);
      expect(drift.body.error).toMatchObject({ code: "graduated_read_quarantined", reason: "schema_drift" });
    });
    await run(async (origin) => {
      const before = upstreamRequests;
      const again = await execute(origin, "durable_plan");
      expect(again.status).toBe(409);
      expect(again.body.error).toMatchObject({
        code: "graduated_read_quarantined",
        reason: "plan_quarantined",
      });
      expect(upstreamRequests).toBe(before);
      const list = await call(origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_A);
      expect(list.body.plans?.[0]).toMatchObject({
        quarantined: true,
        quarantineReason: "schema_drift",
        hits: 1,
      });
      const removed = await call(origin, "DELETE", HTTP_V1_ROUTES.graduatedRead("durable_plan"), KEY_A);
      expect(removed.status).toBe(200);
    });
    await run(async (origin) => {
      expect((await call(origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_A)).body.plans).toEqual([]);
    });
  });

  test("peer daemons sharing a controlStore observe quarantine and deletion without restart", async () => {
    upstreamMode = "ok";
    const store = openStore(freshDb());
    const daemonA = boot({ controlStore: store });
    const daemonB = boot({ controlStore: store });
    try {
      const plan = publicPlan("shared_plan");
      await registerPlan(daemonA.origin, plan);
      expect((await execute(daemonA.origin, "shared_plan")).status).toBe(200);
      // Re-registering the same plan on peer daemon B returns 200 preserving hits (never wipes hits).
      const dup = await call(daemonB.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, { plan });
      expect(dup.status).toBe(200);
      expect(dup.body.plan).toMatchObject({ planId: "shared_plan", hits: 1 });
      // Quarantine on B is immediately visible on A.
      upstreamMode = "drift";
      expect((await execute(daemonB.origin, "shared_plan")).status).toBe(409);
      upstreamMode = "ok";
      const blockedA = await execute(daemonA.origin, "shared_plan");
      expect(blockedA.status).toBe(409);
      expect(blockedA.body.error).toMatchObject({ reason: "plan_quarantined" });
      // Deletion on B is immediately visible on A.
      expect(
        (await call(daemonB.origin, "DELETE", HTTP_V1_ROUTES.graduatedRead("shared_plan"), KEY_A)).status,
      ).toBe(200);
      expect((await execute(daemonA.origin, "shared_plan")).status).toBe(404);
    } finally {
      await daemonA.close();
      await daemonB.close();
      await store.close();
    }
  });
});

describe("profile-authenticated graduated reads on the daemon", () => {
  const profileStore = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
  const audit = new AuditService({ nodeId: "node-auth" });
  const db = freshDb();
  const saveProfile = (profileId: string) =>
    profileStore.saveAsync({
      principalId: "tenant-a",
      profileId,
      allowedOrigins: [apiOrigin, extraOrigin],
      data: {
        cookies: [{ name: "sid", value: COOKIE_SECRET, domain: "127.0.0.1", path: "/" }],
        origins: [],
        savedAtMs: Date.now(),
      },
    });
  let store: SqliteControlStore;
  let daemon: ReturnType<typeof startDaemon>;

  beforeAll(async () => {
    upstreamMode = "ok";
    await saveProfile("acct");
    await saveProfile("acct_revoked");
    profileStore.revoke("tenant-a", "acct_revoked");
    store = openStore(db);
    daemon = boot({ controlStore: store, profileStore, auditService: audit });
  });
  afterAll(async () => {
    await daemon.close();
    await store.close();
    await audit.close();
  });

  test("execute and run send the tenant's cookies and never echo them", async () => {
    const plan = authPlan("orders", "acct");
    await registerPlan(daemon.origin, plan);
    const ok = await execute(daemon.origin, "orders");
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, steps: [{ data: { ok: true, items: ["a"] } }] });
    expect(seenCookies.at(-1)).toBe(`sid=${COOKIE_SECRET}`);
    const run = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReadRun, KEY_A, { plan });
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({ ok: true });
    for (const text of [ok.text, run.text]) expect(text).not.toContain(COOKIE_SECRET);

    await audit.flush();
    const events = JSON.stringify(await audit.query({}));
    expect(events).toContain("profile.loaded");
    expect(events).not.toContain(COOKIE_SECRET);
  });

  test("foreign, revoked and out-of-scope profiles fail closed", async () => {
    await registerPlan(daemon.origin, authPlan("orders", "acct"), KEY_B);
    const foreign = await execute(daemon.origin, "orders", KEY_B);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error).toMatchObject({ code: "not_found", reason: "profile_not_found" });
    const plan = authPlan("orders", "acct");
    const foreignRun = await call(daemon.origin, "POST", HTTP_V1_ROUTES.graduatedReadRun, KEY_B, { plan });
    expect(foreignRun.body.error).toMatchObject({ reason: "profile_not_found" });

    await registerPlan(daemon.origin, authPlan("wide", "acct", [apiOrigin, foreignOrigin]));
    const wide = await execute(daemon.origin, "wide");
    expect(wide.status).toBe(403);
    expect(wide.body.error).toMatchObject({ code: "forbidden", reason: "profile_origin_not_allowed" });

    await registerPlan(daemon.origin, authPlan("revoked", "acct_revoked"));
    const revoked = await execute(daemon.origin, "revoked");
    expect(revoked.status).toBe(403);
    expect(revoked.body.error).toMatchObject({ code: "forbidden", reason: "profile_profile_revoked" });
    for (const res of [foreign, foreignRun, wide, revoked]) expect(res.text).not.toContain(COOKIE_SECRET);
  });

  test("an upstream 401 quarantines the plan durably", async () => {
    await registerPlan(daemon.origin, authPlan("session_expired", "acct"));
    upstreamMode = "deny";
    const denied = await execute(daemon.origin, "session_expired");
    upstreamMode = "ok";
    expect(denied.status).toBe(409);
    expect(denied.body.error).toMatchObject({ code: "graduated_read_quarantined", reason: "status_drift" });
    const restarted = boot({ controlStore: store, profileStore });
    try {
      const again = await execute(restarted.origin, "session_expired");
      expect(again.status).toBe(409);
      expect(again.body.error).toMatchObject({ reason: "plan_quarantined" });
    } finally {
      await restarted.close();
    }
  });

  test("a daemon without a profile store refuses authenticated plans", async () => {
    const bare = boot();
    try {
      const plan = authPlan("orders", "acct");
      await registerPlan(bare.origin, plan);
      const res = await execute(bare.origin, "orders");
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: "bad_request", reason: "profile_store_unavailable" });
      const run = await call(bare.origin, "POST", HTTP_V1_ROUTES.graduatedReadRun, KEY_A, { plan });
      expect(run.body.error).toMatchObject({ reason: "profile_store_unavailable" });
    } finally {
      await bare.close();
    }
  });
});

describe("daemon control-store CLI", () => {
  test("refuses a raw encryption key on argv and accepts the db and key file", () => {
    for (const argv of [["--control-encryption-key", "abc"], ["--control-encryption-key=abc"]]) {
      const parsed = parseDaemonCliArgs(argv, {});
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("--control-encryption-key-file");
    }
    const parsed = parseDaemonCliArgs(
      ["--control-db", "/var/lib/belljar/control.db", "--control-encryption-key-file", "/run/key"],
      {},
    );
    expect(parsed.ok && parsed.config.controlStore).toEqual({
      "control-db": "/var/lib/belljar/control.db",
      "control-encryption-key-file": "/run/key",
    });
    const fromEnv = parseDaemonCliArgs([], { BELLJAR_CONTROL_DB: "/env/control.db" });
    expect(fromEnv.ok && fromEnv.config.controlStore).toEqual({ "control-db": "/env/control.db" });
    expect(daemonUsage()).toContain("--control-encryption-key-file");
  });
});
