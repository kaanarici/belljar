// SPDX-License-Identifier: Apache-2.0
// FleetRouter audit logs, tenant isolation, admin export, SIEM delivery, Postgres store, and CLI flags (no Chrome).
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccessAuditLog,
  type CreateReply,
  HTTP_V1_ROUTES,
  MemoryArtifactStore,
  type RegisteredWebhook,
  sealGraduatedReadPlan,
  verifyWebhookSignature,
} from "@belljar/contracts";
import {
  AUDIT_POSTGRES_ADVISORY_LOCK_KEY,
  type AuditEvent,
  type AuditExportManifest,
  AuditService,
  type AuditSqlCheckedOutClient,
  type AuditSqlClient,
  auditExportManifestKey,
  verifyAuditChain,
  verifyAuditExportArchive,
} from "@belljar/contracts/audit";
import { openRouterAuditService } from "../src/audit-routes.ts";
import { runRouterMain } from "../src/main.ts";
import { createFleetRouterServer, FleetRouter } from "../src/router.ts";
import { routerUsage } from "../src/router-options.ts";

const KEY_A = "belljar_sk_fleet_audit_tenant_a_0123456789";
const KEY_B = "belljar_sk_fleet_audit_tenant_b_0123456789";
const ADMIN_TOKEN = "belljar_adm_fleet_audit_admin_0123456789";
const SIEM_SECRET = "siem-fleet-audit-secret-0123456789";
const ROUTE_SECRET = "fleet-audit-route-signing-secret-material-012345";

const tmpDirs: string[] = [];
const makeTmpDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "belljar-fleet-audit-"));
  tmpDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function createFakeDaemon() {
  let bootId = "boot-1";
  let grMode: "ok" | "quarantine" = "ok";
  const leases = new Map<string, { leaseId: string; deadlineMs: number; key: string }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === HTTP_V1_ROUTES.capacity) {
        return Response.json({
          nodeId: "node-1",
          bootId,
          sampledAtMs: Date.now(),
          state: "accepting",
          engineDigest: "sha256:test",
          isolation: "process_single_use",
          renderModes: ["headless-new"],
          warmSlots: 0,
          activeSlots: 0,
          maxActiveSlots: 8,
          freeMemoryMiB: 4096,
          freeCores: 4,
          coldCost: { memoryMiB: 256, cores: 0.5 },
          warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
        });
      }
      if (path === HTTP_V1_ROUTES.graduatedReadRun && req.method === "POST") {
        const body = (await req.json()) as { plan: { planDigest: string } };
        if (grMode === "quarantine") {
          return Response.json({
            ok: false,
            reason: "schema_drift",
            detail: "drifted",
            quarantine: true,
            planDigest: body.plan.planDigest,
            durationMs: 3,
          });
        }
        return Response.json({
          ok: true,
          data: { ok: true },
          planDigest: body.plan.planDigest,
          durationMs: 2,
        });
      }
      const key = req.headers.get("authorization") ?? "";
      if (path === HTTP_V1_ROUTES.leases && req.method === "POST") {
        const requestId = req.headers.get("idempotency-key") ?? randomUUID();
        const lease = leases.get(requestId) ?? {
          leaseId: randomUUID(),
          deadlineMs: Date.now() + 60_000,
          key,
        };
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
              principalId: "tenant",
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
        (item) => path === `/v1/leases/${item.leaseId}` && key === item.key,
      );
      if (!lease) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      return Response.json({ ok: true, leaseId: lease.leaseId, reaping: false });
    },
  });
  return {
    server,
    origin: `http://127.0.0.1:${server.port}`,
    reboot() {
      bootId = "boot-2";
      leases.clear();
    },
    setGraduatedReadMode(mode: "ok" | "quarantine") {
      grMode = mode;
    },
  };
}

function createFakeAuditPostgres() {
  const db = new Database(":memory:");
  let closed = false;
  const run = (sql: string, params: readonly unknown[] = []) => {
    const stmt = db.query(sql.replace(/\$(\d+)/g, "?$1"));
    const args = params as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: stmt.all(...args) as Record<string, unknown>[] };
    const info = stmt.run(...args);
    return { rows: [], rowCount: info.changes };
  };
  const client: AuditSqlClient = {
    async query(sql, params) {
      if (closed) throw new Error("pg_closed");
      return run(sql, params) as never;
    },
    async connect(): Promise<AuditSqlCheckedOutClient> {
      return {
        async query(sql, params) {
          if (closed) throw new Error("pg_closed");
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
          if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
            expect(params).toEqual([AUDIT_POSTGRES_ADVISORY_LOCK_KEY]);
            return { rows: [] };
          }
          return run(sql, params) as never;
        },
        release() {},
      };
    },
    close() {
      closed = true;
      db.close();
    },
  };
  return { client, isClosed: () => closed };
}

function sampleGraduatedPlan(planId: string) {
  return sealGraduatedReadPlan({
    version: 1,
    planId,
    traceId: "trace-audit",
    createdAtIso: "2026-12-21T00:00:00.000Z",
    policy: {
      allowedOrigins: ["https://api.example.com"],
      maxResponseBytes: 1024 * 1024,
      timeoutMs: 5_000,
      maxRedirects: 0,
    },
    steps: [
      {
        seq: 1,
        urlTemplate: "https://api.example.com/items?q={{q}}",
        origin: "https://api.example.com",
        expectedStatus: 200,
        expectedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
        predicate: { requiredKeys: ["ok"], equals: { ok: true } },
        paramNames: ["q"],
      },
    ],
  });
}

describe("FleetRouter audit logs, tenant isolation, export, and SIEM (no Chrome)", () => {
  test("records fleet lifecycle events, enforces tenant isolation, admin read, and verifiable export", async () => {
    const daemon = createFakeDaemon();
    const artifactStore = new MemoryArtifactStore();
    const webhookSink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 204 }),
    });
    const fleet = createFleetRouterServer({
      routerId: "fleet-audit-test-1",
      nodes: [{ nodeId: "node-1", origin: daemon.origin, capacityKey: "cap" }],
      routeSecret: ROUTE_SECRET,
      intentsDbPath: ":memory:",
      authTokens: [
        { key: KEY_A, tenantId: "tenant-a", keyId: "key-a" },
        { key: KEY_B, tenantId: "tenant-b", keyId: "key-b" },
      ],
      adminTokens: [ADMIN_TOKEN],
      pollIntervalMs: 60_000,
      artifactStore,
      allowLoopbackWebhooks: true,
      webhookPolicy: () => ({ allowPublicInternet: false, allowAnyLoopback: true }),
    });

    const req = (path: string, init: RequestInit = {}, token?: string) =>
      fetch(`${fleet.origin}${path}`, {
        ...init,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...init.headers,
        },
      });

    try {
      await fleet.router.pool.pollAllNow();

      // 1. Leases: created + ended (tenant-a), created + lost (tenant-b)
      const createA = await req(
        HTTP_V1_ROUTES.leases,
        {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": "idem-a1" },
          body: JSON.stringify({ ttlMs: 60_000 }),
        },
        KEY_A,
      );
      expect(createA.status).toBe(201);
      const handleA = ((await createA.json()) as CreateReply).handle;
      expect((await req(`/v1/leases/${handleA}`, { method: "DELETE" }, KEY_A)).status).toBe(200);

      const createB = await req(
        HTTP_V1_ROUTES.leases,
        {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": "idem-b1" },
          body: JSON.stringify({ ttlMs: 60_000 }),
        },
        KEY_B,
      );
      expect(createB.status).toBe(201);
      const handleB = ((await createB.json()) as CreateReply).handle;

      // 2. Workspaces: put + delete (tenant-a)
      const putWs = await req(
        "/v1/workspaces/ws-alpha/files/report.txt",
        { method: "PUT", body: "hello-audit" },
        KEY_A,
      );
      expect(putWs.status).toBe(201);
      const delWs = await req("/v1/workspaces/ws-alpha", { method: "DELETE" }, KEY_A);
      expect(delWs.status).toBe(200);

      // 3. Webhooks: created + deleted (tenant-a)
      const createWh = await req(
        "/v1/webhooks",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: `${webhookSink.url.origin}/hooks/secret-path?token=leaked`,
            events: ["lease.created"],
          }),
        },
        KEY_A,
      );
      expect(createWh.status).toBe(201);
      const { webhook, secret: webhookSecret } = (await createWh.json()) as RegisteredWebhook;
      expect((await req(`/v1/webhooks/${webhook.id}`, { method: "DELETE" }, KEY_A)).status).toBe(204);

      // 4. Graduated reads: registered, executed, quarantined (tenant-a)
      const plan = sampleGraduatedPlan("audit_plan");
      const regGr = await req(
        HTTP_V1_ROUTES.graduatedReads,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ plan }),
        },
        KEY_A,
      );
      expect(regGr.status).toBe(201);
      const execOk = await req(
        HTTP_V1_ROUTES.graduatedReadExecute(plan.planId),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ params: { q: "one" } }),
        },
        KEY_A,
      );
      expect(execOk.status).toBe(200);
      daemon.setGraduatedReadMode("quarantine");
      const execQuarantine = await req(
        HTTP_V1_ROUTES.graduatedReadExecute(plan.planId),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ params: { q: "two" } }),
        },
        KEY_A,
      );
      expect(execQuarantine.status).toBe(409);

      // 5. Lease lost after daemon reboot (tenant-b)
      daemon.reboot();
      await fleet.router.pool.pollAllNow();
      expect((await req(`/v1/leases/${handleB}`, {}, KEY_B)).status).toBe(410);

      // 6. Anonymous denials -> bridged AccessAuditLog -> auth.anon_denied_bucket, plus auth.denied
      expect(
        (
          await req(
            HTTP_V1_ROUTES.leases,
            {
              method: "POST",
              headers: { "content-type": "application/json", "idempotency-key": "bad-auth" },
              body: JSON.stringify({ ttlMs: 60_000 }),
            },
            "belljar_sk_bogus",
          )
        ).status,
      ).toBe(401);
      fleet.auditLog.flush(Date.now(), true);
      fleet.auditLog.recordAuthenticatedDenial({
        principalId: "tenant-a",
        credentialId: "key-a",
        op: "lease.create",
        code: "forbidden",
        reason: "policy_denied",
        status: 403,
      });

      // 7. Admin drain -> admin.drain
      expect((await req(HTTP_V1_ROUTES.adminDrain, { method: "POST" }, ADMIN_TOKEN)).status).toBe(202);

      await fleet.auditService.flush();

      // Unauthenticated /v1/audit -> 401; bad browser Origin -> 403
      expect((await req(HTTP_V1_ROUTES.audit)).status).toBe(401);
      const badOrigin = await req(
        HTTP_V1_ROUTES.audit,
        { headers: { origin: "https://evil.example" } },
        KEY_A,
      );
      expect(badOrigin.status).toBe(403);
      expect((await badOrigin.json()) as Record<string, unknown>).toMatchObject({
        error: { reason: "origin_not_allowed" },
      });

      // Strict tenant isolation: tenant-a sees only tenant-a; cross-tenant query -> 403 principal_mismatch
      const cross = await req(`${HTTP_V1_ROUTES.audit}?principalId=tenant-b`, {}, KEY_A);
      expect(cross.status).toBe(403);
      expect((await cross.json()) as Record<string, unknown>).toMatchObject({
        error: { reason: "principal_mismatch" },
      });

      const pageA = (await (await req(HTTP_V1_ROUTES.audit, {}, KEY_A)).json()) as {
        events: AuditEvent[];
      };
      expect(pageA.events.length).toBeGreaterThan(0);
      expect(pageA.events.every((e) => e.principalId === "tenant-a")).toBe(true);
      const typesA = new Set(pageA.events.map((e) => e.event));
      for (const expected of [
        "lease.created",
        "lease.ended",
        "workspace.put",
        "workspace.deleted",
        "webhook.created",
        "webhook.deleted",
        "graduated_read.registered",
        "graduated_read.executed",
        "graduated_read.quarantined",
        "auth.denied",
      ] as const) {
        expect(typesA.has(expected), `missing ${expected} for tenant-a`).toBe(true);
      }

      // Admin sees full fleet: tenant-a, tenant-b, admin.drain, auth.anon_denied_bucket
      const pageAll = (await (await req(HTTP_V1_ROUTES.audit, {}, ADMIN_TOKEN)).json()) as {
        events: AuditEvent[];
      };
      expect(verifyAuditChain(pageAll.events)).toMatchObject({ ok: true, count: pageAll.events.length });
      const allTypes = new Set(pageAll.events.map((e) => e.event));
      expect(allTypes.has("admin.drain")).toBe(true);
      expect(allTypes.has("auth.anon_denied_bucket")).toBe(true);
      expect(allTypes.has("lease.lost")).toBe(true);

      // Admin can filter to tenant-b
      const pageB = (await (
        await req(`${HTTP_V1_ROUTES.audit}?principalId=tenant-b`, {}, ADMIN_TOKEN)
      ).json()) as { events: AuditEvent[] };
      expect(pageB.events.map((e) => e.event)).toEqual(["lease.created", "lease.lost"]);

      // Zero secrets in serialized audit log (keys, tokens, webhook secret, webhook query/path)
      const serialized = JSON.stringify(pageAll.events);
      for (const secret of [KEY_A, KEY_B, ADMIN_TOKEN, webhookSecret, "secret-path", "token=leaked"]) {
        expect(serialized).not.toContain(secret);
      }

      // Export: tenant key -> 401 (audited as auth.denied); admin key -> 201 + verifiable archive + audit.exported recorded
      const tenantExport = await req(HTTP_V1_ROUTES.auditExport, { method: "POST" }, KEY_A);
      expect(tenantExport.status).toBe(401);
      await fleet.auditService.flush();

      const deniedPage = (await (
        await req(`${HTTP_V1_ROUTES.audit}?event=auth.denied`, {}, ADMIN_TOKEN)
      ).json()) as { events: AuditEvent[] };
      expect(deniedPage.events.length).toBeGreaterThanOrEqual(2);

      const exportedRes = await req(HTTP_V1_ROUTES.auditExport, { method: "POST" }, ADMIN_TOKEN);
      expect(exportedRes.status).toBe(201);
      const exported = (await exportedRes.json()) as {
        exported: true;
        count: number;
        manifest: AuditExportManifest;
      };
      expect(exported.exported).toBe(true);
      expect(exported.count).toBeGreaterThanOrEqual(pageAll.events.length);

      const archiveObj = await artifactStore.get(exported.manifest.archiveKey);
      expect(archiveObj).not.toBeNull();
      const manifestKey = auditExportManifestKey(
        exported.manifest.exportedAtMs,
        exported.manifest.nodeId,
        exported.manifest.fromSeq,
        exported.manifest.toSeq,
        exported.manifest.lastHash,
      );
      const manifestObj = await artifactStore.get(manifestKey);
      expect(manifestObj).not.toBeNull();
      const verified = verifyAuditExportArchive(archiveObj!.body, exported.manifest);
      expect(verified).toMatchObject({ ok: true, count: exported.count });

      await fleet.auditService.flush();
      const exportedAudit = (await (
        await req(`${HTTP_V1_ROUTES.audit}?event=audit.exported`, {}, ADMIN_TOKEN)
      ).json()) as { events: AuditEvent[] };
      expect(exportedAudit.events).toHaveLength(1);
    } finally {
      await fleet.close();
      daemon.server.stop(true);
      webhookSink.stop(true);
    }
  });

  test("POST /v1/audit/export fails closed with 403 when adminTokens are disabled", async () => {
    const daemon = createFakeDaemon();
    const fleet = createFleetRouterServer({
      nodes: [{ nodeId: "node-1", origin: daemon.origin, capacityKey: "cap" }],
      routeSecret: ROUTE_SECRET,
      intentsDbPath: ":memory:",
      authTokens: [{ key: KEY_A, tenantId: "tenant-a", keyId: "key-a" }],
      pollIntervalMs: 60_000,
      artifactStore: new MemoryArtifactStore(),
    });
    try {
      const res = await fetch(`${fleet.origin}${HTTP_V1_ROUTES.auditExport}`, {
        method: "POST",
        headers: { authorization: `Bearer ${KEY_A}` },
      });
      expect(res.status).toBe(403);
      expect((await res.json()) as Record<string, unknown>).toMatchObject({
        error: { reason: "admin_audit_export_disabled" },
      });
    } finally {
      await fleet.close();
      daemon.server.stop(true);
    }
  });

  test("streams signed HMAC-SHA256 SIEM batches from FleetRouter and preserves custom AccessAuditLog", async () => {
    const daemon = createFakeDaemon();
    const hits: Array<{ body: string; signature: string | null; event: string | null }> = [];
    const siemReceiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        hits.push({
          body: await req.text(),
          signature: req.headers.get("x-belljar-signature-256"),
          event: req.headers.get("x-belljar-event"),
        });
        return new Response(null, { status: 204 });
      },
    });
    const customAuditRecords: string[] = [];
    const customAuditLog = new AccessAuditLog({
      nodeId: "fleet-siem-test",
      sink: (record) => customAuditRecords.push(record.kind),
    });
    const auditService = new AuditService({
      nodeId: "fleet-siem-test",
      siem: {
        nodeId: "fleet-siem-test",
        url: `http://127.0.0.1:${siemReceiver.port}/siem`,
        secret: SIEM_SECRET,
        allowLoopback: true,
        batchSize: 10,
        flushIntervalMs: 50,
      },
    });
    const fleet = createFleetRouterServer({
      routerId: "fleet-siem-test",
      nodes: [{ nodeId: "node-1", origin: daemon.origin, capacityKey: "cap" }],
      routeSecret: ROUTE_SECRET,
      intentsDbPath: ":memory:",
      authTokens: [{ key: KEY_A, tenantId: "tenant-a", keyId: "key-a" }],
      adminTokens: [ADMIN_TOKEN],
      pollIntervalMs: 60_000,
      auditService,
      auditLog: customAuditLog,
    });
    try {
      await fleet.router.pool.pollAllNow();
      expect(fleet.auditLog).toBe(customAuditLog);

      const created = await fetch(`${fleet.origin}${HTTP_V1_ROUTES.leases}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${KEY_A}`,
          "content-type": "application/json",
          "idempotency-key": "siem-lease-1",
        },
        body: JSON.stringify({ ttlMs: 60_000 }),
      });
      expect(created.status).toBe(201);
      expect(
        (
          await fetch(`${fleet.origin}${HTTP_V1_ROUTES.adminDrain}`, {
            method: "POST",
            headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
          })
        ).status,
      ).toBe(202);
      expect(
        (
          await fetch(`${fleet.origin}${HTTP_V1_ROUTES.leases}`, {
            method: "POST",
            headers: { authorization: "Bearer wrong", "content-type": "application/json" },
            body: JSON.stringify({ ttlMs: 60_000 }),
          })
        ).status,
      ).toBe(401);
      customAuditLog.flush(Date.now(), true);
      expect(customAuditRecords).toEqual(["anon_deny_bucket"]);

      // Closing fleet flushes unowned AuditService without closing it
      await fleet.close();
      expect(hits.length).toBeGreaterThanOrEqual(1);
      const events: AuditEvent[] = [];
      for (const hit of hits) {
        expect(hit.event).toBe("audit.batch");
        expect(verifyWebhookSignature(hit.body, hit.signature, SIEM_SECRET)).toBe(true);
        expect(verifyWebhookSignature(hit.body, hit.signature, "wrong-secret-0123456")).toBe(false);
        const parsed = JSON.parse(hit.body) as { schema: string; nodeId: string; events: AuditEvent[] };
        expect(parsed).toMatchObject({ schema: "belljar.audit.v1", nodeId: "fleet-siem-test" });
        events.push(...parsed.events);
      }
      expect(events.map((e) => e.event)).toEqual(["lease.created", "admin.drain"]);

      // Unowned AuditService remained open after fleet.close() and can still append
      const postClose = await auditService.record({
        event: "admin.drain",
        principalId: null,
        outcome: "ok",
      });
      expect(postClose).not.toBeNull();
    } finally {
      await auditService.close();
      daemon.server.stop(true);
      siemReceiver.stop(true);
    }
  });

  test("defaults to PostgresAuditStore when postgresClient is supplied and never closes caller pool", async () => {
    const pg = createFakeAuditPostgres();
    const router = new FleetRouter({
      routerId: "fleet-pg-audit",
      nodes: [{ nodeId: "node-1", origin: "http://127.0.0.1:9", capacityKey: "cap" }],
      routeSecret: ROUTE_SECRET,
      intentsDbPath: ":memory:",
      postgresClient: pg.client,
    });
    expect(router.auditService.store.kind).toBe("postgres");
    await router.auditService.record({ event: "admin.drain", principalId: null, outcome: "ok" });
    const page = await router.auditService.query({});
    expect(page.events).toHaveLength(1);
    await router.close();
    expect(pg.isClosed()).toBe(false);

    const cliOpened = await openRouterAuditService(
      {},
      {},
      { nodeId: "fleet-pg-cli", postgresClient: pg.client },
    );
    expect(cliOpened.ok).toBe(true);
    if (cliOpened.ok) {
      expect(cliOpened.service.store.kind).toBe("postgres");
      await cliOpened.service.close();
    }
    expect(pg.isClosed()).toBe(false);
    pg.client.close?.();
  });

  test("router CLI refuses raw SIEM secrets on argv and accepts --audit-db and --audit-siem-url + secret file", async () => {
    expect(routerUsage()).toContain("--audit-db");
    expect(routerUsage()).toContain("--audit-siem-secret-file");

    const errors: string[] = [];
    const origError = console.error;
    console.error = (msg: unknown) => errors.push(String(msg));
    try {
      for (const flag of ["--audit-siem-secret=abc", "--audit-siem-token", "--audit-siem-key=xyz"]) {
        expect(await runRouterMain([flag], {})).toBe(1);
      }
    } finally {
      console.error = origError;
    }
    expect(errors.filter((line) => line.includes("Refusing secret on CLI argv"))).toHaveLength(3);

    const dir = makeTmpDir();
    const auditDbPath = join(dir, "fleet-audit.db");
    const secretFile = join(dir, "siem.secret");
    const routeSecretFile = join(dir, "route.secret");
    const apiKeysFile = join(dir, "api-keys");
    const adminTokenFile = join(dir, "admin.token");
    writeFileSync(secretFile, `${SIEM_SECRET}\n`, { mode: 0o600 });
    writeFileSync(routeSecretFile, `${ROUTE_SECRET}\n`, { mode: 0o600 });
    writeFileSync(apiKeysFile, `tenant-a:key-a:${KEY_A}\n`, { mode: 0o600 });
    writeFileSync(adminTokenFile, `${ADMIN_TOKEN}\n`, { mode: 0o600 });

    const daemon = createFakeDaemon();
    const siemHits: Array<{ body: string; signature: string | null }> = [];
    const siemReceiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        siemHits.push({ body: await req.text(), signature: req.headers.get("x-belljar-signature-256") });
        return new Response(null, { status: 204 });
      },
    });
    let observedStoreKind = "";
    try {
      const code = await runRouterMain(
        [
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--nodes",
          `node-1=${daemon.origin}`,
          "--allow-ephemeral-intents",
          "--route-secret-file",
          routeSecretFile,
          "--api-keys-file",
          apiKeysFile,
          "--admin-token-file",
          adminTokenFile,
          "--webhook-allow-loopback",
          "--audit-db",
          auditDbPath,
          "--audit-siem-url",
          `http://127.0.0.1:${siemReceiver.port}/siem`,
          "--audit-siem-secret-file",
          secretFile,
        ],
        {},
        {
          onServerReady: async (srv, shutdown) => {
            observedStoreKind = srv.auditService.store.kind;
            const drain = await fetch(`${srv.origin}${HTTP_V1_ROUTES.adminDrain}`, {
              method: "POST",
              headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
            });
            expect(drain.status).toBe(202);
            await shutdown();
          },
        },
      );
      expect(code).toBe(0);
      expect(observedStoreKind).toBe("sqlite");
      expect(siemHits.length).toBeGreaterThanOrEqual(1);
      expect(verifyWebhookSignature(siemHits[0]!.body, siemHits[0]!.signature, SIEM_SECRET)).toBe(true);
    } finally {
      daemon.server.stop(true);
      siemReceiver.stop(true);
    }
  });
});
