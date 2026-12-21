// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactStore,
  LocalArtifactStore,
  MemoryArtifactStore,
  type ProfileBundleData,
  profileArtifactKey,
  S3ArtifactStore,
  type S3ArtifactStoreOptions,
  type S3Method,
  sha256Hex,
  signS3Request,
} from "@belljar/contracts";
import {
  ArtifactProfileStorage,
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
  ProfileAuthError,
  ProfileVersionConflictError,
} from "../src/index.ts";

interface StoredS3Object {
  body: Uint8Array<ArrayBuffer>;
  etag: string;
  headers: Record<string, string>;
  modified: Date;
}

const SIGV4_RE =
  /^AWS4-HMAC-SHA256 Credential=([^/,\s]+)\/(\d{8})\/([^/,\s]+)\/s3\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=([0-9a-f]{64})$/;

function parseAmzDate(raw: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
}

function startS3Emulator(bucket: string, accessKeyId: string, secretAccessKey: string) {
  const objects = new Map<string, StoredS3Object>();
  const xmlError = (status: number, code: string) =>
    new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = new Uint8Array(await req.arrayBuffer());
      const authHeader = req.headers.get("authorization") ?? "";
      const parsed = SIGV4_RE.exec(authHeader);
      if (!parsed) return xmlError(403, "AccessDenied");
      const [, reqAccessKey, , region = "", signedList = ""] = parsed;
      if (reqAccessKey !== accessKeyId) return xmlError(403, "InvalidAccessKeyId");

      const amzDateRaw = req.headers.get("x-amz-date") ?? "";
      const now = parseAmzDate(amzDateRaw);
      if (!now) return xmlError(403, "AccessDenied");

      const payloadHash = req.headers.get("x-amz-content-sha256") ?? "";
      if (payloadHash !== sha256Hex(body)) return xmlError(400, "XAmzContentSHA256Mismatch");

      const signedHeaders = signedList.split(";");
      const extraHeaders: Record<string, string> = {};
      for (const name of signedHeaders) {
        if (
          name === "host" ||
          name === "x-amz-date" ||
          name === "x-amz-content-sha256" ||
          name === "x-amz-security-token"
        ) {
          continue;
        }
        extraHeaders[name] = req.headers.get(name) ?? "";
      }
      const sessionToken = req.headers.get("x-amz-security-token") ?? undefined;
      const expected = signS3Request({
        method: req.method as S3Method,
        url,
        region,
        credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) },
        headers: extraHeaders,
        payloadHash,
        now,
      });
      if (expected.authorization !== authHeader) return xmlError(403, "SignatureDoesNotMatch");

      const [, reqBucket, ...rest] = url.pathname.split("/");
      if (reqBucket !== bucket) return xmlError(404, "NoSuchBucket");
      const key = rest.map((segment) => decodeURIComponent(segment)).join("/");
      const existing = objects.get(key);

      if (req.method === "PUT") {
        if (req.headers.get("if-none-match") === "*" && existing) return xmlError(412, "PreconditionFailed");
        const ifMatch = req.headers.get("if-match");
        if (ifMatch !== null && !existing) return xmlError(404, "NoSuchKey");
        if (ifMatch !== null && ifMatch !== `"${existing?.etag}"`) return xmlError(412, "PreconditionFailed");
        const headers: Record<string, string> = {};
        for (const [name, value] of req.headers) {
          if (name.startsWith("x-amz-meta-") || name === "content-type") headers[name] = value;
        }
        const etag = createHash("md5").update(body).digest("hex");
        objects.set(key, { body, etag, headers, modified: new Date() });
        return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (!existing) return xmlError(404, "NoSuchKey");
      const headers = {
        ...existing.headers,
        etag: `"${existing.etag}"`,
        "last-modified": existing.modified.toUTCString(),
        "content-length": String(existing.body.byteLength),
      };
      return new Response(req.method === "HEAD" ? null : existing.body, { headers });
    },
  });

  return { server, objects, endpoint: `http://127.0.0.1:${server.port}` };
}

function sampleBundle(cookieValue: string, savedAtMs = 1_700_000_000_000): ProfileBundleData {
  return {
    cookies: [
      {
        name: "session_id",
        value: cookieValue,
        domain: "app.example.test",
        path: "/",
        httpOnly: true,
        secure: true,
      },
    ],
    origins: [
      {
        origin: "https://app.example.test",
        localStorage: { theme: "dark", token: `tok-${cookieValue}` },
      },
    ],
    savedAtMs,
  };
}

const BUCKET = "belljar-profiles-test";
const ACCESS_KEY = "AKIDPROFILES";
const SECRET_KEY = "secret-key/profiles+cas";
const decoder = new TextDecoder();
const encoder = new TextEncoder();

let emulator: ReturnType<typeof startS3Emulator>;
let tmpRoot: string;
let runSeq = 0;

beforeAll(() => {
  emulator = startS3Emulator(BUCKET, ACCESS_KEY, SECRET_KEY);
  tmpRoot = mkdtempSync(join(tmpdir(), "profile-artifact-store-"));
});

afterAll(() => {
  emulator.server.stop(true);
  rmSync(tmpRoot, { recursive: true, force: true });
});

interface SharedBackendPair {
  readonly node1: ArtifactStore;
  readonly node2: ArtifactStore;
}

const backendFactories: Array<[string, () => SharedBackendPair]> = [
  [
    "memory",
    () => {
      const shared = new MemoryArtifactStore();
      return { node1: shared, node2: shared };
    },
  ],
  [
    "local",
    () => {
      const dir = mkdtempSync(join(tmpRoot, `local-${++runSeq}-`));
      return { node1: new LocalArtifactStore(dir), node2: new LocalArtifactStore(dir) };
    },
  ],
  [
    "s3",
    () => {
      const opts: S3ArtifactStoreOptions = {
        bucket: BUCKET,
        region: "auto",
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
        endpoint: emulator.endpoint,
        allowLoopbackHttp: true,
        prefix: `profiles-run-${++runSeq}/`,
      };
      return { node1: new S3ArtifactStore(opts), node2: new S3ArtifactStore(opts) };
    },
  ],
];

describe.each(backendFactories)("EncryptedProfileStore over ArtifactStore (%s)", (_backend, makePair) => {
  test("cross-node save/load shares encrypted profiles with zero PII in keys and ciphertext at rest", async () => {
    const { node1, node2 } = makePair();
    const masterKey = generateProfileMasterKey();
    const storeA = new EncryptedProfileStore({ keyId: "k1", masterKey, artifactStore: node1 });
    const storeB = new EncryptedProfileStore({ keyId: "k1", masterKey, artifactStore: node2 });

    const principal = "alice@acme.example";
    const profileId = "work/default";
    const bundle = sampleBundle("secret-cookie-v1");

    const saved = await storeA.saveAsync({
      principalId: principal,
      profileId,
      data: bundle,
      allowedOrigins: ["https://app.example.test/dashboard"],
      nowMs: 1_700_000_100_000,
    });
    expect(saved).toMatchObject({
      principalId: principal,
      profileId,
      version: 1,
      keyId: "k1",
      algorithm: "aes-256-gcm",
      allowedOrigins: ["https://app.example.test"],
    });

    const artifactKey = profileArtifactKey(principal, profileId);
    expect(artifactKey).not.toContain(principal);
    const rawObj = await node2.get(artifactKey);
    expect(rawObj).not.toBeNull();
    const rawText = decoder.decode(rawObj!.body);
    expect(rawText).not.toContain("secret-cookie-v1");
    expect(rawText).not.toContain("tok-secret-cookie-v1");

    const loaded = await storeB.loadAsync({
      principalId: principal,
      profileId,
      allowedOrigins: ["https://app.example.test/settings"],
      nowMs: 1_700_000_100_500,
    });
    expect(loaded).not.toBeNull();
    expect(loaded!.metadata).toEqual(saved);
    expect(loaded!.data).toEqual(bundle);

    const meta = await storeB.getMetadataAsync(principal, profileId);
    expect(meta).toEqual(saved);

    await expect(
      storeB.loadAsync({
        principalId: principal,
        profileId,
        allowedOrigins: ["https://evil.example.test"],
      }),
    ).rejects.toMatchObject({
      code: "PROFILE_AUTH_FAILED",
      reason: "aad_or_tag_mismatch",
    });
  });

  test("cross-node optimistic CAS detects version conflicts and stale ETags", async () => {
    const { node1, node2 } = makePair();
    const masterKey = generateProfileMasterKey();
    const storeA = new EncryptedProfileStore({ keyId: "k1", masterKey, artifactStore: node1 });
    const storeB = new EncryptedProfileStore({ keyId: "k1", masterKey, artifactStore: node2 });

    await storeA.saveAsync({
      principalId: "tenant-cas",
      profileId: "main",
      data: sampleBundle("v1"),
      allowedOrigins: ["https://app.example.test"],
      expectedVersion: 0,
    });

    const loadedA = await storeA.loadAsync({ principalId: "tenant-cas", profileId: "main" });
    const loadedB = await storeB.loadAsync({ principalId: "tenant-cas", profileId: "main" });
    expect(loadedA?.metadata.version).toBe(1);
    expect(loadedB?.metadata.version).toBe(1);

    const v2 = await storeA.saveAsync({
      principalId: "tenant-cas",
      profileId: "main",
      data: sampleBundle("v2-from-node1"),
      allowedOrigins: ["https://app.example.test"],
      expectedVersion: 1,
    });
    expect(v2.version).toBe(2);

    try {
      await storeB.saveAsync({
        principalId: "tenant-cas",
        profileId: "main",
        data: sampleBundle("v2-from-node2"),
        allowedOrigins: ["https://app.example.test"],
        expectedVersion: 1,
      });
      throw new Error("expected ProfileVersionConflictError");
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileVersionConflictError);
      expect(error).toMatchObject({
        code: "PROFILE_VERSION_CONFLICT",
        principalId: "tenant-cas",
        profileId: "main",
        expectedVersion: 1,
        actualVersion: 2,
      });
    }

    // Exercise raw ETag CAS conflict directly via ArtifactProfileStorage (simulating true simultaneous read before write).
    const storage1 = new ArtifactProfileStorage(node1);
    const storage2 = new ArtifactProfileStorage(node2);
    const env1 = await storage1.get("tenant-cas", "main");
    const env2 = await storage2.get("tenant-cas", "main");
    expect(env1?.etag).toBeDefined();
    expect(env2?.etag).toBe(env1?.etag);

    await storage1.put(
      "tenant-cas",
      "main",
      { ...env1!.record, version: 3 },
      { expectedVersion: 2, ifMatchEtag: env1!.etag! },
    );

    try {
      await storage2.put(
        "tenant-cas",
        "main",
        { ...env2!.record, version: 3 },
        { expectedVersion: 2, ifMatchEtag: env2!.etag! },
      );
      throw new Error("expected stale ETag conflict");
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileVersionConflictError);
      expect(error).toMatchObject({ expectedVersion: 2, actualVersion: 3 });
    }

    // Calling put() with expectedVersion > 0 and omitted ifMatchEtag resolves ETag and enforces version match.
    await expect(
      storage2.put("tenant-cas", "main", { ...env2!.record, version: 3 }, { expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: "PROFILE_VERSION_CONFLICT", expectedVersion: 2, actualVersion: 3 });

    const newEtag = await storage2.put(
      "tenant-cas",
      "main",
      { ...env2!.record, version: 4 },
      { expectedVersion: 3 },
    );
    expect(typeof newEtag).toBe("string");

    // expectedVersion omitted with ifMatchEtag enforces ETag match; unconditional put overwrites.
    await expect(
      storage2.put("tenant-cas", "main", { ...env2!.record, version: 5 }, { ifMatchEtag: env1!.etag! }),
    ).rejects.toMatchObject({ code: "PROFILE_VERSION_CONFLICT", actualVersion: 4 });

    const unconditionalEtag = await storage2.put("tenant-cas", "main", { ...env2!.record, version: 5 });
    expect(typeof unconditionalEtag).toBe("string");
    expect((await storage1.get("tenant-cas", "main"))?.record.version).toBe(5);
  });

  test("concurrent create race with expectedVersion: 0 lets exactly one node win", async () => {
    const { node1, node2 } = makePair();
    const masterKey = generateProfileMasterKey();
    const stores = [
      new EncryptedProfileStore({ keyId: "k1", masterKey, artifactStore: node1 }),
      new EncryptedProfileStore({ keyId: "k1", masterKey, artifactStore: node2 }),
    ];

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, idx) =>
        stores[idx % 2]!.saveAsync({
          principalId: "tenant-race",
          profileId: "shared-profile",
          data: sampleBundle(`writer-${idx}`),
          allowedOrigins: ["https://app.example.test"],
          expectedVersion: 0,
        }),
      ),
    );

    const won = attempts.filter((r) => r.status === "fulfilled");
    const lost = attempts.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(7);
    for (const failure of lost) {
      expect(failure.reason).toBeInstanceOf(ProfileVersionConflictError);
      expect(failure.reason).toMatchObject({
        principalId: "tenant-race",
        profileId: "shared-profile",
        expectedVersion: 0,
        actualVersion: 1,
      });
    }
  });

  test("enforces cross-tenant isolation and rejects copied or corrupted payloads", async () => {
    const { node1, node2 } = makePair();
    const masterKey = generateProfileMasterKey();
    const storeA = new EncryptedProfileStore({ keyId: "k1", masterKey, artifactStore: node1 });
    const storeB = new EncryptedProfileStore({ keyId: "k1", masterKey, artifactStore: node2 });

    await storeA.saveAsync({
      principalId: "tenant-a",
      profileId: "default",
      data: sampleBundle("tenant-a-secret"),
      allowedOrigins: ["https://app.example.test"],
    });

    expect(await storeB.loadAsync({ principalId: "tenant-b", profileId: "default" })).toBeNull();
    expect(await storeB.getMetadataAsync("tenant-b", "default")).toBeNull();

    // Copy tenant-a's raw object verbatim into tenant-b's key -> rejected with tenant_mismatch.
    const keyA = profileArtifactKey("tenant-a", "default");
    const keyB = profileArtifactKey("tenant-b", "default");
    const objA = await node1.get(keyA);
    expect(objA).not.toBeNull();
    await node1.put(keyB, objA!.body, { contentType: "application/json" });

    await expect(storeB.loadAsync({ principalId: "tenant-b", profileId: "default" })).rejects.toMatchObject({
      code: "PROFILE_AUTH_FAILED",
      reason: "tenant_mismatch",
    });

    // Even if an attacker rewrites principalId inside the JSON envelope, AES-GCM AAD fails closed.
    const forged = {
      ...(JSON.parse(decoder.decode(objA!.body)) as Record<string, unknown>),
      principalId: "tenant-b",
    };
    await node1.put(keyB, encoder.encode(JSON.stringify(forged)), { contentType: "application/json" });
    await expect(storeB.loadAsync({ principalId: "tenant-b", profileId: "default" })).rejects.toMatchObject({
      code: "PROFILE_AUTH_FAILED",
      reason: "aad_or_tag_mismatch",
    });

    // Corrupted JSON and non-object JSON fail with invalid_ciphertext.
    const keyCorrupt = profileArtifactKey("tenant-c", "bad-json");
    await node1.put(keyCorrupt, encoder.encode("{not-json"), { contentType: "application/json" });
    await expect(storeB.loadAsync({ principalId: "tenant-c", profileId: "bad-json" })).rejects.toMatchObject({
      code: "PROFILE_AUTH_FAILED",
      reason: "invalid_ciphertext",
    });

    await node1.put(keyCorrupt, encoder.encode(JSON.stringify({ principalId: "tenant-c" })), {
      contentType: "application/json",
    });
    await expect(storeB.loadAsync({ principalId: "tenant-c", profileId: "bad-json" })).rejects.toMatchObject({
      code: "PROFILE_AUTH_FAILED",
      reason: "invalid_ciphertext",
    });
  });

  test("supports key rotation, TTL expiry, revocation wipe, and deletion across nodes", async () => {
    const { node1, node2 } = makePair();
    const keyV1 = generateProfileMasterKey();
    const keyV2 = generateProfileMasterKey();

    const storeNode1 = new EncryptedProfileStore({ keyId: "k1", masterKey: keyV1, artifactStore: node1 });
    const storeNode2 = new EncryptedProfileStore({
      keys: { k1: keyV1, k2: keyV2 },
      activeKeyId: "k2",
      artifactStore: node2,
    });

    const v1 = await storeNode1.saveAsync({
      principalId: "tenant-life",
      profileId: "acct",
      data: sampleBundle("c1"),
      allowedOrigins: ["https://app.example.test"],
      ttlMs: 5_000,
      nowMs: 10_000,
    });
    expect(v1.keyId).toBe("k1");
    expect(v1.expiresAtMs).toBe(15_000);

    // Expired check before rotation.
    await expect(
      storeNode2.loadAsync({ principalId: "tenant-life", profileId: "acct", nowMs: 15_001 }),
    ).rejects.toMatchObject({ code: "PROFILE_AUTH_FAILED", reason: "profile_expired" });

    // Node 2 decrypts k1 and re-saves with active key k2.
    const loadedV1 = await storeNode2.loadAsync({
      principalId: "tenant-life",
      profileId: "acct",
      nowMs: 12_000,
    });
    expect(loadedV1?.data.cookies[0]?.value).toBe("c1");

    const v2 = await storeNode2.saveAsync({
      principalId: "tenant-life",
      profileId: "acct",
      data: sampleBundle("c2"),
      allowedOrigins: ["https://app.example.test"],
      expectedVersion: 1,
      nowMs: 12_500,
    });
    expect(v2.keyId).toBe("k2");
    expect(v2.version).toBe(2);

    // Node 1 cannot decrypt k2 until it rotates in k2.
    await expect(
      storeNode1.loadAsync({ principalId: "tenant-life", profileId: "acct", nowMs: 13_000 }),
    ).rejects.toMatchObject({ code: "PROFILE_AUTH_FAILED", reason: "unknown_key_id" });

    storeNode1.rotateKey("k2", keyV2);
    const loadedV2 = await storeNode1.loadAsync({
      principalId: "tenant-life",
      profileId: "acct",
      nowMs: 13_000,
    });
    expect(loadedV2?.data.cookies[0]?.value).toBe("c2");

    // Revoke wipes ciphertext in the artifact store and blocks subsequent load/save.
    expect(await storeNode1.revokeAsync("tenant-life", "missing", 14_000)).toBeNull();
    const revokedMeta = await storeNode1.revokeAsync("tenant-life", "acct", 14_000);
    expect(revokedMeta).toMatchObject({
      principalId: "tenant-life",
      profileId: "acct",
      version: 2,
      revokedAtMs: 14_000,
    });

    const rawAfterRevoke = await node2.get(profileArtifactKey("tenant-life", "acct"));
    const parsedRevoked = JSON.parse(decoder.decode(rawAfterRevoke!.body)) as {
      iv: string;
      authTag: string;
      ciphertext: string;
      revokedAtMs: number;
    };
    expect(parsedRevoked.iv).toBe("");
    expect(parsedRevoked.authTag).toBe("");
    expect(parsedRevoked.ciphertext).toBe("");
    expect(parsedRevoked.revokedAtMs).toBe(14_000);

    await expect(
      storeNode2.loadAsync({ principalId: "tenant-life", profileId: "acct", nowMs: 14_001 }),
    ).rejects.toMatchObject({ code: "PROFILE_AUTH_FAILED", reason: "profile_revoked" });
    await expect(
      storeNode2.saveAsync({
        principalId: "tenant-life",
        profileId: "acct",
        data: sampleBundle("c3"),
        allowedOrigins: ["https://app.example.test"],
      }),
    ).rejects.toMatchObject({ code: "PROFILE_AUTH_FAILED", reason: "profile_revoked" });

    // Delete removes the profile cleanly.
    expect(await storeNode2.deleteAsync("tenant-life", "acct")).toBe(true);
    expect(await storeNode1.loadAsync({ principalId: "tenant-life", profileId: "acct" })).toBeNull();
    expect(await storeNode1.getMetadataAsync("tenant-life", "acct")).toBeNull();
    expect(await storeNode1.deleteAsync("tenant-life", "acct")).toBe(false);
  });
});

describe("EncryptedProfileStore sync/async compatibility and fail-loud guards", () => {
  test("sync-backed EncryptedProfileStore works seamlessly through all async methods", async () => {
    const fileDir = mkdtempSync(join(tmpRoot, "sync-file-"));
    const masterKey = generateProfileMasterKey();
    for (const store of [
      new EncryptedProfileStore({ keyId: "k1", masterKey }),
      new EncryptedProfileStore({ keyId: "k1", masterKey, storage: new FileProfileStorage(fileDir) }),
    ]) {
      const saved = await store.saveAsync({
        principalId: "tenant-sync",
        profileId: "p1",
        data: sampleBundle("sync-cookie"),
        allowedOrigins: ["https://app.example.test"],
        nowMs: 20_000,
      });
      expect(saved.version).toBe(1);

      const loaded = await store.loadAsync({
        principalId: "tenant-sync",
        profileId: "p1",
        nowMs: 20_100,
      });
      expect(loaded?.data.cookies[0]?.value).toBe("sync-cookie");
      expect(await store.getMetadataAsync("tenant-sync", "p1")).toEqual(saved);

      expect(await store.revokeAsync("tenant-sync", "absent", 20_200)).toBeNull();
      const revoked = await store.revokeAsync("tenant-sync", "p1", 20_200);
      expect(revoked).toMatchObject({ profileId: "p1", version: 1, revokedAtMs: 20_200 });
      await expect(
        store.loadAsync({ principalId: "tenant-sync", profileId: "p1", nowMs: 20_300 }),
      ).rejects.toBeInstanceOf(ProfileAuthError);

      expect(await store.deleteAsync("tenant-sync", "p1")).toBe(true);
      expect(await store.deleteAsync("tenant-sync", "p1")).toBe(false);
    }
  });

  test("calling sync methods on an artifactStore-backed store fails loudly", async () => {
    const masterKey = generateProfileMasterKey();
    const store = new EncryptedProfileStore({
      keyId: "k1",
      masterKey,
      artifactStore: new MemoryArtifactStore(),
    });
    const expectedMsg =
      "EncryptedProfileStore backed by an async ArtifactStore requires async methods (saveAsync/loadAsync/revokeAsync/deleteAsync)";

    expect(() =>
      store.save({
        principalId: "t",
        profileId: "p",
        data: sampleBundle("x"),
        allowedOrigins: ["https://app.example.test"],
      }),
    ).toThrow(expectedMsg);
    expect(() => store.load({ principalId: "t", profileId: "p" })).toThrow(expectedMsg);
    expect(() => store.getMetadata("t", "p")).toThrow(expectedMsg);
    expect(() => store.getEncryptedRecord("t", "p")).toThrow(expectedMsg);
    expect(() => store.revoke("t", "p")).toThrow(expectedMsg);
    expect(() => store.delete("t", "p")).toThrow(expectedMsg);
    expect(() =>
      store.importCookies({
        principalId: "t",
        profileId: "p",
        cookies: [],
        domains: ["app.example.test"],
      }),
    ).toThrow(expectedMsg);
    await expect(
      store.importFromChrome({
        principalId: "t",
        profileId: "p",
        fromChromeDir: join(tmpRoot, "unused-chrome"),
        domains: ["app.example.test"],
      }),
    ).rejects.toThrow(expectedMsg);
  });

  test("rejects conflicting storage option combinations", () => {
    const masterKey = generateProfileMasterKey();
    const mem = new MemoryArtifactStore();
    expect(
      () =>
        new EncryptedProfileStore({
          masterKey,
          artifactStore: mem,
          asyncStorage: new ArtifactProfileStorage(mem),
        }),
    ).toThrow(/cannot combine/);
    expect(
      () =>
        new EncryptedProfileStore({
          masterKey,
          artifactStore: mem,
          storage: new FileProfileStorage(mkdtempSync(join(tmpRoot, "conflict-"))),
        }),
    ).toThrow(/cannot combine/);
  });
});
