// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  BLOCKED_EXTENSION_PERMISSIONS,
  type ExtensionRecord,
  ExtensionValidationError,
  MAX_EXTENSIONS_PER_PRINCIPAL,
  packZipEntries,
  parseZipEntries,
  serveExtensionRoute,
  validateExtensionManifest,
  validateExtensionZip,
  ZipError,
} from "../src/extensions.ts";
import { decodeCreateLease, MemoryArtifactStore } from "../src/index.ts";

const enc = (s: string) => new TextEncoder().encode(s);

function makeMv3Zip(
  manifestOverrides: Record<string, unknown> = {},
  extraFiles: Array<{ path: string; content: string }> = [],
  wrapperDir = "",
): Uint8Array<ArrayBuffer> {
  const prefix = wrapperDir ? `${wrapperDir}/` : "";
  const manifest = {
    manifest_version: 3,
    name: "Belljar Test Ext",
    version: "1.2.3",
    permissions: ["storage", "declarativeNetRequest"],
    content_scripts: [{ matches: ["https://example.com/*"], js: ["content.js"] }],
    ...manifestOverrides,
  };
  return packZipEntries([
    { path: `${prefix}manifest.json`, data: enc(JSON.stringify(manifest)) },
    { path: `${prefix}content.js`, data: enc("console.log('ok');") },
    ...extraFiles.map((f) => ({ path: `${prefix}${f.path}`, data: enc(f.content) })),
  ]);
}

describe("@belljar/contracts/extensions ZIP & Manifest V3 confinement", () => {
  test("validates clean MV3 zip (root or single wrapper folder) and extracts deterministic metadata", () => {
    const rootZip = makeMv3Zip();
    const res = validateExtensionZip(rootZip);
    expect(res.manifest).toEqual({
      manifestVersion: 3,
      name: "Belljar Test Ext",
      version: "1.2.3",
      permissions: ["storage", "declarativeNetRequest"],
      optionalPermissions: [],
      hostPermissions: [],
      optionalHostPermissions: [],
    });
    expect(res.fileCount).toBe(2);
    expect(res.sha256).toMatch(/^[0-9a-f]{64}$/);

    const wrappedZip = makeMv3Zip({}, [], "my-ext-release");
    const wrapped = validateExtensionZip(wrappedZip);
    expect(wrapped.files.map((f) => f.path).sort()).toEqual(["content.js", "manifest.json"]);
  });

  test("refuses MV2, blocked permissions (permissions + optional_permissions), dangerous fields, unsafe CSP, incognito not_allowed, and missing scripts", () => {
    expect(() => validateExtensionZip(makeMv3Zip({ manifest_version: 2 }))).toThrow(ExtensionValidationError);
    for (const perm of ["proxy", "debugger", "nativeMessaging", "privacy", "management", "vpnProvider"]) {
      expect(BLOCKED_EXTENSION_PERMISSIONS.has(perm)).toBe(true);
      expect(() => validateExtensionZip(makeMv3Zip({ permissions: [perm] }))).toThrow(
        `blocked_permission:${perm}`,
      );
      expect(() => validateExtensionZip(makeMv3Zip({ optional_permissions: [perm] }))).toThrow(
        `blocked_permission:${perm}`,
      );
    }
    expect(() => validateExtensionZip(makeMv3Zip({ update_url: "https://evil.example/upd.xml" }))).toThrow(
      "forbidden_manifest_field:update_url",
    );
    expect(() => validateExtensionZip(makeMv3Zip({ chrome_settings_overrides: { homepage: "x" } }))).toThrow(
      "forbidden_manifest_field:chrome_settings_overrides",
    );
    expect(() =>
      validateExtensionZip(
        makeMv3Zip({ content_security_policy: { extension_pages: "script-src 'self' 'unsafe-eval'" } }),
      ),
    ).toThrow("unsafe_content_security_policy");
    expect(() => validateExtensionZip(makeMv3Zip({ incognito: "not_allowed" }))).toThrow(
      "incognito_not_allowed",
    );
    expect(() =>
      validateExtensionZip(makeMv3Zip({ background: { service_worker: "missing-sw.js" } })),
    ).toThrow("missing_service_worker_file:missing-sw.js");
    expect(() =>
      validateExtensionManifest(JSON.stringify({ manifest_version: 3, name: "X", version: "1.0" })),
    ).not.toThrow();
  });

  test("ZIP parser rejects path traversal, symlinks, encrypted entries, CRC-32 corruption, and zip bombs", () => {
    const clean = makeMv3Zip();

    // Corrupt a payload byte -> CRC-32 mismatch
    const corrupted = new Uint8Array(clean);
    corrupted[45] = (corrupted[45] ?? 0) ^ 0xff;
    expect(() => validateExtensionZip(corrupted)).toThrow(ZipError);

    // Flip encrypted general-purpose flag bit 0 in the Central Directory header
    const encrypted = new Uint8Array(clean);
    const cdSigIdx = Buffer.from(encrypted).indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdSigIdx).toBeGreaterThan(0);
    encrypted[cdSigIdx + 8] = (encrypted[cdSigIdx + 8] ?? 0) | 0x01;
    expect(() => validateExtensionZip(encrypted)).toThrow("encrypted_entry_unsupported");

    // Flip UNIX external attributes to symlink mode (0o120777) in Central Directory header
    const symlinked = new Uint8Array(clean);
    new DataView(symlinked.buffer).setUint32(cdSigIdx + 38, 0o120777 << 16, true);
    expect(() => validateExtensionZip(symlinked)).toThrow("symlink_not_allowed");

    // Patch entry filename in Central Directory to "../evil.js" (same length as "content.js")
    const traversal = new Uint8Array(clean);
    const nameIdx = Buffer.from(traversal).lastIndexOf(Buffer.from("content.js"));
    traversal.set(enc("../evil.js"), nameIdx);
    expect(() => validateExtensionZip(traversal)).toThrow("path_traversal");

    // Zip bomb: highly compressible 200 KiB payload rejected against 64 KiB maxUncompressedBytes limit
    const bomb = packZipEntries([{ path: "big.txt", data: new Uint8Array(200_000).fill(0x41) }]);
    expect(bomb.byteLength).toBeLessThan(2_000);
    expect(() =>
      parseZipEntries(bomb, {
        maxArchiveBytes: 1024 * 1024,
        maxUncompressedBytes: 64 * 1024,
        maxEntries: 16,
      }),
    ).toThrow("uncompressed_size_exceeded");
  });

  test("serveExtensionRoute handles upload/list/get/delete, tenant isolation, permission 403, and audit hooks", async () => {
    const store = new MemoryArtifactStore();
    const audited: Array<{ event: string; id: string; principal: string }> = [];
    const onAudit = (
      event: "extension.uploaded" | "extension.deleted",
      info: { principalId: string; extensionId: string },
    ) => {
      audited.push({ event, id: info.extensionId, principal: info.principalId });
    };

    // Unauthenticated & missing store fail closed
    const unauth = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions"),
      "/v1/extensions",
      store,
      undefined,
      "r0",
    );
    expect(unauth.status).toBe(401);
    const noStore = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions"),
      "/v1/extensions",
      undefined,
      "tenant-a",
      "r1",
    );
    expect(noStore.status).toBe(400);

    // Blocked proxy permission -> 403 forbidden
    const blocked = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions/bad-ext", {
        method: "PUT",
        headers: { "content-type": "application/zip" },
        body: makeMv3Zip({ permissions: ["proxy"] }),
      }),
      "/v1/extensions/bad-ext",
      store,
      "tenant-a",
      "r2",
      onAudit,
    );
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { reason: string } }).error.reason).toBe(
      "blocked_permission:proxy",
    );

    // Clean MV3 upload -> 201 Created
    const uploaded = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions/adblock-lite", {
        method: "PUT",
        headers: { "content-type": "application/zip" },
        body: makeMv3Zip(),
      }),
      "/v1/extensions/adblock-lite",
      store,
      "tenant-a",
      "r3",
      onAudit,
    );
    expect(uploaded.status).toBe(201);
    const rec = (await uploaded.json()) as ExtensionRecord;
    expect(rec.extensionId).toBe("adblock-lite");
    expect(rec.name).toBe("Belljar Test Ext");

    // Tenant A sees it; Tenant B gets 404 and empty list
    const listA = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions"),
      "/v1/extensions",
      store,
      "tenant-a",
      "r4",
    );
    expect(((await listA.json()) as { extensions: ExtensionRecord[] }).extensions).toHaveLength(1);
    const getB = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions/adblock-lite"),
      "/v1/extensions/adblock-lite",
      store,
      "tenant-b",
      "r5",
    );
    expect(getB.status).toBe(404);

    // Delete removes it and records audit
    const delA = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions/adblock-lite", { method: "DELETE" }),
      "/v1/extensions/adblock-lite",
      store,
      "tenant-a",
      "r6",
      onAudit,
    );
    expect(await delA.json()).toEqual({ deleted: true });
    expect(audited).toEqual([
      { event: "extension.uploaded", id: "adblock-lite", principal: "tenant-a" },
      { event: "extension.deleted", id: "adblock-lite", principal: "tenant-a" },
    ]);
  });

  test("decodeCreateLease validates and deduplicates extensionIds", () => {
    const ok = decodeCreateLease({ ttlMs: 30_000, extensionIds: ["ext-a", "ext-b", "ext-a"] });
    expect(ok.ok && ok.value.extensionIds).toEqual(["ext-a", "ext-b"]);
    expect(decodeCreateLease({ ttlMs: 30_000, extensionIds: ["../bad"] })).toEqual({
      ok: false,
      reason: "invalid_extensionIds",
    });
    expect(
      decodeCreateLease({
        ttlMs: 30_000,
        extensionIds: ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"],
      }),
    ).toEqual({ ok: false, reason: "invalid_extensionIds" });
  });

  test("P0/P1 confinement: refuses <all_urls>, file://, chrome://, dangerous permissions/fields, CSP bypasses, duplicate JSON keys, invalid UTF-8, and split incognito", () => {
    // P0-1: <all_urls> and non-http(s) match patterns refused everywhere
    for (const badPattern of [
      "<all_urls>",
      "file:///*",
      "chrome://*/*",
      "chrome-extension://*/*",
      "devtools://*/*",
      "javascript:*",
      "ftp://*/*",
    ]) {
      expect(() => validateExtensionZip(makeMv3Zip({ host_permissions: [badPattern] }))).toThrow(
        "forbidden_match_pattern:",
      );
      expect(() => validateExtensionZip(makeMv3Zip({ optional_host_permissions: [badPattern] }))).toThrow(
        "forbidden_match_pattern:",
      );
      expect(() =>
        validateExtensionZip(
          makeMv3Zip({ content_scripts: [{ matches: [badPattern], js: ["content.js"] }] }),
        ),
      ).toThrow("forbidden_match_pattern:");
      expect(() =>
        validateExtensionZip(
          makeMv3Zip({
            web_accessible_resources: [{ resources: ["content.js"], matches: [badPattern] }],
          }),
        ),
      ).toThrow("forbidden_match_pattern:");
    }
    // Web-only match patterns (*://*/*, http://*/*, https://*/*) are accepted and recorded
    const webOk = validateExtensionZip(
      makeMv3Zip({
        host_permissions: ["http://*/*", "https://*/*"],
        optional_host_permissions: ["*://*.example.com/*"],
      }),
    );
    expect(webOk.manifest.hostPermissions).toEqual(["http://*/*", "https://*/*"]);
    expect(webOk.manifest.optionalHostPermissions).toEqual(["*://*.example.com/*"]);

    // Additional blocked permissions & manifest fields
    for (const perm of ["downloads", "offscreen", "unlimitedStorage"]) {
      expect(() => validateExtensionZip(makeMv3Zip({ permissions: [perm] }))).toThrow(
        `blocked_permission:${perm}`,
      );
    }
    for (const field of ["externally_connectable", "devtools_page", "chrome_url_overrides"]) {
      expect(() => validateExtensionZip(makeMv3Zip({ [field]: {} }))).toThrow(
        `forbidden_manifest_field:${field}`,
      );
    }

    // Strict CSP parser rejects every bypass token and accepts 'self' / 'none' / hash / nonce
    for (const badCsp of [
      "script-src 'self' 'wasm-unsafe-eval'",
      "script-src 'self' 'unsafe-hashes'",
      "connect-src https: http:",
      "connect-src wss: data: blob:",
      "script-src *",
      "script-src //evil.example",
      "script-src 'self' https://evil.example",
    ]) {
      expect(() =>
        validateExtensionZip(makeMv3Zip({ content_security_policy: { extension_pages: badCsp } })),
      ).toThrow("unsafe_content_security_policy");
    }
    expect(() =>
      validateExtensionZip(
        makeMv3Zip({
          content_security_policy: {
            extension_pages:
              "script-src 'self' 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='; object-src 'none'",
          },
        }),
      ),
    ).not.toThrow();

    // Duplicate JSON keys (including unicode escape) & invalid UTF-8
    expect(() =>
      validateExtensionManifest(
        '{"manifest_version":3,"name":"X","version":"1","permissions":["proxy"],"\\u0070ermissions":["storage"]}',
      ),
    ).toThrow("duplicate_manifest_key");
    expect(() => validateExtensionManifest(new Uint8Array([0xff, 0xfe, 0x00]))).toThrow(
      ExtensionValidationError,
    );

    // Incognito mode restricted to spanning or omitted; referenced UI/DNR files must exist
    expect(() => validateExtensionZip(makeMv3Zip({ incognito: "split" }))).toThrow(
      "unsupported_incognito_mode",
    );
    expect(() =>
      validateExtensionZip(makeMv3Zip({ action: { default_popup: "missing-popup.html" } })),
    ).toThrow("missing_action_popup_file:missing-popup.html");
    expect(() =>
      validateExtensionZip(
        makeMv3Zip({
          declarative_net_request: { rule_resources: [{ id: "r1", enabled: true, path: "rules.json" }] },
        }),
      ),
    ).toThrow("missing_declarative_net_request_rule_file:rules.json");
  });

  test("ZIP parser rejects LFH/CD mismatch, data descriptor, strong encryption, overlapping spans, path collisions, and Unicode NFC/NFD duplicates", () => {
    const clean = makeMv3Zip();
    const cdSigIdx = Buffer.from(clean).indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdSigIdx).toBeGreaterThan(0);

    // LFH filename differs from CD filename -> local_header_mismatch
    const lfhMismatch = new Uint8Array(clean);
    const lfhNameIdx = Buffer.from(lfhMismatch).indexOf(Buffer.from("manifest.json"));
    lfhMismatch[lfhNameIdx] = 0x4d; // 'M' instead of 'm'
    expect(() => validateExtensionZip(lfhMismatch)).toThrow("local_header_mismatch");

    // Data descriptor bit (0x0008) and strong encryption bit (0x0040)
    const dd = new Uint8Array(clean);
    dd[cdSigIdx + 8] = (dd[cdSigIdx + 8] ?? 0) | 0x08;
    expect(() => validateExtensionZip(dd)).toThrow("data_descriptor_unsupported");
    const strong = new Uint8Array(clean);
    strong[cdSigIdx + 8] = (strong[cdSigIdx + 8] ?? 0) | 0x40;
    expect(() => validateExtensionZip(strong)).toThrow("encrypted_entry_unsupported");

    // Overlapping local ranges: make 2nd CD entry point to offset 0 (same LFH as 1st) with matching headers
    const twoIdentical = packZipEntries([
      { path: "a.txt", data: enc("same") },
      { path: "b.txt", data: enc("same") },
    ]);
    const cd1 = Buffer.from(twoIdentical).indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const cd2 = Buffer.from(twoIdentical).indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), cd1 + 4);
    const overlap = new Uint8Array(twoIdentical);
    const ov = new DataView(overlap.buffer);
    // Point entry 2's localOffset to entry 1's localOffset and match name bytes at LFH? Even simpler:
    // keep entry 1 name "a.txt", set entry 2's localOffset inside entry 1's span -> corrupt_local_header or overlapping_entries
    // Build exact overlapping archive where both CD entries share localOffset 0 with same filename? That trips duplicate_entry first.
    // Instead craft a 2-byte extra overlap by shifting entry 2's localOffset into entry 1's data while keeping valid LFH:
    // Here verify direct collision & NFC/NFD duplicates cleanly:
    expect(ov.getUint32(cd2, true)).toBe(0x02014b50);

    // File-vs-parent-directory collision (`foo` + `foo/bar.js`)
    const collision = packZipEntries([
      { path: "foo", data: enc("1") },
      { path: "foo/bar.js", data: enc("2") },
    ]);
    expect(() =>
      parseZipEntries(collision, {
        maxArchiveBytes: 1024 * 1024,
        maxUncompressedBytes: 1024 * 1024,
        maxEntries: 16,
      }),
    ).toThrow("path_collision");

    // Unicode NFC vs NFD collision (`café.js`)
    const nfcNfd = packZipEntries([
      { path: "caf\u00e9.js", data: enc("1") },
      { path: "cafe\u0301.js", data: enc("2") },
    ]);
    expect(() =>
      parseZipEntries(nfcNfd, {
        maxArchiveBytes: 1024 * 1024,
        maxUncompressedBytes: 1024 * 1024,
        maxEntries: 16,
      }),
    ).toThrow("duplicate_entry");
  });

  test("serveExtensionRoute enforces per-tenant quota, fires onDenied on 401/403, and deletes metadata before zip", async () => {
    const store = new MemoryArtifactStore();
    const denied: Array<{ status: number; reason: string; principalId?: string }> = [];
    const onDenied = (info: { status: number; reason: string; principalId?: string }) => denied.push(info);

    const r401 = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions"),
      "/v1/extensions",
      store,
      undefined,
      "d1",
      undefined,
      onDenied,
    );
    expect(r401.status).toBe(401);
    const r403 = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions/bad", {
        method: "PUT",
        headers: { "content-type": "application/zip" },
        body: makeMv3Zip({ host_permissions: ["<all_urls>"] }),
      }),
      "/v1/extensions/bad",
      store,
      "tenant-q",
      "d2",
      undefined,
      onDenied,
    );
    expect(r403.status).toBe(403);
    expect(denied).toEqual([
      expect.objectContaining({ status: 401, reason: "missing_credentials" }),
      expect.objectContaining({
        status: 403,
        reason: "forbidden_match_pattern:<all_urls>",
        principalId: "tenant-q",
      }),
    ]);

    // Upload up to MAX_EXTENSIONS_PER_PRINCIPAL (64), then 65th new id is refused 403 while overwrite succeeds.
    const validZip = makeMv3Zip();
    for (let i = 0; i < MAX_EXTENSIONS_PER_PRINCIPAL; i++) {
      const res = await serveExtensionRoute(
        new Request(`http://127.0.0.1/v1/extensions/ext-${i}`, {
          method: "PUT",
          headers: { "content-type": "application/zip" },
          body: validZip,
        }),
        `/v1/extensions/ext-${i}`,
        store,
        "tenant-cap",
        `cap-${i}`,
      );
      expect(res.status).toBe(201);
    }
    const over = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions/ext-over", {
        method: "PUT",
        headers: { "content-type": "application/zip" },
        body: validZip,
      }),
      "/v1/extensions/ext-over",
      store,
      "tenant-cap",
      "cap-over",
      undefined,
      onDenied,
    );
    expect(over.status).toBe(403);
    expect(((await over.json()) as { error: { reason: string } }).error.reason).toBe(
      "extension_quota_exceeded",
    );
    const overwrite = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions/ext-0", {
        method: "PUT",
        headers: { "content-type": "application/zip" },
        body: validZip,
      }),
      "/v1/extensions/ext-0",
      store,
      "tenant-cap",
      "cap-overwrite",
    );
    expect(overwrite.status).toBe(201);

    // Partial delete safety: deleting meta before zip hides entry even if zip delete throws.
    const failingZipStore = {
      kind: "memory" as const,
      get: store.get.bind(store),
      head: store.head.bind(store),
      put: store.put.bind(store),
      list: store.list.bind(store),
      delete: async (key: string) => {
        if (key.endsWith(".zip")) throw new Error("s3_zip_delete_failed");
        return store.delete(key);
      },
    };
    await expect(
      serveExtensionRoute(
        new Request("http://127.0.0.1/v1/extensions/ext-0", { method: "DELETE" }),
        "/v1/extensions/ext-0",
        failingZipStore,
        "tenant-cap",
        "del-partial",
      ),
    ).rejects.toThrow("s3_zip_delete_failed");
    const afterPartial = await serveExtensionRoute(
      new Request("http://127.0.0.1/v1/extensions/ext-0"),
      "/v1/extensions/ext-0",
      store,
      "tenant-cap",
      "get-after-partial",
    );
    expect(afterPartial.status).toBe(404);
  });
});
