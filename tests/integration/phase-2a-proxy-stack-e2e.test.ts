// SPDX-License-Identifier: Apache-2.0
// End-to-end Phase 2A verification against real Chrome, Daemon, FleetRouter, SOCKS5 proxies,
// corporate CA bundle, ArtifactStore-backed EncryptedProfileStore, SDK, and MCP stdio `browser_fetch`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MemoryArtifactStore } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer, type FleetRouterServer } from "@belljar/fleet";
import { EncryptedProfileStore } from "@belljar/runtime";
import { createBrowser, RemoteHttpError } from "@belljar/sdk";

interface Socks5Fixture {
  port: number;
  connections: number;
  requests: Array<{ atyp: number; host: string; port: number }>;
  close(): Promise<void>;
}

function parseSocks5Addr(buf: Buffer, offset: number): { host: string; next: number } | null {
  const atyp = buf[offset];
  if (atyp === 0x01) {
    if (buf.length < offset + 5) return null;
    return { host: [...buf.subarray(offset + 1, offset + 5)].join("."), next: offset + 5 };
  }
  if (atyp === 0x04) {
    if (buf.length < offset + 17) return null;
    const groups: string[] = [];
    for (let i = 0; i < 8; i++) groups.push(buf.readUInt16BE(offset + 1 + i * 2).toString(16));
    return { host: groups.join(":"), next: offset + 17 };
  }
  if (atyp === 0x03) {
    const len = buf[offset + 1] ?? 0;
    if (buf.length < offset + 2 + len) return null;
    return { host: buf.subarray(offset + 2, offset + 2 + len).toString("utf8"), next: offset + 2 + len };
  }
  return null;
}

async function startSocks5Fixture(auth: { username: string; password: string }): Promise<Socks5Fixture> {
  const sockets = new Set<net.Socket>();
  const fixture: Socks5Fixture = { port: 0, connections: 0, requests: [], close: async () => {} };
  const server = net.createServer((client) => {
    fixture.connections += 1;
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    let buf = Buffer.alloc(0);
    let phase: "greeting" | "auth" | "request" | "relay" = "greeting";
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (phase === "greeting") {
        if (buf.length < 2 || buf.length < 2 + (buf[1] ?? 0)) return;
        const methods = [...buf.subarray(2, 2 + (buf[1] ?? 0))];
        buf = buf.subarray(2 + (buf[1] ?? 0));
        if (!methods.includes(0x02)) {
          client.end(Buffer.from([0x05, 0xff]));
          return;
        }
        client.write(Buffer.from([0x05, 0x02]));
        phase = "auth";
      }
      if (phase === "auth") {
        const ulen = buf[1] ?? 0;
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen] ?? 0;
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString("utf8");
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
        buf = buf.subarray(3 + ulen + plen);
        if (user !== auth.username || pass !== auth.password) {
          client.end(Buffer.from([0x01, 0x01]));
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
        phase = "request";
      }
      if (phase === "request") {
        if (buf.length < 4) return;
        const addr = parseSocks5Addr(buf, 3);
        if (!addr || buf.length < addr.next + 2) return;
        const atyp = buf[3] ?? 0;
        const port = buf.readUInt16BE(addr.next);
        const rest = buf.subarray(addr.next + 2);
        fixture.requests.push({ atyp, host: addr.host, port });
        phase = "relay";
        client.off("data", onData);
        client.pause();
        const dialHost = atyp === 0x03 && addr.host === "localhost" ? "127.0.0.1" : addr.host;
        const upstream = net.connect(port, dialHost, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x04, 0x38]));
          if (rest.length > 0) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        });
        sockets.add(upstream);
        upstream.on("close", () => sockets.delete(upstream));
        upstream.on("error", () => client.destroy());
      }
    };
    client.on("data", onData);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  fixture.port = (server.address() as net.AddressInfo).port;
  fixture.close = async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  };
  return fixture;
}

function generateCorporateCaChain(dir: string): {
  caPem: string;
  key: Buffer;
  leafCert: Buffer;
  chainCert: Buffer;
} {
  const p = (name: string) => join(dir, name);
  const run = (args: string[]) => execFileSync("openssl", args, { stdio: "ignore" });
  run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    p("ca.key"),
    "-out",
    p("ca.crt"),
    "-days",
    "2",
    "-subj",
    "/CN=Belljar Phase2A E2E Corporate Root",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  run([
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    p("srv.key"),
    "-out",
    p("srv.csr"),
    "-subj",
    "/CN=127.0.0.1",
  ]);
  writeFileSync(
    p("srv.ext"),
    "subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
  );
  run([
    "x509",
    "-req",
    "-in",
    p("srv.csr"),
    "-CA",
    p("ca.crt"),
    "-CAkey",
    p("ca.key"),
    "-CAcreateserial",
    "-out",
    p("srv.crt"),
    "-days",
    "2",
    "-extfile",
    p("srv.ext"),
  ]);
  const caPem = readFileSync(p("ca.crt"), "utf8");
  const leafPem = readFileSync(p("srv.crt"), "utf8");
  return {
    caPem,
    key: readFileSync(p("srv.key")),
    // Leaf-only cert (RFC 8446 §4.4.2): proves HostEgressBroker / fetchPage / Linux NSS verify root CA strictly.
    leafCert: Buffer.from(leafPem, "utf8"),
    // Standard MITM chain (leaf + corporate root) for macOS SPKI-fallback verification in Chrome.
    chainCert: Buffer.from(`${leafPem}\n${caPem}`, "utf8"),
  };
}

async function runMcpStdioCall(
  args: string[],
  toolName: string,
  toolArgs: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
  const cliEntry = resolve(import.meta.dir, "../../packages/cli/src/cli.ts");
  const env: Record<string, string | undefined> = { ...process.env, NO_PROXY: "127.0.0.1,localhost" };
  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.ALL_PROXY;
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.all_proxy;

  const proc = spawn(process.execPath, [cliEntry, "mcp", ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d: Buffer) => {
    stdout += d.toString("utf8");
  });
  proc.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });

  const responses = new Map<number, Record<string, unknown>>();
  const waitForId = async (id: number, timeoutMs = 20_000): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (typeof msg.id === "number") responses.set(msg.id, msg);
        } catch {
          // ignore partial lines
        }
      }
      const found = responses.get(id);
      if (found) return found;
      await Bun.sleep(25);
    }
    throw new Error(`MCP response ${id} timed out. stdout=${stdout} stderr=${stderr}`);
  };

  try {
    proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e", version: "1" },
        },
      })}\n`,
    );
    await waitForId(1);
    proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: toolArgs },
      })}\n`,
    );
    const callReply = await waitForId(2);
    return callReply.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  } finally {
    proc.stdin.end();
    await Promise.race([once(proc, "exit"), Bun.sleep(3_000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  }
}

describe("Phase 2A E2E: real Chrome + FleetRouter + Daemon + SOCKS5 rotation + Corporate CA + /v1/fetch + MCP", () => {
  const workDir = mkdtempSync(join(tmpdir(), "belljar-p2a-e2e-"));
  const apiKey = `belljar_sk_${randomBytes(18).toString("base64url")}`;
  const serviceToken = `belljar_svc_${randomBytes(18).toString("base64url")}`;
  const capKey = `belljar_cap_${randomBytes(18).toString("base64url")}`;
  const routerSecret = `belljar_rt_${randomBytes(18).toString("base64url")}`;
  const cookieSecret = "corp-session-cookie-secret-9981";
  const socksPassA = "socks-pass-alpha-441";
  const socksPassB = "socks-pass-beta-882";

  let proxyA: Socks5Fixture;
  let proxyB: Socks5Fixture;
  let httpsServer: https.Server;
  let leafOnlyServer: https.Server;
  let httpsOrigin = "";
  let httpsLocalhostOrigin = "";
  let leafOnlyOrigin = "";
  let daemon: ReturnType<typeof startDaemon>;
  let router: FleetRouterServer;
  let apiKeyFile = "";

  beforeAll(async () => {
    const certs = generateCorporateCaChain(workDir);
    apiKeyFile = join(workDir, "api.key");
    writeFileSync(apiKeyFile, `${apiKey}\n`, { mode: 0o600 });

    proxyA = await startSocks5Fixture({ username: "usera", password: socksPassA });
    proxyB = await startSocks5Fixture({ username: "userb", password: socksPassB });

    httpsServer = https.createServer({ key: certs.key, cert: certs.chainCert }, (req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Step ${req.url}</title><h1>Reached ${req.url}</h1>`);
    });
    httpsServer.listen(0, "127.0.0.1");
    await once(httpsServer, "listening");
    const httpsPort = (httpsServer.address() as net.AddressInfo).port;
    httpsOrigin = `https://127.0.0.1:${httpsPort}`;
    httpsLocalhostOrigin = `https://localhost:${httpsPort}`;

    // Leaf-only HTTPS server (omits root CA per RFC 8446 §4.4.2) for strict root CA verification.
    leafOnlyServer = https.createServer({ key: certs.key, cert: certs.leafCert }, (req, res) => {
      const authed = (req.headers.cookie ?? "").includes(`session_tok=${cookieSecret}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, authed, path: req.url }));
    });
    leafOnlyServer.listen(0, "127.0.0.1");
    await once(leafOnlyServer, "listening");
    const leafOnlyPort = (leafOnlyServer.address() as net.AddressInfo).port;
    leafOnlyOrigin = `https://127.0.0.1:${leafOnlyPort}`;

    const artifacts = new MemoryArtifactStore();
    const profileStore = new EncryptedProfileStore({
      artifactStore: artifacts,
      masterKey: randomBytes(32),
    });
    await profileStore.saveAsync({
      principalId: "tenant-p2a",
      profileId: "corp-prof",
      allowedOrigins: [leafOnlyOrigin],
      data: {
        cookies: [
          {
            name: "session_tok",
            value: cookieSecret,
            domain: "127.0.0.1",
            path: "/",
            secure: true,
            httpOnly: true,
          },
        ],
        origins: [],
        savedAtMs: Date.now(),
      },
    });

    daemon = startDaemon({
      nodeId: "node-p2a",
      hostname: "127.0.0.1",
      port: 0,
      backend: "local",
      caBundlePem: certs.caPem,
      allowLoopbackProxy: true,
      allowRemoteProxyDns: true,
      allowLoopbackFetch: true,
      profileStore,
      localProviderOptions: {
        maxConcurrent: 2,
        warmPoolSize: 0,
        upstreamProxy: {
          url: `socks5://usera:${socksPassA}@127.0.0.1:${proxyA.port}`,
          tier: "isp",
          label: "socks-a",
        },
      },
      apiKeys: [
        {
          keyId: "direct-k",
          key: apiKey,
          principalId: "tenant-p2a",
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
      authTokens: [{ key: apiKey, tenantId: "tenant-p2a", keyId: "edge-k" }],
      nodeServiceToken: serviceToken,
      nodes: [
        {
          nodeId: "node-p2a",
          origin: daemon.origin,
          capacityKey: capKey,
        },
      ],
    });
    await router.router.pool.pollAllNow();
  }, 30_000);

  afterAll(async () => {
    await router?.close();
    await daemon?.close();
    if (httpsServer) {
      httpsServer.closeAllConnections?.();
      await new Promise<void>((resolveClose) => httpsServer.close(() => resolveClose()));
    }
    if (leafOnlyServer) {
      leafOnlyServer.closeAllConnections?.();
      await new Promise<void>((resolveClose) => leafOnlyServer.close(() => resolveClose()));
    }
    await proxyA?.close();
    await proxyB?.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  test("real Chrome trusts caBundlePem over SOCKS5 proxy A, rotates live to SOCKS5h proxy B then direct, and refuses SSRF proxy", async () => {
    const browser = createBrowser({ endpoint: router.origin, apiKey });
    const session = await browser.open({
      capability: "full",
      egressPolicy: { allowLoopbackOrigins: [httpsOrigin, httpsLocalhostOrigin] },
    });
    try {
      const beforeA = proxyA.connections;
      const beforeB = proxyB.connections;

      await session.goto(`${httpsOrigin}/step1`);
      const snap1 = await session.snapshot();
      expect(snap1.title).toBe("Step /step1");
      expect(proxyA.connections).toBeGreaterThan(beforeA);
      expect(proxyB.connections).toBe(beforeB);

      const statsBefore = await session.egressMeteringStats();
      expect(statsBefore?.tier).toBe("isp");
      expect(statsBefore?.egressLabel).toBe("socks-a");
      expect(statsBefore?.totalBilledBytes).toBeGreaterThan(0);

      // Rotate mid-session from SOCKS5 proxy A to authenticated SOCKS5h proxy B without restarting Chrome.
      const rot1 = await session.rotateProxy({
        proxy: {
          url: `socks5h://userb:${socksPassB}@127.0.0.1:${proxyB.port}`,
          tier: "residential",
          label: "socks-b",
        },
      });
      expect(rot1).toEqual({
        ok: true,
        tier: "residential",
        egressLabel: "socks-b",
        hasUpstreamProxy: true,
        rotationCount: 1,
      });
      expect(JSON.stringify(rot1)).not.toContain(socksPassB);

      const afterRot1A = proxyA.connections;
      // Navigate to a hostname (localhost) over socks5h:// to verify ATYP 0x03 remote DNS on the wire.
      await session.goto(`${httpsLocalhostOrigin}/step2`);
      const snap2 = await session.snapshot();
      expect(snap2.title).toBe("Step /step2");
      expect(proxyB.connections).toBeGreaterThan(beforeB);
      expect(proxyB.requests.some((r) => r.atyp === 0x03 && r.host === "localhost")).toBe(true);
      expect(proxyA.connections).toBe(afterRot1A);

      const statsAfter1 = await session.egressMeteringStats();
      expect(statsAfter1?.egressLabel).toBe("socks-b");
      expect(statsAfter1?.proxyRotations).toBe(1);

      // Rotate to direct (null) and confirm subsequent Chrome navigation bypasses both proxies.
      const rot2 = await session.rotateProxy({ proxy: null });
      expect(rot2).toEqual({
        ok: true,
        tier: "direct",
        egressLabel: "direct",
        hasUpstreamProxy: false,
        rotationCount: 2,
      });
      const afterRot2A = proxyA.connections;
      const afterRot2B = proxyB.connections;
      await session.goto(`${httpsOrigin}/step3`);
      const snap3 = await session.snapshot();
      expect(snap3.title).toBe("Step /step3");
      expect(proxyA.connections).toBe(afterRot2A);
      expect(proxyB.connections).toBe(afterRot2B);

      // SSRF guard: cloud metadata proxy host fails closed with 403 proxy_host_forbidden.
      let caught: unknown;
      try {
        await session.rotateProxy({ proxy: { url: "http://169.254.169.254:80", tier: "isp" } });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RemoteHttpError);
      expect((caught as RemoteHttpError).status).toBe(403);
      expect((caught as RemoteHttpError).reason).toBe("proxy_host_forbidden");
    } finally {
      await session.close();
      await browser.close();
    }
  }, 45_000);

  test("remote browser.fetch and MCP browser_fetch inject ArtifactStore profile cookies over SOCKS5 + corporate CA", async () => {
    const beforeA = proxyA.connections;
    const browser = createBrowser({ endpoint: router.origin, apiKey });
    try {
      const fetched = await browser.fetch(`${leafOnlyOrigin}/authed`, {
        format: "json",
        profileId: "corp-prof",
        allowLoopbackOrigins: [leafOnlyOrigin],
      });
      expect(fetched.status).toBe(200);
      expect(fetched.json).toEqual({ ok: true, authed: true, path: "/authed" });
      expect(fetched.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);
      expect(fetched.egressMeteringStats?.egressLabel).toBe("socks-a");
      expect(proxyA.connections).toBeGreaterThan(beforeA);
      const serialized = JSON.stringify(fetched);
      expect(serialized).not.toContain(cookieSecret);
      expect(serialized).not.toContain(socksPassA);
    } finally {
      await browser.close();
    }

    // Exercise the real MCP stdio server forwarding browser_fetch through FleetRouter -> Daemon.
    const mcpBeforeA = proxyA.connections;
    const mcpResult = await runMcpStdioCall(
      [
        "--endpoint",
        router.origin,
        "--api-key-file",
        apiKeyFile,
        "--allow-loopback-egress",
        "--allow",
        leafOnlyOrigin,
      ],
      "browser_fetch",
      { url: `${leafOnlyOrigin}/authed`, format: "json", profileId: "corp-prof" },
    );
    expect(mcpResult.isError).not.toBe(true);
    expect(mcpResult.content.length).toBe(2);
    const meta = JSON.parse(mcpResult.content[0]?.text ?? "{}") as {
      status?: number;
      egressMeteringStats?: { totalBilledBytes?: number; egressLabel?: string };
    };
    const payload = JSON.parse(mcpResult.content[1]?.text ?? "{}") as {
      ok?: boolean;
      authed?: boolean;
      path?: string;
    };
    expect(meta.status).toBe(200);
    expect(meta.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);
    expect(meta.egressMeteringStats?.egressLabel).toBe("socks-a");
    expect(payload).toEqual({ ok: true, authed: true, path: "/authed" });
    expect(proxyA.connections).toBeGreaterThan(mcpBeforeA);
    const mcpRaw = JSON.stringify(mcpResult);
    expect(mcpRaw).not.toContain(cookieSecret);
    expect(mcpRaw).not.toContain(socksPassA);
  }, 30_000);
});
