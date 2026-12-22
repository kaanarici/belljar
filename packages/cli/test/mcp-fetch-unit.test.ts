// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEmptyResourceByteMap } from "@belljar/contracts";
import { createBrowser, type RemoteFetchReply } from "@belljar/sdk";
import { createMcpHandler } from "../src/mcp-server.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");

function runBelljarCli(args: readonly string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    delete env[key];
  }
  return new Promise((resolveCmd, rejectCmd) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", rejectCmd);
    child.on("close", (code) => {
      resolveCmd({ status: code ?? 1, stdout, stderr });
    });
  });
}

function generateTestCaAndLeaf(dir: string) {
  const run = (args: string[]) => {
    const res = spawnSync("openssl", args, { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`openssl failed (${res.status}): ${res.stderr || res.stdout}`);
  };
  const caKey = join(dir, "ca.key");
  const caCert = join(dir, "ca.pem");
  const serverKey = join(dir, "server.key");
  const serverCsr = join(dir, "server.csr");
  const serverCert = join(dir, "server.pem");
  const extFile = join(dir, "server.ext");
  writeFileSync(
    extFile,
    "basicConstraints=CA:FALSE\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n",
  );
  run(["genrsa", "-out", caKey, "2048"]);
  run([
    "req",
    "-x509",
    "-new",
    "-nodes",
    "-key",
    caKey,
    "-sha256",
    "-days",
    "2",
    "-subj",
    "/CN=Belljar MCP Fetch Test CA",
    "-out",
    caCert,
  ]);
  run(["genrsa", "-out", serverKey, "2048"]);
  run(["req", "-new", "-key", serverKey, "-subj", "/CN=127.0.0.1", "-out", serverCsr]);
  run([
    "x509",
    "-req",
    "-in",
    serverCsr,
    "-CA",
    caCert,
    "-CAkey",
    caKey,
    "-CAcreateserial",
    "-out",
    serverCert,
    "-days",
    "2",
    "-sha256",
    "-extfile",
    extFile,
  ]);
  return {
    caPath: caCert,
    caPem: readFileSync(caCert, "utf8"),
    serverKey: readFileSync(serverKey, "utf8"),
    serverCert: readFileSync(serverCert, "utf8"),
  };
}

function startLocalConnectProxy() {
  const stats = { connects: 0, lastTarget: "" };
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end("CONNECT only");
  });
  server.on("connect", (req, clientSocket, head) => {
    stats.connects += 1;
    stats.lastTarget = req.url ?? "";
    const [host, portStr] = (req.url ?? "").split(":");
    const upstream = net.connect(Number(portStr || 443), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.byteLength > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  return { server, stats };
}

type RpcReply = {
  result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean; tools?: unknown[] };
  error?: { code: number; message: string };
};

describe("CLI fetch --proxy/--ca-bundle and MCP browser_fetch (zero-Chrome)", () => {
  let scratchDir = "";
  let certs: ReturnType<typeof generateTestCaAndLeaf>;
  let httpsServer: https.Server;
  let httpsOrigin = "";
  let httpServer: http.Server;
  let httpOrigin = "";
  let proxy: ReturnType<typeof startLocalConnectProxy>;
  let proxyUrl = "";

  beforeAll(async () => {
    scratchDir = mkdtempSync(join(tmpdir(), "belljar-cli-mcp-fetch-"));
    certs = generateTestCaAndLeaf(scratchDir);
    httpsServer = https.createServer({ key: certs.serverKey, cert: certs.serverCert }, (_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "session=secret-cookie-value; HttpOnly",
      });
      res.end(
        "<!doctype html><html><head><title>Proxy CA</title></head><body><h1>Through Proxy</h1><p>Hello</p></body></html>",
      );
    });
    httpsServer.listen(0, "127.0.0.1");
    await once(httpsServer, "listening");
    httpsOrigin = `https://127.0.0.1:${(httpsServer.address() as AddressInfo).port}`;

    httpServer = http.createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "tok=should-never-leak; HttpOnly",
      });
      res.end(
        "<!doctype html><html><head><title>Local MCP</title></head><body><h1>MCP Body</h1></body></html>",
      );
    });
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    httpOrigin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    proxy = startLocalConnectProxy();
    proxy.server.listen(0, "127.0.0.1");
    await once(proxy.server, "listening");
    proxyUrl = `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    httpsServer?.close();
    httpServer?.close();
    proxy?.server.close();
    if (httpsServer) await once(httpsServer, "close").catch(() => undefined);
    if (httpServer) await once(httpServer, "close").catch(() => undefined);
    if (proxy?.server) await once(proxy.server, "close").catch(() => undefined);
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  });

  test("belljar fetch --proxy --ca-bundle succeeds through local proxy and fails closed on bad CA or proxy", async () => {
    const okRes = await runBelljarCli([
      "fetch",
      `${httpsOrigin}/page`,
      "--allow",
      httpsOrigin,
      "--proxy",
      proxyUrl,
      "--ca-bundle",
      certs.caPath,
      "--json",
    ]);
    expect(okRes.status).toBe(0);
    const parsed = JSON.parse(okRes.stdout) as {
      ok: boolean;
      status: number;
      title: string;
      content: string;
      egressMeteringStats?: { totalBilledBytes: number };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe(200);
    expect(parsed.title).toBe("Proxy CA");
    expect(parsed.content).toContain("# Through Proxy");
    expect(parsed.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);
    expect(proxy.stats.connects).toBeGreaterThanOrEqual(1);

    // Missing CA bundle fails closed
    const missingCa = await runBelljarCli([
      "fetch",
      `${httpsOrigin}/page`,
      "--allow",
      httpsOrigin,
      "--ca-bundle",
      join(scratchDir, "missing.pem"),
      "--json",
    ]);
    expect(missingCa.status).toBe(1);
    expect((JSON.parse(missingCa.stdout) as { ok: boolean; code: string }).ok).toBe(false);

    // Invalid PEM fails closed
    const badCaPath = join(scratchDir, "bad.pem");
    writeFileSync(badCaPath, "not a pem certificate");
    const badCa = await runBelljarCli([
      "fetch",
      `${httpsOrigin}/page`,
      "--allow",
      httpsOrigin,
      "--ca-bundle",
      badCaPath,
      "--json",
    ]);
    expect(badCa.status).toBe(1);
    expect((JSON.parse(badCa.stdout) as { ok: boolean }).ok).toBe(false);

    // Unsupported proxy scheme fails closed
    const badProxy = await runBelljarCli([
      "fetch",
      `${httpOrigin}/`,
      "--allow",
      httpOrigin,
      "--proxy",
      "ftp://user:secret@127.0.0.1:21",
      "--json",
    ]);
    expect(badProxy.status).toBe(1);
    expect(badProxy.stdout).not.toContain("secret");
  });

  test("MCP tools/list exposes browser_fetch and local calls enforce allow/ceiling & use HostEgressBroker", async () => {
    const handler = createMcpHandler({
      allowLoopbackEgress: true,
      allowCeiling: [httpOrigin],
    });
    try {
      const list = (await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as RpcReply;
      const tools = (list.result?.tools ?? []) as Array<{
        name: string;
        inputSchema: { required?: string[] };
        annotations: Record<string, unknown>;
      }>;
      const fetchDef = tools.find((t) => t.name === "browser_fetch");
      expect(fetchDef).toBeDefined();
      expect(fetchDef?.annotations).toEqual({
        title: "Fetch URL without browser",
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
      expect(fetchDef?.inputSchema.required).toEqual(["url"]);

      // Refuses widening beyond ceiling
      const widen = (await handler.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_fetch", arguments: { url: "https://evil.example/", allow: ["*"] } },
      })) as RpcReply;
      expect(widen.result?.isError).toBe(true);
      expect(JSON.parse(widen.result?.content?.[0]?.text ?? "{}").error.code).toBe("allow_outside_ceiling");

      // Local fetch inherits ceiling, uses HostEgressBroker (egressMeteringStats present), never leaks cookies
      const ok = (await handler.handle({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "browser_fetch", arguments: { url: `${httpOrigin}/hello`, format: "markdown" } },
      })) as RpcReply;
      expect(ok.result?.isError).toBeUndefined();
      expect(ok.result?.content).toHaveLength(2);
      const metaText = ok.result?.content?.[0]?.text ?? "";
      const meta = JSON.parse(metaText) as {
        status: number;
        title: string;
        contentChars: number;
        egressMeteringStats?: { totalBilledBytes: number };
      };
      expect(meta.status).toBe(200);
      expect(meta.title).toBe("Local MCP");
      expect(meta.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);
      expect(metaText).not.toContain("should-never-leak");
      expect(ok.result?.content?.[1]?.text).toContain("# MCP Body");

      // Local mode rejects profileId cleanly
      const profErr = (await handler.handle({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "browser_fetch", arguments: { url: `${httpOrigin}/hello`, profileId: "acct-1" } },
      })) as RpcReply;
      expect(profErr.result?.isError).toBe(true);
      expect(JSON.parse(profErr.result?.content?.[0]?.text ?? "{}").error.code).toBe(
        "profile_store_unavailable",
      );
    } finally {
      await handler.close();
    }
  });

  test("MCP browser_fetch routes through remote POST /v1/fetch when remote endpoint is configured", async () => {
    const seen: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const reply: RemoteFetchReply = {
      url: "https://api.example.test/doc",
      finalUrl: "https://api.example.test/doc",
      status: 200,
      contentType: "text/markdown",
      format: "markdown",
      content: "# Remote Result",
      title: "Remote Doc",
      bytes: 15,
      truncated: false,
      durationMs: 9,
      redirectCount: 0,
      headers: { "set-cookie": "hidden=never-leak" },
      egressMeteringStats: {
        tier: "residential",
        egressLabel: "res-test",
        costUsdPerGb: 5,
        ingressBytes: 200,
        egressBytes: 56,
        totalBilledBytes: 256,
        blockedRequests: 0,
        strippedRequests: 0,
        strippedBytesEstimate: 0,
        estimatedTrafficCostUsd: 0.0001,
        estimatedSavedTrafficCostUsd: 0,
        bytesByResourceType: { ...createEmptyResourceByteMap(), document: 256 },
      },
    };
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        auth: new Headers(init?.headers).get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const handler = createMcpHandler({
      isRemote: true,
      allowCeiling: ["https://api.example.test"],
      createBrowser: () =>
        createBrowser({ endpoint: "http://127.0.0.1:9997", apiKey: "mcp-key", fetch: mockFetch }),
    });
    try {
      const res = (await handler.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "browser_fetch",
          arguments: {
            url: "https://api.example.test/doc",
            format: "markdown",
            readOnly: true,
            profileId: "corp-id",
            maxBytes: 2048,
            timeoutMs: 4000,
          },
        },
      })) as RpcReply;
      expect(res.result?.isError).toBeUndefined();
      expect(seen[0]).toEqual({
        url: "http://127.0.0.1:9997/v1/fetch",
        auth: "Bearer mcp-key",
        body: {
          url: "https://api.example.test/doc",
          format: "markdown",
          allowedOrigins: ["https://api.example.test"],
          allowLoopbackOrigins: [],
          readOnly: true,
          profileId: "corp-id",
          maxBytes: 2048,
          timeoutMs: 4000,
        },
      });
      const metaText = res.result?.content?.[0]?.text ?? "";
      expect(metaText).not.toContain("never-leak");
      expect(JSON.parse(metaText)).toMatchObject({
        status: 200,
        title: "Remote Doc",
        contentChars: "# Remote Result".length,
        egressMeteringStats: { tier: "residential", totalBilledBytes: 256 },
      });
      expect(res.result?.content?.[1]?.text).toBe("# Remote Result");
    } finally {
      await handler.close();
    }
  });
});
