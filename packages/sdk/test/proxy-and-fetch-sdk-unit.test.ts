// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserControl,
  createEmptyResourceByteMap,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  LeaseExpiredError,
  type LeaseProvider,
  type ReadyLease,
  type RotateProxyReply,
  type ScopedControlToken,
  StaleGenerationError,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import {
  BrowserSession,
  createBrowser,
  type RemoteFetchReply,
  RemoteHttpError,
  RemoteLeaseProvider,
  type RotateProxyRequest,
} from "../src/index.ts";
import { RemoteBrowserControl } from "../src/remote-control.ts";
import { sendRemoteFetch, sendRotateProxy } from "../src/remote-proxy.ts";
import type { SessionOpsFacade } from "../src/session-ops.ts";

function generateTestCaAndLeaf() {
  const dir = mkdtempSync(join(tmpdir(), "belljar-sdk-ca-"));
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
    "/CN=Belljar SDK Test CA",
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
    dir,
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

function makeFakeSession(
  provider: LeaseProvider,
  control: BrowserControl,
  leaseId = "lease-1",
  generation = 3,
) {
  const lease: ReadyLease = {
    leaseId,
    requestId: "req-1",
    state: "ready",
    generation,
    principalId: "p-1",
    acquiredAtMs: Date.now(),
    readyAtMs: Date.now(),
    deadlineMs: Date.now() + 60_000,
    controlTokenHash: "hash",
  };
  const controlToken = {
    tokenId: "tok-1",
    leaseId,
    generation,
    principalId: "p-1",
    role: "owner",
    capability: "full",
    token: "secret-grant",
    tokenHash: "hash",
    issuedAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
  } as ScopedControlToken;
  const runtime = {
    isRemote: control instanceof RemoteBrowserControl,
    close: async () => {},
  } as unknown as SessionOpsFacade;
  return new BrowserSession({
    lease,
    readiness: {
      leaseId,
      generation,
      bootMode: "cold_spawn",
      isolationClass: "process_single_use",
      engineVersion: "0",
      engineDigest: "external",
      reboundAtMs: Date.now(),
      phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 0 },
    },
    controlToken,
    control,
    runtime,
    provider,
    lineage: {
      egressPolicy: { allowPublicInternet: true },
      fork: async () => [],
    },
    onClosed: () => {},
  });
}

describe("SDK remote proxy & fetch helpers (zero-Chrome)", () => {
  test("sendRotateProxy and RemoteBrowserControl send POST /v1/leases/:handle/proxy with If-Match and map 409/410", async () => {
    const seen: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
    let nextStatus = 200;
    let nextPayload: unknown = {
      ok: true,
      tier: "isp",
      egressLabel: "isp-eu",
      hasUpstreamProxy: true,
      rotationCount: 2,
    } satisfies RotateProxyReply;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify(nextPayload), {
        status: nextStatus,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const provider = new RemoteLeaseProvider({
      endpoint: "http://127.0.0.1:9999",
      apiKey: "api-key-1",
      fetch: mockFetch,
    });
    const control = new RemoteBrowserControl({
      leaseId: "lease-99",
      generation: 7,
      capability: "full",
      role: "owner",
      handle: "hdl-abc",
      sessionGrant: {
        grantId: "g-1",
        generation: 7,
        scope: "session",
        capability: "full",
        token: "grant-tok-xyz",
        expiresAtMs: Date.now() + 60_000,
      },
      initialMeta: {
        seq: 1,
        latestSnapshotId: 0,
        humanInteractionSeq: 0,
        handoffState: "active",
        networkEnabled: false,
      },
      provider,
    });
    const session = makeFakeSession(provider, control, "lease-99", 7);

    const explicitReq: RotateProxyRequest = {
      proxy: { url: "socks5h://user:pass@proxy.example:1080", tier: "isp" },
      closeActiveConnections: false,
    };
    const r1 = await session.rotateProxy(explicitReq);
    expect(r1).toEqual({
      ok: true,
      tier: "isp",
      egressLabel: "isp-eu",
      hasUpstreamProxy: true,
      rotationCount: 2,
    });
    expect(seen[0]?.url).toBe(`http://127.0.0.1:9999${HTTP_V1_ROUTES.leaseProxy("hdl-abc")}`);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer grant-tok-xyz");
    expect(seen[0]?.headers.get("if-match")).toBe(formatGenerationEtag(7));
    expect(seen[0]?.headers.get("content-type")).toBe("application/json");
    expect(seen[0]?.body).toEqual(explicitReq);

    const poolReq: RotateProxyRequest = { poolNext: true, domain: "example.com" };
    await session.rotateProxy(poolReq);
    expect(seen[1]?.body).toEqual(poolReq);

    // 409 stale_generation -> StaleGenerationError
    nextStatus = 409;
    nextPayload = { error: { code: "stale_generation", reason: "generation_mismatch" } };
    await expect(session.rotateProxy({ poolNext: true })).rejects.toBeInstanceOf(StaleGenerationError);

    // 410 lease_expired -> LeaseExpiredError
    nextStatus = 410;
    nextPayload = { error: { code: "lease_expired", reason: "expired" } };
    await expect(
      sendRotateProxy({
        baseOrigin: "http://127.0.0.1:9999",
        fetchImpl: mockFetch,
        handle: "hdl-abc",
        leaseId: "lease-99",
        generation: 7,
        bearerToken: "grant-tok-xyz",
        request: { poolNext: true },
      }),
    ).rejects.toBeInstanceOf(LeaseExpiredError);

    // 503 -> RemoteHttpError
    nextStatus = 503;
    nextPayload = { error: { code: "service_unavailable", reason: "no_healthy_proxy", retryable: true } };
    await expect(session.rotateProxy({ poolNext: true })).rejects.toBeInstanceOf(RemoteHttpError);

    // Closed control must return a rejected promise (not a synchronous throw).
    await control.close();
    let caughtClosed: unknown;
    await control.rotateProxy({ proxy: null }).catch((err) => {
      caughtClosed = err;
    });
    expect(caughtClosed).toBeInstanceOf(Error);
  });

  test("local session.rotateProxy calls provider.rotateLeaseProxy with exact args and rejects poolNext", async () => {
    const calls: Array<{
      leaseId: string;
      generation: number;
      nextProxy: UpstreamProxyConfig | null;
      opts?: { closeActiveConnections?: boolean };
    }> = [];
    const provider = {
      acquire: async () => {
        throw new Error("unused");
      },
      ready: async () => {
        throw new Error("unused");
      },
      openControl: async () => {
        throw new Error("unused");
      },
      issueControlToken: () => {
        throw new Error("unused");
      },
      revokeControlToken: () => false,
      end: async () => ({
        leaseId: "l-local",
        generation: 5,
        reason: "completed" as const,
        retiredAtMs: Date.now(),
        idempotentReplay: false,
      }),
      rotateLeaseProxy: (
        leaseId: string,
        generation: number,
        nextProxy: UpstreamProxyConfig | null,
        opts?: { closeActiveConnections?: boolean },
      ): RotateProxyReply => {
        calls.push({ leaseId, generation, nextProxy, opts });
        return {
          ok: true,
          tier: nextProxy?.tier ?? "direct",
          egressLabel: nextProxy ? "custom" : "direct",
          hasUpstreamProxy: nextProxy !== null,
          rotationCount: calls.length,
        };
      },
    } as unknown as LeaseProvider;
    const control = {
      role: "owner",
      capability: "full",
      close: async () => {},
    } as unknown as BrowserControl;
    const session = makeFakeSession(provider, control, "l-local", 5);

    const nextProxy: UpstreamProxyConfig = { url: "http://127.0.0.1:8888", tier: "isp" };
    const r1 = await session.rotateProxy({ proxy: nextProxy, closeActiveConnections: true });
    expect(r1).toMatchObject({ ok: true, hasUpstreamProxy: true, rotationCount: 1 });
    expect(calls[0]).toEqual({
      leaseId: "l-local",
      generation: 5,
      nextProxy,
      opts: { closeActiveConnections: true },
    });

    const r2 = await session.rotateProxy({ proxy: null });
    expect(r2).toMatchObject({ ok: true, tier: "direct", hasUpstreamProxy: false, rotationCount: 2 });
    expect(calls[1]).toEqual({ leaseId: "l-local", generation: 5, nextProxy: null, opts: {} });

    await expect(session.rotateProxy({ poolNext: true })).rejects.toThrow("poolNext");
    await expect(session.rotateProxy({ proxy: nextProxy, poolNext: true })).rejects.toThrow("mutually");
    await expect(session.rotateProxy({})).rejects.toThrow("proxy or poolNext");
  });

  test("remote browser.fetch sends POST /v1/fetch with apiKey and returns RemoteFetchReply including egressMeteringStats", async () => {
    const seen: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const reply: RemoteFetchReply = {
      url: "https://docs.example.test/guide",
      finalUrl: "https://docs.example.test/guide",
      status: 200,
      contentType: "text/markdown",
      format: "markdown",
      content: "# Guide",
      title: "Guide",
      bytes: 7,
      truncated: false,
      durationMs: 12,
      redirectCount: 0,
      headers: { "content-type": "text/markdown" },
      egressMeteringStats: {
        tier: "isp",
        egressLabel: "isp-test",
        costUsdPerGb: 1,
        ingressBytes: 400,
        egressBytes: 112,
        totalBilledBytes: 512,
        blockedRequests: 0,
        strippedRequests: 0,
        strippedBytesEstimate: 0,
        estimatedTrafficCostUsd: 0.0001,
        estimatedSavedTrafficCostUsd: 0,
        bytesByResourceType: { ...createEmptyResourceByteMap(), document: 512 },
      },
    };
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const browser = createBrowser({
      endpoint: "http://127.0.0.1:9998",
      apiKey: "bj_remote_key",
      fetch: mockFetch,
    });
    const out = await browser.fetch("https://docs.example.test/guide", {
      format: "markdown",
      allowPublicInternet: true,
      profileId: "corp-prof",
      readOnly: true,
      maxBytes: 4096,
      timeoutMs: 5000,
    });
    expect(out).toEqual(reply);
    expect(seen[0]).toEqual({
      url: `http://127.0.0.1:9998${HTTP_V1_ROUTES.fetch}`,
      method: "POST",
      auth: "Bearer bj_remote_key",
      body: {
        url: "https://docs.example.test/guide",
        format: "markdown",
        allowPublicInternet: true,
        profileId: "corp-prof",
        readOnly: true,
        maxBytes: 4096,
        timeoutMs: 5000,
      },
    });

    // Rejects local-only options on remote fetch
    await expect(browser.fetch("https://docs.example.test/", { caBundlePem: "bad" })).rejects.toThrow(
      "server-side",
    );
    await expect(
      browser.fetch("https://docs.example.test/", { body: new Uint8Array([1, 2]) }),
    ).rejects.toThrow("Uint8Array");

    // createBrowser({ endpoint, apiKey, caBundlePem }) fails closed
    expect(() =>
      createBrowser({ endpoint: "http://127.0.0.1:9998", apiKey: "k", caBundlePem: "pem" }),
    ).toThrow('cannot be combined with local engine option "caBundlePem"');

    // Direct helper error mapping
    const errFetch = (async () =>
      new Response(JSON.stringify({ error: { code: "forbidden", reason: "origin_not_allowed" } }), {
        status: 403,
      })) as unknown as typeof globalThis.fetch;
    await expect(
      sendRemoteFetch({
        baseOrigin: "http://127.0.0.1:9998",
        fetchImpl: errFetch,
        apiKey: "k",
        request: { url: "https://blocked.example/" },
      }),
    ).rejects.toBeInstanceOf(RemoteHttpError);
    await browser.close();
  });
});

describe("SDK local browser.fetch forwards default upstreamProxy & caBundlePem", () => {
  let certs: ReturnType<typeof generateTestCaAndLeaf>;
  let httpsServer: https.Server;
  let targetOrigin = "";
  let proxy: ReturnType<typeof startLocalConnectProxy>;
  let proxyUrl = "";

  beforeAll(async () => {
    certs = generateTestCaAndLeaf();
    httpsServer = https.createServer({ key: certs.serverKey, cert: certs.serverCert }, (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>CA Page</title></head><body><h1>Via Proxy</h1></body></html>",
      );
    });
    httpsServer.listen(0, "127.0.0.1");
    await once(httpsServer, "listening");
    targetOrigin = `https://127.0.0.1:${(httpsServer.address() as AddressInfo).port}`;

    proxy = startLocalConnectProxy();
    proxy.server.listen(0, "127.0.0.1");
    await once(proxy.server, "listening");
    proxyUrl = `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    httpsServer?.close();
    proxy?.server.close();
    if (httpsServer) await once(httpsServer, "close").catch(() => undefined);
    if (proxy?.server) await once(proxy.server, "close").catch(() => undefined);
    if (certs) rmSync(certs.dir, { recursive: true, force: true });
  });

  test("routes through default upstreamProxy with default caBundlePem without launching Chrome", async () => {
    const noopProvider = {
      acquire: async () => {
        throw new Error("unused");
      },
      ready: async () => {
        throw new Error("unused");
      },
      openControl: async () => {
        throw new Error("unused");
      },
      issueControlToken: () => {
        throw new Error("unused");
      },
      revokeControlToken: () => false,
      end: async () => {
        throw new Error("unused");
      },
    } as unknown as LeaseProvider;

    const browser = createBrowser({
      provider: noopProvider,
      upstreamProxy: { url: proxyUrl, tier: "isp" },
      caBundlePem: certs.caPem,
    });
    const res = await browser.fetch(`${targetOrigin}/doc`, {
      allowLoopbackOrigins: [targetOrigin],
      format: "markdown",
    });
    expect(res.status).toBe(200);
    expect(res.title).toBe("CA Page");
    expect(res.content).toContain("# Via Proxy");
    expect(res.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);
    expect(proxy.stats.connects).toBeGreaterThanOrEqual(1);
    expect(proxy.stats.lastTarget).toBe(`127.0.0.1:${new URL(targetOrigin).port}`);

    await expect(browser.fetch(`${targetOrigin}/doc`, { profileId: "x" })).rejects.toThrow("profileId");
    await browser.close();
  });
});
