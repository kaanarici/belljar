// SPDX-License-Identifier: Apache-2.0
// End-to-end Phase 2B verification: real Chrome, FleetRouter, Daemon, shared LocalArtifactStore,
// SDK (`browser.extensions` + remote & local `open()`), CLI `belljar extension`, and egress confinement.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createArtifactStore } from "@belljar/contracts";
import { AuditService } from "@belljar/contracts/audit";
import { ExtensionValidationError } from "@belljar/contracts/extensions";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer, type FleetRouterServer } from "@belljar/fleet";
import { createBrowser } from "@belljar/sdk";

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

describe("Phase 2B E2E: real Chrome confined MV3 extensions across FleetRouter, Daemon, ArtifactStore, SDK & CLI", () => {
  const workDir = mkdtempSync(join(tmpdir(), "belljar-p2b-e2e-"));
  const artifactRoot = join(workDir, "artifacts");
  const apiKeyA = `belljar_sk_${randomBytes(18).toString("base64url")}`;
  const apiKeyB = `belljar_sk_${randomBytes(18).toString("base64url")}`;
  const serviceToken = `belljar_svc_${randomBytes(18).toString("base64url")}`;
  const capKey = `belljar_cap_${randomBytes(18).toString("base64url")}`;
  const routerSecret = `belljar_rt_${randomBytes(18).toString("base64url")}`;

  let allowedServer: http.Server;
  let blockedServer: http.Server;
  let allowedOrigin = "";
  let blockedOrigin = "";
  let blockedHits = 0;
  let extDir = "";
  let badExtDir = "";
  let apiKeyFileA = "";
  let daemon: ReturnType<typeof startDaemon>;
  let router: FleetRouterServer;
  const daemonAudit = new AuditService({ nodeId: "node-p2b" });
  const routerAudit = new AuditService({ nodeId: "router-p2b" });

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
    apiKeyFileA = join(workDir, "key-a.txt");
    writeFileSync(apiKeyFileA, `${apiKeyA}\n`, { mode: 0o600 });

    const sharedStore = createArtifactStore({ kind: "local", rootDir: artifactRoot });
    daemon = startDaemon({
      nodeId: "node-p2b",
      hostname: "127.0.0.1",
      port: 0,
      backend: "local",
      artifactStore: sharedStore,
      auditService: daemonAudit,
      localProviderOptions: { maxConcurrent: 2, warmPoolSize: 1 },
      apiKeys: [
        {
          keyId: "direct-a",
          key: apiKeyA,
          principalId: "tenant-a",
          capabilityCeiling: "full",
          allowPublicInternet: true,
          allowAnyLoopback: true,
        },
      ],
      routerServiceTokens: [
        {
          tokenId: "router-svc",
          token: serviceToken,
          capabilityCeiling: "full",
          allowPublicInternet: true,
          allowAnyLoopback: true,
        },
      ],
      capacityReaderKeys: [capKey],
    });

    router = createFleetRouterServer({
      hostname: "127.0.0.1",
      port: 0,
      keyring: { activeKid: "rk1", keys: { rk1: routerSecret } },
      intentsDbPath: ":memory:",
      pollIntervalMs: 60_000,
      artifactStore: sharedStore,
      auditService: routerAudit,
      nodeServiceToken: serviceToken,
      authTokens: [
        { key: apiKeyA, tenantId: "tenant-a", keyId: "edge-a" },
        { key: apiKeyB, tenantId: "tenant-b", keyId: "edge-b" },
      ],
      nodes: [{ nodeId: "node-p2b", origin: daemon.origin, capacityKey: capKey }],
    });
    await router.router.pool.pollAllNow();
  }, 30_000);

  afterAll(async () => {
    await router?.close();
    await daemon?.close();
    await routerAudit.close();
    await daemonAudit.close();
    if (allowedServer) {
      allowedServer.closeAllConnections?.();
      await new Promise<void>((r) => allowedServer.close(() => r()));
    }
    if (blockedServer) {
      blockedServer.closeAllConnections?.();
      await new Promise<void>((r) => blockedServer.close(() => r()));
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  test("upload via FleetRouter -> hydrate on Daemon -> run in real Chrome -> confine egress -> tenant isolation -> audit", async () => {
    const browserA = createBrowser({ endpoint: router.origin, apiKey: apiKeyA });
    const browserB = createBrowser({ endpoint: router.origin, apiKey: apiKeyB });
    try {
      // Blocked permission fails fast before hitting the network.
      await expect(browserA.extensions.upload("evil-proxy", badExtDir)).rejects.toBeInstanceOf(
        ExtensionValidationError,
      );

      // Upload unpacked MV3 directory via FleetRouter into shared ArtifactStore.
      const uploaded = await browserA.extensions.upload("corp-helper", extDir);
      expect(uploaded.extensionId).toBe("corp-helper");
      expect(uploaded.manifestVersion).toBe(3);
      expect(uploaded.name).toBe("Belljar E2E valid-mv3");

      expect((await browserA.extensions.list()).map((e) => e.extensionId)).toEqual(["corp-helper"]);
      expect(await browserB.extensions.get("corp-helper")).toBeNull();
      expect(await browserB.extensions.list()).toEqual([]);

      // Remote open rejects local paths (`extensions`) and accepts uploaded `extensionIds`.
      await expect(
        browserA.open({ extensions: [extDir], egressPolicy: { allowLoopbackOrigins: [allowedOrigin] } }),
      ).rejects.toThrow(/upload/i);

      blockedHits = 0;
      const session = await browserA.open({
        capability: "full",
        extensionIds: ["corp-helper"],
        egressPolicy: { allowLoopbackOrigins: [allowedOrigin] },
      });
      try {
        await session.goto(`${allowedOrigin}/`);
        let title = "";
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          title = (await session.snapshot()).title;
          if (title.includes("fetch=") && !title.includes("fetch=pending")) break;
          await Bun.sleep(50);
        }
        expect(title).toBe("ext=fleet-mv3-ok;fetch=blocked");
        expect(blockedHits).toBe(0);
      } finally {
        await session.close();
      }

      expect(await browserA.extensions.delete("corp-helper")).toBe(true);
      expect(await browserA.extensions.get("corp-helper")).toBeNull();

      await routerAudit.flush();
      await daemonAudit.flush();
      const routerEvents = (await routerAudit.query({ limit: 100 })).events.map((e) => e.event);
      const daemonEvents = (await daemonAudit.query({ limit: 100 })).events.map((e) => e.event);
      expect(routerEvents).toContain("extension.uploaded");
      expect(routerEvents).toContain("extension.deleted");
      expect(daemonEvents).toContain("extension.loaded");
    } finally {
      await browserA.close();
      await browserB.close();
    }
  }, 45_000);

  test("local createBrowser().open({ extensions }) and CLI `belljar extension` work end-to-end", async () => {
    // 1. CLI `belljar extension upload|ls|inspect|rm` against FleetRouter
    const cliEntry = resolve(import.meta.dir, "../../packages/cli/src/cli.ts");
    const env: Record<string, string | undefined> = { ...process.env, NO_PROXY: "127.0.0.1,localhost" };
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.ALL_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.all_proxy;
    const runCli = (args: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveProc, rejectProc) => {
        const proc = spawn(
          process.execPath,
          [
            cliEntry,
            "extension",
            ...args,
            "--endpoint",
            router.origin,
            "--api-key-file",
            apiKeyFileA,
            "--json",
          ],
          { env, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        proc.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        proc.once("error", rejectProc);
        proc.once("exit", (status) => resolveProc({ status, stdout, stderr }));
      });

    const up = await runCli(["upload", "cli-ext", extDir]);
    expect(up.status).toBe(0);
    expect(JSON.parse(up.stdout).extension.extensionId).toBe("cli-ext");

    const ls = await runCli(["ls"]);
    expect(ls.status).toBe(0);
    expect(JSON.parse(ls.stdout).extensions.map((e: { extensionId: string }) => e.extensionId)).toContain(
      "cli-ext",
    );

    const insp = await runCli(["inspect", "cli-ext"]);
    expect(insp.status).toBe(0);
    expect(JSON.parse(insp.stdout).extension.manifestVersion).toBe(3);

    const rm = await runCli(["rm", "cli-ext"]);
    expect(rm.status).toBe(0);
    expect(JSON.parse(rm.stdout).deleted).toBe(true);

    // 2. Local SDK `open({ extensions: [extDir] })` on real Chrome
    const localBrowser = createBrowser({ warmPoolSize: 0 });
    const session = await localBrowser.open({
      capability: "full",
      extensions: [extDir],
      egressPolicy: { allowLoopbackOrigins: [allowedOrigin] },
    });
    try {
      await session.goto(`${allowedOrigin}/local`);
      let localTitle = "";
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        localTitle = (await session.snapshot()).title;
        if (localTitle.includes("ext=fleet-mv3-ok")) break;
        await Bun.sleep(50);
      }
      expect(localTitle).toContain("ext=fleet-mv3-ok");
    } finally {
      await session.close();
      await localBrowser.close();
    }
  }, 45_000);
});
