// SPDX-License-Identifier: Apache-2.0
// FleetRouter `/v1/extensions` routes and end-to-end placement hydration over a shared ArtifactStore (no Chrome).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type CreateReply,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  LocalArtifactStore,
  MemoryArtifactStore,
} from "@belljar/contracts";
import { AuditService } from "@belljar/contracts/audit";
import { packZipEntries } from "@belljar/contracts/extensions";
import { NodePlacementPool } from "../src/placement.ts";
import { createFleetRouterServer } from "../src/router.ts";

const KEY_A = "belljar_sk_fleet_ext_a_0123456789012";
const KEY_B = "belljar_sk_fleet_ext_b_0123456789012";
const CAP_KEY = "belljar_cap_fleet_ext_01234567890123";
const SVC_TOKEN = "belljar_svc_fleet_ext_01234567890123456";
const AUTH_TOKENS = [
  { key: KEY_A, tenantId: "tenant-a", keyId: "a" },
  { key: KEY_B, tenantId: "tenant-b", keyId: "b" },
];
const KEYRING = { activeKid: "ext-k1", keys: { "ext-k1": "fleet-extensions-route-signing-secret-material" } };
const enc = new TextEncoder();

function makeZip(manifest: Record<string, unknown>, extra: Record<string, string> = {}) {
  return packZipEntries([
    { path: "manifest.json", data: enc.encode(JSON.stringify(manifest)) },
    ...Object.entries(extra).map(([path, content]) => ({ path, data: enc.encode(content) })),
  ]);
}

const DAEMON_CHILD = `
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
const cfg = JSON.parse(process.env.EXT_DAEMON_CFG);
const { startDaemon } = await import(cfg.entry);
const { LocalArtifactStore } = await import(cfg.contractsEntry);
const capacity = () => ({
  nodeId: cfg.nodeId, bootId: "boot-" + cfg.nodeId, sampledAtMs: Date.now(), state: "accepting",
  engineDigest: "sha256:test", isolation: "process_single_use", renderModes: ["headless-new"],
  warmSlots: 0, activeSlots: 0, maxActiveSlots: 4, freeMemoryMiB: 4096, freeCores: 4,
  coldCost: { memoryMiB: 1, cores: 0.01 }, warmPromotionCost: { memoryMiB: 1, cores: 0.01 },
});
const server = startDaemon({
  nodeId: cfg.nodeId, bootId: "boot-" + cfg.nodeId, hostname: "127.0.0.1", port: 0,
  artifactStore: new LocalArtifactStore(cfg.storeDir),
  customBackend: {
    capacity, status: () => undefined, stopRefill: () => undefined, close: async () => undefined,
    provider: {
      async acquire(spec, requestId, deadlineMs) {
        writeFileSync(cfg.seenFile, JSON.stringify({ stagedExtensionDirs: spec.stagedExtensionDirs ?? [] }));
        return { ok: true, leaseId: randomUUID(), requestId, principalId: spec.principalId, acquiredAtMs: Date.now(), deadlineMs, generation: 1, state: "pending" };
      },
      async ready(pending) {
        return { lease: { ...pending, readyAtMs: Date.now() }, receipt: { leaseId: pending.leaseId, generation: 1, bootMode: "cold", isolationClass: "process_single_use", engineVersion: "fixture", engineDigest: "sha256:test", reboundAtMs: Date.now(), phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 0 } }, controlToken: { token: randomUUID() } };
      },
      async openControl() {
        return { bytesByResourceType: () => ({}), networkReceipts: () => [], async close() {} };
      },
      async end(leaseId, generation, reason) {
        const t = Date.now();
        return { ok: true, leaseId, generation, reason, outcome: "ok", revokedAtMs: t, reapedAtMs: t, idempotentReplay: false };
      },
    },
  },
  apiKeys: [],
  routerServiceTokens: [cfg.svcToken],
  capacityReaderKeys: [cfg.capKey],
});
console.log(JSON.stringify({ origin: server.origin }));
`;

async function spawnChildDaemon(nodeId: string, storeDir: string, seenFile: string) {
  const cfg = {
    entry: resolve(import.meta.dir, "../../daemon/src/index.ts"),
    contractsEntry: resolve(import.meta.dir, "../../contracts/src/index.ts"),
    nodeId,
    storeDir,
    seenFile,
    svcToken: SVC_TOKEN,
    capKey: CAP_KEY,
  };
  const proc: ChildProcess = spawn(process.execPath, ["-e", DAEMON_CHILD], {
    env: { ...process.env, EXT_DAEMON_CFG: JSON.stringify(cfg) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const [line] = (await Promise.race([
    once(proc.stdout as NodeJS.ReadableStream, "data"),
    once(proc, "exit").then(([code]) => {
      throw new Error(`daemon ${nodeId} exited (${code}): ${stderr}`);
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`daemon ${nodeId}: ${stderr}`)), 10_000)),
  ])) as [Buffer];
  return { origin: (JSON.parse(line.toString("utf8")) as { origin: string }).origin, proc };
}

const call = (origin: string, path: string, token: string, init: RequestInit = {}) =>
  fetch(`${origin}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
  });

describe("FleetRouter /v1/extensions routes (MemoryArtifactStore, no Chrome)", () => {
  const store = new MemoryArtifactStore();
  const auditService = new AuditService({ nodeId: "router-ext-mem" });
  let router: ReturnType<typeof createFleetRouterServer>;

  beforeAll(() => {
    router = createFleetRouterServer({
      nodes: [],
      keyring: KEYRING,
      intentsDbPath: ":memory:",
      authTokens: AUTH_TOKENS,
      nodeServiceToken: SVC_TOKEN,
      pollIntervalMs: 60_000,
      artifactStore: store,
      auditService,
    });
  });

  afterAll(async () => {
    await router?.close();
    await auditService.close();
  });

  test("PUT/GET/LIST/DELETE, tenant isolation, blocked permission, cross-origin, and audit", async () => {
    const evilOrigin = await call(router.origin, HTTP_V1_ROUTES.extensions, KEY_A, {
      headers: { origin: "https://evil.example" },
    });
    expect(evilOrigin.status).toBe(403);

    const blockedZip = makeZip(
      { manifest_version: 3, name: "Blocked", version: "1.0.0", permissions: ["proxy"] },
      { "sw.js": "" },
    );
    const blocked = await call(router.origin, HTTP_V1_ROUTES.extension("bad-ext"), KEY_A, {
      method: "PUT",
      headers: { "content-type": "application/zip" },
      body: blockedZip,
    });
    expect(blocked.status).toBe(403);

    const validZip = makeZip(
      { manifest_version: 3, name: "Shared", version: "1.2.3", permissions: ["storage"] },
      { "sw.js": "// shared" },
    );
    const put = await call(router.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_A, {
      method: "PUT",
      headers: { "content-type": "application/zip" },
      body: validZip,
    });
    expect(put.status).toBe(201);
    expect(await (await call(router.origin, HTTP_V1_ROUTES.extensions, KEY_A)).json()).toMatchObject({
      extensions: [{ extensionId: "my-ext" }],
    });
    expect((await call(router.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_A)).status).toBe(200);
    expect((await call(router.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_B)).status).toBe(404);
    expect(await (await call(router.origin, HTTP_V1_ROUTES.extensions, KEY_B)).json()).toEqual({
      extensions: [],
    });

    const del = await call(router.origin, HTTP_V1_ROUTES.extension("my-ext"), KEY_A, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true });

    await auditService.flush();
    const allEvents = (await auditService.query({ principalId: "tenant-a", limit: 50 })).events;
    const events = allEvents.map((e) => e.event);
    expect(events).toContain("extension.uploaded");
    expect(events).toContain("extension.deleted");
    expect(allEvents.some((e) => e.event === "extension.uploaded" && e.outcome === "denied")).toBe(true);
  });

  test("placement excludes microvm_single_use nodes for extensionIds leases", async () => {
    const now = Date.now();
    const fcCap = {
      nodeId: "fc-node",
      bootId: "b-fc",
      sampledAtMs: now,
      state: "accepting" as const,
      engineDigest: "sha256:test",
      isolation: "microvm_single_use" as const,
      renderModes: ["headless-new" as const],
      warmSlots: 2,
      activeSlots: 0,
      maxActiveSlots: 8,
      freeMemoryMiB: 8192,
      freeCores: 8,
      coldCost: { memoryMiB: 256, cores: 0.5 },
      warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
    };
    const localCap = {
      ...fcCap,
      nodeId: "local-node",
      bootId: "b-local",
      isolation: "process_single_use" as const,
    };
    let includeLocal = false;
    const pool = new NodePlacementPool({
      nodes: [
        { nodeId: "fc-node", origin: "http://127.0.0.1:19991", capacityKey: CAP_KEY },
        { nodeId: "local-node", origin: "http://127.0.0.1:19992", capacityKey: CAP_KEY },
      ],
      staleAfterMs: 60_000,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("19991")) return Response.json(fcCap);
        if (includeLocal) return Response.json(localCap);
        return new Response("down", { status: 503 });
      }) as unknown as typeof globalThis.fetch,
    });
    await pool.pollNode("fc-node");
    expect(pool.selectCandidate({ ttlMs: 30_000, extensionIds: ["ext-1"] }, new Set(), now)).toBeNull();
    expect(pool.selectCandidate({ ttlMs: 30_000 }, new Set(), now)?.nodeId).toBe("fc-node");
    includeLocal = true;
    await pool.pollNode("local-node");
    expect(pool.selectCandidate({ ttlMs: 30_000, extensionIds: ["ext-1"] }, new Set(), now)?.nodeId).toBe(
      "local-node",
    );
  });
});

describe("FleetRouter end-to-end extension placement onto child daemon (no Chrome)", () => {
  const workDir = mkdtempSync(join(tmpdir(), "belljar-fleet-ext-e2e-"));
  const storeDir = join(workDir, "store");
  const seenFile = join(workDir, "seen.json");
  let child: { origin: string; proc: ChildProcess };
  let router: ReturnType<typeof createFleetRouterServer>;

  beforeAll(async () => {
    child = await spawnChildDaemon("node-ext-1", storeDir, seenFile);
    router = createFleetRouterServer({
      nodes: [{ nodeId: "node-ext-1", origin: child.origin, capacityKey: CAP_KEY }],
      keyring: KEYRING,
      intentsDbPath: ":memory:",
      authTokens: AUTH_TOKENS,
      nodeServiceToken: SVC_TOKEN,
      pollIntervalMs: 50,
      artifactStore: new LocalArtifactStore(storeDir),
    });
    await router.router.pool.pollAllNow();
  });

  afterAll(async () => {
    await router?.close();
    if (child && child.proc.exitCode === null && child.proc.signalCode === null) {
      const exited = once(child.proc, "exit");
      child.proc.kill("SIGKILL");
      await exited;
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  test("POST /v1/leases forwards extensionIds and chosen node hydrates from shared store", async () => {
    const zip = makeZip(
      {
        manifest_version: 3,
        name: "Fleet Ext",
        version: "1.0.0",
        permissions: ["storage"],
        background: { service_worker: "sw.js" },
      },
      { "sw.js": "// fleet-hydrated" },
    );
    const put = await call(router.origin, HTTP_V1_ROUTES.extension("shared-ext"), KEY_A, {
      method: "PUT",
      headers: { "content-type": "application/zip" },
      body: zip,
    });
    expect(put.status).toBe(201);

    const create = await call(router.origin, `${HTTP_V1_ROUTES.leases}?waitMs=2000`, KEY_A, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ ttlMs: 60_000, extensionIds: ["shared-ext"] }),
    });
    expect(create.status).toBe(201);
    const reply = (await create.json()) as CreateReply;

    const seen = JSON.parse(readFileSync(seenFile, "utf8")) as { stagedExtensionDirs: string[] };
    expect(seen.stagedExtensionDirs.length).toBe(1);
    const stagedDir = seen.stagedExtensionDirs[0] ?? "";
    expect(existsSync(join(stagedDir, "manifest.json"))).toBe(true);
    expect(readFileSync(join(stagedDir, "sw.js"), "utf8")).toBe("// fleet-hydrated");

    const del = await call(router.origin, `${HTTP_V1_ROUTES.lease(reply.handle)}?sync=1`, KEY_A, {
      method: "DELETE",
      headers: { "if-match": formatGenerationEtag(reply.status.generation) },
    });
    expect(del.status).toBe(200);
    expect(existsSync(stagedDir)).toBe(false);
  });
});
