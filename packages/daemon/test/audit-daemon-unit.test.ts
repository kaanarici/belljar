// SPDX-License-Identifier: Apache-2.0
// Daemon audit log over HTTP: lifecycle events, tenant isolation, admin export and SIEM push. A synthetic
// provider stands in for Chrome; lease custody, the audit routes, the store and the SIEM sender run for real.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  MemoryArtifactStore,
  sealGraduatedReadPlan,
  verifyWebhookSignature,
} from "@belljar/contracts";
import {
  AuditCli,
  type AuditEvent,
  type AuditExportManifest,
  AuditService,
  verifyAuditExportArchive,
} from "@belljar/contracts/audit";
import { EncryptedProfileStore, generateProfileMasterKey } from "@belljar/runtime";
import { parseDaemonCliArgs, startDaemon } from "../src/index.ts";

const KEY_A = "belljar_sk_audit_tenant_a_0123456789abcd";
const KEY_B = "belljar_sk_audit_tenant_b_0123456789abcd";
const ADMIN = "belljar_adm_audit_admin_0123456789abcdef";
const SIEM_SECRET = "siem-secret-0123456789abcdef";
const enc = encodeURIComponent;

const blocked = (requestId: string, blockedReason: string) => ({
  requestId,
  leaseId: "x",
  generation: 1,
  method: "GET",
  url: "https://evil.test/collect",
  origin: "https://evil.test",
  host: "evil.test",
  resourceType: "fetch",
  allowed: false,
  blockedReason,
  bytesSent: 0,
  bytesReceived: 0,
  startedAtMs: 1,
  durationMs: 0,
  requestHeaders: {},
  responseHeaders: {},
});

const syntheticBackend = {
  capacity: () => ({
    nodeId: "node-audit",
    bootId: "boot-audit",
    sampledAtMs: Date.now(),
    state: "accepting",
    engineDigest: "fixture",
    isolation: "process_single_use",
    renderModes: ["headless-new"],
    warmSlots: 0,
    activeSlots: 0,
    maxActiveSlots: 8,
    freeMemoryMiB: 8192,
    freeCores: 8,
    coldCost: { memoryMiB: 1, cores: 0.01 },
    warmPromotionCost: { memoryMiB: 1, cores: 0.01 },
  }),
  status: () => undefined,
  stopRefill() {},
  async close() {},
  provider: {
    async acquire(spec: { principalId: string }, requestId: string, deadlineMs: number) {
      const now = Date.now();
      const lease = { leaseId: randomUUID(), requestId, principalId: spec.principalId, acquiredAtMs: now };
      return { ok: true, ...lease, deadlineMs, generation: 1, state: "pending" };
    },
    async ready(pending: Record<string, unknown>) {
      return {
        lease: { ...pending, readyAtMs: Date.now() },
        receipt: {},
        controlToken: { token: randomUUID() },
      };
    },
    async openControl() {
      const receipts = [blocked("r1", "origin_not_allowed"), blocked("r2", "exfiltration_blocked")];
      return { bytesByResourceType: () => ({}), networkReceipts: () => receipts, async close() {} };
    },
    async end(leaseId: string, generation: number, reason: string) {
      const now = Date.now();
      return {
        leaseId,
        generation,
        reason,
        outcome: "ok",
        revokedAtMs: now,
        reapedAtMs: now,
        idempotentReplay: false,
      };
    },
  },
};

const API_KEYS = [
  { keyId: "a", key: KEY_A, principalId: "tenant-a", allowAnyLoopback: true },
  { keyId: "b", key: KEY_B, principalId: "tenant-b", allowAnyLoopback: true },
];

const call = (origin: string, path: string, key: string | undefined, init: RequestInit = {}) =>
  fetch(`${origin}${path}`, {
    ...init,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...init.headers },
  });
const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function openLease(origin: string, key: string, body: Record<string, unknown> = {}) {
  const res = await call(origin, "/v1/leases?waitMs=2000", key, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ ttlMs: 60_000, ...body }),
  });
  expect(res.status).toBe(201);
  const created = (await res.json()) as CreateReply;
  let status: LeaseStatus = created.status;
  for (let i = 0; i < 15 && !(status.ready && status.owner); i++) {
    const poll = await call(origin, `/v1/leases/${enc(created.handle)}?waitMs=2000&include=owner`, key);
    status = (await poll.json()) as LeaseStatus;
  }
  if (!status.owner) throw new Error(`lease not ready: ${JSON.stringify(status)}`);
  const attach = await call(origin, `/v1/leases/${enc(created.handle)}/control`, status.owner.token, {
    method: "POST",
    headers: { "if-match": formatGenerationEtag(status.generation), "content-type": "application/json" },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  const grant = ((await attach.json()) as ControlAttachReply).grant.token;
  return { id: created.handle, generation: status.generation, grant };
}

async function events(origin: string, key: string | undefined, query = "") {
  const res = await call(origin, `/v1/audit${query}`, key);
  const body = (await res.json()) as { events?: AuditEvent[]; error?: { code: string; reason: string } };
  return { status: res.status, body, events: body.events ?? [] };
}
const names = (list: readonly AuditEvent[]) => new Set(list.map((e) => e.event));

function planFor(planId: string) {
  const origin = "http://127.0.0.1:9";
  return sealGraduatedReadPlan({
    version: 1,
    planId,
    traceId: "trace-audit",
    createdAtIso: "2026-12-21T00:00:00.000Z",
    policy: {
      allowedOrigins: [],
      allowLoopbackOrigins: [origin],
      maxResponseBytes: 1024,
      timeoutMs: 1000,
      maxRedirects: 0,
    },
    steps: [
      {
        seq: 1,
        urlTemplate: `${origin}/api?q={{q}}`,
        origin,
        expectedStatus: 200,
        expectedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
        predicate: { requiredKeys: ["ok"], equals: { ok: true } },
        paramNames: ["q"],
      },
    ],
  });
}

describe("daemon audit log (no Chrome)", () => {
  const artifacts = new MemoryArtifactStore();
  const profileStore = new EncryptedProfileStore({
    masterKey: generateProfileMasterKey(),
    artifactStore: artifacts,
  });
  const service = new AuditService({ nodeId: "node-audit", artifactStore: artifacts });
  let daemon: ReturnType<typeof startDaemon>;
  let leaseA: Awaited<ReturnType<typeof openLease>>;

  beforeAll(async () => {
    daemon = startDaemon({
      nodeId: "node-audit",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: syntheticBackend as never,
      apiKeys: API_KEYS,
      adminTokens: [ADMIN],
      artifactStore: artifacts,
      profileStore,
      auditService: service,
      allowLoopbackWebhooks: true,
      allowLoopbackGraduatedReads: true,
    });
    await profileStore.saveAsync({
      principalId: "tenant-a",
      profileId: "login-a",
      allowedOrigins: ["https://app.example.test"],
      data: {
        cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }],
        origins: [],
        savedAtMs: Date.now(),
      },
    });
    leaseA = await openLease(daemon.origin, KEY_A, {
      profileId: "login-a",
      profileAllowedOrigins: ["https://app.example.test"],
    });
    const up = await call(daemon.origin, `/v1/leases/${leaseA.id}/uploads?filename=cv.txt`, leaseA.grant, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "hello",
    });
    expect(up.status).toBe(201);
    const ws = (method: string, path: string, body?: string) =>
      call(daemon.origin, `/v1/workspaces/jobs${path}`, KEY_A, {
        method,
        ...(body ? { body, headers: { "content-type": "application/octet-stream" } } : {}),
      });
    expect((await ws("PUT", "/files/a.txt", "abc")).status).toBe(201);
    expect((await ws("DELETE", "")).status).toBe(200);
    const hook = await call(
      daemon.origin,
      "/v1/webhooks",
      KEY_A,
      jsonPost({ url: "http://127.0.0.1:9/hook", events: ["lease.created"] }),
    );
    expect(hook.status).toBe(201);
    const { webhook } = (await hook.json()) as { webhook: { id: string } };
    expect(
      (await call(daemon.origin, `/v1/webhooks/${webhook.id}`, KEY_A, { method: "DELETE" })).status,
    ).toBe(204);
    const reg = await call(
      daemon.origin,
      HTTP_V1_ROUTES.graduatedReads,
      KEY_A,
      jsonPost({ plan: planFor("plan_a") }),
    );
    expect(reg.status).toBe(201);
    const del = await call(daemon.origin, `/v1/leases/${leaseA.id}?sync=1`, KEY_A, {
      method: "DELETE",
      headers: { "if-match": formatGenerationEtag(leaseA.generation) },
    });
    expect(del.status).toBe(200);
    // Tenant B: its own lease and plan.
    await openLease(daemon.origin, KEY_B);
    expect(
      (await call(daemon.origin, HTTP_V1_ROUTES.graduatedReads, KEY_B, jsonPost({ plan: planFor("plan_b") })))
        .status,
    ).toBe(201);
    await service.flush();
  });
  afterAll(async () => {
    await daemon?.close();
    await service.close();
  });

  test("the full lease lifecycle is queryable by its tenant, with no secrets", async () => {
    const { status, events: list } = await events(daemon.origin, KEY_A);
    expect(status).toBe(200);
    const seen = names(list);
    for (const event of [
      "lease.created",
      "profile.loaded",
      "auth.grant_issued",
      "file.uploaded",
      "workspace.put",
      "workspace.deleted",
      "webhook.created",
      "webhook.deleted",
      "graduated_read.registered",
      "egress.blocked",
      "secret.exfil_blocked",
      "lease.ended",
    ] as const)
      expect([event, seen.has(event)]).toEqual([event, true]);
    const ofLease = list.filter((e) => e.leaseId === leaseA.id);
    expect(ofLease.filter((e) => e.event === "egress.blocked")).toHaveLength(1);
    expect(ofLease.filter((e) => e.event === "secret.exfil_blocked")).toHaveLength(1);
    expect(list.find((e) => e.event === "file.uploaded")).toMatchObject({
      resourceId: "cv.txt",
      meta: { bytes: 5 },
    });
    expect(list.find((e) => e.event === "lease.ended")).toMatchObject({
      outcome: "ok",
      reason: "client_ended",
    });
    expect(list.find((e) => e.event === "webhook.created")?.meta).toEqual({ origin: "http://127.0.0.1:9" });
    const raw = JSON.stringify(list);
    for (const secret of [KEY_A, leaseA.grant, "belljar_g1_", "belljar_sk_"])
      expect(raw).not.toContain(secret);
  });

  test("tenants see only their own events; mismatched or missing credentials are refused and audited", async () => {
    const a = await events(daemon.origin, KEY_A);
    const b = await events(daemon.origin, KEY_B);
    expect(a.events.every((e) => e.principalId === "tenant-a")).toBe(true);
    expect(b.events.every((e) => e.principalId === "tenant-b")).toBe(true);
    expect(names(b.events).has("graduated_read.registered")).toBe(true);
    expect(names(b.events).has("file.uploaded")).toBe(false);
    const mismatch = await events(daemon.origin, KEY_A, "?principalId=tenant-b");
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error?.reason).toBe("principal_mismatch");
    expect((await events(daemon.origin, undefined)).status).toBe(401);
    expect((await events(daemon.origin, "belljar_sk_not_a_real_key_0000000000")).status).toBe(401);
    await service.flush();
    const denied = await events(daemon.origin, KEY_A, "?event=auth.denied");
    expect(denied.events.at(-1)).toMatchObject({
      principalId: "tenant-a",
      outcome: "denied",
      reason: "principal_mismatch",
    });
  });

  test("admin sees every tenant and system events; export writes a verifiable archive", async () => {
    const tenant = await call(daemon.origin, "/v1/audit/export", KEY_A, { method: "POST" });
    expect(tenant.status).toBe(401);
    const drain = await call(daemon.origin, `${HTTP_V1_ROUTES.adminDrain}?graceMs=0`, ADMIN, {
      method: "POST",
    });
    expect(drain.status).toBe(202);
    await service.flush();
    const all = await events(daemon.origin, ADMIN, "?limit=500");
    const principals = new Set(all.events.map((e) => e.principalId));
    expect([...principals].sort()).toEqual([null, "tenant-a", "tenant-b"].sort() as never);
    expect(names(all.events).has("admin.drain")).toBe(true);
    const system = await events(daemon.origin, ADMIN, "?event=admin.drain");
    expect(system.events[0]).toMatchObject({ principalId: null, outcome: "ok" });

    const res = await call(daemon.origin, "/v1/audit/export", ADMIN, { method: "POST" });
    expect(res.status).toBe(201);
    const reply = (await res.json()) as { exported: true; count: number; manifest: AuditExportManifest };
    expect(reply.count).toBeGreaterThan(10);
    const archive = await artifacts.get(reply.manifest.archiveKey);
    const manifestKey = reply.manifest.archiveKey.replace(/\.jsonl\.gz$/, ".manifest.json");
    expect(await artifacts.get(manifestKey)).not.toBeNull();
    const verified = verifyAuditExportArchive(archive?.body ?? new Uint8Array(), reply.manifest);
    expect(verified).toMatchObject({ ok: true, count: reply.count });
    await service.flush();
    expect(
      names((await events(daemon.origin, ADMIN, "?event=audit.exported")).events).has("audit.exported"),
    ).toBe(true);
  });
});

test("export fails closed without admin tokens; anonymous denials flush as buckets on close", async () => {
  const service = new AuditService({ nodeId: "node-noadmin", artifactStore: new MemoryArtifactStore() });
  const daemon = startDaemon({
    hostname: "127.0.0.1",
    port: 0,
    customBackend: syntheticBackend as never,
    apiKeys: API_KEYS,
    auditService: service,
  });
  try {
    const res = await call(daemon.origin, "/v1/audit/export", KEY_A, { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { reason: "admin_audit_export_disabled" } });
    expect((await events(daemon.origin, undefined)).status).toBe(401);
  } finally {
    await daemon.close();
  }
  const bucket = await service.query({ event: "auth.anon_denied_bucket" });
  expect(bucket.events).toHaveLength(1);
  expect(bucket.events[0]?.principalId).toBeNull();
  await service.close();
});

test("a default daemon owns an in-memory audit log", async () => {
  const daemon = startDaemon({
    hostname: "127.0.0.1",
    port: 0,
    customBackend: syntheticBackend as never,
    apiKeys: API_KEYS,
  });
  try {
    await openLease(daemon.origin, KEY_A);
    await daemon.auditService?.flush();
    const { status, events: list } = await events(daemon.origin, KEY_A);
    expect(status).toBe(200);
    expect(names(list).has("lease.created")).toBe(true);
  } finally {
    await daemon.close();
  }
});

test("SIEM receives signed batches of live daemon events", async () => {
  const hits: { body: string; signature: string | null }[] = [];
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      hits.push({ body: await req.text(), signature: req.headers.get("x-belljar-signature-256") });
      return new Response("ok");
    },
  });
  const service = new AuditService({
    nodeId: "node-siem",
    siem: {
      nodeId: "node-siem",
      url: `${receiver.url.origin}/siem`,
      secret: SIEM_SECRET,
      allowLoopback: true,
      flushIntervalMs: 10,
    },
  });
  const daemon = startDaemon({
    hostname: "127.0.0.1",
    port: 0,
    customBackend: syntheticBackend as never,
    apiKeys: API_KEYS,
    adminTokens: [ADMIN],
    auditService: service,
  });
  try {
    await openLease(daemon.origin, KEY_A);
    expect(
      (await call(daemon.origin, `${HTTP_V1_ROUTES.adminDrain}?graceMs=0`, ADMIN, { method: "POST" })).status,
    ).toBe(202);
    await service.flush();
    expect(hits.length).toBeGreaterThan(0);
    const delivered: AuditEvent[] = [];
    for (const hit of hits) {
      expect(verifyWebhookSignature(hit.body, hit.signature, SIEM_SECRET)).toBe(true);
      expect(verifyWebhookSignature(hit.body, hit.signature, "wrong-secret-0123456789")).toBe(false);
      delivered.push(...(JSON.parse(hit.body) as { events: AuditEvent[] }).events);
    }
    expect(names(delivered).has("lease.created")).toBe(true);
    expect(names(delivered).has("admin.drain")).toBe(true);
  } finally {
    await daemon.close();
    await service.close();
    await receiver.stop(true);
  }
});

test("daemon CLI refuses SIEM secrets on argv and accepts the audit flags", async () => {
  for (const argv of [["--audit-siem-secret", "x"], ["--audit-siem-secret=abc"]]) {
    const refused = parseDaemonCliArgs(argv, {});
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("Refusing secret on CLI argv");
  }
  const dir = mkdtempSync(join(tmpdir(), "belljar-audit-cli-"));
  try {
    const secretFile = join(dir, "siem.secret");
    writeFileSync(secretFile, SIEM_SECRET, { mode: 0o600 });
    const db = join(dir, "audit.db");
    const parsed = parseDaemonCliArgs(
      [
        "--audit-db",
        db,
        "--audit-siem-url",
        "https://siem.example.com/in",
        "--audit-siem-secret-file",
        secretFile,
      ],
      {},
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.audit).toEqual({
      "audit-db": db,
      "audit-siem-url": "https://siem.example.com/in",
      "audit-siem-secret-file": secretFile,
    });
    const opened = await AuditCli.openService({ "audit-db": db }, {}, { nodeId: "node-cli" });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.service.store.kind).toBe("sqlite");
      await opened.service.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
