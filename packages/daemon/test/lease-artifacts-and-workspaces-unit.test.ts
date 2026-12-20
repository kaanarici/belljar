// SPDX-License-Identifier: Apache-2.0
// Post-close lease downloads and persistent workspaces over the daemon HTTP surface. A synthetic provider
// stands in for Chrome: lease custody, the file routes and the artifact store run for real.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ArtifactCli,
  type ArtifactStore,
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  type LeaseStatus,
  MemoryArtifactStore,
} from "@belljar/contracts";
import { EncryptedProfileStore, generateProfileMasterKey } from "@belljar/runtime";
import { parseDaemonCliArgs, startDaemon } from "../src/index.ts";

const { open: openArtifactStore, readSettings: readArtifactStoreSettings } = ArtifactCli;

const KEY_A = "belljar_sk_artifacts_tenant_a_0123456789";
const KEY_B = "belljar_sk_artifacts_tenant_b_0123456789";
const enc = encodeURIComponent;
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

const syntheticBackend = {
  capacity: () => ({
    nodeId: "node-artifacts",
    bootId: "boot-artifacts",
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
      return { bytesByResourceType: () => ({}), networkReceipts: () => [], async close() {} };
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

function boot(artifactStore?: ArtifactStore) {
  return startDaemon({
    nodeId: "node-artifacts",
    bootId: `boot-artifacts-${randomUUID()}`,
    hostname: "127.0.0.1",
    port: 0,
    customBackend: syntheticBackend as never,
    apiKeys: [
      { keyId: "a", key: KEY_A, principalId: "tenant-a" },
      { keyId: "b", key: KEY_B, principalId: "tenant-b" },
    ],
    ...(artifactStore ? { artifactStore } : {}),
  });
}

const call = (origin: string, path: string, key: string, init: RequestInit = {}) =>
  fetch(`${origin}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });

async function openLease(origin: string, body: Record<string, unknown> = {}) {
  const res = await call(origin, "/v1/leases?waitMs=2000", KEY_A, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ ttlMs: 60_000, ...body }),
  });
  const created = (await res.json()) as CreateReply;
  let status: LeaseStatus = created.status;
  for (let i = 0; i < 15 && !(status.ready && status.owner); i++) {
    const poll = await call(origin, `/v1/leases/${enc(created.handle)}?waitMs=2000&include=owner`, KEY_A);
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

describe("post-close lease downloads (no Chrome)", () => {
  const store = new MemoryArtifactStore();
  let daemon: ReturnType<typeof startDaemon>;
  beforeAll(() => {
    daemon = boot(store);
  });
  afterAll(() => daemon?.close());

  test("archived at close, readable by the owner's API key only, and the lease dir is gone", async () => {
    const lease = await openLease(daemon.origin);
    const seeded = await call(
      daemon.origin,
      `/v1/leases/${lease.id}/uploads?filename=seed.txt`,
      lease.grant,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "seed",
      },
    );
    expect(seeded.status).toBe(201);
    const leaseDir = dirname(dirname(((await seeded.json()) as { path: string }).path));
    const pdf = new TextEncoder().encode("%PDF-1.4 invoice\n");
    writeFileSync(join(leaseDir, "invoice.pdf"), pdf);

    const live = await call(daemon.origin, `/v1/leases/${lease.id}/downloads`, KEY_A);
    expect(
      ((await live.json()) as { downloads: { filename: string }[] }).downloads.map((d) => d.filename),
    ).toEqual(["invoice.pdf"]);
    expect((await call(daemon.origin, `/v1/leases/${lease.id}/downloads`, KEY_B)).status).toBe(404);

    const del = await call(daemon.origin, `/v1/leases/${lease.id}?sync=1`, KEY_A, {
      method: "DELETE",
      headers: { "if-match": formatGenerationEtag(lease.generation) },
    });
    expect(del.status).toBe(200);
    expect(existsSync(leaseDir)).toBe(false);

    const listed = await call(daemon.origin, `/v1/leases/${lease.id}/downloads`, KEY_A);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      archived: boolean;
      downloads: { filename: string; sha256: string }[];
    };
    expect(body.archived).toBe(true);
    expect(body.downloads).toMatchObject([{ filename: "invoice.pdf", sha256: sha(pdf) }]);
    const file = await call(daemon.origin, `/v1/leases/${lease.id}/downloads/invoice.pdf`, KEY_A);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''invoice.pdf");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(pdf);

    for (const path of ["downloads", "downloads/invoice.pdf"]) {
      const foreign = await call(daemon.origin, `/v1/leases/${lease.id}/${path}`, KEY_B);
      expect(foreign.status).toBe(404);
    }
    expect((await call(daemon.origin, `/v1/leases/${lease.id}/downloads/missing.pdf`, KEY_A)).status).toBe(
      404,
    );
    expect((await call(daemon.origin, `/v1/leases/${lease.id}/downloads`, "belljar_sk_wrong")).status).toBe(
      401,
    );
    expect(
      (await call(daemon.origin, `/v1/leases/${lease.id}/downloads`, lease.grant)).status,
    ).toBeGreaterThan(399);
  });
});

describe("persistent workspaces (no Chrome)", () => {
  const store = new MemoryArtifactStore();
  let daemon: ReturnType<typeof startDaemon>;
  beforeAll(() => {
    daemon = boot(store);
  });
  afterAll(() => daemon?.close());
  const ws = (key: string, path: string, init?: RequestInit) =>
    call(daemon.origin, `/v1/workspaces/job-hunt${path}`, key, init);

  test("put, list, get and delete stay inside the principal's namespace", async () => {
    const resume = new TextEncoder().encode("Ada Lovelace, engineer\n");
    const put = await ws(KEY_A, "/files/resume.txt", { method: "PUT", body: resume });
    expect(put.status).toBe(201);
    expect(await put.json()).toMatchObject({
      filename: "resume.txt",
      bytes: resume.byteLength,
      sha256: sha(resume),
    });

    const list = (await (await ws(KEY_A, "/files")).json()) as { files: { filename: string }[] };
    expect(list.files.map((f) => f.filename)).toEqual(["resume.txt"]);
    const got = await ws(KEY_A, "/files/resume.txt");
    expect(got.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''resume.txt");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(resume);

    expect(await (await ws(KEY_B, "/files")).json()).toEqual({ workspaceId: "job-hunt", files: [] });
    expect((await ws(KEY_B, "/files/resume.txt")).status).toBe(404);
    expect((await ws("belljar_sk_wrong", "/files")).status).toBe(401);
    const badId = await call(daemon.origin, "/v1/workspaces/Bad%20Id/files", KEY_A);
    expect(await badId.json()).toMatchObject({ error: { reason: "invalid_workspace_id" } });
    const badName = await ws(KEY_A, "/files/a%2Fb", { method: "PUT", body: "x" });
    expect(badName.status).toBe(400);

    expect((await ws(KEY_A, "/files/resume.txt", { method: "DELETE" })).status).toBe(200);
    expect((await ws(KEY_A, "/files/resume.txt", { method: "DELETE" })).status).toBe(404);
  });

  test("a lease created with workspaceId gets the files in its uploads dir", async () => {
    const resume = new TextEncoder().encode("mounted resume\n");
    expect((await ws(KEY_A, "/files/resume.txt", { method: "PUT", body: resume })).status).toBe(201);
    const lease = await openLease(daemon.origin, { workspaceId: "job-hunt" });
    const res = await call(daemon.origin, `/v1/leases/${lease.id}/uploads`, KEY_A);
    const { uploads } = (await res.json()) as { uploads: { filename: string; path: string }[] };
    expect(uploads.map((u) => u.filename)).toEqual(["resume.txt"]);
    expect(new Uint8Array(readFileSync(uploads[0]?.path ?? ""))).toEqual(resume);
    expect((await call(daemon.origin, `/v1/leases/${lease.id}/uploads`, KEY_B)).status).toBe(404);
  });

  test("per-workspace file quota and destroy", async () => {
    for (let i = 0; i < 15; i++) {
      expect((await ws(KEY_A, `/files/f${i}.txt`, { method: "PUT", body: `${i}` })).status).toBe(201);
    }
    const over = await ws(KEY_A, "/files/overflow.txt", { method: "PUT", body: "x" });
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ error: { reason: "workspace_quota_exceeded" } });
    const destroyed = await call(daemon.origin, "/v1/workspaces/job-hunt", KEY_A, { method: "DELETE" });
    expect(await destroyed.json()).toEqual({
      ok: true,
      deleted: true,
      workspaceId: "job-hunt",
      deletedFiles: 16,
    });
    expect(((await (await ws(KEY_A, "/files")).json()) as { files: unknown[] }).files).toEqual([]);
  });

  test("concurrent workspace PUT burst enforces file quota strictly", async () => {
    const responses = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        call(daemon.origin, `/v1/workspaces/burst-ws/files/b${i}.txt`, KEY_A, {
          method: "PUT",
          body: `file-${i}`,
        }),
      ),
    );
    const created = responses.filter((r) => r.status === 201);
    const rejected = responses.filter((r) => r.status === 413);
    expect(created).toHaveLength(16);
    expect(rejected).toHaveLength(8);
    const listed = (await (await call(daemon.origin, "/v1/workspaces/burst-ws/files", KEY_A)).json()) as {
      files: unknown[];
    };
    expect(listed.files).toHaveLength(16);
  });
});

describe("without an artifact store (no Chrome)", () => {
  let daemon: ReturnType<typeof startDaemon>;
  beforeAll(() => {
    daemon = boot();
  });
  afterAll(() => daemon?.close());

  test("workspace routes and workspaceId fail closed", async () => {
    const list = await call(daemon.origin, "/v1/workspaces/job-hunt/files", KEY_A);
    expect(list.status).toBe(400);
    expect(await list.json()).toMatchObject({ error: { reason: "artifact_store_unavailable" } });
    const create = await call(daemon.origin, "/v1/leases?waitMs=0", KEY_A, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ ttlMs: 60_000, workspaceId: "job-hunt" }),
    });
    expect(create.status).toBe(400);
    expect(await create.json()).toMatchObject({ error: { reason: "artifact_store_unavailable" } });
  });
});

describe("artifact store flags", () => {
  test("raw S3 secrets on argv are refused; files and env configure the store", () => {
    for (const flag of ["--artifact-store-s3-secret-key=x", "--artifact-store-s3-access-key"]) {
      const parsed = parseDaemonCliArgs([flag, "x"], {});
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("Refusing secret on CLI argv");
    }
    const dir = mkdtempSync(join(tmpdir(), "belljar-artifact-flags-"));
    try {
      const parsed = parseDaemonCliArgs(["--artifact-store-dir", join(dir, "store")], {});
      expect(parsed.ok && parsed.config.artifactStore).toEqual({ "artifact-store-dir": join(dir, "store") });
      const local = parsed.ok ? openArtifactStore(parsed.config.artifactStore, {}) : undefined;
      expect(local?.ok && local.store?.kind).toBe("local");

      const env = { BELLJAR_ARTIFACT_STORE_S3_BUCKET: "belljar-bucket" };
      const missing = openArtifactStore(readArtifactStoreSettings({}, env), env);
      expect(missing).toMatchObject({ ok: false });
      writeFileSync(join(dir, "ak"), "AKID\n");
      writeFileSync(join(dir, "sk"), "secret\n");
      const settings = readArtifactStoreSettings(
        {
          "artifact-store-s3-access-key-file": join(dir, "ak"),
          "artifact-store-s3-secret-key-file": join(dir, "sk"),
        },
        env,
      );
      const s3 = openArtifactStore(settings, env);
      expect(s3.ok && s3.store?.kind).toBe("s3");
      expect(openArtifactStore({ ...settings, "artifact-store-s3-sse": "rot13" }, env)).toMatchObject({
        ok: false,
      });
      expect(openArtifactStore({ "artifact-store-s3-region": "eu-west-1" }, {})).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cross-node async EncryptedProfileStore on daemon", () => {
  test("daemon node 2 loads a profile saved through an ArtifactStore-backed EncryptedProfileStore on node 1", async () => {
    const sharedStore = new MemoryArtifactStore();
    const masterKey = generateProfileMasterKey();
    const storeNode1 = new EncryptedProfileStore({ masterKey, artifactStore: sharedStore });
    const storeNode2 = new EncryptedProfileStore({ masterKey, artifactStore: sharedStore });

    const saved = await storeNode1.saveAsync({
      principalId: "tenant-a",
      profileId: "shared-login",
      allowedOrigins: ["https://app.example.test"],
      data: {
        cookies: [
          {
            name: "sid",
            value: "tok-123",
            domain: "app.example.test",
            path: "/",
            secure: true,
            httpOnly: true,
          },
        ],
        origins: [],
        savedAtMs: Date.now(),
      },
    });
    expect(saved.version).toBe(1);

    const daemon2 = startDaemon({
      nodeId: "node-2",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: syntheticBackend as never,
      profileStore: storeNode2,
      apiKeys: [
        { keyId: "ka", key: KEY_A, principalId: "tenant-a", capabilityCeiling: "full" },
        { keyId: "kb", key: KEY_B, principalId: "tenant-b", capabilityCeiling: "full" },
      ],
    });
    try {
      const okCreate = await call(daemon2.origin, "/v1/leases?waitMs=2000", KEY_A, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify({
          ttlMs: 60_000,
          profileId: "shared-login",
          profileAllowedOrigins: ["https://app.example.test"],
        }),
      });
      expect(okCreate.status).toBe(201);

      const foreignCreate = await call(daemon2.origin, "/v1/leases?waitMs=2000", KEY_B, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify({
          ttlMs: 60_000,
          profileId: "shared-login",
          profileAllowedOrigins: ["https://app.example.test"],
        }),
      });
      expect(foreignCreate.status).toBe(404);

      // Tampering with the stored profile returns 403 forbidden (not an uncaught 500).
      const keys = (await sharedStore.list("profiles/")).items.map((m) => m.key);
      expect(keys).toHaveLength(1);
      await sharedStore.put(keys[0] as string, new TextEncoder().encode("{not-valid-profile-json"));
      const corruptCreate = await call(daemon2.origin, "/v1/leases?waitMs=2000", KEY_A, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify({
          ttlMs: 60_000,
          profileId: "shared-login",
          profileAllowedOrigins: ["https://app.example.test"],
        }),
      });
      expect(corruptCreate.status).toBe(403);
      expect(await corruptCreate.json()).toMatchObject({ error: { code: "forbidden" } });
    } finally {
      await daemon2.close();
    }
  });
});
