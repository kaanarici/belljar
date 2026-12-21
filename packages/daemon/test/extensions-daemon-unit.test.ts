// SPDX-License-Identifier: Apache-2.0
// Daemon `/v1/extensions` routes, MV3 defense-in-depth hydration, teardown cleanup, and audit (no Chrome).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CreateReply,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  MemoryArtifactStore,
  type SessionSpec,
} from "@belljar/contracts";
import { AuditService } from "@belljar/contracts/audit";
import { extensionZipKey, packZipEntries } from "@belljar/contracts/extensions";
import { startDaemon } from "../src/index.ts";

const KEY_A = "belljar_sk_ext_daemon_tenant_a_0123456789";
const KEY_B = "belljar_sk_ext_daemon_tenant_b_0123456789";
const API_KEYS = [
  { keyId: "a", key: KEY_A, principalId: "tenant-a" },
  { keyId: "b", key: KEY_B, principalId: "tenant-b" },
];
const enc = new TextEncoder();

function makeZip(manifest: Record<string, unknown>, extra: Record<string, string> = {}) {
  return packZipEntries([
    { path: "manifest.json", data: enc.encode(JSON.stringify(manifest)) },
    ...Object.entries(extra).map(([path, content]) => ({ path, data: enc.encode(content) })),
  ]);
}

function validManifest(overrides: Record<string, unknown> = {}) {
  return {
    manifest_version: 3,
    name: "Demo Ext",
    version: "1.0.0",
    permissions: ["storage"],
    background: { service_worker: "bg/sw.js" },
    ...overrides,
  };
}

function listExtTempDirs(): string[] {
  return readdirSync(tmpdir()).filter((n) => n.startsWith("belljar-lease-ext-"));
}

function syntheticBackend(state: { specs: SessionSpec[]; acquireMode: "ok" | "refuse" | "throw" }) {
  const nowMs = () => Date.now();
  return {
    capacity: () => ({
      nodeId: "node-ext",
      bootId: "boot-ext",
      sampledAtMs: nowMs(),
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
      async acquire(spec: SessionSpec, requestId: string, deadlineMs: number) {
        state.specs.push(spec);
        if (state.acquireMode === "throw") throw new Error("boom");
        if (state.acquireMode === "refuse") {
          return { ok: false as const, outcome: "capacity_refused" as const, requestId, reason: "full" };
        }
        return {
          ok: true as const,
          leaseId: randomUUID(),
          requestId,
          principalId: spec.principalId,
          acquiredAtMs: nowMs(),
          deadlineMs,
          generation: 1,
          state: "pending" as const,
        };
      },
      async ready(pending: Record<string, unknown>) {
        return {
          lease: { ...pending, readyAtMs: nowMs() },
          receipt: {
            leaseId: pending.leaseId,
            generation: 1,
            bootMode: "cold",
            isolationClass: "process_single_use",
            engineVersion: "fixture",
            engineDigest: "fixture",
            reboundAtMs: nowMs(),
            phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 0 },
          },
          controlToken: { token: randomUUID() },
        };
      },
      async openControl() {
        return { bytesByResourceType: () => ({}), networkReceipts: () => [], async close() {} };
      },
      async end(leaseId: string, generation: number, reason: string) {
        const t = nowMs();
        return {
          ok: true,
          leaseId,
          generation,
          reason,
          outcome: "ok",
          revokedAtMs: t,
          reapedAtMs: t,
          idempotentReplay: false,
        };
      },
    },
  };
}

const call = (origin: string, path: string, token: string, init: RequestInit = {}) =>
  fetch(`${origin}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
  });

const upload = (origin: string, id: string, token: string, body: Uint8Array<ArrayBuffer>) =>
  call(origin, HTTP_V1_ROUTES.extension(id), token, {
    method: "PUT",
    headers: { "content-type": "application/zip" },
    body,
  });

describe("daemon /v1/extensions and lease hydration (no Chrome)", () => {
  const store = new MemoryArtifactStore();
  const auditService = new AuditService({ nodeId: "node-ext" });
  const backendState = { specs: [] as SessionSpec[], acquireMode: "ok" as "ok" | "refuse" | "throw" };
  let daemon: ReturnType<typeof startDaemon>;
  let noStoreDaemon: ReturnType<typeof startDaemon>;

  beforeAll(() => {
    daemon = startDaemon({
      nodeId: "node-ext",
      bootId: "boot-ext",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: syntheticBackend(backendState) as never,
      apiKeys: API_KEYS,
      artifactStore: store,
      auditService,
    });
    noStoreDaemon = startDaemon({
      nodeId: "node-ext-nostore",
      bootId: "boot-ext-nostore",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: syntheticBackend({ specs: [], acquireMode: "ok" }) as never,
      apiKeys: API_KEYS,
    });
  });

  afterAll(async () => {
    await daemon?.close();
    await noStoreDaemon?.close();
    await auditService.close();
  });

  test("rejects blocked permissions, MV2, cross-origin, and missing artifact store", async () => {
    for (const perm of ["proxy", "debugger", "nativeMessaging"]) {
      const zip = makeZip(validManifest({ permissions: [perm] }), { "bg/sw.js": "console.log(1);" });
      const res = await upload(daemon.origin, `bad-${perm.toLowerCase()}`, KEY_A, zip);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: "forbidden" } });
    }
    const mv2 = makeZip({ manifest_version: 2, name: "Old", version: "1.0.0" });
    expect((await upload(daemon.origin, "old-mv2", KEY_A, mv2)).status).toBe(400);

    const crossOrigin = await call(daemon.origin, HTTP_V1_ROUTES.extensions, KEY_A, {
      headers: { origin: "https://evil.example" },
    });
    expect(crossOrigin.status).toBe(403);

    const missingStore = await call(noStoreDaemon.origin, HTTP_V1_ROUTES.extensions, KEY_A);
    expect(missingStore.status).toBe(400);
    expect(await missingStore.json()).toMatchObject({ error: { reason: "artifact_store_unavailable" } });
  });

  test("CRUD, tenant isolation, lease hydration, teardown cleanup, and audit trail", async () => {
    const zip = makeZip(validManifest(), { "bg/sw.js": "// sw" });
    const put = await upload(daemon.origin, "my-ext", KEY_A, zip);
    expect(put.status).toBe(201);
    expect(await put.json()).toMatchObject({ extensionId: "my-ext", manifestVersion: 3 });

    const listA = await call(daemon.origin, HTTP_V1_ROUTES.extensions, KEY_A);
    expect(listA.status).toBe(200);
    expect(await listA.json()).toMatchObject({ extensions: [{ extensionId: "my-ext" }] });
    expect((await call(daemon.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_A)).status).toBe(200);

    // Tenant B cannot see, get, delete, or mount tenant A's extension.
    expect(await (await call(daemon.origin, HTTP_V1_ROUTES.extensions, KEY_B)).json()).toEqual({
      extensions: [],
    });
    expect((await call(daemon.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_B)).status).toBe(404);
    expect(
      (await call(daemon.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_B, { method: "DELETE" })).status,
    ).toBe(200);
    expect((await call(daemon.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_A)).status).toBe(200);

    const mountB = await call(daemon.origin, HTTP_V1_ROUTES.leases, KEY_B, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ ttlMs: 60_000, extensionIds: ["my-ext"] }),
    });
    expect(mountB.status).toBe(404);

    // Tenant A mounts my-ext -> backend receives unpacked 0700 dir / 0600 files.
    backendState.specs.length = 0;
    backendState.acquireMode = "ok";
    const createRes = await call(daemon.origin, `${HTTP_V1_ROUTES.leases}?waitMs=2000`, KEY_A, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ ttlMs: 60_000, extensionIds: ["my-ext"] }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateReply;
    const spec = backendState.specs[0];
    expect(spec?.stagedExtensionDirs?.length).toBe(1);
    const extDir = spec?.stagedExtensionDirs?.[0] ?? "";
    expect(existsSync(join(extDir, "manifest.json"))).toBe(true);
    expect(readFileSync(join(extDir, "bg/sw.js"), "utf8")).toBe("// sw");
    expect(statSync(extDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(extDir, "bg")).mode & 0o777).toBe(0o700);
    expect(statSync(join(extDir, "manifest.json")).mode & 0o777).toBe(0o600);

    // DELETE lease removes staged extension directory from disk.
    const status = created.status as LeaseStatus;
    const del = await call(daemon.origin, `${HTTP_V1_ROUTES.lease(created.handle)}?sync=1`, KEY_A, {
      method: "DELETE",
      headers: { "if-match": formatGenerationEtag(status.generation) },
    });
    expect(del.status).toBe(200);
    expect(existsSync(extDir)).toBe(false);

    // Delete extension and verify audit events.
    const delExt = await call(daemon.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_A, {
      method: "DELETE",
    });
    expect(delExt.status).toBe(200);
    expect(await delExt.json()).toEqual({ deleted: true });

    await auditService.flush();
    const page = await auditService.query({ principalId: "tenant-a", limit: 100 });
    const events = page.events.map((e) => e.event);
    expect(events).toContain("extension.uploaded");
    expect(events).toContain("extension.loaded");
    expect(events).toContain("extension.deleted");
  });

  test("failed acquire() cleans up staged temp dirs and tampered store object is refused with 403", async () => {
    const zip = makeZip(validManifest(), { "bg/sw.js": "// clean" });
    expect((await upload(daemon.origin, "cleanup-ext", KEY_A, zip)).status).toBe(201);

    for (const mode of ["refuse", "throw"] as const) {
      backendState.specs.length = 0;
      backendState.acquireMode = mode;
      const res = await call(daemon.origin, HTTP_V1_ROUTES.leases, KEY_A, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify({ ttlMs: 60_000, extensionIds: ["cleanup-ext"] }),
      });
      expect(res.status).toBe(mode === "refuse" ? 429 : 503);
      const stagedDir = backendState.specs[0]?.stagedExtensionDirs?.[0] ?? "";
      expect(stagedDir.length).toBeGreaterThan(0);
      expect(existsSync(stagedDir)).toBe(false);
    }

    // Tamper directly in ArtifactStore with blocked permission `proxy`.
    const tampered = makeZip(validManifest({ permissions: ["proxy"] }), { "bg/sw.js": "// evil" });
    await store.put(extensionZipKey("tenant-a", "cleanup-ext"), tampered, {
      contentType: "application/zip",
    });
    const beforeDirs = new Set(listExtTempDirs());
    backendState.specs.length = 0;
    backendState.acquireMode = "ok";
    const blocked = await call(daemon.origin, HTTP_V1_ROUTES.leases, KEY_A, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ ttlMs: 60_000, extensionIds: ["cleanup-ext"] }),
    });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ error: { code: "forbidden" } });
    expect(backendState.specs.length).toBe(0);
    const leaked = listExtTempDirs().filter((d) => !beforeDirs.has(d));
    expect(leaked).toEqual([]);
  });
});
