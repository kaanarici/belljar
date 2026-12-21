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
import { MemoryArtifactStore } from "@belljar/contracts";
import { HostEgressBroker } from "@belljar/engine";
import {
  EncryptedProfileStore,
  FetchPolicyError,
  fetchPage,
  generateProfileMasterKey,
  ProfileAuthError,
} from "../src/index.ts";

interface TestCerts {
  dir: string;
  caPem: string;
  serverKey: string;
  serverCert: string;
}

function generateTestCaAndLeaf(): TestCerts {
  const dir = mkdtempSync(join(tmpdir(), "belljar-fetch-ca-"));
  const run = (args: string[]) => {
    const res = spawnSync("openssl", args, { encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`openssl failed (${res.status}): ${res.stderr || res.stdout}`);
    }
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
    "/CN=Belljar Test Corp Root CA",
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

interface ProxyStats {
  httpRequests: number;
  connectRequests: number;
  authHeaders: string[];
  lastTarget?: string;
}

function startLocalAuthProxy(expectedUser: string, expectedPass: string) {
  const expectedAuth = `Basic ${Buffer.from(`${expectedUser}:${expectedPass}`, "utf8").toString("base64")}`;
  const stats: ProxyStats = { httpRequests: 0, connectRequests: 0, authHeaders: [] };
  const server = http.createServer((req, res) => {
    stats.httpRequests += 1;
    const auth = req.headers["proxy-authorization"];
    if (typeof auth === "string") stats.authHeaders.push(auth);
    if (auth !== expectedAuth) {
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="test"' });
      res.end("proxy auth required");
      return;
    }
    const target = URL.parse(req.url ?? "");
    if (!target) {
      res.writeHead(400);
      res.end("bad proxy url");
      return;
    }
    stats.lastTarget = target.toString();
    const fwdHeaders = { ...req.headers };
    delete fwdHeaders["proxy-authorization"];
    delete fwdHeaders["proxy-connection"];
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port || 80),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: fwdHeaders,
        agent: false,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end("upstream error");
    });
    req.pipe(upstream);
  });

  server.on("connect", (req, clientSocket, head) => {
    stats.connectRequests += 1;
    const auth = req.headers["proxy-authorization"];
    if (typeof auth === "string") stats.authHeaders.push(auth);
    if (auth !== expectedAuth) {
      clientSocket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const authority = req.url ?? "";
    stats.lastTarget = authority;
    const colon = authority.lastIndexOf(":");
    const host = authority.slice(0, colon).replace(/^\[|\]$/g, "");
    const port = Number(authority.slice(colon + 1));
    const upstream = net.connect({ host, port }, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      }
    });
    clientSocket.on("error", () => upstream.destroy());
    clientSocket.once("close", () => upstream.destroy());
  });

  return { server, stats };
}

async function expectFetchError(
  promise: Promise<unknown>,
  expectedCode: FetchPolicyError["code"],
): Promise<FetchPolicyError> {
  try {
    await promise;
    throw new Error(`Expected FetchPolicyError(${expectedCode}) but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(FetchPolicyError);
    const fpe = err as FetchPolicyError;
    expect(fpe.code).toBe(expectedCode);
    return fpe;
  }
}

const PROXY_USER = "corp-user";
const PROXY_PASS = "s3cr3t-pr0xy-p@ss!";

describe("fetchPage proxy routing, corporate CA bundle, and async ArtifactStore profiles", () => {
  let certs: TestCerts;
  let httpServerA: http.Server;
  let httpServerB: http.Server;
  let httpsServer: https.Server;
  let proxyServer: http.Server;
  let proxyStats: ProxyStats;
  let originA = "";
  let originB = "";
  let httpsOrigin = "";
  let proxyUrl = "";
  let httpsHits = 0;

  beforeAll(async () => {
    certs = generateTestCaAndLeaf();

    httpServerA = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/echo") {
        res.writeHead(200, {
          "content-type": "application/json",
          "proxy-authorization": "should-be-redacted",
          "set-cookie": "session_a=super-secret-cookie",
        });
        res.end(
          JSON.stringify({
            path: url.pathname,
            cookie: req.headers.cookie ?? null,
            authorization: req.headers.authorization ?? null,
            proxyAuth: req.headers["proxy-authorization"] ?? null,
          }),
        );
        return;
      }
      if (url.pathname === "/same-redir") {
        res.writeHead(302, {
          location: "/echo",
          "set-cookie": "flow=same-origin-val; Path=/",
        });
        res.end();
        return;
      }
      if (url.pathname === "/cross-redir") {
        res.writeHead(302, {
          location: `${originB}/land`,
          "set-cookie": "leak_me=no; Path=/",
        });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Plain</title></head><body><h1>Hello HTTP</h1></body></html>");
    });

    httpServerB = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          server: "B",
          path: url.pathname,
          cookie: req.headers.cookie ?? null,
          authorization: req.headers.authorization ?? null,
        }),
      );
    });

    httpsServer = https.createServer({ key: certs.serverKey, cert: certs.serverCert }, (req, res) => {
      httpsHits += 1;
      if (req.url === "/small") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(50));
        return;
      }
      if (req.url === "/large") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("y".repeat(250));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Corp TLS</title></head><body><p>Corporate CA ok</p></body></html>");
    });

    const proxy = startLocalAuthProxy(PROXY_USER, PROXY_PASS);
    proxyServer = proxy.server;
    proxyStats = proxy.stats;

    for (const srv of [httpServerA, httpServerB, httpsServer, proxyServer]) {
      srv.listen(0, "127.0.0.1");
      await once(srv, "listening");
    }
    originA = `http://127.0.0.1:${(httpServerA.address() as AddressInfo).port}`;
    originB = `http://127.0.0.1:${(httpServerB.address() as AddressInfo).port}`;
    httpsOrigin = `https://127.0.0.1:${(httpsServer.address() as AddressInfo).port}`;
    proxyUrl = `http://${encodeURIComponent(PROXY_USER)}:${encodeURIComponent(PROXY_PASS)}@127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const srv of [httpServerA, httpServerB, httpsServer, proxyServer]) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    rmSync(certs.dir, { recursive: true, force: true });
  });

  test("direct HTTPS fails without caBundlePem, succeeds with caBundlePem, and invalid PEM fails closed", async () => {
    await expectFetchError(
      fetchPage(`${httpsOrigin}/`, { allowLoopbackOrigins: [httpsOrigin] }),
      "fetch_failed",
    );

    const okStr = await fetchPage(`${httpsOrigin}/`, {
      allowLoopbackOrigins: [httpsOrigin],
      caBundlePem: certs.caPem,
    });
    expect(okStr.status).toBe(200);
    expect(okStr.title).toBe("Corp TLS");
    expect(okStr.content).toContain("Corporate CA ok");
    expect(okStr.egressMeteringStats).toBeUndefined();

    const okArr = await fetchPage(`${httpsOrigin}/`, {
      allowLoopbackOrigins: [httpsOrigin],
      caBundlePem: [certs.caPem],
    });
    expect(okArr.status).toBe(200);

    const hitsBefore = httpsHits;
    const badPemErr = await expectFetchError(
      fetchPage(`${httpsOrigin}/`, {
        allowLoopbackOrigins: [httpsOrigin],
        caBundlePem: "not-a-valid-pem",
      }),
      "fetch_failed",
    );
    expect(badPemErr.detail).toBe("invalid_ca_bundle");
    expect(httpsHits).toBe(hitsBefore);
  });

  test("routes plain HTTP and HTTPS through HostEgressBroker + upstreamProxy with metering and credential hygiene", async () => {
    const httpBefore = proxyStats.httpRequests;
    const httpRes = await fetchPage(`${originA}/echo`, {
      allowLoopbackOrigins: [originA],
      format: "json",
      upstreamProxy: {
        url: proxyUrl,
        tier: "isp",
        label: "corp-isp",
        costUsdPerGb: 1.5,
      },
    });
    expect(httpRes.status).toBe(200);
    expect(proxyStats.httpRequests).toBe(httpBefore + 1);
    expect((httpRes.json as Record<string, unknown>).proxyAuth).toBeNull();
    expect(httpRes.headers["proxy-authorization"]).toBe("[REDACTED]");
    expect(httpRes.headers["set-cookie"]).toBe("[REDACTED]");
    expect(JSON.stringify(httpRes.headers)).not.toContain(PROXY_PASS);
    expect(httpRes.egressMeteringStats?.tier).toBe("isp");
    expect(httpRes.egressMeteringStats?.egressLabel).toBe("corp-isp");
    expect(httpRes.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);

    // HTTPS through upstreamProxy requires caBundlePem and routes via CONNECT.
    await expectFetchError(
      fetchPage(`${httpsOrigin}/`, {
        allowLoopbackOrigins: [httpsOrigin],
        upstreamProxy: { url: proxyUrl, tier: "isp", label: "corp-isp" },
      }),
      "fetch_failed",
    );

    const connectBefore = proxyStats.connectRequests;
    const httpsRes = await fetchPage(`${httpsOrigin}/`, {
      allowLoopbackOrigins: [httpsOrigin],
      caBundlePem: certs.caPem,
      upstreamProxy: {
        url: proxyUrl,
        tier: "isp",
        label: "corp-isp",
        costUsdPerGb: 2,
      },
    });
    expect(httpsRes.status).toBe(200);
    expect(httpsRes.content).toContain("Corporate CA ok");
    expect(proxyStats.connectRequests).toBe(connectBefore + 1);
    expect(httpsRes.egressMeteringStats?.tier).toBe("isp");
    expect(httpsRes.egressMeteringStats?.egressLabel).toBe("corp-isp");
    expect(httpsRes.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);
    expect(JSON.stringify(httpsRes.headers)).not.toContain(PROXY_PASS);

    // Wrong upstream proxy credentials must fail without leaking the password.
    const badPass = "wrong-s3cr3t-password";
    const badProxyUrl = `http://${PROXY_USER}:${badPass}@127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
    const badAuthErr = await expectFetchError(
      fetchPage(`${httpsOrigin}/`, {
        allowLoopbackOrigins: [httpsOrigin],
        caBundlePem: certs.caPem,
        upstreamProxy: { url: badProxyUrl, tier: "isp" },
      }),
      "fetch_failed",
    );
    expect(badAuthErr.message).not.toContain(badPass);
    expect(badAuthErr.detail).toBe("upstream_proxy_connect_407");
  });

  test("useEgressBroker enforces policy/maxBytes/readOnly and caller-owned broker is reused without closing", async () => {
    const directRes = await fetchPage(`${httpsOrigin}/small`, {
      allowLoopbackOrigins: [httpsOrigin],
      format: "text",
      caBundlePem: certs.caPem,
      useEgressBroker: true,
      maxBytes: 100,
    });
    expect(directRes.status).toBe(200);
    expect(directRes.content.length).toBe(50);
    expect(directRes.egressMeteringStats?.tier).toBe("direct");
    expect(directRes.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);

    await expectFetchError(
      fetchPage(`${httpsOrigin}/large`, {
        allowLoopbackOrigins: [httpsOrigin],
        format: "text",
        caBundlePem: certs.caPem,
        useEgressBroker: true,
        maxBytes: 100,
      }),
      "response_too_large",
    );

    await expectFetchError(
      fetchPage(`${originA}/cross-redir`, {
        allowLoopbackOrigins: [originA],
        useEgressBroker: true,
      }),
      "redirect_blocked",
    );

    await expectFetchError(
      fetchPage(`${originA}/echo`, {
        allowLoopbackOrigins: [originA],
        method: "POST",
        readOnly: true,
        useEgressBroker: true,
      }),
      "read_only_blocked",
    );

    // Caller-owned broker is NOT closed by fetchPage and accumulates metering across calls.
    const broker = await HostEgressBroker.start();
    try {
      broker.bind("caller-lease", 1, {
        allowLoopbackOrigins: [originA, httpsOrigin],
        allowPublicInternet: false,
      });
      const r1 = await fetchPage(`${originA}/`, {
        allowLoopbackOrigins: [originA],
        broker,
      });
      const bytesAfterFirst = r1.egressMeteringStats?.totalBilledBytes ?? 0;
      expect(bytesAfterFirst).toBeGreaterThan(0);

      const r2 = await fetchPage(`${httpsOrigin}/`, {
        allowLoopbackOrigins: [httpsOrigin],
        caBundlePem: certs.caPem,
        broker,
      });
      expect(r2.status).toBe(200);
      expect(broker.port).toBeGreaterThan(0);
      expect(r2.egressMeteringStats?.totalBilledBytes ?? 0).toBeGreaterThan(bytesAfterFirst);

      // Broker refusal on HTTPS CONNECT maps X-Belljar-Egress to origin_not_allowed / ssrf_blocked.
      await expectFetchError(
        fetchPage(`${originB.replace("http://", "https://")}/`, {
          allowLoopbackOrigins: [originB.replace("http://", "https://")],
          broker,
        }),
        "ssrf_blocked",
      );
    } finally {
      await broker.close();
    }

    // Unstarted/non-listening broker fails closed.
    await expectFetchError(
      fetchPage(`${originA}/`, {
        allowLoopbackOrigins: [originA],
        broker: { port: 0 } as unknown as HostEgressBroker,
      }),
      "fetch_failed",
    );
  });

  test("loadAsync injects cookies from ArtifactStore-backed EncryptedProfileStore only on allowedOrigins", async () => {
    const nowMs = Date.now();
    const artifactStore = new MemoryArtifactStore();
    const store = new EncryptedProfileStore({
      masterKey: generateProfileMasterKey(),
      artifactStore,
    });
    await store.saveAsync({
      principalId: "tenant-s3",
      profileId: "corp-profile",
      allowedOrigins: [originA],
      data: {
        cookies: [{ name: "sid", value: "async-cookie-val", domain: "127.0.0.1", path: "/", httpOnly: true }],
        origins: [],
        savedAtMs: nowMs,
      },
      nowMs,
    });

    const profile = { store, profileId: "corp-profile", principalId: "tenant-s3", nowMs };
    const directEcho = await fetchPage(`${originA}/echo`, {
      allowLoopbackOrigins: [originA],
      format: "json",
      profile,
    });
    expect((directEcho.json as Record<string, unknown>).cookie).toBe("sid=async-cookie-val");

    const sameRedir = await fetchPage(`${originA}/same-redir`, {
      allowLoopbackOrigins: [originA],
      format: "json",
      profile,
      useEgressBroker: true,
    });
    expect(sameRedir.redirectCount).toBe(1);
    expect((sameRedir.json as Record<string, unknown>).cookie).toBe(
      "flow=same-origin-val; sid=async-cookie-val",
    );
    expect(sameRedir.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);

    const crossRedir = await fetchPage(`${originA}/cross-redir`, {
      allowLoopbackOrigins: [originA, originB],
      headers: { authorization: "Bearer should-strip" },
      format: "json",
      profile,
      useEgressBroker: true,
    });
    expect(crossRedir.redirectCount).toBe(1);
    expect(crossRedir.finalUrl).toBe(`${originB}/land`);
    expect(crossRedir.json).toEqual({
      server: "B",
      path: "/land",
      cookie: null,
      authorization: null,
    });

    await expectFetchError(
      fetchPage(`${originA}/echo`, {
        allowLoopbackOrigins: [originA],
        profile: { store, profileId: "missing", principalId: "tenant-s3", nowMs },
      }),
      "fetch_failed",
    );

    await store.revokeAsync("tenant-s3", "corp-profile", nowMs + 1);
    let revokedErr: unknown;
    try {
      await fetchPage(`${originA}/echo`, {
        allowLoopbackOrigins: [originA],
        profile: { store, profileId: "corp-profile", principalId: "tenant-s3", nowMs: nowMs + 2 },
      });
    } catch (err) {
      revokedErr = err;
    }
    expect(revokedErr).toBeInstanceOf(ProfileAuthError);
    expect((revokedErr as Error).message).toMatch(/revoked/);
    expect((revokedErr as Error).message).not.toContain("async-cookie-val");
  });

  test("broker TLS verifies actual target IP (IPv6 ::1 vs 127.0.0.1 broker), handles large headers, strips spoofed egress headers, and cleans up bad headers", async () => {
    // Generate a leaf cert whose SAN is ONLY IP:::1 (NOT 127.0.0.1) signed by the same test CA.
    const v6Dir = mkdtempSync(join(tmpdir(), "belljar-v6-ca-"));
    const p = (n: string) => join(v6Dir, n);
    const run = (args: string[]) => spawnSync("openssl", args, { stdio: "ignore" });
    let v6GoodServer: https.Server | undefined;
    let v6WrongCertServer: https.Server | undefined;
    let spoofHttpServer: http.Server | undefined;
    try {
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
        "1",
        "-subj",
        "/CN=Belljar V6 Test CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
      ]);
      run([
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        p("v6.key"),
        "-out",
        p("v6.csr"),
        "-subj",
        "/CN=::1",
      ]);
      writeFileSync(
        p("v6.ext"),
        "subjectAltName=IP:::1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
      );
      run([
        "x509",
        "-req",
        "-in",
        p("v6.csr"),
        "-CA",
        p("ca.crt"),
        "-CAkey",
        p("ca.key"),
        "-CAcreateserial",
        "-out",
        p("v6.crt"),
        "-days",
        "1",
        "-extfile",
        p("v6.ext"),
      ]);
      const v6CaPem = readFileSync(p("ca.crt"), "utf8");
      v6GoodServer = https.createServer(
        { key: readFileSync(p("v6.key")), cert: readFileSync(p("v6.crt")) },
        (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ipv6: true }));
        },
      );
      v6GoodServer.listen(0, "::1");
      await once(v6GoodServer, "listening");
      const v6GoodOrigin = `https://[::1]:${(v6GoodServer.address() as AddressInfo).port}`;

      // Server on ::1 presenting a cert valid ONLY for 127.0.0.1 (the broker's IP!) must be REJECTED.
      v6WrongCertServer = https.createServer(
        { key: certs.serverKey, cert: certs.serverCert },
        (_req, res) => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("wrong-cert");
        },
      );
      v6WrongCertServer.listen(0, "::1");
      await once(v6WrongCertServer, "listening");
      const v6WrongOrigin = `https://[::1]:${(v6WrongCertServer.address() as AddressInfo).port}`;

      // Valid IPv6 SAN passes through 127.0.0.1 HostEgressBroker.
      const v6Res = await fetchPage(`${v6GoodOrigin}/ok`, {
        allowLoopbackOrigins: [v6GoodOrigin],
        useEgressBroker: true,
        caBundlePem: v6CaPem,
        format: "json",
      });
      expect(v6Res.status).toBe(200);
      expect(v6Res.json).toEqual({ ipv6: true });

      // Cert valid only for 127.0.0.1 (not ::1) must FAIL TLS identity check when targeting ::1 via broker.
      await expectFetchError(
        fetchPage(`${v6WrongOrigin}/bad`, {
          allowLoopbackOrigins: [v6WrongOrigin],
          useEgressBroker: true,
          caBundlePem: certs.caPem,
        }),
        "fetch_failed",
      );

      // Large request headers (20 x 3.8 KiB = 76 KiB > old flat 64 KiB headroom) must not blow broker maxBytes.
      const bigHdrServer = https.createServer(
        { key: certs.serverKey, cert: certs.serverCert, maxHeaderSize: 128 * 1024 },
        (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ bigHeadersOk: true }));
        },
      );
      bigHdrServer.listen(0, "127.0.0.1");
      await once(bigHdrServer, "listening");
      const bigHdrOrigin = `https://127.0.0.1:${(bigHdrServer.address() as AddressInfo).port}`;
      try {
        const bigHeaders: Record<string, string> = {};
        for (let i = 0; i < 20; i++) bigHeaders[`x-big-${i}`] = "a".repeat(3800);
        const bigRes = await fetchPage(`${bigHdrOrigin}/big`, {
          allowLoopbackOrigins: [bigHdrOrigin],
          useEgressBroker: true,
          caBundlePem: certs.caPem,
          headers: bigHeaders,
          maxBytes: 64,
          maxRedirects: 0,
          format: "json",
        });
        expect(bigRes.status).toBe(200);
        expect(bigRes.json).toEqual({ bigHeadersOk: true });
      } finally {
        await new Promise<void>((r) => bigHdrServer.close(() => r()));
      }

      // Invalid header character fails cleanly as FetchPolicyError without leaking the broker tunnel.
      await expectFetchError(
        fetchPage(`${httpsOrigin}/secure`, {
          allowLoopbackOrigins: [httpsOrigin],
          useEgressBroker: true,
          caBundlePem: certs.caPem,
          headers: { "x-bad": "a\u0001b" },
        }),
        "fetch_failed",
      );

      // Hostile plain-HTTP origin returning 403 + x-belljar-egress must return HTTP 403, not ssrf_blocked.
      spoofHttpServer = http.createServer((_req, res) => {
        res.writeHead(403, { "content-type": "text/plain", "x-belljar-egress": "ssrf_spoof" });
        res.end("genuine 403");
      });
      spoofHttpServer.listen(0, "127.0.0.1");
      await once(spoofHttpServer, "listening");
      const spoofOrigin = `http://127.0.0.1:${(spoofHttpServer.address() as AddressInfo).port}`;
      const spoofRes = await fetchPage(`${spoofOrigin}/`, {
        allowLoopbackOrigins: [spoofOrigin],
        useEgressBroker: true,
        format: "text",
      });
      expect(spoofRes.status).toBe(403);
      expect(spoofRes.content).toBe("genuine 403");
      expect(spoofRes.headers["x-belljar-egress"]).toBeUndefined();
    } finally {
      if (v6GoodServer) await new Promise<void>((r) => v6GoodServer!.close(() => r()));
      if (v6WrongCertServer) await new Promise<void>((r) => v6WrongCertServer!.close(() => r()));
      if (spoofHttpServer) await new Promise<void>((r) => spoofHttpServer!.close(() => r()));
      rmSync(v6Dir, { recursive: true, force: true });
    }
  });
});
