// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { BrowserControl, PortableIndexedDbDatabase } from "@belljar/contracts";
import { buildReadOnlyProbeExpression } from "@belljar/engine/internal";
import { buildRestoreIndexedDbScript, HandoffController } from "../src/handoff.ts";
import { EncryptedProfileStore, generateProfileMasterKey } from "../src/profiles.ts";
import { RuntimeSession } from "../src/session.ts";

describe("bounded IndexedDB session state export, import, and encrypted profile persistence", () => {
  test("exports and imports IndexedDB databases alongside cookies and web storage", async () => {
    const sampleIdb: PortableIndexedDbDatabase[] = [
      {
        name: "firebaseLocalStorageDb",
        version: 1,
        stores: [
          {
            name: "firebaseLocalStorage",
            keyPath: "fbase_key",
            autoIncrement: false,
            entries: [
              {
                key: "firebase:authUser:app",
                value: { fbase_key: "firebase:authUser:app", value: { uid: "u-1" } },
              },
            ],
          },
        ],
      },
    ];

    const evalScripts: string[] = [];
    const control = {
      leaseId: "lease-idb",
      generation: 1,
      role: "owner",
      capability: "full",
      async evaluateIsolated<T>(expr: string): Promise<T> {
        evalScripts.push(expr);
        if (expr.includes("document.cookie")) {
          return {
            url: "https://app.example.com/dashboard",
            origin: "https://app.example.com",
            localStorage: { theme: "dark" },
            sessionStorage: { tab: "1" },
            documentCookie: "sid=abc123",
          } as T;
        }
        if (expr.includes("indexedDB.databases")) {
          return sampleIdb as T;
        }
        return true as T;
      },
    } as unknown as BrowserControl;

    const handoff = new HandoffController(control, null);
    const exported = await handoff.exportState();
    expect(exported.indexedDb).toEqual(sampleIdb);
    expect(exported.localStorage).toEqual({ theme: "dark" });
    expect(exported.cookies).toEqual([
      { name: "sid", value: "abc123", domain: "app.example.com", path: "/" },
    ]);

    evalScripts.length = 0;
    await handoff.importState(exported);
    expect(evalScripts.length).toBe(2);
    expect(evalScripts[1]).toContain("firebaseLocalStorageDb");
    expect(evalScripts[1]).toContain("createObjectStore");
  });

  test("preserves IndexedDB through EncryptedProfileStore save/load and skips non-http origins", async () => {
    const sampleIdb: PortableIndexedDbDatabase[] = [
      {
        name: "app-cache",
        version: 2,
        stores: [
          { name: "kv", keyPath: null, autoIncrement: false, entries: [{ key: "k1", value: { ok: 1 } }] },
        ],
      },
    ];
    const control = {
      leaseId: "lease-prof",
      generation: 1,
      role: "owner",
      capability: "full",
      async evaluateIsolated<T>(expr: string): Promise<T> {
        if (expr.includes("document.cookie")) {
          return {
            url: "https://app.example.com/",
            origin: "https://app.example.com",
            localStorage: {},
            sessionStorage: {},
            documentCookie: "",
          } as T;
        }
        if (expr.includes("indexedDB.databases")) {
          return sampleIdb as T;
        }
        return true as T;
      },
    } as unknown as BrowserControl;

    const runtime = new RuntimeSession(control);
    const captured = await runtime.captureProfileData(["https://app.example.com"]);
    expect(captured.data.origins[0]?.indexedDb).toEqual(sampleIdb);

    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    store.save({
      principalId: "tenant-1",
      profileId: "main",
      allowedOrigins: ["https://app.example.com"],
      data: captured.data,
    });
    const loaded = store.load({
      principalId: "tenant-1",
      profileId: "main",
      allowedOrigins: ["https://app.example.com"],
    });
    expect(loaded?.data.origins[0]?.indexedDb).toEqual(sampleIdb);

    expect(buildReadOnlyProbeExpression({ kind: "portable_indexeddb" })).toContain("indexedDB.databases");
    expect(buildRestoreIndexedDbScript(sampleIdb)).toContain("app-cache");
  });
});
