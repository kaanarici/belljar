// SPDX-License-Identifier: Apache-2.0
// RemoteAuditClient + BelljarBrowser audit methods over a local Bun.serve stub (no Chrome).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { MemoryArtifactStore } from "@belljar/contracts";
import { AuditHttp, AuditService } from "@belljar/contracts/audit";
import {
  createBrowser,
  decodeAuditExportManifest,
  RemoteAuditClient,
  RemoteHttpError,
  verifyAuditChain,
  verifyAuditExportArchive,
} from "../src/index.ts";

const TENANT_A_KEY = "belljar_sk_tenant_a_audit_unit_1234";
const TENANT_B_KEY = "belljar_sk_tenant_b_audit_unit_5678";
const ADMIN_TOKEN = "belljar_adm_audit_unit_token_9012";

describe("RemoteAuditClient and BelljarBrowser audit API (no Chrome)", () => {
  let artifactStore: MemoryArtifactStore;
  let auditService: AuditService;
  let server: ReturnType<typeof Bun.serve>;
  let origin = "";

  beforeAll(async () => {
    artifactStore = new MemoryArtifactStore();
    auditService = new AuditService({ nodeId: "node-audit-sdk", artifactStore });
    await auditService.record({
      event: "lease.created",
      principalId: "tenant-a",
      leaseId: "lease-a1",
      outcome: "ok",
      tsMs: 1_700_000_001_000,
    });
    await auditService.record({
      event: "egress.blocked",
      principalId: "tenant-a",
      leaseId: "lease-a1",
      outcome: "denied",
      reason: "private_ip",
      tsMs: 1_700_000_002_000,
    });
    await auditService.record({
      event: "lease.created",
      principalId: "tenant-b",
      leaseId: "lease-b1",
      outcome: "ok",
      tsMs: 1_700_000_003_000,
    });
    await auditService.record({
      event: "lease.ended",
      principalId: "tenant-a",
      leaseId: "lease-a1",
      outcome: "ok",
      tsMs: 1_700_000_004_000,
    });

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization") ?? "";
        const isAdmin = auth === `Bearer ${ADMIN_TOKEN}`;
        const principalId =
          auth === `Bearer ${TENANT_A_KEY}`
            ? "tenant-a"
            : auth === `Bearer ${TENANT_B_KEY}`
              ? "tenant-b"
              : undefined;
        return AuditHttp.serveAuditRoute(req, url, {
          service: auditService,
          principalId,
          isAdmin,
          adminConfigured: true,
          requestId: randomUUID(),
        });
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server?.stop(true);
    await auditService?.close();
  });

  test("listAuditEvents filters, paginates with cursor, and enforces tenant scoping", async () => {
    const browser = createBrowser({ endpoint: origin, apiKey: TENANT_A_KEY });
    try {
      const page1 = await browser.listAuditEvents({ leaseId: "lease-a1", limit: 2 });
      expect(page1.events).toHaveLength(2);
      expect(page1.events.every((e) => e.principalId === "tenant-a")).toBe(true);
      expect(page1.nextCursor).toBeDefined();

      const page2 = await browser.listAuditEvents({
        leaseId: "lease-a1",
        cursor: page1.nextCursor,
        limit: 2,
      });
      expect(page2.events).toHaveLength(1);
      expect(page2.events[0]?.event).toBe("lease.ended");
      expect(page2.nextCursor).toBeUndefined();

      const filtered = await browser.listAuditEvents({
        event: "egress.blocked",
        sinceMs: 1_700_000_001_500,
        untilMs: 1_700_000_002_500,
      });
      expect(filtered.events).toHaveLength(1);
      expect(filtered.events[0]?.reason).toBe("private_ip");

      await expect(browser.listAuditEvents({ principalId: "tenant-b" })).rejects.toMatchObject({
        status: 403,
        code: "forbidden",
        reason: "principal_mismatch",
      });

      const adminPage = await browser.listAuditEvents({
        adminToken: ADMIN_TOKEN,
        principalId: "tenant-b",
      });
      expect(adminPage.events).toHaveLength(1);
      expect(adminPage.events[0]?.principalId).toBe("tenant-b");
    } finally {
      await browser.close();
    }
  });

  test("exportAuditLogs requires admin token and yields verifiable archive + manifest", async () => {
    const browser = createBrowser({ endpoint: origin, apiKey: TENANT_A_KEY });
    try {
      await expect(browser.exportAuditLogs()).rejects.toMatchObject({
        status: 401,
        code: "unauthorized",
        reason: "missing_admin_credential",
      });

      const reply = await browser.exportAuditLogs({ adminToken: ADMIN_TOKEN, fromSeq: 1, maxEvents: 100 });
      expect(reply.exported).toBe(true);
      if (!reply.exported) throw new Error("expected exported=true");
      expect(reply.count).toBe(4);
      expect(decodeAuditExportManifest(reply.manifest)).not.toBeNull();

      const obj = await artifactStore.get(reply.manifest.archiveKey);
      expect(obj).not.toBeNull();
      if (!obj) throw new Error("missing archive");
      const verified = verifyAuditExportArchive(obj.body, reply.manifest);
      expect(verified.ok).toBe(true);
      if (!verified.ok) throw new Error(`unexpected verify failure: ${verified.reason}`);
      expect(verified.count).toBe(4);
      expect(verifyAuditChain(verified.events).ok).toBe(true);

      const empty = await browser.exportAuditLogs({
        adminToken: ADMIN_TOKEN,
        sinceMs: 1_900_000_000_000,
      });
      expect(empty).toEqual({ exported: false, count: 0 });
    } finally {
      await browser.close();
    }
  });

  test("listAuditEvents rejects null principalId filter and enforces response size cap", async () => {
    const browser = createBrowser({ endpoint: origin, apiKey: TENANT_A_KEY });
    try {
      await expect(browser.listAuditEvents({ principalId: null })).rejects.toMatchObject({
        status: 400,
        reason: "unsupported_null_principal_filter",
      });
    } finally {
      await browser.close();
    }

    const hugeClient = new RemoteAuditClient({
      endpoint: origin,
      apiKey: TENANT_A_KEY,
      fetch: Object.assign(
        async () =>
          new Response("x", {
            status: 200,
            headers: { "content-length": String(20 * 1024 * 1024) },
          }),
        { preconnect: () => {} },
      ),
    });
    await expect(hugeClient.listAuditEvents()).rejects.toMatchObject({
      status: 413,
      code: "payload_too_large",
      reason: "response_too_large",
    });
  });

  test("local-only browser rejects listAuditEvents and exportAuditLogs clearly", async () => {
    const stubProvider = {
      acquire: async () => ({
        ok: false as const,
        outcome: "capacity_refused" as const,
        requestId: "r",
        reason: "stub",
      }),
      ready: async () => {
        throw new Error("unused");
      },
      openControl: async () => {
        throw new Error("unused");
      },
      end: async () => {
        throw new Error("unused");
      },
      heartbeat: async () => {},
      getLease: async () => null,
    };
    const local = createBrowser({ provider: stubProvider as never });
    try {
      expect(() => local.listAuditEvents()).toThrow("remote endpoint");
      expect(() => local.exportAuditLogs()).toThrow("remote endpoint");
    } finally {
      await local.close();
    }
  });

  test("createBrowser accepts adminToken for default admin calls", async () => {
    const browser = createBrowser({ endpoint: origin, apiKey: TENANT_A_KEY, adminToken: ADMIN_TOKEN });
    try {
      const page = await browser.listAuditEvents({ principalId: "tenant-b" });
      expect(page.events).toHaveLength(1);
    } finally {
      await browser.close();
    }
  });

  test("RemoteAuditClient surfaces missing credentials as RemoteHttpError 401", async () => {
    const client = new RemoteAuditClient({ endpoint: origin });
    try {
      await client.listAuditEvents();
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteHttpError);
      expect((error as RemoteHttpError).status).toBe(401);
    }
  });
});
