// SPDX-License-Identifier: Apache-2.0
// FleetRouter workspaces and post-close lease downloads from the shared artifact store, with the owning daemon
// alive, returning 404, or gone. Fake daemons stand in for real ones: no Chrome starts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArchivedDownloadsIndex,
  leaseDownloadFileKey,
  leaseDownloadIndexKey,
  MemoryArtifactStore,
} from "@belljar/contracts";
import { openRouterArtifactStore } from "../src/artifact-routes.ts";
import { runRouterMain } from "../src/main.ts";
import { createFleetRouterServer } from "../src/router.ts";

const KEY_A = "belljar_sk_fleet_artifacts_a_0123456789";
const KEY_B = "belljar_sk_fleet_artifacts_b_0123456789";
const PDF = new TextEncoder().encode("%PDF-1.4 archived\n");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("FleetRouter artifact routes (no Chrome)", () => {
  const store = new MemoryArtifactStore();
  let live: ReturnType<typeof Bun.serve>;
  let deadPort = 0;
  let router: ReturnType<typeof createFleetRouterServer>;
  const daemonSaw: string[] = [];

  beforeAll(async () => {
    // A daemon that still holds lease-live and answers 404 for everything else.
    live = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        daemonSaw.push(`${path} ${req.headers.get("x-belljar-principal") ? "asserted" : "raw"}`);
        if (path === "/v1/leases/lease-live/downloads") {
          return Response.json({ downloads: [{ filename: "live.pdf", bytes: 1, sha256: "x" }] });
        }
        if (path.startsWith("/v1/leases/lease-live/downloads/")) {
          return Response.json(
            { error: { code: "not_found", reason: "download_not_found" } },
            { status: 404 },
          );
        }
        return Response.json({ error: { code: "not_found", reason: "lease_not_found" } }, { status: 404 });
      },
    });
    const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    deadPort = dead.port ?? 0;
    dead.stop(true);
    router = createFleetRouterServer({
      nodes: [
        { nodeId: "node-live", origin: `http://127.0.0.1:${live.port}`, capacityKey: "cap" },
        { nodeId: "node-dead", origin: `http://127.0.0.1:${deadPort}`, capacityKey: "cap" },
      ],
      keyring: { activeKid: "k1", keys: { k1: "fleet-artifacts-route-signing-secret-material" } },
      intentsDbPath: ":memory:",
      authTokens: [
        { key: KEY_A, tenantId: "tenant-a", keyId: "a" },
        { key: KEY_B, tenantId: "tenant-b", keyId: "b" },
      ],
      nodeServiceToken: "fleet-artifacts-node-service-token-0123456789",
      pollIntervalMs: 60_000,
      artifactStore: store,
    });
    for (const leaseId of ["lease-gone", "lease-closed"]) {
      const index: ArchivedDownloadsIndex = {
        leaseId,
        downloads: [
          {
            filename: "guid-1",
            suggestedFilename: "invoice.pdf",
            bytes: PDF.byteLength,
            sha256: sha(PDF),
            archivedAtMs: 1,
          },
        ],
      };
      await store.put(
        leaseDownloadIndexKey("tenant-a", leaseId),
        new TextEncoder().encode(JSON.stringify(index)),
      );
      await store.put(leaseDownloadFileKey("tenant-a", leaseId, "guid-1"), PDF);
    }
  });
  afterAll(async () => {
    await router?.close();
    live?.stop(true);
  });

  const handle = (nodeId: string, leaseId: string) =>
    router.router.directoryHandle(nodeId, "boot-1", leaseId, Date.now() + 60_000);
  const get = (path: string, key: string, init: RequestInit = {}) =>
    fetch(`${router.origin}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${key}`, ...init.headers },
    });

  test("a live lease's downloads are forwarded to its daemon with a principal assertion", async () => {
    const res = await get(`/v1/leases/${handle("node-live", "lease-live")}/downloads`, KEY_A);
    expect(await res.json()).toEqual({ downloads: [{ filename: "live.pdf", bytes: 1, sha256: "x" }] });
    expect(daemonSaw.at(-1)).toBe("/v1/leases/lease-live/downloads asserted");
    const missing = await get(`/v1/leases/${handle("node-live", "lease-live")}/downloads/missing.pdf`, KEY_A);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { reason: "download_not_found" } });
  });

  for (const [label, nodeId, leaseId] of [
    ["the daemon no longer has the lease", "node-live", "lease-closed"],
    ["the daemon is gone", "node-dead", "lease-gone"],
  ] as const) {
    test(`archived downloads are served when ${label}`, async () => {
      const id = handle(nodeId, leaseId);
      const listed = await get(`/v1/leases/${id}/downloads`, KEY_A);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({ archived: true, downloads: [{ filename: "guid-1" }] });
      const file = await get(`/v1/leases/${id}/downloads/invoice.pdf`, KEY_A);
      expect(file.status).toBe(200);
      expect(file.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''guid-1");
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(PDF);
      for (const path of ["downloads", "downloads/invoice.pdf"]) {
        expect((await get(`/v1/leases/${id}/${path}`, KEY_B)).status).toBe(404);
      }
      expect((await get(`/v1/leases/${id}/downloads`, "belljar_sk_wrong")).status).toBe(401);
    });
  }

  test("workspaces: per-tenant CRUD and destroy", async () => {
    const ws = (key: string, path: string, init?: RequestInit) =>
      get(`/v1/workspaces/job-hunt${path}`, key, init);
    const put = await ws(KEY_A, "/files/resume.txt", { method: "PUT", body: "resume" });
    expect(put.status).toBe(201);
    expect(await put.json()).toMatchObject({ filename: "resume.txt", bytes: 6 });
    expect(await (await ws(KEY_A, "/files")).json()).toMatchObject({ files: [{ filename: "resume.txt" }] });
    expect(await (await ws(KEY_A, "/files/resume.txt")).text()).toBe("resume");
    expect(await (await ws(KEY_B, "/files")).json()).toEqual({ workspaceId: "job-hunt", files: [] });
    expect((await ws(KEY_B, "/files/resume.txt", { method: "DELETE" })).status).toBe(404);
    expect((await get("/v1/workspaces/NO/files", KEY_A)).status).toBe(400);
    expect((await ws("belljar_sk_wrong", "/files")).status).toBe(401);
    const destroyed = await get("/v1/workspaces/job-hunt", KEY_A, { method: "DELETE" });
    expect(await destroyed.json()).toEqual({
      ok: true,
      deleted: true,
      workspaceId: "job-hunt",
      deletedFiles: 1,
    });
  });
});

describe("router artifact store flags", () => {
  test("raw S3 secrets on argv are refused before anything starts", async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (msg: unknown) => errors.push(String(msg));
    try {
      expect(await runRouterMain(["--artifact-store-s3-secret-key=abc"], {})).toBe(1);
    } finally {
      console.error = original;
    }
    expect(errors.join("\n")).toContain("Refusing secret on CLI argv (--artifact-store-s3-secret-key");
  });

  test("dir, S3 from files and bad configs", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-router-artifacts-"));
    try {
      const local = openRouterArtifactStore({ "artifact-store-dir": join(dir, "s") }, {});
      expect(local.ok && local.store?.kind).toBe("local");
      writeFileSync(join(dir, "ak"), "AKID\n");
      const env = {
        BELLJAR_ARTIFACT_STORE_S3_BUCKET: "belljar-bucket",
        BELLJAR_ARTIFACT_STORE_S3_SECRET_ACCESS_KEY: "s3cret",
      };
      const s3 = openRouterArtifactStore({ "artifact-store-s3-access-key-file": join(dir, "ak") }, env);
      expect(s3.ok && s3.store?.kind).toBe("s3");
      expect(
        openRouterArtifactStore({}, { BELLJAR_ARTIFACT_STORE_S3_BUCKET: "belljar-bucket" }),
      ).toMatchObject({
        ok: false,
      });
      expect(openRouterArtifactStore({}, {})).toEqual({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
