// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { MemoryArtifactStore } from "@belljar/contracts";
import { ExtensionValidationError, packZipEntries, serveExtensionRoute } from "@belljar/contracts/extensions";
import { resolveLocalExtensionDirs } from "../src/extensions.ts";
import {
  createBrowser,
  LocalExtensionsClient,
  RemoteExtensionsClient,
  RemoteHttpError,
} from "../src/index.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const scratch = mkdtempSync(join(tmpdir(), "belljar-ext-sdk-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const manifest = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    manifest_version: 3,
    name: "Test Ext",
    version: "1.0.0",
    permissions: ["storage"],
    ...overrides,
  });
const zipOf = (overrides: Record<string, unknown> = {}) =>
  packZipEntries([
    { path: "manifest.json", data: enc(manifest(overrides)) },
    { path: "bg.js", data: enc("1;") },
  ]);
function unpackedDir(overrides: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(scratch, "unpacked-"));
  writeFileSync(join(dir, "manifest.json"), manifest(overrides));
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib", "bg.js"), "1;");
  return dir;
}

/** A fetch that serves `/v1/extensions*` from a memory store, recording each call. */
function extensionServer(status?: number) {
  const store = new MemoryArtifactStore();
  const calls: { method: string; path: string; auth: string | null; redirect?: RequestRedirect }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    calls.push({
      method: req.method,
      path,
      auth: req.headers.get("authorization"),
      redirect: init?.redirect,
    });
    if (status !== undefined) {
      const body = { error: { code: status === 403 ? "forbidden" : "payload_too_large", reason: "nope" } };
      return new Response(JSON.stringify(body), { status });
    }
    return serveExtensionRoute(req, path, store, "p1", "req-1");
  }) as typeof globalThis.fetch;
  return {
    store,
    calls,
    client: new RemoteExtensionsClient("http://127.0.0.1:1", "k1", fetchImpl),
    fetchImpl,
  };
}

describe("RemoteExtensionsClient", () => {
  test("uploads an unpacked dir and zip bytes, lists, gets, deletes, 404 -> null", async () => {
    const { client, calls } = extensionServer();
    const fromDir = await client.upload("ext-dir", unpackedDir());
    expect(fromDir).toMatchObject({ extensionId: "ext-dir", name: "Test Ext", fileCount: 2 });
    const fromZip = await client.upload("ext-zip", zipOf({ version: "2.0" }));
    expect(fromZip).toMatchObject({ extensionId: "ext-zip", version: "2.0" });
    const zipPath = join(scratch, "ext.zip");
    writeFileSync(zipPath, zipOf());
    expect((await client.upload("ext-file", zipPath)).sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((await client.list()).map((r) => r.extensionId)).toEqual(["ext-dir", "ext-file", "ext-zip"]);
    expect(await client.get("ext-zip")).toMatchObject({ version: "2.0" });
    expect(await client.get("missing")).toBeNull();
    expect(await client.delete("ext-zip")).toBe(true);
    expect(await client.get("ext-zip")).toBeNull();
    expect(calls[0]).toMatchObject({ method: "PUT", path: "/v1/extensions/ext-dir", auth: "Bearer k1" });
    expect(calls.every((c) => c.redirect === "error")).toBe(true);
  });

  test("an MV2 or proxy-permission extension fails locally before any request", async () => {
    const { client, calls } = extensionServer();
    await expect(client.upload("bad", zipOf({ manifest_version: 2 }))).rejects.toBeInstanceOf(
      ExtensionValidationError,
    );
    await expect(client.upload("bad", unpackedDir({ permissions: ["proxy"] }))).rejects.toThrow(
      "blocked_permission:proxy",
    );
    await expect(client.upload("../bad", zipOf())).rejects.toThrow("invalid_extension_id");
    expect(calls).toHaveLength(0);
  });

  for (const status of [403, 413])
    test(`HTTP ${status} maps to RemoteHttpError`, async () => {
      const { client } = extensionServer(status);
      const error = await client.upload("ext", zipOf()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RemoteHttpError);
      expect((error as RemoteHttpError).status).toBe(status);
    });
});

describe("LocalExtensionsClient and resolveLocalExtensionDirs", () => {
  test("upload/list/get/delete over a MemoryArtifactStore", async () => {
    const client = new LocalExtensionsClient(new MemoryArtifactStore());
    expect((await client.upload("loc", unpackedDir())).name).toBe("Test Ext");
    expect((await client.list()).map((r) => r.extensionId)).toEqual(["loc"]);
    expect(await client.get("loc")).toMatchObject({ extensionId: "loc" });
    expect(await client.delete("loc")).toBe(true);
    expect(await client.get("loc")).toBeNull();
  });

  test("without a store, calls fail with artifact_store_unavailable", async () => {
    const error = await new LocalExtensionsClient(undefined).list().catch((e: unknown) => e);
    expect((error as RemoteHttpError).reason).toBe("artifact_store_unavailable");
  });

  test("stages sources and stored ids, cleans up on success and on error", async () => {
    const store = new MemoryArtifactStore();
    await new LocalExtensionsClient(store, "p9").upload("stored", zipOf());
    const ok = await resolveLocalExtensionDirs({
      extensions: [zipOf(), unpackedDir()],
      extensionIds: ["stored"],
      artifactStore: store,
      principalId: "p9",
    });
    expect(ok.dirs).toHaveLength(3);
    expect(ok.dirs.every((d) => existsSync(join(d, "manifest.json")))).toBe(true);
    ok.cleanup();
    expect(ok.dirs.some((d) => existsSync(d))).toBe(false);

    const before = new Set(staged());
    const missing = resolveLocalExtensionDirs({
      extensions: [zipOf()],
      extensionIds: ["absent"],
      artifactStore: store,
      principalId: "p9",
    });
    await expect(missing).rejects.toThrow('Extension "absent" is not uploaded');
    expect(staged().filter((d) => !before.has(d))).toEqual([]);
    await expect(resolveLocalExtensionDirs({ extensionIds: ["x"], principalId: "p9" })).rejects.toThrow(
      "artifactStore",
    );
    const nine = Array.from({ length: 9 }, () => zipOf());
    await expect(resolveLocalExtensionDirs({ extensions: nine, principalId: "p9" })).rejects.toThrow(
      "too_many_extensions",
    );

    // Duplicate extensionIds are deduplicated locally (staged once, not twice)
    const dedup = await resolveLocalExtensionDirs({
      extensionIds: ["stored", "stored"],
      artifactStore: store,
      principalId: "p9",
    });
    expect(dedup.dirs).toHaveLength(1);
    dedup.cleanup();
  });
});

function staged(): string[] {
  return readdirSync(tmpdir()).filter((n) => n.startsWith("belljar-ext-") && !n.includes("sdk-test"));
}

describe("browser.open extensions", () => {
  test("remote open rejects local sources and forwards extensionIds in POST /v1/leases", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/v1/leases")) bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ error: { code: "forbidden", reason: "stop_here" } }), {
        status: 403,
      });
    }) as typeof globalThis.fetch;
    const browser = createBrowser({ endpoint: "http://127.0.0.1:1", apiKey: "k", fetch: fetchImpl });
    expect(browser.extensions).toBeInstanceOf(RemoteExtensionsClient);
    await expect(browser.open({ allow: [], extensions: ["./dir"] })).rejects.toThrow(
      "browser.extensions.upload",
    );
    expect(bodies).toHaveLength(0);
    await expect(browser.open({ allow: [], extensionIds: ["../bad"] })).rejects.toThrow(
      "invalid_extension_id",
    );
    await expect(browser.open({ allow: [], extensionIds: ["ext-1"] })).rejects.toThrow();
    expect(bodies).toEqual([expect.objectContaining({ extensionIds: ["ext-1"] })]);
    await browser.close();
  });

  test("local open stages dirs on SessionSpec and removes them on close and on acquire failure", async () => {
    const specs: Contracts.SessionSpec[] = [];
    let failAcquire = false;
    const now = Date.now();
    const provider = {
      acquire: async (spec: Contracts.SessionSpec, requestId: string) => {
        specs.push(spec);
        if (failAcquire) throw new Error("acquire boom");
        const lease = { ok: true, leaseId: "l1", requestId, principalId: spec.principalId, generation: 1 };
        return { ...lease, state: "allocated", acquiredAtMs: now, deadlineMs: spec.deadlineMs };
      },
      ready: async (p: Contracts.PendingLease) => ({
        lease: { ...p, state: "ready", readyAtMs: now, controlTokenHash: "h" },
        receipt: { leaseId: "l1", generation: 1 },
        controlToken: {
          tokenId: "t1",
          leaseId: "l1",
          generation: 1,
          role: "owner",
          capability: "full",
          token: "t",
        },
      }),
      openControl: async () =>
        ({
          leaseId: "l1",
          generation: 1,
          role: "owner",
          capability: "full",
          close: async () => {},
        }) as unknown,
      end: async () => ({ leaseId: "l1", generation: 1, reason: "completed", idempotentReplay: false }),
    } as unknown as Contracts.LeaseProvider;
    const browser = createBrowser({ provider });
    const session = await browser.open({ allow: [], extensions: [zipOf()] });
    const dirs = specs[0]?.stagedExtensionDirs ?? [];
    expect(dirs).toHaveLength(1);
    expect(existsSync(join(dirs[0] ?? "", "manifest.json"))).toBe(true);
    await session.close();
    expect(existsSync(dirs[0] ?? "")).toBe(false);

    failAcquire = true;
    await expect(browser.open({ allow: [], extensions: [zipOf()] })).rejects.toThrow("acquire boom");
    const failedDir = specs[1]?.stagedExtensionDirs?.[0] ?? "";
    expect(failedDir).not.toBe("");
    expect(existsSync(failedDir)).toBe(false);
    await expect(browser.open({ allow: [], extensionIds: ["x"] })).rejects.toThrow("artifactStore");

    // Closing a session whose control.close() throws still retires the lease and cleans staged dirs.
    failAcquire = false;
    const throwingProvider = {
      ...provider,
      openControl: async () =>
        ({
          leaseId: "l1",
          generation: 1,
          role: "owner",
          capability: "full",
          close: async () => {
            throw new Error("control close boom");
          },
        }) as unknown,
    } as unknown as Contracts.LeaseProvider;
    const browser2 = createBrowser({ provider: throwingProvider });
    const session2 = await browser2.open({ allow: [], extensions: [zipOf()] });
    const dir2 = specs[specs.length - 1]?.stagedExtensionDirs?.[0] ?? "";
    expect(existsSync(dir2)).toBe(true);
    await expect(session2.close()).rejects.toThrow("control close boom");
    expect(existsSync(dir2)).toBe(false);
    await browser2.close();
    await browser.close();
  });
});
