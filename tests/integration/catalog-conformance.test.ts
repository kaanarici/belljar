// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  CatalogOpError,
  formatGenerationEtag,
  type SnapshotCatalogResult,
  type WatchCatalogResult,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import type { BelljarBrowser } from "@belljar/sdk";
import { buildBelljarBinary, hostBinaryTarget } from "../../scripts/build-binary.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BUILT_SDK_PATH = join(REPO_ROOT, "packages/sdk/dist/index.js");
const HOST_TARGET = hostBinaryTarget();
const BINARY_SRC = join(REPO_ROOT, `dist-bin/belljar-${HOST_TARGET}`);

type BuiltSdkModule = typeof import("@belljar/sdk");

interface McpClient {
  call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  listTools(): Promise<string[]>;
  close(): Promise<void>;
}

function startFixtureServer(): Promise<{ server: Server; origin: string }> {
  return new Promise((resolveReady, reject) => {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/tick") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (path === "/form") {
        res.end(`<!doctype html><html><head><title>Small Form</title></head><body>
          <main>
            <h1>Small Form</h1>
            <label for="note">Note</label>
            <input id="note" aria-label="Note" type="text" value="alpha" />
            <button id="inc" onclick="const n=++window.__n; document.getElementById('count').textContent='count=' + n; fetch('/tick?n=' + n);">Increment</button>
            <p id="count">count=0</p>
            <a href="/item/42">Item 42</a>
          </main>
          <script>window.__n = 0;</script>
        </body></html>`);
        return;
      }
      if (path === "/iframe") {
        res.end(`<!doctype html><html><head><title>Held Frame</title></head><body>
          <a href="/frame-link">Frame Link</a>
          <button id="frame-btn">Frame Action</button>
        </body></html>`);
        return;
      }
      if (path === "/changed") {
        res.end(`<!doctype html><html><head><title>Held Changed Page</title></head><body>
          <main>
            <h1>Held Changed Page</h1>
            <p id="status">rev=0</p>
            <button id="mutate" onclick="const s=document.getElementById('status'); s.textContent='rev=' + (++window.__rev);">Mutate</button>
            <a href="/catalog/alpha">Catalog Alpha</a>
            <a href="/catalog/beta">Catalog Beta</a>
            <iframe title="Held Frame" src="/iframe" width="240" height="80"></iframe>
          </main>
          <script>window.__rev = 0;</script>
        </body></html>`);
        return;
      }
      res.end("<!doctype html><html><body>ok</body></html>");
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolveReady({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function cleanLoopbackEnv(extra: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(http|https|all)_proxy$/i.test(k)) continue;
    merged[k] = v;
  }
  return { ...merged, ...extra, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
}

function runInstalledCli(
  binPath: string,
  cwd: string,
  env: Record<string, string>,
  args: string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolveDone) => {
    const proc = spawn(binPath, args, {
      cwd,
      env: cleanLoopbackEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    proc.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolveDone({ status: 124, stdout, stderr: `${stderr}\nCLI timed out` });
    }, 45_000);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolveDone({ status: code ?? 1, stdout, stderr });
    });
  });
}

function spawnInstalledMcp(
  binPath: string,
  cwd: string,
  env: Record<string, string>,
  args: string[],
): McpClient {
  const proc = spawn(binPath, ["mcp", ...args], {
    cwd,
    env: cleanLoopbackEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
      if (msg.id === undefined) continue;
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message ?? "mcp_error"));
      else waiter.resolve(msg.result);
    }
  });

  const rpc = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolveRpc, rejectRpc) => {
      const id = nextId++;
      pending.set(id, { resolve: resolveRpc, reject: rejectRpc });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const ready = rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  });

  return {
    async listTools() {
      await ready;
      const res = (await rpc("tools/list", {})) as { tools: Array<{ name: string }> };
      return res.tools.map((t) => t.name);
    },
    async call(name, callArgs) {
      await ready;
      return (await rpc("tools/call", { name, arguments: callArgs })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
    },
    async close() {
      proc.stdin.end();
      await new Promise<void>((done) => {
        const t = setTimeout(() => {
          proc.kill("SIGKILL");
          done();
        }, 5_000);
        proc.once("exit", () => {
          clearTimeout(t);
          done();
        });
      });
    },
  };
}

function normalizeTree(tree: string): string {
  return tree
    .split("\n")
    .map((line) => line.replace(/@[ew]\d+/g, "@REF"))
    .join("\n")
    .trim();
}

function extractHrefs(tree: string): string[] {
  return [...tree.matchAll(/href=([^\s\]]+)/g)].map((m) => m[1] ?? "").sort();
}

describe("I01 catalog_matrix: installed TS SDK, CLI binary, and MCP across local, daemon, and routed", () => {
  let workDir: string;
  let installedBin: string;
  let builtSdk: BuiltSdkModule;
  let fixture: { server: Server; origin: string };
  let daemon1: ReturnType<typeof startDaemon>;
  let daemon2: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let daemonKey = "";
  let routerKey = "";
  let daemonKeyFile = "";
  let routerKeyFile = "";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-i03a-"));
    if (!existsSync(BINARY_SRC)) {
      await buildBelljarBinary(HOST_TARGET, join(REPO_ROOT, "dist-bin"), { gzip: false });
    }
    installedBin = join(workDir, "belljar");
    copyFileSync(BINARY_SRC, installedBin);
    builtSdk = (await import(BUILT_SDK_PATH)) as BuiltSdkModule;
    fixture = await startFixtureServer();

    daemonKey = "bj_i03a_daemon_key_1234567890";
    const capKey = "bj_i03a_cap_key_1234567890";
    routerKey = "bj_i03a_router_key_1234567890";
    daemonKeyFile = join(workDir, "daemon.key");
    routerKeyFile = join(workDir, "router.key");
    writeFileSync(daemonKeyFile, `${daemonKey}\n`, { mode: 0o600 });
    writeFileSync(routerKeyFile, `${routerKey}\n`, { mode: 0o600 });

    const apiKeys = [
      { keyId: "d-key", key: daemonKey, principalId: "i03a-tenant", allowAnyLoopback: true },
      { keyId: "r-key", key: routerKey, principalId: "i03a-tenant", allowAnyLoopback: true },
    ];
    daemon1 = startDaemon({
      nodeId: "i03a-node-1",
      hostname: "127.0.0.1",
      port: 0,
      journalDbPath: join(workDir, "d1.sqlite"),
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
      apiKeys,
      capacityReaderKeys: [capKey],
    });
    daemon2 = startDaemon({
      nodeId: "i03a-node-2",
      hostname: "127.0.0.1",
      port: 0,
      journalDbPath: join(workDir, "d2.sqlite"),
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 4 },
      apiKeys,
      capacityReaderKeys: [capKey],
    });

    router = createFleetRouterServer({
      hostname: "127.0.0.1",
      port: 0,
      intentsDbPath: ":memory:",
      pollIntervalMs: 60_000,
      keyring: {
        activeKid: "rk1",
        keys: { rk1: createHash("sha256").update("i03a-route-secret").digest("hex") },
      },
      authTokens: [{ key: routerKey, principalId: "i03a-tenant" }],
      nodes: [
        { nodeId: "i03a-node-1", origin: daemon1.origin, capacityKey: capKey },
        { nodeId: "i03a-node-2", origin: daemon2.origin, capacityKey: capKey },
      ],
    });
    await router.router.pool.pollAllNow();
  }, 60_000);

  afterAll(async () => {
    await router?.close().catch(() => undefined);
    await daemon1?.close().catch(() => undefined);
    await daemon2?.close().catch(() => undefined);
    fixture?.server.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 30_000);

  async function probeTier(
    tierName: "local" | "daemon" | "routed",
    pagePath: "/form" | "/changed",
    buttonLabel: string,
    expectedAfterMutate: string,
    expectedHrefs: string[],
  ): Promise<{
    tsTree: string;
    cliTree: string;
    mcpTree: string;
    tsWatchDiff: string;
    cliWatchDiff: string;
    mcpWatchDiff: string;
  }> {
    const url = `${fixture.origin}${pagePath}`;
    const tierHome = mkdtempSync(join(workDir, `home-${tierName}-`));
    const env = {
      HOME: tierHome,
      CODEX_HOME: join(tierHome, ".codex"),
      CLAUDE_CONFIG_DIR: join(tierHome, ".claude"),
      BELLJAR_ALLOW_LOOPBACK_EGRESS: "1",
    };
    const remoteCfg =
      tierName === "daemon"
        ? { endpoint: daemon1.origin, apiKey: daemonKey, keyFile: daemonKeyFile }
        : tierName === "routed"
          ? { endpoint: router.origin, apiKey: routerKey, keyFile: routerKeyFile }
          : null;

    // 1. Built TS SDK
    const browser: BelljarBrowser = remoteCfg
      ? builtSdk.createBrowser({ endpoint: remoteCfg.endpoint, apiKey: remoteCfg.apiKey })
      : builtSdk.createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });
    let tsTree = "";
    let tsWatchDiff = "";
    try {
      const session = await browser.open({ allow: [fixture.origin], ttlMs: 60_000 });
      try {
        await session.goto(url);
        const snap = await session.snapshot({ includeProvenance: true });
        tsTree = snap.tree;
        expect(extractHrefs(tsTree)).toEqual(expectedHrefs);
        expect(snap.provenance?.linkCount).toBeGreaterThanOrEqual(expectedHrefs.length);
        const ownerSnapId = snap.snapshotId;
        const w0 = await session.watchPoll({ after: 0, waitMs: 0 });
        const initEv = w0.events[0];
        expect(initEv?.kind).toBe("initial");
        expect(initEv?.kind === "initial" ? initEv.tree : "").toContain("@w");
        const btnRef = Object.values(snap.nodes).find((n) => n.name === buttonLabel)?.ref;
        expect(btnRef).toBeDefined();
        await session.act({ op: "click", target: btnRef as string });
        const w1 = await session.watchPoll({
          after: w0.cursor,
          waitMs: 1_500,
          pollIntervalMs: 25,
          debounceMs: 0,
        });
        expect(w1.events.some((e) => e.kind === "diff" && e.diff.includes(expectedAfterMutate))).toBe(true);
        tsWatchDiff = w1.events.map((e) => (e.kind === "diff" ? e.diff : "")).join("\n");
        const snapAfterWatch = await session.snapshot({ diff: false });
        expect(snapAfterWatch.snapshotId).toBeGreaterThanOrEqual(ownerSnapId + 1);
      } finally {
        await session.close();
      }
    } finally {
      await browser.close();
    }

    // 2. Installed CLI binary (executed outside source checkout)
    const remoteCliFlags = remoteCfg
      ? ["--endpoint", remoteCfg.endpoint, "--api-key-file", remoteCfg.keyFile]
      : [];
    const sessName = `${tierName}-${pagePath.slice(1)}`;
    let cliTree = "";
    let cliWatchDiff = "";
    const openRes = await runInstalledCli(installedBin, tierHome, env, [
      "browse",
      "open",
      url,
      "--session",
      sessName,
      "--allow",
      fixture.origin,
      "--json",
      ...remoteCliFlags,
    ]);
    if (openRes.status !== 0) {
      throw new Error(
        `CLI browse open (${tierName}) exited ${openRes.status}: ${openRes.stdout} ${openRes.stderr}`,
      );
    }
    try {
      const snapRes = await runInstalledCli(installedBin, tierHome, env, [
        "browse",
        "snapshot",
        "--session",
        sessName,
        "--include-provenance",
        "--json",
        ...remoteCliFlags,
      ]);
      expect(snapRes.status).toBe(0);
      const cliSnap = (JSON.parse(snapRes.stdout) as { snapshot: SnapshotCatalogResult }).snapshot;
      cliTree = cliSnap.tree;
      expect(extractHrefs(cliTree)).toEqual(expectedHrefs);
      const w0Res = await runInstalledCli(installedBin, tierHome, env, [
        "browse",
        "watch",
        "--session",
        sessName,
        "--after",
        "0",
        "--wait-ms",
        "0",
        "--json",
        ...remoteCliFlags,
      ]);
      expect(w0Res.status).toBe(0);
      const w0 = (JSON.parse(w0Res.stdout) as { watch: WatchCatalogResult }).watch;
      expect(w0.events[0]?.kind).toBe("initial");
      const btnRef = Object.values(cliSnap.nodes).find((n) => n.name === buttonLabel)?.ref;
      expect(btnRef).toBeDefined();
      const clickRes = await runInstalledCli(installedBin, tierHome, env, [
        "browse",
        "click",
        btnRef as string,
        "--session",
        sessName,
        "--json",
        ...remoteCliFlags,
      ]);
      expect(clickRes.status).toBe(0);
      const w1Res = await runInstalledCli(installedBin, tierHome, env, [
        "browse",
        "watch",
        "--session",
        sessName,
        "--after",
        String(w0.cursor),
        "--wait-ms",
        "1500",
        "--poll-interval-ms",
        "25",
        "--debounce-ms",
        "0",
        "--json",
        ...remoteCliFlags,
      ]);
      expect(w1Res.status).toBe(0);
      const w1 = (JSON.parse(w1Res.stdout) as { watch: WatchCatalogResult }).watch;
      expect(w1.events.some((e) => e.kind === "diff" && e.diff.includes(expectedAfterMutate))).toBe(true);
      cliWatchDiff = w1.events.map((e) => (e.kind === "diff" ? e.diff : "")).join("\n");

      const badFlagRes = await runInstalledCli(installedBin, tierHome, env, [
        "browse",
        "watch",
        "--session",
        sessName,
        "--limit",
        "0",
        ...remoteCliFlags,
      ]);
      expect(badFlagRes.status).toBe(1);
    } finally {
      await runInstalledCli(installedBin, tierHome, env, [
        "browse",
        "close",
        "--session",
        sessName,
        ...remoteCliFlags,
      ]);
      if (!remoteCfg) {
        await runInstalledCli(installedBin, tierHome, env, ["browse", "daemon", "stop"]);
      }
    }

    // 3. Installed MCP binary (stdio)
    const mcpArgs = [
      "--allow-loopback-egress",
      ...(remoteCfg ? ["--endpoint", remoteCfg.endpoint, "--api-key-file", remoteCfg.keyFile] : []),
    ];
    const mcp = spawnInstalledMcp(installedBin, tierHome, env, mcpArgs);
    let mcpTree = "";
    let mcpWatchDiff = "";
    try {
      const tools = await mcp.listTools();
      expect(tools).toContain("browser_snapshot");
      expect(tools).toContain("browser_watch");
      const opened = await mcp.call("browser_open", { url, allow: [fixture.origin] });
      expect(opened.isError).not.toBe(true);
      const sid = (JSON.parse(opened.content[0]?.text ?? "{}") as { sessionId: string }).sessionId;
      const snapReply = await mcp.call("browser_snapshot", { sessionId: sid });
      expect(snapReply.isError).not.toBe(true);
      mcpTree = snapReply.content[1]?.text ?? "";
      expect(extractHrefs(mcpTree)).toEqual(expectedHrefs);
      const w0Reply = await mcp.call("browser_watch", { sessionId: sid, after: 0, waitMs: 0 });
      expect(w0Reply.isError).not.toBe(true);
      const w0 = JSON.parse(w0Reply.content[0]?.text ?? "{}") as WatchCatalogResult;
      expect(w0.events[0]?.kind).toBe("initial");
      const btnMatch = mcpTree.match(new RegExp(`button (@e\\d+) "${buttonLabel}"`));
      expect(btnMatch?.[1]).toBeDefined();
      const actReply = await mcp.call("browser_act", {
        sessionId: sid,
        steps: [{ op: "click", target: btnMatch?.[1] }],
      });
      expect(actReply.isError).not.toBe(true);
      const w1Reply = await mcp.call("browser_watch", {
        sessionId: sid,
        after: w0.cursor,
        waitMs: 1_500,
        pollIntervalMs: 25,
        debounceMs: 0,
      });
      expect(w1Reply.isError).not.toBe(true);
      const w1 = JSON.parse(w1Reply.content[0]?.text ?? "{}") as WatchCatalogResult;
      expect(w1.events.some((e) => e.kind === "diff" && e.diff.includes(expectedAfterMutate))).toBe(true);
      mcpWatchDiff = w1.events.map((e) => (e.kind === "diff" ? e.diff : "")).join("\n");
      const badMcp = await mcp.call("browser_watch", { sessionId: sid, limit: 0 });
      expect(badMcp.isError).toBe(true);
      await mcp.call("browser_close", { sessionId: sid });
    } finally {
      await mcp.close();
    }

    expect(normalizeTree(cliTree)).toBe(normalizeTree(tsTree));
    expect(normalizeTree(mcpTree)).toBe(normalizeTree(tsTree));
    expect(tsWatchDiff).toContain(expectedAfterMutate);
    expect(cliWatchDiff).toContain(expectedAfterMutate);
    expect(mcpWatchDiff).toContain(expectedAfterMutate);
    return { tsTree, cliTree, mcpTree, tsWatchDiff, cliWatchDiff, mcpWatchDiff };
  }

  test("TS SDK, installed CLI binary, and installed MCP binary match across local, daemon, and routed on /form and /changed", async () => {
    const formLocal = await probeTier("local", "/form", "Increment", "count=1", ["/item/42"]);
    const formDaemon = await probeTier("daemon", "/form", "Increment", "count=1", ["/item/42"]);
    const formRouted = await probeTier("routed", "/form", "Increment", "count=1", ["/item/42"]);
    expect(normalizeTree(formDaemon.tsTree)).toBe(normalizeTree(formLocal.tsTree));
    expect(normalizeTree(formRouted.tsTree)).toBe(normalizeTree(formLocal.tsTree));

    const changedLocal = await probeTier("local", "/changed", "Mutate", "rev=1", [
      "/catalog/alpha",
      "/catalog/beta",
      "/frame-link",
    ]);
    const changedDaemon = await probeTier("daemon", "/changed", "Mutate", "rev=1", [
      "/catalog/alpha",
      "/catalog/beta",
      "/frame-link",
    ]);
    const changedRouted = await probeTier("routed", "/changed", "Mutate", "rev=1", [
      "/catalog/alpha",
      "/catalog/beta",
      "/frame-link",
    ]);
    expect(normalizeTree(changedDaemon.tsTree)).toBe(normalizeTree(changedLocal.tsTree));
    expect(normalizeTree(changedRouted.tsTree)).toBe(normalizeTree(changedLocal.tsTree));
  }, 180_000);

  test("N-1 (1.0) client interoperability, version negotiation (426), unknown-field rejection (400), and GET /v1/version", async () => {
    for (const baseUrl of [daemon1.origin, router.origin]) {
      const verRes = await fetch(`${baseUrl}/v1/version`);
      expect(verRes.status).toBe(200);
      const verBody = (await verRes.json()) as {
        version: string;
        minClient: string;
      };
      expect(verBody.version).toBe(CATALOG_VERSION);
      expect(verBody.minClient).toBe("1.0");
    }

    await router.router.pool.pollAllNow();
    const createRes = await fetch(`${router.origin}/v1/leases?waitMs=2000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${routerKey}`,
        "content-type": "application/json",
        "idempotency-key": "i03a-n1-negotiation",
      },
      body: JSON.stringify({ ttlMs: 60_000, egress: { allowLoopbackOrigins: [fixture.origin] } }),
    });
    if (![201, 202].includes(createRes.status)) {
      throw new Error(`router create failed (${createRes.status}): ${await createRes.text()}`);
    }
    const created = (await createRes.json()) as {
      handle: string;
      status: { ready?: unknown; generation: number; owner?: { token: string } };
    };
    let status = created.status;
    for (let i = 0; i < 12 && (!status.ready || !status.owner); i++) {
      const poll = await fetch(
        `${router.origin}/v1/leases/${encodeURIComponent(created.handle)}?waitMs=2000&include=owner`,
        { headers: { authorization: `Bearer ${routerKey}` } },
      );
      expect(poll.status).toBe(200);
      status = (await poll.json()) as typeof status;
    }
    expect(status.ready).toBeDefined();
    expect(status.owner).toBeDefined();
    const attachRes = await fetch(
      `${router.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${status.owner?.token}`,
          "if-match": formatGenerationEtag(status.generation),
          "content-type": "application/json",
        },
        body: JSON.stringify({ op: "attach", capability: "full" }),
      },
    );
    expect(attachRes.status).toBe(200);
    const ctrlGrant = ((await attachRes.json()) as { grant: { token: string } }).grant;
    try {
      const postOp = async (
        versionHeader: string,
        op: string,
        args: Record<string, unknown>,
      ): Promise<{ status: number; body: Record<string, unknown> }> => {
        const res = await fetch(`${router.origin}/v1/leases/${encodeURIComponent(created.handle)}/ops`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ctrlGrant.token}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(status.generation),
            [CATALOG_VERSION_HEADER]: versionHeader,
          },
          body: JSON.stringify({ op, args }),
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      const gotoRes = await postOp("1.1", "goto", {
        url: `${fixture.origin}/form`,
        options: { waitUntil: "load" },
      });
      expect(gotoRes.status).toBe(200);

      // N-1 (1.0) valid call succeeds
      const v10Ok = await postOp("1.0", "snapshot", { interactive: true });
      expect(v10Ok.status).toBe(200);

      // N-1 (1.0) rejects 1.1-only field with 400 invalid_argument + retryable=false
      const v10NewField = await postOp("1.0", "snapshot", { includeProvenance: true });
      expect(v10NewField.status).toBe(400);
      expect((v10NewField.body.error as { code: string; retryable?: boolean }).code).toBe("invalid_argument");
      expect((v10NewField.body.error as { retryable?: boolean }).retryable).toBe(false);

      // Unsupported versions fail with 426 version_unsupported + retryable=false
      for (const badVer of ["0.9", "1.2", "2.0", ""]) {
        const bad = await postOp(badVer, "watch", { after: 0 });
        expect(bad.status).toBe(426);
        expect((bad.body.error as { code: string; retryable?: boolean }).code).toBe("version_unsupported");
        expect((bad.body.error as { retryable?: boolean }).retryable).toBe(false);
      }

      // Unknown field fails with 400 invalid_argument
      const unknownField = await postOp("1.1", "watch", { cursor: 0 });
      expect(unknownField.status).toBe(400);
      expect((unknownField.body.error as { code: string }).code).toBe("invalid_argument");

      // Built N-1 CatalogClientV10 works against live daemon via router
      const v10Client = new builtSdk.CatalogClientV10({
        transportKind: "remote",
        invoke: async <K extends "snapshot" | "watch">(
          op: K,
          args: unknown,
          options?: { clientVersion?: string },
        ) => {
          const out = await postOp(options?.clientVersion ?? "1.0", op, args as Record<string, unknown>);
          if (out.status >= 400) {
            const err = out.body.error as { code: string; reason?: string };
            throw new CatalogOpError(err.code as never, err.reason ?? err.code);
          }
          return (out.body as { value: unknown }).value as never;
        },
      });
      const v10Snap = await v10Client.snapshot({ interactive: true, diff: false });
      expect(v10Snap.tree).toContain("Increment");
      const v10Watch = await v10Client.watch({ after: 0, waitMs: 0 });
      expect(v10Watch.events[0]?.kind).toBe("initial");
    } finally {
      await fetch(`${router.origin}/v1/leases/${encodeURIComponent(created.handle)}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${routerKey}`,
          "if-match": formatGenerationEtag(status.generation),
        },
      });
    }
  }, 60_000);

  test("fixed-result response grows <= 5% after 500 actions while explicit controlTrace keeps full history", async () => {
    const browser = builtSdk.createBrowser({ endpoint: daemon1.origin, apiKey: daemonKey });
    try {
      const session = await browser.open({ allow: [fixture.origin], ttlMs: 120_000 });
      try {
        await session.goto(`${fixture.origin}/form`);
        const snap0 = await session.snapshot({ interactive: true });
        const incRef = Object.values(snap0.nodes).find((n) => n.name === "Increment")?.ref;
        expect(incRef).toBeDefined();

        const ctrlGrant = daemon1.auth.issueGrant({
          leaseId: session.lease.leaseId,
          generation: session.lease.generation,
          principalId: "i03a-tenant",
          scope: "session",
          capability: "full",
          expiresAtMs: Date.now() + 120_000,
          creatorKeyId: "d-key",
          creatorKeyVersion: 1,
        });
        const rawOpBytes = async (
          op: string,
          args: Record<string, unknown>,
          extraHeaders: Record<string, string> = {},
        ): Promise<{ bytes: number; json: Record<string, unknown> }> => {
          const res = await fetch(`${daemon1.origin}/v1/leases/${session.lease.leaseId}/ops`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${ctrlGrant.token}`,
              "content-type": "application/json",
              "if-match": formatGenerationEtag(session.lease.generation),
              [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
              ...extraHeaders,
            },
            body: JSON.stringify({ op, args }),
          });
          expect(res.status).toBe(200);
          const text = await res.text();
          return {
            bytes: Buffer.byteLength(text, "utf8"),
            json: JSON.parse(text) as Record<string, unknown>,
          };
        };

        const wInit = await session.watchPoll({ after: 0, waitMs: 0 });
        await session.act({ op: "click", target: incRef as string });
        const snapBefore = await rawOpBytes("snapshot", { interactive: true });
        const watchBefore = await rawOpBytes("watch", { after: wInit.cursor, waitMs: 0 });
        const actBefore = await rawOpBytes(
          "act",
          { step: { op: "click", target: incRef } },
          { "x-belljar-state": "none" },
        );
        expect(snapBefore.json.stateView).toBeUndefined();
        expect(watchBefore.json.stateView).toBeUndefined();
        expect(actBefore.json.stateView).toBeUndefined();

        const batchSteps = Array.from({ length: 25 }, () => ({
          op: "click" as const,
          target: incRef as string,
        }));
        for (let i = 0; i < 20; i++) {
          const res = await session.run(batchSteps, { settle: false });
          expect(res.ok).toBe(true);
        }

        const wCursor = (await session.watchPoll({ after: wInit.cursor, waitMs: 0 })).cursor;
        await session.act({ op: "click", target: incRef as string });
        const snapAfter = await rawOpBytes("snapshot", { interactive: true });
        const watchAfter = await rawOpBytes("watch", { after: wCursor, waitMs: 0 });
        const actAfter = await rawOpBytes(
          "act",
          { step: { op: "click", target: incRef } },
          { "x-belljar-state": "none" },
        );

        const pctGrowth = (before: number, after: number) => ((after - before) / before) * 100;
        expect(pctGrowth(snapBefore.bytes, snapAfter.bytes)).toBeLessThanOrEqual(5);
        expect(pctGrowth(watchBefore.bytes, watchAfter.bytes)).toBeLessThanOrEqual(5);
        expect(pctGrowth(actBefore.bytes, actAfter.bytes)).toBeLessThanOrEqual(5);

        const trace = await rawOpBytes("controlTrace", {});
        const receipts = (trace.json.value as { networkReceipts?: unknown[] }).networkReceipts ?? [];
        expect(receipts.length).toBeGreaterThanOrEqual(500);
      } finally {
        await session.close();
      }
    } finally {
      await browser.close();
    }
  }, 120_000);
});
