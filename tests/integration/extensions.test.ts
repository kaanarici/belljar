// SPDX-License-Identifier: Apache-2.0
// Extensions in real Chrome: they run, and they reach no more than their session may.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localArtifacts } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { type RouterServer, startRouter } from "@belljar/fleet";
import { type BrowserSession, createBrowser } from "@belljar/sdk";
import { ExtensionValidationError } from "@belljar/sdk/internal";

function makeExtensionDir(
  root: string,
  name: string,
  blockedOrigin: string,
  permissions: string[] = ["storage"],
): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: `Belljar E2E ${name}`,
      version: "1.0.0",
      permissions,
      host_permissions: ["http://127.0.0.1/*"],
      content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["content.js"], run_at: "document_end" }],
    }),
  );
  writeFileSync(
    join(dir, "content.js"),
    `
document.title = "ext=fleet-mv3-ok;fetch=pending";
fetch(${JSON.stringify(`${blockedOrigin}/probe`)})
  .then((r) => { document.title = "ext=fleet-mv3-ok;fetch=status-" + r.status; })
  .catch(() => { document.title = "ext=fleet-mv3-ok;fetch=blocked"; });
`,
  );
  return dir;
}

describe("extensions", () => {
  const workDir = mkdtempSync(join(tmpdir(), "belljar-extensions-e2e-"));
  const [keyA, keyB] = ["belljar_sk_ext_a_0123456789", "belljar_sk_ext_b_0123456789"];
  const nodeServiceToken = "belljar_svc_ext_0123456789";
  const adminToken = "belljar_adm_ext_0123456789";
  const capacityKey = "belljar_cap_ext_0123456789";
  let allowedServer: http.Server;
  let blockedServer: http.Server;
  let allowedOrigin = "";
  let blockedOrigin = "";
  let blockedHits = 0;
  let extDir = "";
  let badExtDir = "";
  let daemon: ReturnType<typeof startDaemon>;
  let router: RouterServer;

  beforeAll(async () => {
    allowedServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Allowed Page</title><h1>Allowed</h1>");
    });
    blockedServer = http.createServer((_req, res) => {
      blockedHits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("should-never-be-reached");
    });
    allowedServer.listen(0, "127.0.0.1");
    blockedServer.listen(0, "127.0.0.1");
    await Promise.all([once(allowedServer, "listening"), once(blockedServer, "listening")]);
    allowedOrigin = `http://127.0.0.1:${(allowedServer.address() as net.AddressInfo).port}`;
    blockedOrigin = `http://127.0.0.1:${(blockedServer.address() as net.AddressInfo).port}`;

    extDir = makeExtensionDir(workDir, "valid-mv3", blockedOrigin);
    badExtDir = makeExtensionDir(workDir, "evil-proxy", blockedOrigin, ["proxy"]);

    const artifacts = localArtifacts(join(workDir, "artifacts"));
    daemon = startDaemon({
      nodeId: "node",
      artifacts,
      local: { maxConcurrent: 2, warmPoolSize: 1 },
      apiKeys: [{ keyId: "a", key: keyA, principalId: "tenant-a" }],
      routerServiceTokens: [{ token: nodeServiceToken, allowAnyLoopback: true }],
      adminTokens: [adminToken],
      capacityReaderKeys: [capacityKey],
    });
    router = startRouter({
      nodes: [{ nodeId: "node", origin: daemon.origin }],
      apiKeys: [
        { key: keyA, principalId: "tenant-a", keyId: "a" },
        { key: keyB, principalId: "tenant-b", keyId: "b" },
      ],
      artifacts,
      nodeServiceToken,
      capacityKey,
      adminTokens: [adminToken],
      routeSecret: "a route secret of more than 32 bytes",
      intentsDb: ":memory:",
    });
    await router.ready;
  }, 30_000);
  afterAll(async () => {
    await router?.close();
    await daemon?.close();
    allowedServer?.close();
    blockedServer?.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  /** The page's title once the extension's own request was answered or refused. */
  async function titleOf(session: BrowserSession): Promise<string> {
    await session.goto(`${allowedOrigin}/`);
    let title = "";
    for (let waited = 0; waited < 5_000 && !/fetch=(?!pending)/.test(title); waited += 50) {
      ({ title } = await session.snapshot());
      await Bun.sleep(50);
    }
    return title;
  }

  test("one uploaded through a router runs in its tenant's sessions, confined and on record", async () => {
    await using browserA = createBrowser({ endpoint: router.origin, apiKey: keyA });
    await using browserB = createBrowser({ endpoint: router.origin, apiKey: keyB });
    await expect(browserA.extensions.upload("evil", badExtDir)).rejects.toBeInstanceOf(
      ExtensionValidationError,
    );
    expect(await browserA.extensions.upload("corp-helper", extDir)).toMatchObject({
      extensionId: "corp-helper",
      name: "Belljar E2E valid-mv3",
    });
    expect((await browserA.extensions.list()).map(({ extensionId }) => extensionId)).toEqual(["corp-helper"]);
    expect(await browserB.extensions.list()).toEqual([]);
    await expect(browserB.open({ allow: [allowedOrigin], extensionIds: ["corp-helper"] })).rejects.toThrow();
    const session = await browserA.open({ allow: [allowedOrigin], extensionIds: ["corp-helper"] });
    expect(await titleOf(session)).toBe("ext=fleet-mv3-ok;fetch=blocked");
    expect(blockedHits).toBe(0);
    await session.close();
    expect(await browserA.extensions.delete("corp-helper")).toBe(true);
    const happened = async (endpoint: string) => {
      await using admin = createBrowser({ endpoint, apiKey: keyA });
      return (await admin.listAuditEvents({ adminToken, limit: 100 })).events.map(({ event }) => event);
    };
    expect(await happened(router.origin)).toEqual(
      expect.arrayContaining(["extension.uploaded", "extension.deleted"]),
    );
    expect(await happened(daemon.origin)).toContain("extension.loaded");
  }, 45_000);

  test("one from a folder runs in a local session, just as confined", async () => {
    await using browser = createBrowser({ warmPoolSize: 0 });
    await using session = await browser.open({ allow: [allowedOrigin], extensions: [extDir] });
    expect(await titleOf(session)).toBe("ext=fleet-mv3-ok;fetch=blocked");
    expect(blockedHits).toBe(0);
  }, 45_000);
});
