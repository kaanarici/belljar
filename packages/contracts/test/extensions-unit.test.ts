// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  BLOCKED_EXTENSION_PERMISSIONS,
  type ExtensionRecord,
  ExtensionValidationError,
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
});
