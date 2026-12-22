import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  type ActionStep,
  ActionUnknownAfterDispatchError,
  type CapturedApiExchange,
  ControlAuthError,
  LeaseExpiredError,
  type NetworkReceipt,
} from "@belljar/contracts";
import * as engineExports from "@belljar/engine";
import {
  CdpConnectionClosedError,
  type CdpTransport,
  createPipeTransport,
  HostEgressBroker,
  LocalLeaseProvider,
  QuietBrowserControl,
  QuietCdpClient,
} from "@belljar/engine";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import { exportApiSpec, inferJsonSchema, templatizePathname } from "../src/api-exporter.ts";
import { extractCdpBridge } from "../src/cdp-bridge.ts";
import { isTransportBreakError } from "../src/executor.ts";
import * as runtimeExports from "../src/index.ts";
import {
  createLiveViewServer,
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
  generateReceiptSigningKeyPair,
  LiveViewTokenStore,
  ProfileAuthError,
  ProfileVersionConflictError,
  ReceiptCleanCertificationError,
  replayApiEndpoint,
  signEvidenceReceipt,
  toWebMcpTools,
  verifyReceipt,
} from "../src/index.ts";
import { redactRecordHeaders, sanitizeJsonValue } from "../src/network-capture.ts";
import { buildProfileAad, MemoryProfileStorage, profileStorageKey } from "../src/profiles.ts";
import { canonicalJsonStringify } from "../src/receipts.ts";
import { RuntimeSession } from "../src/session.ts";
import {
  computeMyersLineDiff,
  estimateTokens,
  projectSnapshotQuery,
  SnapshotTracker,
} from "../src/snapshot.ts";

describe("packages/runtime pure primitives", () => {
  test("redactRecordHeaders and sanitizeJsonValue strip credentials and mark auth", () => {
    const { headers, redacted, hasAuthHeader } = redactRecordHeaders({
      Authorization: "Bearer secret-jwt",
      Cookie: "sid=abc123",
      "X-Api-Key": "sk_live_123",
      Accept: "application/json",
    });
    expect(hasAuthHeader).toBe(true);
    expect(headers.authorization).toBe("[REDACTED]");
    expect(headers.cookie).toBe("[REDACTED]");
    expect(headers["x-api-key"]).toBe("[REDACTED]");
    expect(headers.accept).toBe("application/json");
    expect(redacted.length).toBe(3);

    const fields = new Set<string>();
    const cleaned = sanitizeJsonValue(
      { user: "ada", password: "pw", nested: { access_token: "tok", count: 3 } },
      fields,
    ) as Record<string, unknown>;
    expect(cleaned.password).toBe("[REDACTED]");
    expect((cleaned.nested as Record<string, unknown>).access_token).toBe("[REDACTED]");
    expect((cleaned.nested as Record<string, unknown>).count).toBe(3);
    expect(fields.has("body:password")).toBe(true);
    expect(fields.has("body:access_token")).toBe(true);
  });

  test("templatizePathname, inferJsonSchema, and exportApiSpec merge endpoints cleanly", () => {
    expect(templatizePathname("/api/orders/1042")).toEqual({
      template: "/api/orders/{orderId}",
      params: ["orderId"],
    });
    expect(templatizePathname("/users/550e8400-e29b-41d4-a716-446655440000/profile")).toEqual({
      template: "/users/{userUuid}/profile",
      params: ["userUuid"],
    });

    const exchanges: CapturedApiExchange[] = [
      {
        requestId: "r1",
        method: "GET",
        url: "http://127.0.0.1:8080/api/items/101?lang=en",
        origin: "http://127.0.0.1:8080",
        pathname: "/api/items/101",
        queryParams: { lang: "en" },
        status: 200,
        contentType: "application/json",
        requestHeaders: { accept: "application/json", authorization: "[REDACTED]" },
        responseHeaders: { "content-type": "application/json" },
        responseBody: { id: 101, name: "Alpha", price: 10 },
        responseBytes: 42,
        durationMs: 4,
        authRequired: true,
        capturedAtMs: Date.now(),
      },
      {
        requestId: "r2",
        method: "GET",
        url: "http://127.0.0.1:8080/api/items/102",
        origin: "http://127.0.0.1:8080",
        pathname: "/api/items/102",
        queryParams: {},
        status: 200,
        contentType: "application/json",
        requestHeaders: { accept: "application/json" },
        responseHeaders: { "content-type": "application/json" },
        responseBody: { id: 102, name: "Beta", price: 20, tag: "new" },
        responseBytes: 50,
        durationMs: 5,
        authRequired: false,
        capturedAtMs: Date.now(),
      },
    ];

    const spec = exportApiSpec(exchanges, "http://127.0.0.1:8080/", ["header:authorization"]);
    expect(spec.endpoints.length).toBe(1);
    const ep = spec.endpoints[0]!;
    expect(ep.urlTemplate).toBe("http://127.0.0.1:8080/api/items/{itemId}");
    expect(ep.sampleCount).toBe(2);
    expect(ep.authRequired).toBe(true);
    expect(ep.replayHeaders.authorization).toBeUndefined();
    expect(ep.responseSchema.properties?.tag?.nullable).toBe(true);
    expect(inferJsonSchema([1, 2, 3])).toEqual({ type: "array", items: { type: "number" } });
    expect(estimateTokens("12345678")).toBe(2);
  });

  test("Ed25519 signed receipts verify offline, detect tampering, and refuse clean ok on 200-HTML / 401-API trap", () => {
    const keys = generateReceiptSigningKeyPair();
    const docReceipt: NetworkReceipt = {
      requestId: "req-doc",
      leaseId: "lease-1",
      generation: 2,
      method: "GET",
      url: "https://example.test/dashboard",
      origin: "https://example.test",
      host: "example.test",
      resourceType: "document",
      status: 200,
      allowed: true,
      bytesSent: 0,
      bytesReceived: 1200,
      startedAtMs: 100,
      durationMs: 12,
      requestHeaders: {},
      responseHeaders: { "content-type": "text/html" },
    };
    const okApi: NetworkReceipt = {
      ...docReceipt,
      requestId: "req-api-ok",
      url: "https://example.test/api/items",
      resourceType: "fetch",
      status: 200,
    };
    const unauthApi: NetworkReceipt = {
      ...docReceipt,
      requestId: "req-api-401",
      url: "https://example.test/api/portfolio",
      resourceType: "fetch",
      status: 401,
    };

    const cleanReceipt = signEvidenceReceipt({
      leaseId: "lease-1",
      generation: 2,
      principalId: "tenant-1",
      engineVersion: "159.0.8154.58",
      engineDigest: "sha256-chrome",
      sourceUrl: "https://example.test/dashboard",
      documentStatus: 200,
      networkReceipts: [docReceipt, okApi],
      records: [{ id: "101", name: "Item A", secretToken: "never-leak" }],
      privateKeyPem: keys.privateKeyPem,
      requireClean: true,
    });
    expect(cleanReceipt.payload.outcome).toBe("ok");
    expect(cleanReceipt.payload.certifiedClean).toBe(true);
    expect(JSON.stringify(cleanReceipt)).not.toContain("never-leak");
    expect(verifyReceipt(cleanReceipt, keys.publicKeyPem)).toEqual({ valid: true, errors: [] });

    // Tampering with extracted record data MUST fail offline verification
    const tampered = structuredClone(cleanReceipt);
    (tampered.payload.records[0]!.data as Record<string, unknown>).name = "Tampered";
    const tamperedCheck = verifyReceipt(tampered, keys.publicKeyPem);
    expect(tamperedCheck.valid).toBe(false);
    expect(tamperedCheck.errors.length).toBeGreaterThanOrEqual(2);

    // 200 HTML shell + 401 JSON API MUST refuse clean ok and surface not_authorized
    expect(() =>
      signEvidenceReceipt({
        leaseId: "lease-1",
        generation: 2,
        principalId: "tenant-1",
        engineVersion: "159.0.8154.58",
        engineDigest: "sha256-chrome",
        sourceUrl: "https://example.test/dashboard",
        documentStatus: 200,
        networkReceipts: [docReceipt, unauthApi],
        records: [],
        privateKeyPem: keys.privateKeyPem,
        requireClean: true,
      }),
    ).toThrow(ReceiptCleanCertificationError);

    const negativeReceipt = signEvidenceReceipt({
      leaseId: "lease-1",
      generation: 2,
      principalId: "tenant-1",
      engineVersion: "159.0.8154.58",
      engineDigest: "sha256-chrome",
      sourceUrl: "https://example.test/dashboard",
      documentStatus: 200,
      networkReceipts: [docReceipt, unauthApi],
      records: [],
      privateKeyPem: keys.privateKeyPem,
    });
    expect(negativeReceipt.payload.outcome).toBe("not_authorized");
    expect(negativeReceipt.payload.certifiedClean).toBe(false);
    expect(negativeReceipt.payload.backingFailures.length).toBe(1);
    expect(verifyReceipt(negativeReceipt, keys.publicKeyPem)).toEqual({ valid: true, errors: [] });

    // Partial failure (one 200 + one 401) surfaces source_partial
    const partialReceipt = signEvidenceReceipt({
      leaseId: "lease-1",
      generation: 2,
      principalId: "tenant-1",
      engineVersion: "159.0.8154.58",
      engineDigest: "sha256-chrome",
      sourceUrl: "https://example.test/dashboard",
      documentStatus: 200,
      networkReceipts: [docReceipt, okApi, unauthApi],
      records: [],
      privateKeyPem: keys.privateKeyPem,
    });
    expect(partialReceipt.payload.outcome).toBe("source_partial");
    expect(partialReceipt.payload.certifiedClean).toBe(false);

    // 429 rate-limited and 404 client-error backing calls MUST refuse clean certification!
    const rateLimitedApi: NetworkReceipt = {
      ...docReceipt,
      requestId: "req-api-429",
      url: "https://example.test/api/quotes",
      resourceType: "fetch",
      status: 429,
    };
    expect(() =>
      signEvidenceReceipt({
        leaseId: "lease-1",
        generation: 2,
        principalId: "tenant-1",
        engineVersion: "159.0.8154.58",
        engineDigest: "sha256-chrome",
        sourceUrl: "https://example.test/dashboard",
        documentStatus: 200,
        networkReceipts: [docReceipt, rateLimitedApi],
        records: [],
        privateKeyPem: keys.privateKeyPem,
        requireClean: true,
      }),
    ).toThrow(ReceiptCleanCertificationError);

    const rateLimitedReceipt = signEvidenceReceipt({
      leaseId: "lease-1",
      generation: 2,
      principalId: "tenant-1",
      engineVersion: "159.0.8154.58",
      engineDigest: "sha256-chrome",
      sourceUrl: "https://example.test/dashboard",
      documentStatus: 200,
      networkReceipts: [docReceipt, rateLimitedApi],
      records: [],
      privateKeyPem: keys.privateKeyPem,
    });
    expect(rateLimitedReceipt.payload.outcome).toBe("source_blocked");
    expect(rateLimitedReceipt.payload.certifiedClean).toBe(false);
    expect(verifyReceipt(rateLimitedReceipt, keys.publicKeyPem)).toEqual({ valid: true, errors: [] });

    const notFoundApi: NetworkReceipt = {
      ...docReceipt,
      requestId: "req-api-404",
      url: "https://example.test/api/missing",
      resourceType: "xhr",
      status: 404,
    };
    const notFoundReceipt = signEvidenceReceipt({
      leaseId: "lease-1",
      generation: 2,
      principalId: "tenant-1",
      engineVersion: "159.0.8154.58",
      engineDigest: "sha256-chrome",
      sourceUrl: "https://example.test/dashboard",
      documentStatus: 200,
      networkReceipts: [docReceipt, notFoundApi],
      records: [],
      privateKeyPem: keys.privateKeyPem,
    });
    expect(notFoundReceipt.payload.outcome).toBe("source_partial");
    expect(notFoundReceipt.payload.certifiedClean).toBe(false);

    // Unsettled in-flight backing API request MUST refuse clean certification!
    expect(() =>
      signEvidenceReceipt({
        leaseId: "lease-1",
        generation: 2,
        principalId: "tenant-1",
        engineVersion: "159.0.8154.58",
        engineDigest: "sha256-chrome",
        sourceUrl: "https://example.test/dashboard",
        documentStatus: 200,
        networkReceipts: [docReceipt],
        pendingApiRequests: [{ method: "GET", url: "https://example.test/api/slow" }],
        records: [],
        privateKeyPem: keys.privateKeyPem,
        requireClean: true,
      }),
    ).toThrow(ReceiptCleanCertificationError);

    // Records with undefined array elements must normalize to null and survive JSON round-trip!
    expect(canonicalJsonStringify([1, undefined, 3])).toBe("[1,null,3]");
    const sparseReceipt = signEvidenceReceipt({
      leaseId: "lease-1",
      generation: 2,
      principalId: "tenant-1",
      engineVersion: "159.0.8154.58",
      engineDigest: "sha256-chrome",
      sourceUrl: "https://example.test/dashboard",
      documentStatus: 200,
      networkReceipts: [docReceipt, okApi],
      records: [{ id: "sparse-1", values: [1, undefined, 3] }],
      privateKeyPem: keys.privateKeyPem,
      requireClean: true,
    });
    const roundTripped = JSON.parse(JSON.stringify(sparseReceipt)) as typeof sparseReceipt;
    expect(verifyReceipt(roundTripped, keys.publicKeyPem)).toEqual({ valid: true, errors: [] });
  });

  test("replayApiEndpoint preserves captured query parameters when substituting path params", async () => {
    let seenUrl = "";
    const srv = http.createServer((req, res) => {
      seenUrl = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ url: seenUrl }));
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;

    try {
      const spec = exportApiSpec(
        [
          {
            requestId: "r1",
            method: "GET",
            url: `${origin}/api/items/101?lang=en&format=compact`,
            origin,
            pathname: "/api/items/101",
            queryParams: { lang: "en", format: "compact" },
            status: 200,
            contentType: "application/json",
            requestHeaders: { accept: "application/json" },
            responseHeaders: { "content-type": "application/json" },
            responseBody: { ok: true },
            responseBytes: 12,
            durationMs: 2,
            authRequired: false,
            capturedAtMs: Date.now(),
          },
        ],
        `${origin}/`,
      );
      const ep = spec.endpoints[0]!;
      const egressPolicy = { allowLoopbackOrigins: [origin] };
      const replayed = await replayApiEndpoint<{ url: string }>(ep, {
        params: { itemId: "202" },
        egressPolicy,
      });
      expect(replayed.ok).toBe(true);
      expect(replayed.body.url).toBe("/api/items/202?lang=en&format=compact");

      const overridden = await replayApiEndpoint<{ url: string }>(ep, {
        params: { itemId: "303" },
        query: { format: "full" },
        egressPolicy,
      });
      expect(overridden.body.url).toBe("/api/items/303?lang=en&format=full");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  test("observer/read-only control removes public internal bridge symbols, hides raw CDP, rejects mutations & arbitrary JS, and fences post-revocation calls", async () => {
    // 1. Neither extractCdpBridge nor internal engine bridge/eval symbols are publicly exported.
    expect("extractCdpBridge" in runtimeExports).toBe(false);
    expect("INTERNAL_CONTROL_BRIDGE" in engineExports).toBe(false);
    expect("INTERNAL_EVALUATE_READ_ONLY" in engineExports).toBe(false);
    expect("getGuardedControlBridge" in engineExports).toBe(false);

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 15_000;
      const pending = await provider.acquire(
        {
          principalId: "p1a-principal",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-p1a",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease } = await provider.ready(pending);
      const obsTok = provider.issueControlToken(lease.leaseId, lease.generation, {
        role: "observer",
        capability: "read",
      });
      const obsCtrl = await provider.openControl(lease, "read", { token: obsTok.token });

      // 2. QuietBrowserControl must not expose raw cdp, public read-only eval, or ANY symbol backdoors.
      const ctrlObj = obsCtrl as unknown as Record<string, unknown>;
      expect(ctrlObj.cdp).toBeUndefined();
      expect(ctrlObj.evaluateReadOnlyInternal).toBeUndefined();
      expect(ctrlObj.evaluateReadOnly).toBeUndefined();
      expect(Object.getOwnPropertySymbols(obsCtrl)).toEqual([]);
      expect(Object.getOwnPropertySymbols(Object.getPrototypeOf(obsCtrl))).toEqual([]);
      await expect(obsCtrl.evaluateIsolated("document.title = 'mutated'")).rejects.toThrow(ControlAuthError);

      // 3. Even internal guarded bridge NEVER returns raw cdp or arbitrary evaluateReadOnly.
      const rawGuarded = getGuardedControlBridge(obsCtrl);
      expect(rawGuarded).not.toBeNull();
      const rawGuardedObj = rawGuarded as unknown as Record<string, unknown>;
      expect("cdp" in rawGuardedObj).toBe(false);
      expect("evaluateReadOnly" in rawGuardedObj).toBe(false);

      const bridge = extractCdpBridge(obsCtrl);
      expect(bridge).not.toBeNull();
      const bridgeObj = bridge as unknown as Record<string, unknown>;
      expect("cdp" in bridgeObj).toBe(false);
      expect("evaluateReadOnly" in bridgeObj).toBe(false);

      // Observer cannot invoke mutating CDP methods or target foreign sessions through the guarded bridge.
      expect(() => bridge!.send("Page.navigate", { url: "about:blank" })).toThrow(ControlAuthError);
      expect(() => bridge!.send("Input.dispatchMouseEvent", { type: "mousePressed" })).toThrow(
        ControlAuthError,
      );
      expect(() => bridge!.send("Runtime.evaluate", { expression: "document.title='x'" })).toThrow(
        ControlAuthError,
      );
      expect(() =>
        rawGuarded!.dispatchGuardedCdp("DOM.getDocument", undefined, {
          scope: "session",
          sessionId: "foreign-session-id",
        }),
      ).toThrow(ControlAuthError);

      // Fixed read-only snapshot probe still works for active observer.
      const runtimeSession = new RuntimeSession(obsCtrl);
      const snap = await runtimeSession.snapshot();
      expect(typeof snap.url).toBe("string");

      // 4. After token revocation, retained bridge cannot send read-only CDP, run probes, or attach listeners.
      expect(provider.revokeControlToken(lease.leaseId, obsTok.tokenId)).toBe(true);
      expect(() => bridge!.send("Browser.getVersion")).toThrow();
      expect(() => bridge!.sendBrowser("Browser.getVersion")).toThrow();
      expect(() => bridge!.runReadOnlyProbe({ kind: "page_location" })).toThrow();
      expect(() => bridge!.on("Network.requestWillBeSent", () => {})).toThrow();
      expect(() => bridge!.onAny("Browser.downloadWillBegin", () => {})).toThrow();

      await runtimeSession.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("EncryptedProfileStore enforces AES-256-GCM AAD binding, CAS version conflicts, TTL expiry, and revocation", () => {
    const keyV1 = generateProfileMasterKey();
    const keyV2 = generateProfileMasterKey();
    const store = new EncryptedProfileStore({ keyId: "k1", masterKey: keyV1 });

    expect(buildProfileAad("tenant-a", "crm", 1, ["https://b.test", "https://a.test"]).toString("utf8")).toBe(
      "tenant-a|crm|1|https://a.test,https://b.test",
    );

    const bundleV1 = {
      cookies: [{ name: "sid", value: "super_secret_cookie_v1", domain: "a.test", path: "/" }],
      origins: [{ origin: "https://a.test", localStorage: { auth: "jwt_secret_123" } }],
      savedAtMs: 1_000,
    };

    const meta1 = store.save({
      principalId: "tenant-a",
      profileId: "crm",
      data: bundleV1,
      allowedOrigins: ["https://a.test"],
      expectedVersion: 0,
      ttlMs: 60_000,
      nowMs: 1_000,
    });
    expect(meta1.version).toBe(1);
    expect(meta1.keyId).toBe("k1");
    expect(meta1.expiresAtMs).toBe(61_000);

    // At rest ciphertext MUST NOT contain plaintext secrets
    const rawRec = store.getEncryptedRecord("tenant-a", "crm");
    expect(rawRec).not.toBeNull();
    expect(JSON.stringify(rawRec)).not.toContain("super_secret_cookie_v1");
    expect(JSON.stringify(rawRec)).not.toContain("jwt_secret_123");
    expect(Buffer.from(rawRec!.iv, "base64").byteLength).toBe(12);
    expect(Buffer.from(rawRec!.authTag, "base64").byteLength).toBe(16);

    // Legitimate load decrypts cleanly
    const loaded1 = store.load({
      principalId: "tenant-a",
      profileId: "crm",
      allowedOrigins: ["https://a.test"],
      nowMs: 2_000,
    });
    expect(loaded1?.metadata.version).toBe(1);
    expect(loaded1?.data.cookies[0]?.value).toBe("super_secret_cookie_v1");
    expect(loaded1?.data.origins[0]?.localStorage.auth).toBe("jwt_secret_123");

    // Another tenant sees nothing under the same id, and decrypting A's record as B fails closed (AAD).
    expect(store.load({ principalId: "tenant-b", profileId: "crm", nowMs: 2_000 })).toBeNull();
    expect(() =>
      store.decryptRecord(rawRec!, {
        principalId: "tenant-b",
        profileId: "crm",
        allowedOrigins: ["https://a.test"],
        nowMs: 2_000,
      }),
    ).toThrow(ProfileAuthError);

    // Mismatched allowedOrigins AAD MUST fail closed
    expect(() =>
      store.load({
        principalId: "tenant-a",
        profileId: "crm",
        allowedOrigins: ["https://evil.test"],
        nowMs: 2_000,
      }),
    ).toThrow(ProfileAuthError);

    // Tampered ciphertext / authTag / version MUST fail closed
    const tamperedCipher = {
      ...rawRec!,
      ciphertext: Buffer.from("tampered-ciphertext-bytes").toString("base64"),
    };
    expect(() =>
      store.decryptRecord(tamperedCipher, {
        principalId: "tenant-a",
        profileId: "crm",
        allowedOrigins: ["https://a.test"],
        nowMs: 2_000,
      }),
    ).toThrow(ProfileAuthError);

    const tamperedVersion = { ...rawRec!, version: 99 };
    expect(() =>
      store.decryptRecord(tamperedVersion, {
        principalId: "tenant-a",
        profileId: "crm",
        allowedOrigins: ["https://a.test"],
        nowMs: 2_000,
      }),
    ).toThrow(ProfileAuthError);

    // Expired TTL MUST fail closed
    expect(() =>
      store.load({
        principalId: "tenant-a",
        profileId: "crm",
        allowedOrigins: ["https://a.test"],
        nowMs: 61_001,
      }),
    ).toThrow(ProfileAuthError);

    // Key rotation + CAS update succeeds at expectedVersion: 1, then stale writer at 1 fails with ProfileVersionConflictError
    store.rotateKey("k2", keyV2);
    const meta2 = store.save({
      principalId: "tenant-a",
      profileId: "crm",
      data: { ...bundleV1, savedAtMs: 3_000 },
      allowedOrigins: ["https://a.test"],
      expectedVersion: 1,
      nowMs: 3_000,
    });
    expect(meta2.version).toBe(2);
    expect(meta2.keyId).toBe("k2");

    expect(() =>
      store.save({
        principalId: "tenant-a",
        profileId: "crm",
        data: bundleV1,
        allowedOrigins: ["https://a.test"],
        expectedVersion: 1,
        nowMs: 4_000,
      }),
    ).toThrow(ProfileVersionConflictError);

    // Cross-tenant revoke/delete see nothing; owner revoke destroys ciphertext and blocks load
    expect(store.revoke("tenant-b", "crm")).toBe(false);
    expect(store.delete("tenant-b", "crm")).toBe(false);
    expect(store.revoke("tenant-a", "crm", 5_000)).toBe(true);
    expect(store.getEncryptedRecord("tenant-a", "crm")?.ciphertext).toBe("");
    expect(() => store.load({ principalId: "tenant-a", profileId: "crm", nowMs: 5_001 })).toThrow(
      ProfileAuthError,
    );
    expect(store.delete("tenant-a", "crm")).toBe(true);
    expect(store.load({ principalId: "tenant-a", profileId: "crm" })).toBeNull();
  });

  test("EncryptedProfileStore namespaces profile ids per principal; cross-namespace raw records fail closed", () => {
    const storage = new MemoryProfileStorage();
    const store = new EncryptedProfileStore({ keyId: "k1", masterKey: generateProfileMasterKey(), storage });
    const bundle = (secret: string) => ({
      cookies: [{ name: "sid", value: secret, domain: "a.test", path: "/" }],
      origins: [],
      savedAtMs: 1,
    });
    const save = (principalId: string, secret: string) =>
      store.save({
        principalId,
        profileId: "default",
        data: bundle(secret),
        allowedOrigins: ["https://a.test"],
        expectedVersion: 0,
      });

    // Both tenants own "default" independently, each at version 1.
    expect(save("tenant-a", "secret-a").version).toBe(1);
    expect(save("tenant-b", "secret-b").version).toBe(1);
    expect(store.load({ principalId: "tenant-a", profileId: "default" })?.data.cookies[0]?.value).toBe(
      "secret-a",
    );
    expect(store.load({ principalId: "tenant-b", profileId: "default" })?.data.cookies[0]?.value).toBe(
      "secret-b",
    );
    expect(store.getMetadata("tenant-b", "default")?.principalId).toBe("tenant-b");
    const keyA = profileStorageKey("tenant-a", "default");
    expect(keyA).not.toBe(profileStorageKey("tenant-b", "default"));
    expect(keyA).not.toContain("tenant-a");

    // A deleting its "default" leaves B's untouched.
    expect(store.delete("tenant-a", "default")).toBe(true);
    expect(store.load({ principalId: "tenant-b", profileId: "default" })?.data.cookies[0]?.value).toBe(
      "secret-b",
    );

    // Raw records copied (or relabeled) into another principal's namespace fail AAD authentication.
    const rawB = store.getEncryptedRecord("tenant-b", "default")!;
    storage.put(profileStorageKey("tenant-c", "default"), { ...rawB, principalId: "tenant-c" });
    expect(() => store.load({ principalId: "tenant-c", profileId: "default" })).toThrow(ProfileAuthError);
    storage.put(profileStorageKey("tenant-d", "default"), rawB);
    expect(() => store.load({ principalId: "tenant-d", profileId: "default" })).toThrow(ProfileAuthError);
    expect(() => save("tenant-d", "squat")).toThrow(ProfileAuthError);
  });

  test("LiveViewTokenStore and createLiveViewServer enforce hashed token separation, read-only SSE frames, and immediate stop on lease end", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 15_000;
      const pending = await provider.acquire(
        {
          principalId: "live-view-tenant",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 800, height: 600 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "lv-req-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const control = await provider.openControl(lease, "full", { token: controlToken.token });
      const tokenStore = new LiveViewTokenStore();
      const liveServer = await createLiveViewServer({
        control,
        lease,
        tokenStore,
        quality: 55,
        maxWidth: 640,
        maxHeight: 360,
      });

      const lvToken = tokenStore.issue(lease, 10_000);
      expect(lvToken.token.startsWith("pblv_")).toBe(true);
      expect(lvToken.tokenHash).not.toBe(lvToken.token);

      // Missing token & mutation control token rejected with 401; POST rejected with 405
      expect((await fetch(liveServer.streamUrl)).status).toBe(401);
      expect(
        (await fetch(liveServer.streamUrl, { headers: { authorization: `Bearer ${controlToken.token}` } }))
          .status,
      ).toBe(401);
      expect(
        (
          await fetch(liveServer.streamUrl, {
            method: "POST",
            headers: { authorization: `Bearer ${lvToken.token}` },
          })
        ).status,
      ).toBe(405);

      // Live-view token MUST NOT work on provider.openControl
      await expect(provider.openControl(lease, "read", { token: lvToken.token })).rejects.toThrow(
        ControlAuthError,
      );

      // Valid live-view token fetches valid JPEG frame!
      const frameRes = await fetch(liveServer.frameUrl, {
        headers: { authorization: `Bearer ${lvToken.token}` },
      });
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get("content-type")).toBe("image/jpeg");
      const jpeg = new Uint8Array(await frameRes.arrayBuffer());
      expect(jpeg.length).toBeGreaterThan(100);
      expect(jpeg[0]).toBe(0xff);
      expect(jpeg[1]).toBe(0xd8);
      expect(jpeg[2]).toBe(0xff);

      // Revoked live-view token returns 401
      expect(liveServer.revokeToken(lvToken.tokenId)).toBe(true);
      expect(
        (await fetch(liveServer.frameUrl, { headers: { authorization: `Bearer ${lvToken.token}` } })).status,
      ).toBe(401);

      // Ending lease immediately closes live-view server
      await provider.end(lease.leaseId, lease.generation, "completed");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(liveServer.isClosed).toBe(true);
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("revoking token or lease during an in-flight uncached /frame capture returns 401 without leaking JPEG bytes", async () => {
    const broker = await HostEgressBroker.start();
    let emitMessage: (payload: string) => void = () => {};
    let closed = false;
    let leaseActive = true;

    let pendingScreenshotId: number | null = null;
    let onScreenshotStarted: (() => void) | null = null;

    const fakeJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString(
      "base64",
    );

    const transport: CdpTransport = {
      send(payload: string) {
        const msg = JSON.parse(payload) as { id: number; method: string };
        if (msg.method === "Page.captureScreenshot") {
          pendingScreenshotId = msg.id;
          onScreenshotStarted?.();
          return;
        }
        queueMicrotask(() => {
          if (!closed) {
            emitMessage(JSON.stringify({ id: msg.id, result: {} }));
          }
        });
      },
      onMessage(handler) {
        emitMessage = handler;
      },
      onClose() {},
      close() {
        closed = true;
      },
    };

    const cdp = new QuietCdpClient(transport);
    const deadlineMs = Date.now() + 20_000;
    const leaseRef = {
      leaseId: "lease-live-frame",
      generation: 1,
      principalId: "live-frame-tenant",
      deadlineMs,
    };

    const control = await QuietBrowserControl.attach({
      leaseId: leaseRef.leaseId,
      principalId: leaseRef.principalId,
      generation: leaseRef.generation,
      capability: "read",
      role: "observer",
      deadlineMs,
      cdp,
      sessionId: "sid-live-frame",
      preEnabled: true,
      broker,
      egressPolicy: {},
      readiness: {
        leaseId: leaseRef.leaseId,
        generation: 1,
        bootMode: "cold_spawn",
        isolationClass: "process_single_use",
        engineVersion: "159.0.8154.58",
        engineDigest: "sha256:test",
        reboundAtMs: Date.now(),
        phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 1 },
      },
      assertActive: () => {
        if (!leaseActive) {
          throw new Error("lease inactive");
        }
      },
    });

    const tokenStore = new LiveViewTokenStore();
    const liveServer = await createLiveViewServer({
      control,
      lease: leaseRef,
      tokenStore,
    });

    try {
      // Case 1: Token revoked while uncached Page.captureScreenshot is in flight.
      const tok1 = liveServer.issueToken(10_000);
      const started1 = new Promise<void>((resolve) => {
        onScreenshotStarted = resolve;
      });
      const req1 = fetch(liveServer.frameUrl, {
        headers: { authorization: `Bearer ${tok1.token}` },
      });
      await started1;
      expect(pendingScreenshotId).not.toBeNull();
      expect(liveServer.revokeToken(tok1.tokenId)).toBe(true);

      // Now complete the in-flight screenshot with valid JPEG data.
      emitMessage(JSON.stringify({ id: pendingScreenshotId, result: { data: fakeJpegBase64 } }));
      pendingScreenshotId = null;

      const res1 = await req1;
      expect(res1.status).toBe(401);
      expect(res1.headers.get("content-type")).toContain("application/json");
      const body1 = (await res1.json()) as { reason?: string };
      expect(body1.reason).toBe("token_revoked");

      // Case 2: Lease becomes inactive while uncached Page.captureScreenshot is in flight on a fresh server.
      await liveServer.close();
      const liveServer2 = await createLiveViewServer({
        control,
        lease: leaseRef,
        tokenStore,
      });
      try {
        const tok2 = liveServer2.issueToken(10_000);
        const started2 = new Promise<void>((resolve) => {
          onScreenshotStarted = resolve;
        });
        const req2 = fetch(liveServer2.frameUrl, {
          headers: { authorization: `Bearer ${tok2.token}` },
        });
        await started2;
        leaseActive = false;
        emitMessage(JSON.stringify({ id: pendingScreenshotId, result: { data: fakeJpegBase64 } }));
        pendingScreenshotId = null;

        const res2 = await req2;
        expect(res2.status).toBe(401);
        const body2 = (await res2.json()) as { reason?: string };
        expect(body2.reason).toBe("lease_inactive");
      } finally {
        await liveServer2.close();
      }
    } finally {
      await liveServer.close();
      await control.close();
      cdp.close();
      await broker.close();
    }
  });

  test("computeMyersLineDiff, projectSnapshotQuery, and SnapshotTracker produce exact +/-/~ diffs with auto-fallback and honest token accounting", () => {
    const baseLines = [
      'page "Dashboard" (https://app.test/)',
      "  main[workspace]",
      '    h1 "Fleet Overview"',
      '    textbox @e1 "Search" [val=""]',
      '    button @e2 "Refresh"',
      ...Array.from({ length: 20 }, (_, i) => `    text "Node ${i + 1}: healthy"`),
    ];
    const nextLines = [...baseLines];
    nextLines[3] = '    textbox @e1 "Search" [val="alpha"]';
    nextLines.push('    text "Alert: deploy complete"');
    nextLines.splice(10, 1);

    const diff = computeMyersLineDiff(baseLines, nextLines, 2, 1);
    expect(diff.changed).toBe(true);
    expect(diff.text).not.toBeNull();
    expect(diff.text!).toContain('~     textbox @e1 "Search" [val="alpha"]');
    expect(diff.text!).toContain('+     text "Alert: deploy complete"');
    expect(diff.text!).toContain('-     text "Node 6: healthy"');

    const tracker = new SnapshotTracker();
    const raw1 = {
      url: "https://app.test/",
      title: "Dashboard",
      lines: baseLines,
      nodes: {
        "@e1": { ref: "@e1", role: "textbox", tag: "input", name: "Search" },
        "@e2": { ref: "@e2", role: "button", tag: "button", name: "Refresh" },
      },
      nodeCount: baseLines.length,
      interactiveCount: 2,
      webMcpTools: [],
    };
    const snap1 = tracker.finalize(raw1, "target-1", {}, tracker.nextSnapshotId(), 4, 100);
    expect(snap1.snapshotId).toBe(1);
    expect(snap1.diffMode).toBe("full");
    expect(snap1.savedTokens).toBe(0);

    const snap2 = tracker.finalize(
      { ...raw1, lines: nextLines },
      "target-1",
      { diff: true },
      tracker.nextSnapshotId(),
      4,
      200,
    );
    expect(snap2.snapshotId).toBe(2);
    expect(snap2.diffMode).toBe("diff");
    expect(snap2.estimatedTokens).toBeLessThan(snap1.estimatedTokens * 0.4);
    expect(snap2.savedTokens).toBe(estimateTokens(nextLines.join("\n")) - snap2.estimatedTokens);

    // Completely replaced tree where diff would be longer than full MUST auto-fallback to full!
    const completelyDifferent = [
      'page "Other" (https://app.test/other)',
      '  h1 "Brand New Page"',
      '  button @e1 "Continue"',
    ];
    const snapFallback = tracker.finalize(
      { ...raw1, lines: completelyDifferent },
      "target-1",
      { diff: true },
      tracker.nextSnapshotId(),
      4,
      300,
    );
    expect(snapFallback.diffMode).toBe("full");
    expect(snapFallback.savedTokens).toBe(0);

    // resetDiff forces full even when unchanged
    const snapReset = tracker.finalize(
      { ...raw1, lines: completelyDifferent },
      "target-1",
      { resetDiff: true },
      tracker.nextSnapshotId(),
      4,
      400,
    );
    expect(snapReset.diffMode).toBe("full");
    expect(snapReset.savedTokens).toBe(0);

    // Query projection preserves ancestors + bounded descendants and filters nodes
    const projected = projectSnapshotQuery(baseLines, raw1.nodes, "Refresh");
    expect(projected.lines[0]).toContain('page "Dashboard"');
    expect(projected.lines.some((l) => l.includes("main[workspace]"))).toBe(true);
    expect(projected.lines.some((l) => l.includes('button @e2 "Refresh"'))).toBe(true);
    expect(projected.lines.some((l) => l.includes("Node 15"))).toBe(false);
    expect(Object.keys(projected.nodes)).toEqual(["@e2"]);
  });

  test("ExportedApiSpec.toWebMcpTools() projects endpoints to unified WebMCP schemas without polluting JSON output", () => {
    const spec = exportApiSpec(
      [
        {
          requestId: "w1",
          method: "POST",
          url: "https://api.belljar.test/v1/orders/42?dryRun=true",
          origin: "https://api.belljar.test",
          pathname: "/v1/orders/42",
          queryParams: { dryRun: "true" },
          status: 201,
          contentType: "application/json",
          requestHeaders: { accept: "application/json", authorization: "[REDACTED]" },
          responseHeaders: { "content-type": "application/json" },
          requestBody: { sku: "pro-1", quantity: 3 },
          responseBody: { ok: true },
          responseBytes: 11,
          durationMs: 5,
          authRequired: true,
          capturedAtMs: Date.now(),
        },
      ],
      "https://api.belljar.test/",
    );

    expect(typeof spec.toWebMcpTools).toBe("function");
    const viaMethod = spec.toWebMcpTools!();
    const viaStandalone = toWebMcpTools(spec);
    expect(viaMethod).toEqual(viaStandalone);
    expect(viaMethod.length).toBe(1);
    const tool = viaMethod[0]!;
    expect(tool.name).toBe("post_v1_orders_by_order_id");
    expect(tool.source).toBe("exported_api");
    expect(tool.readOnlyHint).toBe(false);
    expect(tool.inputSchema.properties?.orderId?.type).toBe("string");
    expect(tool.inputSchema.properties?.dryRun?.type).toBe("string");
    expect(tool.inputSchema.properties?.sku?.type).toBe("string");
    expect(tool.inputSchema.properties?.quantity?.type).toBe("number");
    expect(tool.inputSchema.required).toEqual(["orderId", "quantity", "sku"]);
    // Non-enumerable method never alters JSON serialization
    expect(Object.keys(JSON.parse(JSON.stringify(spec)) as Record<string, unknown>)).not.toContain(
      "toWebMcpTools",
    );
  });

  test("isolated-world pristine getters resist hostile main-world prototype tampering and leave zero main-world Symbol leaks", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><meta charset="utf-8"><title>Hostile Prototype Page</title></head>
          <body>
            <button id="real-btn" aria-label="Real Secure Action" type="button">Real Button</button>
            <script>
              // Hostile page attempts to poison DOM getters in main world to spoof or break snapshots!
              Element.prototype.getAttribute = function () { return "POISONED_ATTR"; };
              Object.defineProperty(Node.prototype, "textContent", {
                get: function () { return "POISONED_TEXT"; },
                configurable: true,
              });
              Element.prototype.getBoundingClientRect = function () {
                return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
              };
            </script>
          </body>
        </html>`);
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 15_000;
      const pending = await provider.acquire(
        {
          principalId: "pristine-proto-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-pristine",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });
      const session = new RuntimeSession(ctrl);
      try {
        await session.goto(`${origin}/`, { waitUntil: "load" });
        const snap = await session.snapshot();
        const btn = Object.values(snap.nodes).find((n) => n.role === "button");
        expect(btn).toBeDefined();
        expect(btn!.name).toBe("Real Secure Action");
        expect(btn!.name).not.toContain("POISONED");
        expect(btn!.rect!.width).toBeGreaterThan(0);
        expect(btn!.rect!.height).toBeGreaterThan(0);

        // Verify zero Symbol/property leaks into main world via a main-world script check
        const bridge = extractCdpBridge(ctrl)!;
        const mainWorldCheck = await bridge.send<{
          result?: { value?: { symbols: number; keys: string[] } };
        }>("Runtime.evaluate", {
          expression: `(() => {
              const btn = document.getElementById("real-btn");
              return {
                symbols: Object.getOwnPropertySymbols(btn).length,
                keys: Object.keys(window).filter((k) => k.includes("belljar")),
              };
            })()`,
          returnByValue: true,
        });
        expect(mainWorldCheck.result?.value).toEqual({ symbols: 0, keys: [] });
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("FileProfileStorage persists AES-256-GCM ciphertext on disk (0o600) and decrypts across fresh EncryptedProfileStore instances", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-profile-file-"));
    try {
      const masterKey = generateProfileMasterKey();
      const store1 = new EncryptedProfileStore({
        keyId: "disk-k1",
        masterKey,
        storage: new FileProfileStorage(dir),
      });

      const savedMeta = store1.save({
        principalId: "tenant-disk",
        profileId: "login-session",
        allowedOrigins: ["https://app.example.test"],
        data: {
          cookies: [
            {
              name: "sid",
              value: "super_secret_disk_cookie_999",
              domain: "app.example.test",
              path: "/",
              httpOnly: true,
              secure: true,
            },
          ],
          origins: [
            {
              origin: "https://app.example.test",
              localStorage: { auth_token: "super_secret_disk_ls_888" },
            },
          ],
          savedAtMs: Date.now(),
        },
      });
      expect(savedMeta.version).toBe(1);

      const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
      expect(files.length).toBe(1);
      const diskPath = join(dir, files[0]!);
      const rawDisk = readFileSync(diskPath, "utf8");
      expect(rawDisk).not.toContain("super_secret_disk_cookie_999");
      expect(rawDisk).not.toContain("super_secret_disk_ls_888");
      if (process.platform !== "win32") {
        expect(statSync(diskPath).mode & 0o777).toBe(0o600);
      }

      // Brand-new store instance (simulating process restart) decrypts cleanly
      const store2 = new EncryptedProfileStore({
        keyId: "disk-k1",
        masterKey,
        storage: new FileProfileStorage(dir),
      });
      const loaded = store2.load({
        principalId: "tenant-disk",
        profileId: "login-session",
        allowedOrigins: ["https://app.example.test"],
      });
      expect(loaded).not.toBeNull();
      expect(loaded!.metadata.version).toBe(1);
      expect(loaded!.data.cookies[0]?.value).toBe("super_secret_disk_cookie_999");
      expect(loaded!.data.origins[0]?.localStorage.auth_token).toBe("super_secret_disk_ls_888");

      // CAS conflict across restarted store fails closed
      expect(() =>
        store2.save({
          principalId: "tenant-disk",
          profileId: "login-session",
          allowedOrigins: ["https://app.example.test"],
          expectedVersion: 0,
          data: { cookies: [], origins: [], savedAtMs: Date.now() },
        }),
      ).toThrow(ProfileVersionConflictError);

      // One that signs nobody in is refused, and does not take the place of one that does.
      const app = "https://app.example.test";
      for (const [profileId, localStorage, allowed, reason] of [
        ["login-session", { a: "1" }, app, "empty"],
        ["nothing", {}, app, "empty"],
        ["partial", { a: "1" }, "app.example.test:443", "invalid_origin"],
      ] as Array<[string, Record<string, string>, string, string]>) {
        const data = { cookies: [], origins: [{ origin: app, localStorage }], savedAtMs: Date.now() };
        expect(() =>
          store2.save({ principalId: "tenant-disk", profileId, allowedOrigins: [allowed], data }),
        ).toThrow(expect.objectContaining({ reason }));
      }
      expect(store2.load({ principalId: "tenant-disk", profileId: "nothing" })).toBeNull();

      // Another tenant's namespace is empty; a record copied into it fails closed (AAD)
      expect(store2.load({ principalId: "tenant-other", profileId: "login-session" })).toBeNull();
      const copied = new FileProfileStorage(dir);
      copied.put(
        profileStorageKey("tenant-other", "login-session"),
        store2.getEncryptedRecord("tenant-disk", "login-session")!,
      );
      expect(() =>
        store2.load({
          principalId: "tenant-other",
          profileId: "login-session",
          allowedOrigins: ["https://app.example.test"],
        }),
      ).toThrow(ProfileAuthError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detectHandoff catches DataDome interstitials and HTTP 403/429 security blocks; cross-doc click settles <500ms; unknown op is refused", async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/datadome") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><head><title>news.example</title><script>window.dd={host:"geo.captcha-delivery.com"};</script></head><body><iframe src="about:blank" data-vendor="datadome" class="datadome-frame"></iframe></body></html>',
        );
        return;
      }
      if (req.url === "/datadome-ddjs") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><head><title>site.example</title><script src="/dd.js"></script></head><body></body></html>',
        );
        return;
      }
      if (req.url === "/reddit-403") {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><html><head><title></title></head><body><h1>Whoops</h1><p>You've been blocked by network security.</p></body></html>",
        );
        return;
      }
      if (req.url === "/rate-429") {
        res.writeHead(429, { "content-type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><html><head><title>Error</title></head><body><p>Too many requests from this IP.</p></body></html>",
        );
        return;
      }
      if (req.url === "/page1") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><head><title>Page 1</title></head><body><a id="next-link" href="/page2">Go to Page 2</a></body></html>',
        );
        return;
      }
      if (req.url === "/page2") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><head><title>Page 2</title></head><body><h1>Arrived Page 2</h1><img src="/slow-beacon" width="1" height="1" /></body></html>',
        );
        return;
      }
      if (req.url === "/slow-beacon") {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "image/gif" });
            res.end();
          }
        }, 3_500);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>ok</body></html>");
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 25_000;
      const pending = await provider.acquire(
        {
          principalId: "runtime-handoff-nav-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-handoff-nav-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });
      const session = new RuntimeSession(ctrl);
      try {
        // 1. DataDome empty-body frame detection
        await session.goto(`${origin}/datadome`, { waitUntil: "load" });
        const ddDetect = await session.detectHandoff();
        expect(ddDetect.needed).toBe(true);
        expect(ddDetect.kind).toBe("datadome_challenge");
        expect(ddDetect.reason).toBe("interactive_challenge");
        expect(ddDetect.outcome).toBe("interactive_challenge");

        // 2. DataDome dd.js script detection
        await session.goto(`${origin}/datadome-ddjs`, { waitUntil: "load" });
        const ddJsDetect = await session.detectHandoff();
        expect(ddJsDetect.needed).toBe(true);
        expect(ddJsDetect.kind).toBe("datadome_challenge");

        // 3. HTTP 403 network security block detection
        await session.goto(`${origin}/reddit-403`, { waitUntil: "load" });
        const block403 = await session.detectHandoff();
        expect(block403.needed).toBe(true);
        expect(block403.kind).toBe("http_security_block");
        expect(block403.reason).toBe("security_block");
        expect(block403.outcome).toBe("source_blocked");

        // 4. HTTP 429 rate-limit detection
        await session.goto(`${origin}/rate-429`, { waitUntil: "load" });
        const block429 = await session.detectHandoff();
        expect(block429.needed).toBe(true);
        expect(block429.kind).toBe("rate_limited");
        expect(block429.reason).toBe("security_block");
        expect(block429.outcome).toBe("source_blocked");

        // 5. Cross-document click navigation settles cleanly well below 4,000ms settleMaxMs
        await session.goto(`${origin}/page1`, { waitUntil: "load" });
        const snap = await session.snapshot({ diff: false });
        const nextLink = snap.find({ role: "link", name: "Go to Page 2" });
        expect(nextLink).toBeDefined();

        const tNavStart = performance.now();
        const clickReceipt = await session.act({ op: "click", target: nextLink! }, { settleMaxMs: 4_000 });
        const navElapsedMs = performance.now() - tNavStart;
        expect(clickReceipt.ok).toBe(true);
        expect(clickReceipt.effect).toBe("confirmed");
        expect(clickReceipt.url).toContain("/page2");
        expect(navElapsedMs).toBeLessThan(500);
        expect(clickReceipt.settledMs ?? 0).toBeLessThan(500);

        // 6. Unknown / missing op is deterministically refused with reason "unsupported_op"
        const missingOpRes = await session.run([{ type: "click", target: "@e1" } as unknown as ActionStep]);
        expect(missingOpRes.ok).toBe(false);
        expect(missingOpRes.outcome).toBe("action_failed");
        expect(missingOpRes.steps[0]?.ok).toBe(false);
        expect(missingOpRes.steps[0]?.effect).toBe("refused");
        expect(missingOpRes.steps[0]?.evidence?.reason).toBe("unsupported_op");

        const bogusOpRes = await session.act({ op: "teleport" } as unknown as ActionStep);
        expect(bogusOpRes.ok).toBe(false);
        expect(bogusOpRes.effect).toBe("refused");
        expect(bogusOpRes.evidence.reason).toBe("unsupported_op");
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("FileProfileStorage enforces cross-instance & cross-process atomic CAS, recovers stale locks, and leaves zero .tmp-* files on failed writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-profile-cas-"));
    try {
      const masterKey = generateProfileMasterKey();
      const storeA = new EncryptedProfileStore({
        keyId: "k1",
        masterKey,
        storage: new FileProfileStorage(dir),
      });
      const storeB = new EncryptedProfileStore({
        keyId: "k1",
        masterKey,
        storage: new FileProfileStorage(dir),
      });

      // 1. Two instances sharing a directory reject stale expectedVersion and cross-principal writes
      const saved1 = storeA.save({
        principalId: "tenant-a",
        profileId: "shared-key",
        allowedOrigins: ["https://app.example.test"],
        expectedVersion: 0,
        data: {
          cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }],
          origins: [],
          savedAtMs: 1,
        },
      });
      expect(saved1.version).toBe(1);

      expect(() =>
        storeB.save({
          principalId: "tenant-a",
          profileId: "shared-key",
          allowedOrigins: ["https://app.example.test"],
          expectedVersion: 0,
          data: {
            cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }],
            origins: [],
            savedAtMs: 2,
          },
        }),
      ).toThrow(ProfileVersionConflictError);

      // Another principal gets its own "shared-key" in the same directory.
      expect(
        storeB.save({
          principalId: "tenant-b",
          profileId: "shared-key",
          allowedOrigins: ["https://app.example.test"],
          expectedVersion: 0,
          data: {
            cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }],
            origins: [],
            savedAtMs: 3,
          },
        }).version,
      ).toBe(1);

      // 2. Real two-process concurrent CAS race on absent record: strictly ONE succeeds, the other gets conflict/tenant_mismatch
      const profilesModulePath = join(import.meta.dir, "../src/profiles.ts");
      const raceScript = `
        import { FileProfileStorage } from ${JSON.stringify(profilesModulePath)};
        const dir = process.env.BELLJAR_RACE_DIR;
        const principal = process.env.BELLJAR_RACE_PRINCIPAL;
        const storage = new FileProfileStorage(dir);
        const rec = {
          principalId: principal,
          profileId: "race-profile",
          version: 1,
          keyId: "k1",
          algorithm: "aes-256-gcm",
          allowedOrigins: ["https://race.example"],
          iv: "AAAAAAAAAAAAAAAA",
          authTag: "AAAAAAAAAAAAAAAAAAAAAA==",
          ciphertext: "AAAA",
          createdAtMs: 1,
          updatedAtMs: 1,
        };
        try {
          storage.put("race-profile", rec, 0);
          console.log("OK:" + principal);
        } catch (err) {
          console.log("ERR:" + (err?.code || err?.message));
        }
      `;
      const p1 = Bun.spawn([process.execPath, "-e", raceScript], {
        env: { ...process.env, BELLJAR_RACE_DIR: dir, BELLJAR_RACE_PRINCIPAL: "proc-alpha" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const p2 = Bun.spawn([process.execPath, "-e", raceScript], {
        env: { ...process.env, BELLJAR_RACE_DIR: dir, BELLJAR_RACE_PRINCIPAL: "proc-beta" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out1, out2] = await Promise.all([
        new Response(p1.stdout).text(),
        new Response(p2.stdout).text(),
      ]);
      await Promise.all([p1.exited, p2.exited]);
      const outcomes = [out1.trim(), out2.trim()];
      expect(outcomes.filter((o) => o.startsWith("OK:")).length).toBe(1);
      expect(outcomes.filter((o) => o.startsWith("ERR:")).length).toBe(1);

      // 3. Stale lockfile from a dead PID is recovered automatically
      const nsA = profileStorageKey("tenant-a", "shared-key").slice(0, 32);
      const lockFile = join(
        dir,
        `${readdirSync(dir).find((f) => f.startsWith(nsA) && f.endsWith(".json"))!}.lock`,
      );
      writeFileSync(lockFile, JSON.stringify({ pid: 999_999, acquiredAtMs: Date.now() - 60_000 }), "utf8");
      const saved2 = storeA.save({
        principalId: "tenant-a",
        profileId: "shared-key",
        allowedOrigins: ["https://app.example.test"],
        expectedVersion: 1,
        data: {
          cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }],
          origins: [],
          savedAtMs: 4,
        },
      });
      expect(saved2.version).toBe(2);

      // 4. Failed rename MUST clean up temp file so ZERO .tmp-* files remain
      const failDir = mkdtempSync(join(tmpdir(), "belljar-profile-tmpfail-"));
      try {
        const storage = new FileProfileStorage(failDir);
        // Pre-create a directory at the exact target file path so renameSync fails with EISDIR
        const probeStore = new EncryptedProfileStore({ keyId: "k1", masterKey, storage });
        probeStore.save({
          principalId: "tenant-fail",
          profileId: "fail-key",
          allowedOrigins: ["https://fail.example"],
          data: {
            cookies: [{ name: "login", value: "x", domain: "example.com", path: "/" }],
            origins: [],
            savedAtMs: 1,
          },
        });
        const targetFile = join(failDir, readdirSync(failDir).find((f) => f.endsWith(".json"))!);
        rmSync(targetFile);
        mkdirSync(targetFile);

        expect(() =>
          storage.put(
            profileStorageKey("tenant-fail", "fail-key"),
            {
              principalId: "tenant-fail",
              profileId: "fail-key",
              version: 1,
              keyId: "k1",
              algorithm: "aes-256-gcm",
              allowedOrigins: ["https://fail.example"],
              iv: "AAAAAAAAAAAAAAAA",
              authTag: "AAAAAAAAAAAAAAAAAAAAAA==",
              ciphertext: "AAAA",
              createdAtMs: 1,
              updatedAtMs: 1,
            },
            0,
          ),
        ).toThrow();
        const residue = readdirSync(failDir).filter((f) => f.startsWith(".tmp-") || f.endsWith(".lock"));
        expect(residue).toEqual([]);
      } finally {
        rmSync(failDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FileProfileStorage never evicts a live owner beyond staleLockMs and ownership-checked release never unlinks another holder's lock (A/B/C)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-profile-lock-abc-"));
    const sampleRecord = (principalId: string, profileId: string, version: number) => ({
      principalId,
      profileId,
      version,
      keyId: "k1",
      algorithm: "aes-256-gcm" as const,
      allowedOrigins: ["https://lock.example"],
      iv: "AAAAAAAAAAAAAAAA",
      authTag: "AAAAAAAAAAAAAAAAAAAAAA==",
      ciphertext: "AAAA",
      createdAtMs: 1,
      updatedAtMs: 1,
    });

    try {
      const seedStorage = new FileProfileStorage(dir, { staleLockMs: 50, lockTimeoutMs: 500 });
      seedStorage.put("live-owner-key", sampleRecord("tenant-a", "live-owner-key", 1), 0);
      const profileFile = readdirSync(dir).find(
        (f) => f.startsWith("live-owner-key-") && f.endsWith(".json"),
      )!;
      const lockFile = join(dir, `${profileFile}.lock`);

      // (i) Live owner A holds lock far longer than staleLockMs (50ms) -> contender B MUST NOT evict A
      const liveChild = Bun.spawn(
        [process.execPath, "-e", "console.log('ready'); setTimeout(() => {}, 10000);"],
        { stdout: "pipe", stderr: "pipe" },
      );
      try {
        const reader = liveChild.stdout.getReader();
        await reader.read();
        reader.releaseLock();

        writeFileSync(
          lockFile,
          JSON.stringify({
            token: "owner-a-live-token",
            pid: liveChild.pid,
            createdAtMs: Date.now(),
          }),
          { encoding: "utf8", mode: 0o600 },
        );
        const oldDate = new Date(Date.now() - 10_000);
        utimesSync(lockFile, oldDate, oldDate);

        const contenderB = new FileProfileStorage(dir, { staleLockMs: 50, lockTimeoutMs: 120 });
        expect(() =>
          contenderB.put("live-owner-key", sampleRecord("tenant-a", "live-owner-key", 2), 1),
        ).toThrow(/Timed out acquiring FileProfileStorage lock/);

        // Live owner A's lockfile must remain untouched
        expect(existsSync(lockFile)).toBe(true);
        const remainingLock = JSON.parse(readFileSync(lockFile, "utf8")) as { token: string; pid: number };
        expect(remainingLock.token).toBe("owner-a-live-token");
        expect(remainingLock.pid).toBe(liveChild.pid);
      } finally {
        liveChild.kill("SIGKILL");
        await liveChild.exited;
      }

      // Once owner A dies (ESRCH), contender B recovers the dead-PID lock cleanly
      const contenderBAfterDeath = new FileProfileStorage(dir, { staleLockMs: 50, lockTimeoutMs: 1_000 });
      contenderBAfterDeath.put("live-owner-key", sampleRecord("tenant-a", "live-owner-key", 2), 1);
      expect(contenderBAfterDeath.get("live-owner-key")?.version).toBe(2);

      // (ii) Ownership-checked release (A/B/C): owner A releasing MUST NEVER delete holder B's lock, so C stays blocked
      class LockSwapProbeStorage extends FileProfileStorage {
        onGetInsideLock?: () => void;
        override get(key: string) {
          this.onGetInsideLock?.();
          return super.get(key);
        }
      }

      const ownerA = new LockSwapProbeStorage(dir, { staleLockMs: 50, lockTimeoutMs: 500 });
      let swapped = false;
      ownerA.onGetInsideLock = () => {
        if (swapped) return;
        swapped = true;
        // Simulate holder B now owning lockFile with a distinct token & inode
        unlinkSync(lockFile);
        writeFileSync(
          lockFile,
          JSON.stringify({ token: "holder-b-token", pid: process.pid, createdAtMs: Date.now() }),
          { encoding: "utf8", mode: 0o600 },
        );
      };

      ownerA.put("live-owner-key", sampleRecord("tenant-a", "live-owner-key", 3), 2);
      expect(swapped).toBe(true);
      expect(existsSync(lockFile)).toBe(true);
      const preservedB = JSON.parse(readFileSync(lockFile, "utf8")) as { token: string; pid: number };
      expect(preservedB.token).toBe("holder-b-token");
      expect(preservedB.pid).toBe(process.pid);

      // Contender C MUST still be blocked by holder B's live lock
      const contenderC = new FileProfileStorage(dir, { staleLockMs: 50, lockTimeoutMs: 90 });
      expect(() =>
        contenderC.put("live-owner-key", sampleRecord("tenant-a", "live-owner-key", 4), 3),
      ).toThrow(/Timed out acquiring FileProfileStorage lock/);

      // (iii) Corrupt lockfile older than staleLockMs IS recovered cleanly
      writeFileSync(lockFile, "{corrupt-lock", { encoding: "utf8", mode: 0o600 });
      const staleDate = new Date(Date.now() - 5_000);
      utimesSync(lockFile, staleDate, staleDate);
      const recoverCorrupt = new FileProfileStorage(dir, { staleLockMs: 50, lockTimeoutMs: 1_000 });
      recoverCorrupt.put("live-owner-key", sampleRecord("tenant-a", "live-owner-key", 4), 3);
      expect(recoverCorrupt.get("live-owner-key")?.version).toBe(4);
      expect(existsSync(lockFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detectHandoff ignores footer newsletter reCAPTCHA/Turnstile on full editorial pages while detecting genuine challenge interstitials", async () => {
    const longArticle =
      "Distributed systems engineering requires careful attention to latency budgets, failure isolation, and deterministic verification. ".repeat(
        25,
      );
    const srv = http.createServer((req, res) => {
      if (req.url === "/editorial-footer-recaptcha") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html>
            <head><title>Tech Engineering Dispatch: Deep Dive</title></head>
            <body>
              <main>
                <h1>Modern Browser Architecture</h1>
                <article><p>${longArticle}</p></article>
              </main>
              <footer>
                <form>
                  <input type="email" placeholder="Newsletter" />
                  <div class="g-recaptcha" data-sitekey="footer-key"></div>
                  <iframe src="https://www.google.com/recaptcha/api2/anchor?k=footer"></iframe>
                </form>
              </footer>
            </body>
          </html>`);
        return;
      }
      if (req.url === "/interstitial-turnstile") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html>
            <head><title>Just a moment...</title></head>
            <body>
              <h1>Checking your browser</h1>
              <div class="cf-turnstile" data-sitekey="gate-key"></div>
            </body>
          </html>`);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><title>Security Check</title></head>
          <body>
            <p>Please complete verification to continue.</p>
            <div class="g-recaptcha" data-sitekey="gate-key"></div>
          </body>
        </html>`);
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "handoff-fp-check",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-handoff-fp",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });
      const session = new RuntimeSession(ctrl);
      try {
        // 1. Full editorial article with footer reCAPTCHA -> NOT a challenge gate!
        await session.goto(`${origin}/editorial-footer-recaptcha`, { waitUntil: "load" });
        const editorialDetect = await session.detectHandoff();
        expect(editorialDetect.needed).toBe(false);

        // 2. Short interstitial with Turnstile -> MUST detect interactive_challenge!
        await session.goto(`${origin}/interstitial-turnstile`, { waitUntil: "load" });
        const turnstileDetect = await session.detectHandoff();
        expect(turnstileDetect.needed).toBe(true);
        expect(turnstileDetect.reason).toBe("interactive_challenge");

        // 3. Short interstitial with reCAPTCHA -> MUST detect interactive_challenge!
        await session.goto(`${origin}/interstitial-recaptcha`, { waitUntil: "load" });
        const recaptchaDetect = await session.detectHandoff();
        expect(recaptchaDetect.needed).toBe(true);
        expect(recaptchaDetect.reason).toBe("interactive_challenge");
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("detectHandoff ignores Webpack/Next.js chunk hashes ending in dd.js while surviving searchbox->combobox widget upgrade on fill+Enter", async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/chunk-dd-hash") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Pricing</title>
          <script src="/_next/static/chunks/82bb98b3-be8813e83d010add.js"></script>
          <script src="/static/543c.92f39a5bdd.js"></script>
        </head><body><main><h1>Pricing</h1><p>Transparent developer pricing plans.</p></main></body></html>`);
        return;
      }
      if (req.url === "/replaced-search-form") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Main Page</title></head><body>
          <div id="search-host">
            <form id="search-form" action="/result" method="get">
              <input id="orig-search" type="search" name="q" aria-label="Search Encyclopedia" placeholder="Search Encyclopedia" />
            </form>
          </div>
          <script>
            const orig = document.getElementById("orig-search");
            orig.addEventListener("input", () => {
              if (document.getElementById("upgraded-search")) return;
              const val = orig.value;
              const host = document.getElementById("search-host");
              host.innerHTML =
                '<form id="upgraded-form" action="/result" method="get">' +
                '  <input id="upgraded-search" type="search" role="combobox" name="q" aria-label="Search Encyclopedia" placeholder="Search Encyclopedia" />' +
                '</form>' +
                '<div style="display:none"><input type="search" role="combobox" aria-label="Search Encyclopedia" /></div>';
              const next = document.getElementById("upgraded-search");
              next.value = val;
              next.focus();
            });
          </script>
        </body></html>`);
        return;
      }
      if (req.url?.startsWith("/result")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><title>Result Page</title></head><body><h1>Result: ${req.url}</h1></body></html>`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end("// empty chunk");
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const port = (srv.address() as net.AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "runtime-regressions",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-runtime-regressions",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });
      const session = new RuntimeSession(ctrl);
      try {
        // 1. Webpack/Next.js *0add.js / *5bdd.js chunk hashes MUST NOT trigger DataDome false positive
        await session.goto(`${origin}/chunk-dd-hash`, { waitUntil: "load" });
        const chunkDetect = await session.detectHandoff();
        expect(chunkDetect.needed).toBe(false);

        // 2. Progressive-enhancement searchbox -> combobox swap during fill + Enter MUST survive & submit
        await session.goto(`${origin}/replaced-search-form`, { waitUntil: "load" });
        const snap = await session.snapshot();
        const searchNode = snap.find({ role: "searchbox", name: "Search Encyclopedia" });
        expect(searchNode).toBeDefined();
        const batch = await session.run(
          [
            { op: "fill", target: searchNode!.ref, value: "HTTP2" },
            { op: "press", key: "Enter", target: searchNode!.ref },
          ],
          { snapshotId: snap.snapshotId, settle: true, settleMaxMs: 3_000 },
        );
        expect(batch.ok).toBe(true);
        expect(Boolean(batch.steps[0]?.rerenderSurvived || batch.steps[1]?.rerenderSurvived)).toBe(true);
        expect(batch.url).toContain("/result?q=HTTP2");
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("preserves stable @eN refs on top insertion (>=70% diff savings), filters phantom/SVG CSS nodes, settles fast over background tickers, refuses cross-form/cross-frame rebinds, and catches post-click HTTP 403 handoffs", async () => {
    const openStreamResponses = new Set<http.ServerResponse>();
    const srv = http.createServer((req, res) => {
      if (req.url === "/stable-diff") {
        const items = Array.from(
          { length: 60 },
          (_, i) =>
            `<li><a id="item-${i}" href="/item/${i}">Catalog Item ${i} Description Link</a> <button id="btn-${i}" type="button">Inspect Item ${i}</button></li>`,
        ).join("");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Stable Diff Page</title></head><body>
          <div id="top-bar">
            <input id="top-search" type="search" aria-label="Main Search" placeholder="Main Search" />
            <div id="autocomplete"></div>
          </div>
          <ul>${items}</ul>
          <script>
            document.getElementById("top-search").addEventListener("input", () => {
              const ac = document.getElementById("autocomplete");
              ac.innerHTML =
                '<button id="clear-btn" type="button">Clear Search</button>' +
                '<button type="button">Suggestion Alpha</button>' +
                '<button type="button">Suggestion Beta</button>' +
                '<button type="button">Suggestion Gamma</button>' +
                '<button type="button">Suggestion Delta</button>';
            });
          </script>
        </body></html>`);
        return;
      }

      if (req.url === "/visibility-svg") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Visibility & SVG</title>
          <style>
            .force-block[hidden] { display: block !important; }
          </style>
        </head><body>
          <button id="real-btn" type="button">Real Action</button>
          <button id="ghost-btn" type="button" style="display:flex;opacity:0;width:0;height:32px;padding:0;border:0">Ghost Search</button>
          <div aria-hidden="true"><a id="aria-hidden-link" href="/hidden">Hidden Aria Link</a></div>
          <div class="force-block" hidden><button id="hidden-attr-btn" type="button">Hidden Attr Button</button></div>
          <div style="opacity:0"><button id="zero-opacity-parent-btn" type="button">Zero Opacity Ancestor</button></div>
          <svg width="24" height="24" viewBox="0 0 24 24">
            <style>.snoo-cls-11,.snoo-cls-9{stroke-width:0;fill:#ff4500}</style>
            <path d="M0 0 L24 24"></path>
          </svg>
        </body></html>`);
        return;
      }

      if (req.url === "/ticker-page") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Live Ticker SPA</title></head><body>
          <button id="fast-click-btn" type="button">Fast Click</button>
          <button id="api-click-btn" type="button">Trigger Fast API</button>
          <div id="click-state">idle</div>
          <div id="api-state">none</div>
          <script>
            // Pre-existing persistent slow/streaming XHR started BEFORE any user action
            const bgXhr = new XMLHttpRequest();
            bgXhr.open("GET", "/bg-slow-ticker", true);
            bgXhr.send();

            document.getElementById("fast-click-btn").addEventListener("click", () => {
              document.getElementById("click-state").textContent = "clicked-fast";
            });
            document.getElementById("api-click-btn").addEventListener("click", async () => {
              const r = await fetch("/fast-api");
              const d = await r.json();
              document.getElementById("api-state").textContent = d.status;
            });
          </script>
        </body></html>`);
        return;
      }

      if (req.url === "/bg-slow-ticker") {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        openStreamResponses.add(res);
        const timer = setTimeout(() => {
          openStreamResponses.delete(res);
          if (!res.writableEnded) res.end('{"tick":1}');
        }, 6_000);
        res.on("close", () => {
          clearTimeout(timer);
          openStreamResponses.delete(res);
        });
        return;
      }

      if (req.url === "/fast-api") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end('{"status":"api-done"}');
        }, 120);
        return;
      }

      if (req.url === "/rebind-controls") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Rebind Controls</title></head><body>
          <div id="form-a-host">
            <form id="form-a" action="/submit-a">
              <input id="input-a" type="search" aria-label="Shared Query" />
            </form>
          </div>
          <div id="form-b-host">
            <form id="form-b" action="/submit-b">
              <input id="input-b" type="search" role="combobox" aria-label="Shared Query" />
            </form>
          </div>
          <form id="form-ambig" action="/submit-ambig">
            <input id="input-ambig" type="search" aria-label="Ambiguous Query" />
          </form>
          <form id="form-reject" action="/submit-reject">
            <input id="input-reject" type="text" aria-label="Reject Input" />
            <span id="reject-log">ready</span>
          </form>
          <iframe id="child-frame" src="/rebind-frame" width="300" height="80"></iframe>
          <script>
            const rejectInput = document.getElementById("input-reject");
            rejectInput.addEventListener("input", () => {
              rejectInput.value = "";
              document.getElementById("reject-log").textContent = "reverted";
            });
          </script>
        </body></html>`);
        return;
      }

      if (req.url === "/rebind-frame") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <form id="frame-form" action="/frame-submit">
            <input id="frame-input" type="search" role="combobox" aria-label="Frame Only Query" />
          </form>
        </body></html>`);
        return;
      }

      if (req.url === "/rebind-cross-frame") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Cross Frame Rebind</title></head><body>
          <form id="main-form" action="/main-submit">
            <input id="main-input" type="search" aria-label="Frame Only Query" />
          </form>
          <iframe id="other-frame" src="/rebind-frame" width="300" height="80"></iframe>
        </body></html>`);
        return;
      }

      if (req.url === "/handoff-start") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Storefront</title></head><body>
          <h1>Storefront Home</h1>
          <a id="go-blocked" href="/akamai-403">Search Blocked</a>
        </body></html>`);
        return;
      }

      if (req.url === "/akamai-403") {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Error Page | Shop</title></head><body>
          <h1>SORRY</h1>
          <p>Something went wrong on our end. Reference: 0.92d7c617.1796847392.7fe1cf1e</p>
        </body></html>`);
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const port = (srv.address() as net.AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 30_000;
      const pending = await provider.acquire(
        {
          principalId: "runtime-fixes",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-runtime-fixes",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });
      const session = new RuntimeSession(ctrl);
      try {
        // 1. Stable per-node @eN refs preserve >= 70% token savings when 5 nodes insert near top
        await session.goto(`${origin}/stable-diff`, { waitUntil: "load" });
        const snap1 = await session.snapshot({ maxNodes: 500 });
        const searchRef = snap1.find({ role: "searchbox", name: "Main Search" })?.ref;
        const tailBtnBefore = snap1.find({ role: "button", name: "Inspect Item 55" })?.ref;
        expect(searchRef).toBeDefined();
        expect(tailBtnBefore).toBeDefined();

        const fillRes = await session.act(
          { op: "fill", target: searchRef!, value: "firecracker" },
          { snapshotId: snap1.snapshotId, settle: true },
        );
        expect(fillRes.ok).toBe(true);

        const snap2 = await session.snapshot({ maxNodes: 500, diff: true });
        const tailBtnAfter = snap2.find({ role: "button", name: "Inspect Item 55" })?.ref;
        expect(tailBtnAfter).toBe(tailBtnBefore);
        expect(snap2.diffMode).toBe("diff");
        const fullEst = snap2.estimatedTokens + snap2.savedTokens;
        const savingsRatio = fullEst > 0 ? snap2.savedTokens / fullEst : 0;
        expect(savingsRatio).toBeGreaterThanOrEqual(0.7);

        // 2. Unified snapshot() <-> act() visibility + SVG lowercase <style> skip
        await session.goto(`${origin}/visibility-svg`, { waitUntil: "load" });
        const visSnap = await session.snapshot();
        expect(visSnap.find({ role: "button", name: "Real Action" })).toBeDefined();
        expect(visSnap.find({ name: "Ghost Search" })).toBeUndefined();
        expect(visSnap.find({ name: "Hidden Aria Link" })).toBeUndefined();
        expect(visSnap.find({ name: "Hidden Attr Button" })).toBeUndefined();
        expect(visSnap.find({ name: "Zero Opacity Ancestor" })).toBeUndefined();
        expect(visSnap.tree).not.toContain("snoo-cls-11");
        expect(visSnap.tree).not.toContain("stroke-width");

        // 3. Fast SPA settle ignores pre-existing background slow XHR (< 500ms instead of 2000ms stall)
        await session.goto(`${origin}/ticker-page`, { waitUntil: "load" });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const fastClick = await session.act(
          { op: "click", target: "#fast-click-btn" },
          { settle: true, settleMaxMs: 2_000 },
        );
        expect(fastClick.ok).toBe(true);
        expect(fastClick.effect).toBe("confirmed");
        expect(fastClick.settledMs ?? 9999).toBeLessThan(500);

        // Post-action same-origin API call triggered by click IS still awaited cleanly
        const apiClick = await session.act(
          { op: "click", target: "#api-click-btn" },
          { settle: true, settleMaxMs: 2_000 },
        );
        expect(apiClick.ok).toBe(true);
        const apiState = await session.act({ op: "extract", selector: "#api-state" });
        expect(apiState.value).toBe("api-done");

        // 4A. Strict same-form compatible-role negative controls + DOM fallback value readback
        await session.goto(`${origin}/rebind-controls`, { waitUntil: "load" });
        const rebindSnap = await session.snapshot();
        const inputARef = Object.values(rebindSnap.nodes).find(
          (n) => n.role === "searchbox" && n.name === "Shared Query",
        )?.ref;
        const inputAmbigRef = Object.values(rebindSnap.nodes).find(
          (n) => n.role === "searchbox" && n.name === "Ambiguous Query",
        )?.ref;
        const inputRejectRef = Object.values(rebindSnap.nodes).find((n) => n.name === "Reject Input")?.ref;
        expect(inputARef).toBeDefined();
        expect(inputAmbigRef).toBeDefined();
        expect(inputRejectRef).toBeDefined();

        // Remove form-a's input while form-b still has a visible combobox "Shared Query" -> MUST REFUSE!
        await session.act({ op: "eval", fn: 'document.getElementById("input-a")?.remove()' });
        const crossFormFill = await session.act(
          { op: "fill", target: inputARef!, value: "should-not-bind-b" },
          { snapshotId: rebindSnap.snapshotId },
        );
        expect(crossFormFill.ok).toBe(false);
        expect(crossFormFill.effect).toBe("refused");
        const inputBVal = await session.act({ op: "eval", fn: 'document.getElementById("input-b").value' });
        expect(inputBVal.value).toBe("");

        // Swap 1 input in form-ambig with 2 visible comboboxes of same name -> MUST REFUSE (ambiguous_ref)!
        await session.act({
          op: "eval",
          fn: 'document.getElementById("form-ambig").innerHTML = \'<input id="amb1" role="combobox" aria-label="Ambiguous Query"/><input id="amb2" role="combobox" aria-label="Ambiguous Query"/>\'',
        });
        const ambigFill = await session.act(
          { op: "fill", target: inputAmbigRef!, value: "ambig" },
          { snapshotId: rebindSnap.snapshotId },
        );
        expect(ambigFill.ok).toBe(false);
        expect(ambigFill.effect).toBe("refused");
        expect(ambigFill.evidence.reason).toBe("ambiguous_ref");

        // DOM fallback value readback: controlled input that reverts value to "" MUST NOT return effect: "confirmed"!
        const rejectFill = await session.act(
          { op: "fill", target: inputRejectRef!, value: "rejected-val" },
          { snapshotId: rebindSnap.snapshotId },
        );
        expect(rejectFill.effect).toBe("suspected_noop");
        expect(rejectFill.evidence.valueReadback).toBe("");

        // 4B. Strict same-frame negative control: removing main-doc input MUST NOT bind to iframe's same-name combobox!
        await session.goto(`${origin}/rebind-cross-frame`, { waitUntil: "load" });
        const cfSnap = await session.snapshot();
        const mainInputRef = Object.values(cfSnap.nodes).find(
          (n) => n.role === "searchbox" && n.name === "Frame Only Query" && !n.framePath,
        )?.ref;
        expect(mainInputRef).toBeDefined();
        await session.act({ op: "eval", fn: 'document.getElementById("main-form")?.remove()' });
        const crossFrameFill = await session.act(
          { op: "fill", target: mainInputRef!, value: "cross-frame-leak" },
          { snapshotId: cfSnap.snapshotId },
        );
        expect(crossFrameFill.ok).toBe(false);
        expect(crossFrameFill.effect).toBe("refused");
        const frameInputVal = await session.act({
          op: "eval",
          fn: 'document.getElementById("other-frame").contentDocument.getElementById("frame-input").value',
        });
        expect(frameInputVal.value).toBe("");

        // 5. Post-action click-triggered HTTP 403 Akamai block immediately caught by detectHandoff()
        await session.goto(`${origin}/handoff-start`, { waitUntil: "load" });
        const beforeHandoff = await session.detectHandoff();
        expect(beforeHandoff.needed).toBe(false);

        const navClick = await session.act({ op: "click", target: "#go-blocked" }, { settle: true });
        expect(navClick.ok).toBe(true);
        const afterHandoff = await session.detectHandoff();
        expect(afterHandoff.needed).toBe(true);
        expect(afterHandoff.reason).toBe("security_block");
        expect(afterHandoff.outcome).toBe("source_blocked");
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      for (const r of openStreamResponses) {
        if (!r.writableEnded) r.end();
      }
      openStreamResponses.clear();
      await provider.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("detectHandoff catches silent HTTP 200 Akamai sensor shells, classifies Kasada 429 x-kpsdk-ct as kasada_challenge, and avoids false positives on normal _abck pages", async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/akamai-silent-shell") {
        // Silent HTTP 200 Akamai sensor shell: 0 visible text + _abck/bm_sc cookies + /_sec/ sensor script
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": ["bm_sc=abc123; Path=/", "_abck=sensor_token_0~-1; Path=/"],
        });
        res.end(
          `<!doctype html><html><head><title></title><script src="/_sec/cp_challenge/sec-cpt-1.js"></script></head><body></body></html>`,
        );
        return;
      }
      if (req.url === "/akamai-httponly-cookie-shell") {
        // Silent HTTP 200 shell with ONLY HttpOnly bm_so cookie and 0 visible text
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "bm_so=httponly_val; Path=/; HttpOnly",
        });
        res.end(`<!doctype html><html><head><title></title></head><body></body></html>`);
        return;
      }
      if (req.url === "/kasada-429") {
        // Kasada HTTP 429 with x-kpsdk-ct header
        res.writeHead(429, {
          "content-type": "text/html; charset=utf-8",
          "x-kpsdk-ct": "0123456789abcdef-kasada-challenge-token",
        });
        res.end(`<!doctype html><html><head><title></title></head><body></body></html>`);
        return;
      }
      if (req.url === "/normal-akamai-site") {
        // Normal HTTP 200 page with _abck cookie + /_sec/ script AND real visible text -> MUST be needed: false!
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": ["_abck=normal_valid_token~0; Path=/", "bm_sz=normal_bm; Path=/"],
        });
        res.end(
          `<!doctype html><html><head><title>Storefront Home</title><script src="/_sec/sensor.js"></script></head><body><main><h1>Welcome to Storefront</h1><p>Browse featured products, pricing, and documentation freely.</p></main></body></html>`,
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const acquired = await provider.acquire(
        {
          principalId: "handoff-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-handoff",
        deadline,
      );
      expect(acquired.ok).toBe(true);
      if (!acquired.ok) return;

      const { lease, controlToken } = await provider.ready(acquired);
      const control = await provider.openControl(lease, "full", { token: controlToken.token });
      const session = new RuntimeSession(control);
      try {
        // 1. Silent HTTP 200 Akamai sensor shell -> needed: true, signal: "akamai_sensor_shell", kind: "challenge"
        await session.goto(`${origin}/akamai-silent-shell`, { waitUntil: "load" });
        const akamaiShell = await session.detectHandoff();
        expect(akamaiShell.needed).toBe(true);
        expect(akamaiShell.signal).toBe("akamai_sensor_shell");
        expect(akamaiShell.kind).toBe("challenge");
        expect(akamaiShell.reason).toBe("interactive_challenge");

        // 2. Silent HTTP 200 HttpOnly bm_so shell -> also caught via CDP cookie inspection!
        await session.goto(`${origin}/akamai-httponly-cookie-shell`, { waitUntil: "load" });
        const akamaiHttpOnly = await session.detectHandoff();
        expect(akamaiHttpOnly.needed).toBe(true);
        expect(akamaiHttpOnly.signal).toBe("akamai_sensor_shell");
        expect(akamaiHttpOnly.kind).toBe("challenge");

        // 3. Kasada HTTP 429 with x-kpsdk-ct header -> needed: true, signal: "kasada_challenge", kind: "challenge" (NOT rate_limited!)
        await session.goto(`${origin}/kasada-429`, { waitUntil: "load" });
        const kasada = await session.detectHandoff();
        expect(kasada.needed).toBe(true);
        expect(kasada.signal).toBe("kasada_challenge");
        expect(kasada.kind).toBe("challenge");
        expect(kasada.reason).toBe("interactive_challenge");

        // 4. Normal HTTP 200 page with _abck cookie + /_sec/ script + real visible text -> needed: false (ZERO false positives!)
        await session.goto(`${origin}/normal-akamai-site`, { waitUntil: "load" });
        const normalPage = await session.detectHandoff();
        expect(normalPage.needed).toBe(false);
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
      await new Promise<void>((r) => srv.close(() => r()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  }, 25_000);

  test("handoff and observer snapshots never clobber the owner's @eN refs; stale refs fail closed on extract and waitFor", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><main id="m">
        <button id="a">Alpha</button><button id="b">Bravo</button><button id="c">Charlie</button>
      </main></body></html>`);
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "ref-clobber",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-ref-clobber",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });
      const owner = new RuntimeSession(ctrl);
      const refOf = (nodes: Record<string, { name?: string }>, name: string): string => {
        const ref = Object.entries(nodes).find(([, n]) => n.name === name)?.[0];
        if (!ref) throw new Error(`no ref named ${name}`);
        return ref;
      };
      try {
        await owner.goto(`${origin}/`, { waitUntil: "load" });
        await owner.snapshot({ diff: false });
        await owner.act({
          op: "eval",
          fn: `() => {
            const m = document.getElementById("m");
            document.getElementById("a").remove();
            const mk = (t) => { const b = document.createElement("button"); b.textContent = t; return b; };
            m.prepend(mk("Echo"));
            m.prepend(mk("Delta"));
            return true;
          }`,
        });
        const deltaRef = refOf((await owner.snapshot({ diff: false })).nodes, "Delta");
        expect((await owner.act({ op: "extract", selector: deltaRef })).value).toBe("Delta");

        // Handoff UI path: the read-only snapshot probe on the same CDP session.
        const handoffSnap = await getGuardedControlBridge(ctrl)!.runReadOnlyProbe<{
          nodes: Record<string, { name?: string }>;
        }>({ kind: "snapshot" });
        expect(Object.keys(handoffSnap.nodes).length).toBe(4);

        // Observer path: its own runtime session snapshot, then a ref extract in its own table.
        const obsTok = provider.issueControlToken(lease.leaseId, lease.generation, {
          role: "observer",
          capability: "read",
        });
        const observer = new RuntimeSession(
          await provider.openControl(lease, "read", { token: obsTok.token, role: "observer" }),
        );
        const obsCharlie = refOf((await observer.snapshot({ diff: false })).nodes, "Charlie");
        expect((await observer.act({ op: "extract", selector: obsCharlie })).value).toBe("Charlie");
        await observer.close();

        // The owner's ref still reads Delta after both read-only snapshots, never another button.
        const after = await owner.act({ op: "extract", selector: deltaRef });
        expect(after.ok).toBe(true);
        expect(after.value).toBe("Delta");
        const waited = await owner.act({ op: "waitFor", selector: deltaRef, timeoutMs: 500 });
        expect(waited.ok).toBe(true);

        // Delta leaves the DOM and a new owner snapshot drops its ref: every ref probe refuses.
        await owner.act({
          op: "eval",
          fn: `() => { document.querySelector("#m button").remove(); return true; }`,
        });
        await owner.snapshot({ diff: false });
        for (const step of [
          { op: "extract", selector: deltaRef },
          { op: "extract", schema: { label: { selector: deltaRef } } },
          { op: "waitFor", selector: deltaRef, timeoutMs: 500 },
        ] satisfies ActionStep[]) {
          const stale = await owner.act(step);
          expect(stale.ok).toBe(false);
          expect(stale.effect).toBe("refused");
          expect(stale.evidence.reason).toBe("stale_snapshot");
          expect(stale.value).toBeUndefined();
        }
      } finally {
        await owner.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
      await new Promise<void>((r) => srv.close(() => r()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  }, 25_000);

  test("CdpConnectionClosedError is thrown on CDP transport close and classified strictly by instanceof", async () => {
    const writePipe = new PassThrough();
    const readPipe = new PassThrough();
    const pipeTransport = createPipeTransport(writePipe, readPipe);
    pipeTransport.close();
    let pipeErr: unknown;
    try {
      pipeTransport.send("{}");
    } catch (err) {
      pipeErr = err;
    }
    expect(pipeErr).toBeInstanceOf(CdpConnectionClosedError);
    if (pipeErr instanceof CdpConnectionClosedError) {
      expect(pipeErr.code).toBe("CDP_CONNECTION_CLOSED");
      expect(pipeErr.reason).toBe("pipe_closed");
    }

    let triggerClose: (() => void) | null = null;
    const mockTransport: CdpTransport = {
      send() {},
      onMessage() {},
      onClose(handler) {
        triggerClose = handler;
      },
      close() {
        triggerClose?.();
      },
    };
    const client = new QuietCdpClient(mockTransport);
    const pendingSend = client.send("Page.navigate", { url: "https://example.test" });
    const pendingWait = client.waitForEvent("Page.loadEventFired", () => true, 5_000);
    client.close();

    let inFlightSendErr: unknown;
    try {
      await pendingSend;
    } catch (err) {
      inFlightSendErr = err;
    }
    expect(inFlightSendErr).toBeInstanceOf(CdpConnectionClosedError);
    if (inFlightSendErr instanceof CdpConnectionClosedError) {
      expect(inFlightSendErr.reason).toBe("transport_closed");
    }

    let inFlightWaitErr: unknown;
    try {
      await pendingWait;
    } catch (err) {
      inFlightWaitErr = err;
    }
    expect(inFlightWaitErr).toBeInstanceOf(CdpConnectionClosedError);

    let afterCloseSendErr: unknown;
    try {
      await client.send("Runtime.evaluate", { expression: "1" });
    } catch (err) {
      afterCloseSendErr = err;
    }
    expect(afterCloseSendErr).toBeInstanceOf(CdpConnectionClosedError);
    if (afterCloseSendErr instanceof CdpConnectionClosedError) {
      expect(afterCloseSendErr.reason).toBe("client_closed");
    }

    let afterCloseWaitErr: unknown;
    try {
      await client.waitForEvent("Page.loadEventFired", () => true, 100);
    } catch (err) {
      afterCloseWaitErr = err;
    }
    expect(afterCloseWaitErr).toBeInstanceOf(CdpConnectionClosedError);
    if (afterCloseWaitErr instanceof CdpConnectionClosedError) {
      expect(afterCloseWaitErr.reason).toBe("wait_closed");
    }

    // Strict instanceof classification: typed transport/lease-ending errors return true.
    expect(isTransportBreakError(inFlightSendErr, null)).toBe(true);
    expect(isTransportBreakError(afterCloseSendErr, null)).toBe(true);
    expect(isTransportBreakError(new LeaseExpiredError("lease-1", Date.now()), null)).toBe(true);
    expect(isTransportBreakError(new ActionUnknownAfterDispatchError("click", "a1", "closed"), null)).toBe(
      true,
    );
    expect(isTransportBreakError(new ControlAuthError("token_revoked", "lease-1"), null)).toBe(true);
    expect(isTransportBreakError(new ControlAuthError("token_expired", "lease-1"), null)).toBe(true);

    // Unrelated page/element errors mentioning "closed" or "not active" MUST NOT be misclassified.
    expect(isTransportBreakError(new Error("Modal dialog is closed"), null)).toBe(false);
    expect(isTransportBreakError(new Error("CDP connection closed by user script"), null)).toBe(false);
    expect(isTransportBreakError(new Error("Target closed inside page message"), null)).toBe(false);
    expect(isTransportBreakError(new ControlAuthError("capability_exceeded", "lease-1"), null)).toBe(false);
  });
});
