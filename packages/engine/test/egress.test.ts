import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuietCdpClient } from "../src/cdp.ts";
import { QuietBrowserControl } from "../src/control.ts";
import {
  BoundedRing,
  evaluateTargetPolicy,
  HostEgressBroker,
  isLoopbackIp,
  isPrivateOrReservedIp,
  MAX_RECEIPTS_PER_LEASE,
  parseConnectAuthority,
  parseIpv6Bytes,
  parseTargetUrl,
  parseUpstreamProxyPool,
  redactHeaders,
  redactUrl,
  resolveAndValidateTarget,
  UpstreamProxyPool,
} from "../src/egress.ts";

async function proxyHttpRequest(
  proxyPort: number,
  targetUrl: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        };
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", finish);
        res.on("close", finish);
        res.on("error", (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function proxyConnect(proxyPort: number, authority: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\r\n\r\n")) {
        socket.destroy();
        resolve(data.split("\r\n")[0] ?? "");
      }
    });
    socket.on("error", reject);
  });
}

describe("HostEgressBroker", () => {
  let upstream: http.Server;
  let upstreamPort: number;
  let upstreamOrigin: string;
  let broker: HostEgressBroker;

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      if (req.url === "/page" || req.url?.startsWith("/page?")) {
        res.writeHead(200, { "content-type": "text/html", "set-cookie": "session=super-secret" });
        res.end("<html><body>hello-egress</body></html>");
        return;
      }
      if (req.url === "/data.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, payload: "x".repeat(64) }));
        return;
      }
      if (req.url === "/logo.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.alloc(128, 1));
        return;
      }
      if (req.url === "/redirect-offsite") {
        res.writeHead(302, { location: "http://evil.example.invalid/steal" });
        res.end();
        return;
      }
      if (req.url === "/redirect-metadata") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (req.url === "/redirect-oauth-secret") {
        res.writeHead(302, {
          location: `${upstreamOrigin}/page?code=oauth_code_999&state=csrf_888&page=3#access_token=frag_tok_777`,
        });
        res.end();
        return;
      }
      if (req.url === "/redirect-offsite-secret") {
        res.writeHead(302, {
          location:
            "http://evil.example.invalid/callback?token=offsite_tok_111&code=offsite_code_222#id_token=offsite_frag_333",
        });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    upstreamPort = (upstream.address() as net.AddressInfo).port;
    upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
    broker = await HostEgressBroker.start();
  });

  afterAll(async () => {
    await broker.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  test("identifies private, loopback, link-local, metadata, and IPv4-mapped IPv6 addresses", () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.4.1")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.10")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("fe80::1")).toBe(true);
    expect(isPrivateOrReservedIp("fc00::1")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
    expect(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });

  test("denies all traffic when unbound (fail-closed)", async () => {
    broker.revoke();
    const res = await proxyHttpRequest(broker.port, `${upstreamOrigin}/page`);
    expect(res.status).toBe(403);
    const connectStatus = await proxyConnect(broker.port, `127.0.0.1:${upstreamPort}`);
    expect(connectStatus).toContain("403");
  });

  test("blocks disallowed origins, private/metadata IPs, and non-allowlisted loopback ports", async () => {
    broker.revoke();
    broker.bind("lease-ssrf", 1, {
      allowLoopbackOrigins: [upstreamOrigin],
      allowedHosts: ["example.com"],
    });

    const disallowed = await proxyHttpRequest(broker.port, "http://disallowed.example.org/");
    expect(disallowed.status).toBe(403);
    expect(disallowed.headers["x-belljar-egress"]).toBe("origin_not_allowed");

    const metadata = await proxyHttpRequest(broker.port, "http://169.254.169.254/latest/meta-data/");
    expect(metadata.status).toBe(403);
    expect(metadata.headers["x-belljar-egress"]).toBe("ssrf_private_ip_blocked");

    const otherLoopback = await proxyHttpRequest(broker.port, "http://127.0.0.1:1/secret");
    expect(otherLoopback.status).toBe(403);
    expect(otherLoopback.headers["x-belljar-egress"]).toBe("ssrf_private_ip_blocked");

    const connectMetadata = await proxyConnect(broker.port, "169.254.169.254:443");
    expect(connectMetadata).toContain("403");
  });

  test("enforces off-site redirect custody, passive asset stripping, byte metering, and header redaction", async () => {
    broker.revoke();
    broker.bind("lease-custody", 2, {
      allowLoopbackOrigins: [upstreamOrigin],
      stripResourceTypes: ["image", "font", "media"],
      followOffsiteRedirects: false,
    });

    const page = await proxyHttpRequest(broker.port, `${upstreamOrigin}/page`, {
      accept: "text/html",
      authorization: "Bearer top-secret-token",
      cookie: "sid=secret-cookie",
    });
    expect(page.status).toBe(200);
    expect(page.body).toContain("hello-egress");

    const data = await proxyHttpRequest(broker.port, `${upstreamOrigin}/data.json`, {
      accept: "application/json",
    });
    expect(data.status).toBe(200);

    const stripped = await proxyHttpRequest(broker.port, `${upstreamOrigin}/logo.png`, {
      accept: "image/png",
    });
    expect(stripped.status).toBe(403);
    expect(stripped.headers["x-belljar-egress"]).toBe("asset_stripped");

    const offsite = await proxyHttpRequest(broker.port, `${upstreamOrigin}/redirect-offsite`);
    expect(offsite.status).toBe(403);
    expect(offsite.headers["x-belljar-egress"]).toBe("offsite_redirect_blocked");

    const metaRedirect = await proxyHttpRequest(broker.port, `${upstreamOrigin}/redirect-metadata`);
    expect(metaRedirect.status).toBe(403);

    const bytes = broker.getBytesByResourceType();
    expect(bytes.document).toBeGreaterThan(0);
    expect(bytes.fetch).toBeGreaterThan(0);
    expect(bytes.image).toBe(0);

    const receipts = broker.getReceipts();
    const pageReceipt = receipts.find((r) => r.url.endsWith("/page"));
    expect(pageReceipt?.requestHeaders.authorization).toBe("[REDACTED]");
    expect(pageReceipt?.requestHeaders.cookie).toBe("[REDACTED]");
    expect(pageReceipt?.responseHeaders["set-cookie"]).toBe("[REDACTED]");
  });

  test("redacts pattern-matched secret headers and sensitive URL query params in receipts", async () => {
    const redactedHdrs = redactHeaders({
      "X-Access-Token": "tok-1",
      "X-Client-Secret": "sec-2",
      ApiKey: "key-3",
      "X-Session-Id": "sess-4",
      "X-Password": "pw-5",
      Accept: "application/json",
    });
    expect(redactedHdrs["x-access-token"]).toBe("[REDACTED]");
    expect(redactedHdrs["x-client-secret"]).toBe("[REDACTED]");
    expect(redactedHdrs.apikey).toBe("[REDACTED]");
    expect(redactedHdrs["x-session-id"]).toBe("[REDACTED]");
    expect(redactedHdrs["x-password"]).toBe("[REDACTED]");
    expect(redactedHdrs.accept).toBe("application/json");

    const cleanUrl = redactUrl(`${upstreamOrigin}/page?token=secretTok&api_key=sk_123&sig=deadbeef&page=2`);
    expect(cleanUrl).not.toContain("secretTok");
    expect(cleanUrl).not.toContain("sk_123");
    expect(cleanUrl).not.toContain("deadbeef");
    expect(cleanUrl).toContain("page=2");

    broker.revoke();
    broker.bind("lease-redact", 3, { allowLoopbackOrigins: [upstreamOrigin] });
    const res = await proxyHttpRequest(
      broker.port,
      `${upstreamOrigin}/page?access_token=topSecretVal&page=7`,
      { "X-Access-Token": "hdr-secret", "X-Api-Key": "hdr-key" },
    );
    expect(res.status).toBe(200);
    const r = broker.getReceipts()[0];
    expect(r?.url).not.toContain("topSecretVal");
    expect(r?.url).toContain("page=7");
    expect(r?.requestHeaders["x-access-token"]).toBe("[REDACTED]");
    expect(r?.requestHeaders["x-api-key"]).toBe("[REDACTED]");
  });

  test("aborts stalled HTTP upstreams on revoke/timeout and enforces maxBytes on CONNECT initial head bytes", async () => {
    let upstreamClosedByRevoke = false;
    let connectBytesSeen = 0;

    const slowSockets = new Set<net.Socket>();
    const slowUpstream = http.createServer((req, res) => {
      if (req.url === "/stall") {
        req.on("close", () => {
          upstreamClosedByRevoke = true;
          res.destroy();
        });
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("partial");
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
    slowUpstream.on("connection", (s) => {
      slowSockets.add(s);
      s.once("close", () => slowSockets.delete(s));
    });
    slowUpstream.listen(0, "127.0.0.1");
    await once(slowUpstream, "listening");
    const slowPort = (slowUpstream.address() as net.AddressInfo).port;
    const slowOrigin = `http://127.0.0.1:${slowPort}`;

    const rawSockets = new Set<net.Socket>();
    const rawTcp = net.createServer((sock) => {
      rawSockets.add(sock);
      sock.once("close", () => rawSockets.delete(sock));
      sock.on("data", (chunk) => {
        connectBytesSeen += chunk.length;
      });
    });
    rawTcp.listen(0, "127.0.0.1");
    await once(rawTcp, "listening");
    const tcpPort = (rawTcp.address() as net.AddressInfo).port;

    const testBroker = await HostEgressBroker.start({ upstreamTimeoutMs: 200 });
    try {
      // 1. Revoke destroys stalled upstream HTTP request
      testBroker.bind("lease-revoke-stall", 1, { allowLoopbackOrigins: [slowOrigin] });
      const pendingReq = proxyHttpRequest(testBroker.port, `${slowOrigin}/stall`).catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, 40));
      testBroker.revoke();
      await pendingReq;
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(upstreamClosedByRevoke).toBe(true);

      // 2. CONNECT initial head bytes exceeding maxBytes are rejected BEFORE reaching upstream
      testBroker.bind("lease-connect-head", 2, {
        allowLoopbackOrigins: [`https://127.0.0.1:${tcpPort}`],
        maxBytes: 8,
      });
      await new Promise<void>((resolve) => {
        const client = net.connect(testBroker.port, "127.0.0.1", () => {
          const oversizedHead = "X".repeat(64);
          client.write(
            `CONNECT 127.0.0.1:${tcpPort} HTTP/1.1\r\nHost: 127.0.0.1:${tcpPort}\r\n\r\n${oversizedHead}`,
          );
        });
        client.on("close", () => resolve());
        client.on("error", () => resolve());
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(connectBytesSeen).toBe(0);
    } finally {
      await testBroker.close();
      for (const s of slowSockets) s.destroy();
      for (const s of rawSockets) s.destroy();
      await new Promise<void>((resolve) => slowUpstream.close(() => resolve()));
      await new Promise<void>((resolve) => rawTcp.close(() => resolve()));
    }
  });

  test("redacts Location/Referer URLs, OAuth code/state/token params, and URL fragments in receipts", async () => {
    const cleanAbsolute = redactUrl(
      "https://site.example/callback?code=secCode&id_token=idTok&refresh_token=refTok&access_token=accTok&client_secret=cliSec&state=stVal&page=4#access_token=fragSecret",
    );
    expect(cleanAbsolute).not.toContain("secCode");
    expect(cleanAbsolute).not.toContain("idTok");
    expect(cleanAbsolute).not.toContain("refTok");
    expect(cleanAbsolute).not.toContain("accTok");
    expect(cleanAbsolute).not.toContain("cliSec");
    expect(cleanAbsolute).not.toContain("stVal");
    expect(cleanAbsolute).not.toContain("fragSecret");
    expect(cleanAbsolute).toContain("page=4");
    expect(cleanAbsolute.endsWith("#REDACTED")).toBe(true);

    const cleanRelative = redactUrl("/callback?code=relCode&page=9#access_token=relFrag");
    expect(cleanRelative).not.toContain("relCode");
    expect(cleanRelative).not.toContain("relFrag");
    expect(cleanRelative).toContain("/callback?");
    expect(cleanRelative).toContain("page=9");
    expect(cleanRelative.endsWith("#REDACTED")).toBe(true);

    const hdrs = redactHeaders({
      Location: "https://site.example/callback?token=hdrTok&code=hdrCode#access_token=hdrFrag",
      Referer: "https://site.example/login?client_secret=refSec#id_token=refFrag",
    });
    expect(hdrs.location).not.toContain("hdrTok");
    expect(hdrs.location).not.toContain("hdrCode");
    expect(hdrs.location).not.toContain("hdrFrag");
    expect(hdrs.location?.endsWith("#REDACTED")).toBe(true);
    expect(hdrs.referer).not.toContain("refSec");
    expect(hdrs.referer).not.toContain("refFrag");
    expect(hdrs.referer?.endsWith("#REDACTED")).toBe(true);

    broker.revoke();
    broker.bind("lease-redirect-redact", 4, {
      allowLoopbackOrigins: [upstreamOrigin],
      followOffsiteRedirects: false,
    });

    const allowedRedirect = await proxyHttpRequest(broker.port, `${upstreamOrigin}/redirect-oauth-secret`);
    expect(allowedRedirect.status).toBe(302);
    const blockedRedirect = await proxyHttpRequest(broker.port, `${upstreamOrigin}/redirect-offsite-secret`);
    expect(blockedRedirect.status).toBe(403);

    const receipts = broker.getReceipts();
    const allowedRec = receipts.find((r) => r.url.endsWith("/redirect-oauth-secret"));
    expect(allowedRec?.responseHeaders.location).toBeDefined();
    expect(allowedRec?.responseHeaders.location).not.toContain("oauth_code_999");
    expect(allowedRec?.responseHeaders.location).not.toContain("csrf_888");
    expect(allowedRec?.responseHeaders.location).not.toContain("frag_tok_777");
    expect(allowedRec?.responseHeaders.location).toContain("page=3");
    expect(allowedRec?.responseHeaders.location?.endsWith("#REDACTED")).toBe(true);

    const blockedRec = receipts.find((r) => r.url.endsWith("/redirect-offsite-secret"));
    expect(blockedRec?.responseHeaders.location).toBeDefined();
    expect(blockedRec?.responseHeaders.location).not.toContain("offsite_tok_111");
    expect(blockedRec?.responseHeaders.location).not.toContain("offsite_code_222");
    expect(blockedRec?.responseHeaders.location).not.toContain("offsite_frag_333");
    expect(blockedRec?.responseHeaders.location?.endsWith("#REDACTED")).toBe(true);
  });

  test("routes HTTP and HTTPS CONNECT through upstreamProxy with Proxy-Authorization while enforcing SSRF first and strictly redacting credentials", async () => {
    const PROXY_USER = "belljar_super_secret_user";
    const PROXY_PASS = "belljar_ultra_secret_pass_999";
    const EXPECTED_AUTH = `Basic ${Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString("base64")}`;
    const observedProxyHttpAuth: string[] = [];
    const observedProxyConnectAuth: string[] = [];
    const observedProxyTargets: string[] = [];

    // Mock TCP echo server to test CONNECT tunnel end-to-end through upstream proxy
    const echoServer = net.createServer((sock) => {
      sock.on("data", (chunk) => {
        sock.write(Buffer.concat([Buffer.from("ECHO:"), Buffer.from(chunk)]));
      });
    });
    echoServer.listen(0, "127.0.0.1");
    await once(echoServer, "listening");
    const echoPort = (echoServer.address() as net.AddressInfo).port;

    // Mock upstream HTTP/CONNECT proxy server requiring Basic Proxy-Authorization
    const mockUpstreamProxy = http.createServer((req, res) => {
      observedProxyTargets.push(req.url ?? "");
      const auth = String(req.headers["proxy-authorization"] ?? "");
      observedProxyHttpAuth.push(auth);
      if (auth !== EXPECTED_AUTH) {
        res.writeHead(407, { "content-type": "text/plain" });
        res.end("Proxy Authentication Required");
        return;
      }
      const parsed = new URL(req.url ?? "");
      const fwd = http.request(
        {
          host: parsed.hostname,
          port: Number(parsed.port || 80),
          method: req.method,
          path: `${parsed.pathname}${parsed.search}`,
          headers: { host: parsed.host },
        },
        (targetRes) => {
          res.writeHead(targetRes.statusCode ?? 200, {
            ...targetRes.headers,
            "x-via-mock-upstream": "yes",
          });
          targetRes.pipe(res);
        },
      );
      fwd.on("error", () => {
        res.writeHead(502);
        res.end("proxy_fwd_err");
      });
      req.pipe(fwd);
    });
    mockUpstreamProxy.on("connect", (req, clientSock, head) => {
      observedProxyTargets.push(`CONNECT ${req.url ?? ""}`);
      const auth = String(req.headers["proxy-authorization"] ?? "");
      observedProxyConnectAuth.push(auth);
      if (auth !== EXPECTED_AUTH) {
        clientSock.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const [host, portStr] = (req.url ?? "").split(":");
      const targetSock = net.connect(Number(portStr), host!, () => {
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) targetSock.write(head);
        clientSock.pipe(targetSock);
        targetSock.pipe(clientSock);
      });
      targetSock.on("error", () => {
        clientSock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      });
    });
    mockUpstreamProxy.listen(0, "127.0.0.1");
    await once(mockUpstreamProxy, "listening");
    const mockProxyPort = (mockUpstreamProxy.address() as net.AddressInfo).port;
    const proxyUrlWithCreds = `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${mockProxyPort}`;

    const proxyBroker = await HostEgressBroker.start({
      upstreamProxy: {
        url: proxyUrlWithCreds,
        tier: "isp",
        label: "isp-test-cohort",
        costUsdPerGb: 1.5,
      },
    });

    try {
      proxyBroker.bind("lease-upstream-proxy", 1, {
        allowLoopbackOrigins: [upstreamOrigin, `https://127.0.0.1:${echoPort}`],
        stripResourceTypes: ["image"],
      });

      // 1. SSRF metadata IP MUST be blocked locally BEFORE ever touching the upstream proxy!
      const ssrfHttp = await proxyHttpRequest(proxyBroker.port, "http://169.254.169.254/latest/meta-data/");
      expect(ssrfHttp.status).toBe(403);
      expect(ssrfHttp.headers["x-belljar-egress"]).toBe("ssrf_private_ip_blocked");
      const ssrfConnect = await proxyConnect(proxyBroker.port, "169.254.169.254:443");
      expect(ssrfConnect).toContain("403");
      expect(observedProxyTargets).toHaveLength(0);

      // 2. Allowed HTTP request routes through upstream proxy with Basic Proxy-Authorization
      const httpRes = await proxyHttpRequest(proxyBroker.port, `${upstreamOrigin}/page`);
      expect(httpRes.status).toBe(200);
      expect(httpRes.headers["x-via-mock-upstream"]).toBe("yes");
      expect(httpRes.body).toContain("hello-egress");
      expect(observedProxyHttpAuth).toEqual([EXPECTED_AUTH]);

      // 3. Stripped asset is blocked locally and counted in metering stats
      const strippedImg = await proxyHttpRequest(proxyBroker.port, `${upstreamOrigin}/logo.png`, {
        accept: "image/png",
      });
      expect(strippedImg.status).toBe(403);

      // 4. Allowed HTTPS CONNECT routes through upstream proxy with Basic Proxy-Authorization and relays payload
      const echoed = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(proxyBroker.port, "127.0.0.1", () => {
          sock.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
        });
        let phase = 0;
        let buf = "";
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (phase === 0 && buf.includes("\r\n\r\n")) {
            expect(buf).toContain("200 Connection Established");
            phase = 1;
            buf = "";
            sock.write("tunnel-payload-ok");
          } else if (phase === 1 && buf.includes("ECHO:tunnel-payload-ok")) {
            sock.destroy();
            resolve(buf);
          }
        });
        sock.on("error", reject);
      });
      expect(echoed).toBe("ECHO:tunnel-payload-ok");
      expect(observedProxyConnectAuth).toEqual([EXPECTED_AUTH]);

      // 5. Metering stats verify ingress, egress, totalBilledBytes, blockedRequests, strippedBytesEstimate, cost
      const stats = proxyBroker.getMeteringStats();
      expect(stats.tier).toBe("isp");
      expect(stats.egressLabel).toBe("isp-test-cohort");
      expect(stats.costUsdPerGb).toBe(1.5);
      expect(stats.ingressBytes).toBeGreaterThan(0);
      expect(stats.egressBytes).toBeGreaterThan(0);
      expect(stats.totalBilledBytes).toBe(stats.ingressBytes + stats.egressBytes);
      expect(stats.blockedRequests).toBe(3); // ssrfHttp + ssrfConnect + strippedImg
      expect(stats.strippedRequests).toBe(1);
      expect(stats.strippedBytesEstimate).toBeGreaterThan(0);
      expect(stats.estimatedTrafficCostUsd).toBeGreaterThan(0);

      // 6. NEGATIVE CONTROL: Verify proxy credentials NEVER leak in receipts, stats, or broker object!
      const serialized = JSON.stringify({
        stats,
        receipts: proxyBroker.getReceipts(),
      });
      expect(serialized).not.toContain(PROXY_USER);
      expect(serialized).not.toContain(PROXY_PASS);
      expect(serialized).not.toContain(EXPECTED_AUTH);
      expect(serialized).not.toContain(proxyUrlWithCreds);
      expect(serialized).not.toContain(String(mockProxyPort));
    } finally {
      await proxyBroker.close();
      await new Promise<void>((resolve) => mockUpstreamProxy.close(() => resolve()));
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    }

    // 7. NEGATIVE CONTROL ON ERRORS: Unreachable upstream proxy must NEVER leak credentials or proxy host in error body or receipts!
    const SECRET_HOST = "unreachable-secret-proxy.invalid";
    const badProxyUrl = `http://${PROXY_USER}:${PROXY_PASS}@${SECRET_HOST}:31289`;
    const failingBroker = await HostEgressBroker.start({
      upstreamTimeoutMs: 500,
      upstreamProxy: {
        url: badProxyUrl,
        tier: "residential",
        label: "res-test",
      },
    });
    try {
      failingBroker.bind("lease-fail-proxy", 1, {
        allowLoopbackOrigins: [upstreamOrigin],
      });
      const errHttp = await proxyHttpRequest(failingBroker.port, `${upstreamOrigin}/page`);
      expect(errHttp.status).toBe(502);
      expect(errHttp.body).not.toContain(PROXY_USER);
      expect(errHttp.body).not.toContain(PROXY_PASS);
      expect(errHttp.body).not.toContain(SECRET_HOST);
      expect(errHttp.body).not.toContain("31289");

      const errConnect = await proxyConnect(failingBroker.port, `127.0.0.1:${upstreamPort}`);
      expect(errConnect).toContain("502");
      expect(errConnect).not.toContain(PROXY_USER);
      expect(errConnect).not.toContain(PROXY_PASS);
      expect(errConnect).not.toContain(SECRET_HOST);

      const errDump = JSON.stringify({
        receipts: failingBroker.getReceipts(),
        stats: failingBroker.getMeteringStats(),
      });
      expect(errDump).not.toContain(PROXY_USER);
      expect(errDump).not.toContain(PROXY_PASS);
      expect(errDump).not.toContain(SECRET_HOST);
      expect(errDump).not.toContain(EXPECTED_AUTH);
      expect(errDump).not.toContain("31289");
    } finally {
      await failingBroker.close();
    }

    // 8. Invalid proxy URL error must NOT echo the invalid credentialed URL
    await expect(
      HostEgressBroker.start({
        upstreamProxy: {
          url: `not-a-url://${PROXY_USER}:${PROXY_PASS}@bad`,
          tier: "residential",
        },
      }),
    ).rejects.toThrow(/^Unsupported upstreamProxy protocol|^Invalid upstreamProxy URL/);
  });

  test("allowPublicInternet and allowedOrigins:['*'] permit public origins while strictly blocking private/loopback/metadata SSRF IPs", async () => {
    const publicTarget = parseTargetUrl("https://example.com/docs")!;
    const metadataTarget = parseTargetUrl("http://169.254.169.254/latest/meta-data/")!;
    const loopbackTarget = parseTargetUrl("http://127.0.0.1:8080/admin")!;
    const privateTarget = parseTargetUrl("http://10.0.0.5/internal")!;
    const mappedV6Target = parseTargetUrl("http://[::ffff:169.254.169.254]/latest/")!;

    for (const policy of [{ allowPublicInternet: true }, { allowedOrigins: ["*"] }]) {
      expect(evaluateTargetPolicy(publicTarget, policy, true).allowed).toBe(true);
      expect(evaluateTargetPolicy(metadataTarget, policy, false)).toEqual({
        allowed: false,
        reason: "ssrf_private_ip_blocked",
      });
      expect(evaluateTargetPolicy(loopbackTarget, policy, false)).toEqual({
        allowed: false,
        reason: "ssrf_private_ip_blocked",
      });
      expect(evaluateTargetPolicy(privateTarget, policy, false)).toEqual({
        allowed: false,
        reason: "ssrf_private_ip_blocked",
      });
      expect(evaluateTargetPolicy(mappedV6Target, policy, false)).toEqual({
        allowed: false,
        reason: "ssrf_private_ip_blocked",
      });

      const resolvedMeta = await resolveAndValidateTarget(metadataTarget, policy, false);
      expect(resolvedMeta).toEqual({ allowed: false, reason: "ssrf_private_ip_blocked" });
      const resolvedLocalhost = await resolveAndValidateTarget(
        parseTargetUrl("http://localhost:8080/")!,
        policy,
        false,
      );
      expect(resolvedLocalhost).toEqual({ allowed: false, reason: "ssrf_private_ip_blocked" });
    }
  });

  test("normalizes full 16-byte IPv6 literals across all IPv4-embedding prefixes and blocks expanded/redirect/CONNECT SSRF under allowPublicInternet", async () => {
    // 1. Unit assertions across expanded, compressed, leading-zero, dotted-tail, and all embedding prefixes
    expect(parseIpv6Bytes("0:0:0:0:0:ffff:7f00:1")).not.toBeNull();
    expect(isLoopbackIp("0:0:0:0:0:ffff:7f00:1")).toBe(true);
    expect(isLoopbackIp("0:0:0:0:0:ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackIp("0000:0000:0000:0000:0000:0000:0000:0001")).toBe(true);

    const mustBlock = [
      "0:0:0:0:0:ffff:7f00:1",
      "0:0:0:0:0:ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "0000:0000:0000:0000:0000:ffff:a9fe:a9fe",
      "0:0:0:0:0:ffff:0a00:0001",
      "::127.0.0.1",
      "0:0:0:0:0:0:7f00:1",
      "::169.254.169.254",
      "::ffff:0:127.0.0.1",
      "::ffff:0:169.254.169.254",
      "64:ff9b::127.0.0.1",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::93.184.216.34",
      "2002:7f00:0001::1",
      "2002:a9fe:a9fe::1",
      "2002:0a00:0001::1",
      "2001:0000:4136:e378:8000:63bf:80ff:fffe", // Teredo client = ~80ff:fffe = 127.0.0.1
      "2001:0000:0a00:0001:8000:63bf:a247:27dd", // Teredo server = 10.0.0.1
      "0:0:0:0:0:0:0:0",
      "0:0:0:0:0:0:0:1",
      "fd12:3456:789a::1",
      "fe80::1%en0",
      "ff02::1",
    ];
    for (const addr of mustBlock) {
      expect(isPrivateOrReservedIp(addr)).toBe(true);
    }

    const mustAllowPublic = [
      "2606:2800:220:1:248:1893:25c8:1946",
      "0:0:0:0:0:ffff:5db8:d822", // ::ffff:93.184.216.34
      "64:ff9b::93.184.216.34",
      "2002:5db8:d822::1",
    ];
    for (const addr of mustAllowPublic) {
      expect(isPrivateOrReservedIp(addr)).toBe(false);
    }

    // 2. Live broker under { allowPublicInternet: true } MUST hard-block expanded IPv6 on HTTP, CONNECT, and redirects
    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { location: `http://[0:0:0:0:0:ffff:7f00:1]:${upstreamPort}/page` });
      res.end();
    });
    redirectServer.listen(0, "127.0.0.1");
    await once(redirectServer, "listening");
    const redirectPort = (redirectServer.address() as net.AddressInfo).port;
    const redirectOrigin = `http://127.0.0.1:${redirectPort}`;

    try {
      broker.revoke();
      broker.bind("lease-ipv6-ssrf", 10, {
        allowPublicInternet: true,
        allowLoopbackOrigins: [redirectOrigin],
        followOffsiteRedirects: true,
      });

      const connectCases = [
        `[0:0:0:0:0:ffff:7f00:1]:${upstreamPort}`,
        `[0:0:0:0:0:ffff:127.0.0.1]:${upstreamPort}`,
        `[::ffff:169.254.169.254]:443`,
        `[0000:0000:0000:0000:0000:ffff:a9fe:a9fe]:443`,
      ];
      for (const authority of connectCases) {
        const statusLine = await proxyConnect(broker.port, authority);
        expect(statusLine).toContain("403");
      }

      const httpCases = [
        `http://[0:0:0:0:0:ffff:7f00:1]:${upstreamPort}/page`,
        `http://[0:0:0:0:0:ffff:127.0.0.1]:${upstreamPort}/page`,
        `http://[::ffff:169.254.169.254]/latest/meta-data/`,
        `http://[0000:0000:0000:0000:0000:ffff:a9fe:a9fe]/latest/meta-data/`,
      ];
      for (const targetUrl of httpCases) {
        const res = await proxyHttpRequest(broker.port, targetUrl);
        expect(res.status).toBe(403);
        expect(res.headers["x-belljar-egress"]).toBe("ssrf_private_ip_blocked");
      }

      const redirectRes = await proxyHttpRequest(broker.port, `${redirectOrigin}/hop`);
      expect(redirectRes.status).toBe(403);
      expect(redirectRes.headers["x-belljar-egress"]).toBe("redirect_ssrf_private_ip_blocked");
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
    }
  });

  test("pins upstream proxy HTTP/CONNECT/redirect requests to validated destination IP by default, supports opt-in hostname forwarding, TLS https:// proxy, and sanitized CONNECT status codes", async () => {
    const observedHttpReqs: Array<{ url: string; hostHeader: string }> = [];
    const observedConnectAuthorities: string[] = [];
    let connectStatusOverride: number | null = null;

    const targetHttp = http.createServer((req, res) => {
      if (req.url === "/hop") {
        res.writeHead(302, { location: `http://localhost:${targetPort}/landed` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok:${req.url}:${req.headers.host}`);
    });
    targetHttp.listen(0);
    await once(targetHttp, "listening");
    const targetPort = (targetHttp.address() as net.AddressInfo).port;

    const mockProxy = http.createServer((req, res) => {
      observedHttpReqs.push({
        url: req.url ?? "",
        hostHeader: String(req.headers.host ?? ""),
      });
      const parsed = new URL(req.url ?? "");
      const fwd = http.request(
        {
          host: parsed.hostname.replace(/^\[|\]$/g, ""),
          port: Number(parsed.port || 80),
          method: req.method,
          path: `${parsed.pathname}${parsed.search}`,
          headers: { host: String(req.headers.host ?? parsed.host) },
        },
        (targetRes) => {
          res.writeHead(targetRes.statusCode ?? 200, targetRes.headers);
          targetRes.pipe(res);
        },
      );
      fwd.on("error", () => {
        res.writeHead(502);
        res.end("err");
      });
      req.pipe(fwd);
    });
    mockProxy.on("connect", (req, clientSock, head) => {
      const authTarget = req.url ?? "";
      observedConnectAuthorities.push(authTarget);
      if (connectStatusOverride !== null) {
        clientSock.end(`HTTP/1.1 ${connectStatusOverride} Proxy Denied\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      const parsed = parseTargetUrl(`https://${authTarget}`);
      if (!parsed) {
        clientSock.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const upstreamSock = net.connect(parsed.port, parsed.hostname, () => {
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstreamSock.write(head);
        clientSock.pipe(upstreamSock);
        upstreamSock.pipe(clientSock);
      });
      upstreamSock.on("error", () => {
        clientSock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      });
    });
    mockProxy.listen(0, "127.0.0.1");
    await once(mockProxy, "listening");
    const mockProxyPort = (mockProxy.address() as net.AddressInfo).port;

    const pinnedBroker = await HostEgressBroker.start({
      upstreamProxy: {
        url: `http://127.0.0.1:${mockProxyPort}`,
        tier: "isp",
      },
    });
    const hostnameOptInBroker = await HostEgressBroker.start({
      upstreamProxy: {
        url: `http://127.0.0.1:${mockProxyPort}`,
        tier: "residential",
        allowUpstreamHostnameResolution: true,
      },
    });

    try {
      const loopbackPolicy = {
        allowLoopbackOrigins: [`http://localhost:${targetPort}`, `https://localhost:${targetPort}`],
        followOffsiteRedirects: true,
      };
      pinnedBroker.bind("lease-pinned", 1, loopbackPolicy);

      // 1. Default HTTP request pins URL to validated IP while keeping Host: localhost:<port>
      const httpRes = await proxyHttpRequest(pinnedBroker.port, `http://localhost:${targetPort}/hop`);
      expect(httpRes.status).toBe(302);
      expect(observedHttpReqs[0]?.url).not.toContain("localhost");
      expect(observedHttpReqs[0]?.url).toMatch(/^http:\/\/(?:127\.0\.0\.1|\[::1\]):/);
      expect(observedHttpReqs[0]?.hostHeader).toBe(`localhost:${targetPort}`);

      // Follow allowed redirect hop -> second request is also IP-pinned
      const landedRes = await proxyHttpRequest(pinnedBroker.port, httpRes.headers.location!);
      expect(landedRes.status).toBe(200);
      expect(observedHttpReqs[1]?.url).not.toContain("localhost");
      expect(observedHttpReqs[1]?.hostHeader).toBe(`localhost:${targetPort}`);

      // 2. Default CONNECT pins authority to validated IP
      const connStatus = await proxyConnect(pinnedBroker.port, `localhost:${targetPort}`);
      expect(connStatus).toContain("200");
      expect(observedConnectAuthorities[0]).not.toContain("localhost");
      expect(observedConnectAuthorities[0]).toMatch(/^(?:127\.0\.0\.1|\[::1\]):/);

      // 3. Sanitized numeric status codes on non-200 CONNECT failures (407, 402, 403)
      for (const code of [407, 402, 403]) {
        connectStatusOverride = code;
        const rawResp = await new Promise<string>((resolve, reject) => {
          const sock = net.connect(pinnedBroker.port, "127.0.0.1", () => {
            sock.write(`CONNECT localhost:${targetPort} HTTP/1.1\r\nHost: localhost:${targetPort}\r\n\r\n`);
          });
          let buf = "";
          sock.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            if (buf.includes("\r\n\r\n")) {
              sock.destroy();
              resolve(buf);
            }
          });
          sock.on("error", reject);
        });
        expect(rawResp).toContain("502 Bad Gateway");
        expect(rawResp).toContain(`X-Belljar-Egress: upstream_proxy_connect_${code}`);
      }
      connectStatusOverride = null;

      // 4. Opt-in allowUpstreamHostnameResolution preserves hostname on HTTP and CONNECT
      hostnameOptInBroker.bind("lease-optin", 1, loopbackPolicy);
      const optInHttp = await proxyHttpRequest(
        hostnameOptInBroker.port,
        `http://localhost:${targetPort}/landed`,
      );
      expect(optInHttp.status).toBe(200);
      expect(observedHttpReqs[observedHttpReqs.length - 1]?.url).toBe(
        `http://localhost:${targetPort}/landed`,
      );

      const optInConn = await proxyConnect(hostnameOptInBroker.port, `localhost:${targetPort}`);
      expect(optInConn).toContain("200");
      expect(observedConnectAuthorities[observedConnectAuthorities.length - 1]).toBe(
        `localhost:${targetPort}`,
      );

      // 5. HTTPS (TLS) upstream proxy works for both HTTP and CONNECT via tls.connect
      const certDir = mkdtempSync(join(tmpdir(), "belljar-tls-proxy-"));
      try {
        const keyPath = join(certDir, "proxy.key");
        const certPath = join(certDir, "proxy.crt");
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-days",
            "1",
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
          ],
          { stdio: "ignore" },
        );
        const key = readFileSync(keyPath);
        const cert = readFileSync(certPath);
        const tlsProxy = https.createServer({ key, cert }, (req, res) => {
          const parsed = new URL(req.url ?? "");
          const fwd = http.request(
            {
              host: parsed.hostname.replace(/^\[|\]$/g, ""),
              port: Number(parsed.port || 80),
              method: req.method,
              path: `${parsed.pathname}${parsed.search}`,
              headers: { host: String(req.headers.host ?? parsed.host) },
            },
            (targetRes) => {
              res.writeHead(targetRes.statusCode ?? 200, {
                ...targetRes.headers,
                "x-via-tls-proxy": "yes",
              });
              targetRes.pipe(res);
            },
          );
          req.pipe(fwd);
        });
        tlsProxy.on("connect", (req, clientSock, head) => {
          const parsed = parseTargetUrl(`https://${req.url ?? ""}`);
          if (!parsed) {
            clientSock.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
            return;
          }
          const upstreamSock = net.connect(parsed.port, parsed.hostname, () => {
            clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length > 0) upstreamSock.write(head);
            clientSock.pipe(upstreamSock);
            upstreamSock.pipe(clientSock);
          });
        });
        tlsProxy.listen(0, "127.0.0.1");
        await once(tlsProxy, "listening");
        const tlsProxyPort = (tlsProxy.address() as net.AddressInfo).port;
        const tlsBroker = await HostEgressBroker.start({
          upstreamProxy: {
            url: `https://127.0.0.1:${tlsProxyPort}`,
            tier: "isp",
          },
          upstreamProxyCa: cert,
        });
        try {
          tlsBroker.bind("lease-tls-proxy", 1, loopbackPolicy);
          const tlsHttp = await proxyHttpRequest(tlsBroker.port, `http://localhost:${targetPort}/landed`);
          expect(tlsHttp.status).toBe(200);
          expect(tlsHttp.headers["x-via-tls-proxy"]).toBe("yes");
          const tlsConn = await proxyConnect(tlsBroker.port, `localhost:${targetPort}`);
          expect(tlsConn).toContain("200");
        } finally {
          await tlsBroker.close();
          await new Promise<void>((resolve) => tlsProxy.close(() => resolve()));
        }
      } finally {
        rmSync(certDir, { recursive: true, force: true });
      }
    } finally {
      await pinnedBroker.close();
      await hostnameOptInBroker.close();
      await new Promise<void>((resolve) => mockProxy.close(() => resolve()));
      await new Promise<void>((resolve) => targetHttp.close(() => resolve()));
    }
  });

  test("UpstreamProxyPool parses multi-exit lists with redacted labels, rotates round-robin, and routes around cooled-down exits", () => {
    const raw = JSON.stringify([
      "http://u0:secret0@198.51.100.10:8000",
      { url: "http://u1:secret1@198.51.100.11:8001" },
      { url: "https://u2:secret2@198.51.100.12:8443" },
      "http://u0:secret0@198.51.100.10:8000", // duplicate ignored
      "ftp://invalid.example:21", // unsupported protocol ignored
    ]);
    const configs = parseUpstreamProxyPool(raw, "isp");
    expect(configs).toHaveLength(3);
    expect(configs.map((c) => c.label)).toEqual(["isp-exit-0", "isp-exit-1", "isp-exit-2"]);

    let clock = 1_000;
    const pool = new UpstreamProxyPool(configs, {
      rateLimitCooldownMs: 60_000,
      tunnelErrorCooldownMs: 30_000,
      now: () => clock,
    });
    expect(pool.size).toBe(3);
    expect(pool.labels).toEqual(["isp-exit-0", "isp-exit-1", "isp-exit-2"]);

    // Round-robin picks 0, 1, 2, 0
    expect(pool.pickNext()?.label).toBe("isp-exit-0");
    expect(pool.pickNext()?.label).toBe("isp-exit-1");
    expect(pool.pickNext()?.label).toBe("isp-exit-2");

    // Rate-limiting exit 0 puts it in cooldown so next pick skips to exit 1
    pool.recordFailure(0, "rate_limit");
    expect(pool.pickNext()?.label).toBe("isp-exit-1");

    // Tunnel error on exit 1 puts it in cooldown, excluding 0 & 1 yields exit 2
    pool.recordFailure(1, "tunnel_error");
    expect(pool.pickNext(new Set([0, 1]))?.label).toBe("isp-exit-2");

    // When all exits are in cooldown, picks the soonest-to-recover exit (exit 1 has 30s cooldown vs 60s)
    pool.recordFailure(2, "rate_limit");
    expect(pool.pickNext()?.label).toBe("isp-exit-1");

    // Health summary contains zero URLs/credentials/IPs
    const summaryJson = JSON.stringify(pool.getHealthSummary());
    expect(summaryJson).not.toContain("secret");
    expect(summaryJson).not.toContain("198.51.100");

    // Advancing clock clears cooldown
    clock += 65_000;
    expect(pool.getHealthSummary().every((h) => !h.inCooldown)).toBe(true);
  });

  test("HostEgressBroker.bind switches upstream proxy per lease without leaking labels", async () => {
    const startMockProxy = async (tag: string) => {
      const server = http.createServer((req, res) => {
        const parsed = new URL(req.url ?? "");
        const fwd = http.request(
          {
            host: parsed.hostname,
            port: Number(parsed.port || 80),
            method: req.method,
            path: `${parsed.pathname}${parsed.search}`,
            headers: { host: String(req.headers.host ?? parsed.host) },
          },
          (targetRes) => {
            res.writeHead(targetRes.statusCode ?? 200, {
              ...targetRes.headers,
              "x-proxy-tag": tag,
            });
            targetRes.pipe(res);
          },
        );
        req.pipe(fwd);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = (server.address() as net.AddressInfo).port;
      return { server, port };
    };

    const proxyA = await startMockProxy("exit-a");
    const proxyB = await startMockProxy("exit-b");
    const switchBroker = await HostEgressBroker.start({
      upstreamProxy: { url: `http://127.0.0.1:${proxyA.port}`, tier: "isp", label: "isp-exit-0" },
    });
    try {
      switchBroker.bind("lease-a", 1, { allowLoopbackOrigins: [upstreamOrigin] });
      const resA = await proxyHttpRequest(switchBroker.port, `${upstreamOrigin}/page`, {
        connection: "close",
      });
      expect(resA.headers["x-proxy-tag"]).toBe("exit-a");
      expect(switchBroker.getMeteringStats().egressLabel).toBe("isp-exit-0");
      switchBroker.revoke();

      switchBroker.bind(
        "lease-b",
        2,
        { allowLoopbackOrigins: [upstreamOrigin] },
        { url: `http://127.0.0.1:${proxyB.port}`, tier: "isp", label: "isp-exit-1" },
      );
      const resB = await proxyHttpRequest(switchBroker.port, `${upstreamOrigin}/page`, {
        connection: "close",
      });
      expect(resB.headers["x-proxy-tag"]).toBe("exit-b");
      expect(switchBroker.getMeteringStats().egressLabel).toBe("isp-exit-1");
    } finally {
      await switchBroker.close();
      await new Promise<void>((resolve) => proxyA.server.close(() => resolve()));
      await new Promise<void>((resolve) => proxyB.server.close(() => resolve()));
    }
  });

  test("rejects bind() while active and prevents late HTTP/CONNECT callbacks from charging a subsequent generation", async () => {
    const releaseSlowHttpCallbacks: Array<() => void> = [];
    const slowHttpServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("chunk-1-");
      releaseSlowHttpCallbacks.push(() => {
        if (!res.destroyed) {
          res.write("chunk-2-late-payload".repeat(200));
          res.end();
        }
      });
    });
    slowHttpServer.listen(0, "127.0.0.1");
    await once(slowHttpServer, "listening");
    const slowHttpPort = (slowHttpServer.address() as net.AddressInfo).port;
    const slowHttpOrigin = `http://127.0.0.1:${slowHttpPort}`;

    const connectServerSockets = new Set<net.Socket>();
    const connectEchoServer = net.createServer((sock) => {
      connectServerSockets.add(sock);
      sock.once("close", () => connectServerSockets.delete(sock));
      sock.on("error", () => {});
      sock.on("data", (d) => {
        if (!sock.destroyed) sock.write(d);
      });
    });
    connectEchoServer.listen(0, "127.0.0.1");
    await once(connectEchoServer, "listening");
    const connectPort = (connectEchoServer.address() as net.AddressInfo).port;

    const custodyBroker = await HostEgressBroker.start();
    try {
      custodyBroker.bind("lease-gen-1", 1, {
        allowLoopbackOrigins: [slowHttpOrigin, `https://127.0.0.1:${connectPort}`],
      });

      // Re-binding without revoke() MUST throw!
      expect(() => custodyBroker.bind("lease-gen-2", 2, { allowLoopbackOrigins: [upstreamOrigin] })).toThrow(
        /revoke\(\) before re-binding/,
      );

      // Start an in-flight HTTP request and an active CONNECT tunnel under generation 1.
      const inFlightHttp = proxyHttpRequest(custodyBroker.port, `${slowHttpOrigin}/slow`).catch(() => null);
      const tunnelSocket = net.connect(custodyBroker.port, "127.0.0.1");
      await once(tunnelSocket, "connect");
      tunnelSocket.write(
        `CONNECT 127.0.0.1:${connectPort} HTTP/1.1\r\nHost: 127.0.0.1:${connectPort}\r\n\r\n`,
      );
      await new Promise<void>((resolveHandshake) => {
        tunnelSocket.once("data", () => resolveHandshake());
      });
      tunnelSocket.write("ping-gen-1");
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 40));

      // Revoke generation 1 and immediately bind generation 2 while late server/socket callbacks fire.
      custodyBroker.revoke();
      custodyBroker.bind("lease-gen-2", 2, { allowLoopbackOrigins: [upstreamOrigin] });
      for (const release of releaseSlowHttpCallbacks) release();
      for (const s of connectServerSockets) {
        if (!s.destroyed) s.write("late-gen-1-tunnel-bytes".repeat(100));
        s.destroy();
      }
      tunnelSocket.destroy();
      await inFlightHttp;
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 80));

      // Generation 2 accounting MUST remain completely clean (0 bytes, 0 gen-1 receipts)!
      expect(custodyBroker.getTotalBytes()).toBe(0);
      expect(custodyBroker.getMeteringStats().totalBilledBytes).toBe(0);
      expect(custodyBroker.getReceipts()).toEqual([]);

      // Normal generation 2 request succeeds and is attributed strictly to generation 2.
      const res2 = await proxyHttpRequest(custodyBroker.port, `${upstreamOrigin}/page`);
      expect(res2.status).toBe(200);
      const gen2Receipts = custodyBroker.getReceipts();
      expect(gen2Receipts.length).toBeGreaterThanOrEqual(1);
      for (const r of gen2Receipts) {
        expect(r.leaseId).toBe("lease-gen-2");
        expect(r.generation).toBe(2);
      }
    } finally {
      await custodyBroker.close();
      for (const s of connectServerSockets) s.destroy();
      slowHttpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => slowHttpServer.close(() => resolve()));
      await new Promise<void>((resolve) => connectEchoServer.close(() => resolve()));
    }
  });

  test("primary upstream proxy CONNECT 403 and 522 automatically fail over to fallback proxy and succeed 200 without leaking proxy URLs", async () => {
    const targetEchoServer = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        socket.write(Buffer.concat([Buffer.from("ECHO:"), buf]));
      });
    });
    targetEchoServer.listen(0, "127.0.0.1");
    await once(targetEchoServer, "listening");
    const targetPort = (targetEchoServer.address() as net.AddressInfo).port;

    let primaryRefusalStatus = 403;
    let primaryConnectHits = 0;
    const primaryProxy = http.createServer();
    primaryProxy.on("connect", (_req, clientSocket) => {
      primaryConnectHits += 1;
      clientSocket.end(`HTTP/1.1 ${primaryRefusalStatus} Proxy Refused\r\nContent-Length: 0\r\n\r\n`);
    });
    primaryProxy.listen(0, "127.0.0.1");
    await once(primaryProxy, "listening");
    const primaryPort = (primaryProxy.address() as net.AddressInfo).port;

    let fallbackConnectHits = 0;
    let fallbackSawAuth = "";
    const fallbackProxy = http.createServer();
    fallbackProxy.on("connect", (req, clientSocket, head) => {
      fallbackConnectHits += 1;
      fallbackSawAuth = String(req.headers["proxy-authorization"] ?? "");
      const [host, portStr] = (req.url ?? "").split(":");
      const remote = net.connect(Number(portStr), host || "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) remote.write(head);
        remote.pipe(clientSocket);
        clientSocket.pipe(remote);
      });
      remote.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => remote.destroy());
    });
    fallbackProxy.listen(0, "127.0.0.1");
    await once(fallbackProxy, "listening");
    const fallbackPort = (fallbackProxy.address() as net.AddressInfo).port;

    const primaryUrl = `http://res-user:res-secret@127.0.0.1:${primaryPort}`;
    const fallbackUrl = `http://isp-user:isp-secret@127.0.0.1:${fallbackPort}`;

    const failoverBroker = await HostEgressBroker.start({
      upstreamProxy: {
        url: primaryUrl,
        tier: "residential",
        label: "residential-exit-0",
        allowUpstreamHostnameResolution: true,
        fallbackProxies: [
          {
            url: fallbackUrl,
            tier: "isp",
            label: "isp-fallback-0",
            allowUpstreamHostnameResolution: true,
          },
        ],
      },
    });

    const runConnectRoundTrip = async (payload: string): Promise<{ statusLine: string; echo: string }> =>
      new Promise((resolveTrip, rejectTrip) => {
        const sock = net.connect(failoverBroker.port, "127.0.0.1", () => {
          sock.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
        });
        let headerBuf = "";
        let established = false;
        let statusLine = "";
        let echo = "";
        sock.on("data", (chunk) => {
          const text = chunk.toString("utf8");
          if (!established) {
            headerBuf += text;
            const sep = headerBuf.indexOf("\r\n\r\n");
            if (sep !== -1) {
              statusLine = headerBuf.split("\r\n")[0] ?? "";
              established = true;
              const rem = headerBuf.slice(sep + 4);
              if (rem) echo += rem;
              sock.write(payload);
            }
          } else {
            echo += text;
            if (echo.includes(`ECHO:${payload}`)) {
              sock.destroy();
              resolveTrip({ statusLine, echo });
            }
          }
        });
        sock.on("error", rejectTrip);
      });

    try {
      failoverBroker.bind("lease-failover", 1, {
        allowLoopbackOrigins: [`https://127.0.0.1:${targetPort}`],
      });

      // 1. Primary returns HTTP/1.1 403 on CONNECT -> automatically fails over to fallback proxy -> 200!
      primaryRefusalStatus = 403;
      const trip403 = await runConnectRoundTrip("hello-after-403");
      expect(trip403.statusLine).toContain("200");
      expect(trip403.echo).toContain("ECHO:hello-after-403");
      expect(primaryConnectHits).toBe(1);
      expect(fallbackConnectHits).toBe(1);
      expect(fallbackSawAuth).toContain("Basic ");

      // 2. Primary returns HTTP/1.1 522 on CONNECT -> automatically fails over to fallback proxy -> 200!
      primaryRefusalStatus = 522;
      const trip522 = await runConnectRoundTrip("hello-after-522");
      expect(trip522.statusLine).toContain("200");
      expect(trip522.echo).toContain("ECHO:hello-after-522");
      expect(primaryConnectHits).toBe(2);
      expect(fallbackConnectHits).toBe(2);

      // Verify honest redacted failover telemetry (ZERO proxy URLs, IPs, or credentials!)
      const stats = failoverBroker.getMeteringStats();
      expect(stats.proxyFailovers).toBe(2);
      expect(stats.failoverTargetLabel).toBe("isp-fallback-0");
      expect(stats.failoverReasons).toEqual(["upstream_proxy_connect_403", "upstream_proxy_connect_522"]);
      const serialized = JSON.stringify(stats);
      expect(serialized).not.toContain("res-secret");
      expect(serialized).not.toContain("isp-secret");
      expect(serialized).not.toContain("127.0.0.1");
    } finally {
      await failoverBroker.close();
      await new Promise<void>((r) => primaryProxy.close(() => r()));
      await new Promise<void>((r) => fallbackProxy.close(() => r()));
      await new Promise<void>((r) => targetEchoServer.close(() => r()));
    }
  });

  test("parseUpstreamProxyPool defaults allowUpstreamHostnameResolution to false (sending validated literal IP on CONNECT) and counts proxyFailovers even when all fallbacks fail", async () => {
    const defaultConfigs = parseUpstreamProxyPool("http://u:p@127.0.0.1:9999", "isp");
    expect(defaultConfigs).toHaveLength(1);
    expect(defaultConfigs[0]!.allowUpstreamHostnameResolution).toBe(false);

    const optInConfigs = parseUpstreamProxyPool("http://u:p@127.0.0.1:9999", "isp", {
      allowUpstreamHostnameResolution: true,
    });
    expect(optInConfigs[0]!.allowUpstreamHostnameResolution).toBe(true);

    // Verify CONNECT sends the validated literal IP (127.0.0.1) for localhost by default,
    // and only sends the hostname when allowUpstreamHostnameResolution: true is explicitly opted in!
    const receivedAuthorities: string[] = [];
    const refusingProxy = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("latin1");
        if (!buf.includes("\r\n\r\n")) return;
        const firstLine = buf.split("\r\n")[0] ?? "";
        const m = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]/i.exec(firstLine);
        if (m?.[1]) receivedAuthorities.push(m[1]);
        socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      });
    });
    refusingProxy.listen(0, "127.0.0.1");
    await once(refusingProxy, "listening");
    const proxyPort = (refusingProxy.address() as net.AddressInfo).port;

    const poolDefaults = parseUpstreamProxyPool(
      [`http://u1:s1@127.0.0.1:${proxyPort}`, `http://u2:s2@127.0.0.1:${proxyPort}`].join(","),
      "isp",
    );
    expect(poolDefaults[0]!.allowUpstreamHostnameResolution).toBe(false);
    expect(poolDefaults[1]!.allowUpstreamHostnameResolution).toBe(false);

    const defaultBroker = await HostEgressBroker.start({
      upstreamProxy: {
        ...poolDefaults[0]!,
        fallbackProxies: [poolDefaults[1]!],
      },
    });
    const optInBroker = await HostEgressBroker.start({
      upstreamProxy: {
        ...poolDefaults[0]!,
        allowUpstreamHostnameResolution: true,
      },
    });

    const sendConnect = (brokerPort: number, authority: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const s = net.connect(brokerPort, "127.0.0.1", () => {
          s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
        });
        let data = "";
        s.on("data", (c) => {
          data += c.toString("latin1");
        });
        s.on("end", () => resolve(data.split("\r\n")[0] ?? ""));
        s.on("error", reject);
      });

    try {
      defaultBroker.bind("lease-upstream-hostname-default", 1, {
        allowLoopbackOrigins: ["https://localhost:443"],
      });
      optInBroker.bind("lease-upstream-hostname-optin", 1, {
        allowLoopbackOrigins: ["https://localhost:443"],
      });

      // Default pool: both primary AND fallback refuse with 403; BOTH must receive validated literal IP (not "localhost")
      // AND proxyFailovers must still increment honestly even though all fallbacks failed!
      const statusDefault = await sendConnect(defaultBroker.port, "localhost:443");
      expect(statusDefault).toContain("502");
      expect(receivedAuthorities).toHaveLength(2);
      for (const auth of receivedAuthorities) {
        expect(auth).not.toContain("localhost");
        expect(auth === "127.0.0.1:443" || auth === "[::1]:443").toBe(true);
      }
      const defaultStats = defaultBroker.getMeteringStats();
      expect(defaultStats.proxyFailovers).toBe(1);
      expect(defaultStats.failoverReasons).toEqual(["upstream_proxy_connect_403"]);
      expect(defaultStats.failoverTargetLabel).toBe("isp-exit-1");

      // Explicit opt-in: sends hostname "localhost:443"
      receivedAuthorities.length = 0;
      const statusOptIn = await sendConnect(optInBroker.port, "localhost:443");
      expect(statusOptIn).toContain("502");
      expect(receivedAuthorities).toEqual(["localhost:443"]);
    } finally {
      await defaultBroker.close();
      await optInBroker.close();
      await new Promise<void>((r) => refusingProxy.close(() => r()));
    }
  });

  test("parseUpstreamProxyPool supports multi-vendor residential tags, distinct-host grouping, and strict secret redaction", () => {
    const taggedRaw = [
      "vendor=decodo http://dec_user:dec_secret_1@gate.decodo.invalid:10001",
      "vendor=decodo|http://dec_user2:dec_secret_2@gate.decodo.invalid:10002",
      "brightdata=http://bd_user:bd_secret_3@brd.superproxy.invalid:22225",
      "http://oxy_user:oxy_secret_4@pr.oxylabs.invalid:7777#vendor=oxylabs",
      "vendor=198.51.100.77 http://ip_user:ip_secret_5@198.51.100.77:9000", // IP vendor rejected -> redacted group
    ].join("\n");

    const tagged = parseUpstreamProxyPool(taggedRaw, "residential", {
      labelPrefix: "residential-exit",
      allowUpstreamHostnameResolution: true,
    });
    expect(tagged).toHaveLength(5);
    expect(tagged.map((c) => c.vendor)).toEqual(["decodo", "decodo", "brightdata", "oxylabs", "vendor-0"]);
    expect(tagged.map((c) => c.label)).toEqual([
      "residential-exit-decodo-0",
      "residential-exit-decodo-1",
      "residential-exit-brightdata-2",
      "residential-exit-oxylabs-3",
      "residential-exit-4",
    ]);
    // Fragment `#vendor=oxylabs` must be stripped from the actual proxy URL
    expect(tagged[3]?.url).toBe("http://oxy_user:oxy_secret_4@pr.oxylabs.invalid:7777");

    // Distinct-host grouping without explicit vendor tags keeps backwards-compatible labels
    const untaggedRaw = [
      "http://u1:secret_a@provider-a.invalid:10001",
      "http://u2:secret_b@provider-a.invalid:10002",
      "http://u3:secret_c@provider-b.invalid:22225",
    ].join(",");
    const untagged = parseUpstreamProxyPool(untaggedRaw, "residential");
    expect(untagged).toHaveLength(3);
    expect(untagged.map((c) => c.label)).toEqual([
      "residential-exit-0",
      "residential-exit-1",
      "residential-exit-2",
    ]);
    expect(untagged.map((c) => c.vendor)).toEqual(["vendor-0", "vendor-0", "vendor-1"]);

    // JSON object format with optional vendor field
    const jsonParsed = parseUpstreamProxyPool(
      JSON.stringify([
        { url: "http://u1:s1@a.invalid:10001", vendor: "Decodo" },
        { url: "http://u2:s2@b.invalid:22225", vendor: "IPRoyal" },
      ]),
      "residential",
    );
    expect(jsonParsed.map((c) => c.vendor)).toEqual(["decodo", "iproyal"]);
  });

  test("UpstreamProxyPool enforces per-domain vendor cooldown, rotates to alternate vendors, recovers after TTL expiry, and leaks zero secrets", () => {
    const entries = parseUpstreamProxyPool(
      [
        "vendor=decodo http://dec_u1:dec_pass_1@gate.decodo.invalid:10001",
        "vendor=decodo http://dec_u2:dec_pass_2@gate.decodo.invalid:10002",
        "vendor=brightdata http://bd_u:bd_pass_3@brd.superproxy.invalid:22225",
        "vendor=oxylabs http://oxy_u:oxy_pass_4@pr.oxylabs.invalid:7777",
      ].join(","),
      "residential",
    );

    let clock = 10_000;
    const pool = new UpstreamProxyPool(entries, {
      domainBlockCooldownMs: 120_000,
      now: () => clock,
    });
    expect(pool.vendors).toEqual(["decodo", "brightdata", "oxylabs"]);
    expect(pool.vendorCount).toBe(3);

    // First selection for kayak.com picks decodo exit 0
    const first = pool.select({ domain: "https://www.kayak.com/flights" });
    expect(first?.index).toBe(0);
    expect(first?.vendor).toBe("decodo");

    // Record ASN / silent challenge block against decodo on kayak.com (including dirty secret text in reason to verify sanitization)
    pool.recordDomainBlock(
      0,
      "https://www.kayak.com/flights",
      "akamai_sensor_shell via http://dec_u1:dec_pass_1@198.51.100.55:10001 Basic dGVzdDpzZWNyZXQ=",
    );

    // Both decodo exits (0 and 1) must be skipped for kayak.com; next select rotates directly to brightdata!
    expect(pool.isDomainBlocked(0, "kayak.com")).toBe(true);
    expect(pool.isDomainBlocked(1, "www.kayak.com")).toBe(true);
    expect(pool.isDomainBlocked(2, "kayak.com")).toBe(false);

    const second = pool.select({ domain: "kayak.com" });
    expect(second?.vendor).toBe("brightdata");
    expect(second?.index).toBe(2);

    // Unrelated domain is NOT affected by kayak.com cooldown; decodo remains healthy for example.org!
    expect(pool.isDomainBlocked(0, "example.org")).toBe(false);
    const otherDomainPick = pool.select({ domain: "example.org" });
    expect(otherDomainPick?.vendor).toBe("oxylabs");
    const nextOtherDomainPick = pool.select({ domain: "example.org" });
    expect(nextOtherDomainPick?.vendor).toBe("decodo");

    // Block brightdata (by label) and oxylabs (by vendor name) on kayak.com with different TTLs
    clock += 10_000;
    pool.recordDomainBlock("residential-exit-brightdata-2", "kayak.com", "http_403_block", {
      cooldownMs: 60_000,
    });
    pool.recordDomainBlock("oxylabs", "kayak.com", "kasada_challenge", { cooldownMs: 180_000 });

    // With allowCooledFallback: false, all vendors blocked -> returns null (caller escalates tier or handoffs)
    expect(pool.hasHealthyExit({ domain: "kayak.com" })).toBe(false);
    expect(pool.select({ domain: "kayak.com", allowCooledFallback: false })).toBeNull();

    // With default fallback, selects soonest-to-recover vendor (brightdata expires at 80_000 vs decodo 130_000 vs oxylabs 200_000)
    expect(pool.select({ domain: "kayak.com" })?.vendor).toBe("brightdata");

    // Snapshot health summary must NEVER leak credentials, proxy hostnames, Basic auth, or IPs
    const summary = pool.getHealthSummary();
    const summaryJson = JSON.stringify(summary);
    expect(summaryJson).not.toContain("dec_u1");
    expect(summaryJson).not.toContain("dec_pass");
    expect(summaryJson).not.toContain("bd_pass");
    expect(summaryJson).not.toContain("oxy_pass");
    expect(summaryJson).not.toContain("gate.decodo.invalid");
    expect(summaryJson).not.toContain("brd.superproxy.invalid");
    expect(summaryJson).not.toContain("pr.oxylabs.invalid");
    expect(summaryJson).not.toContain("198.51.100.55");
    expect(summaryJson).not.toContain("dGVzdDpzZWNyZXQ=");
    expect(summary[0]?.domainBlocks).toBe(1);
    expect(summary[0]?.activeDomainCooldowns?.[0]?.domain).toBe("kayak.com");

    // Advance clock past brightdata's 60s cooldown (to 81_000) -> brightdata recovers first!
    clock = 81_000;
    expect(pool.isDomainBlocked(2, "kayak.com")).toBe(false);
    expect(pool.isDomainBlocked(0, "kayak.com")).toBe(true);
    expect(pool.hasHealthyExit({ domain: "kayak.com" })).toBe(true);
    expect(pool.select({ domain: "kayak.com", allowCooledFallback: false })?.vendor).toBe("brightdata");

    // Advance clock past all cooldowns (to 205_000) -> decodo and oxylabs fully recover!
    clock = 205_000;
    expect(pool.isDomainBlocked(0, "kayak.com")).toBe(false);
    expect(pool.isDomainBlocked(3, "kayak.com")).toBe(false);
    expect(pool.getHealthSummary().every((h) => h.activeDomainCooldowns === undefined)).toBe(true);

    // Exit-scoped block cools down only exit 0, leaving sibling decodo exit 1 available
    pool.recordDomainBlock(0, "kayak.com", "single_exit_block", { scope: "exit", cooldownMs: 30_000 });
    expect(pool.isDomainBlocked(0, "kayak.com")).toBe(true);
    expect(pool.isDomainBlocked(1, "kayak.com")).toBe(false);

    // recordSuccess with domain clears domain cooldown early
    pool.recordSuccess(0, "kayak.com");
    expect(pool.isDomainBlocked(0, "kayak.com")).toBe(false);
  });

  test("HostEgressBroker and QuietBrowserControl cap per-lease receipts at MAX_RECEIPTS_PER_LEASE with FIFO ring eviction", async () => {
    const broker = await HostEgressBroker.start();
    try {
      broker.bind("lease-cap", 1, {
        allowedOrigins: ["http://allowed-only.invalid"],
        allowPublicInternet: false,
      });

      const totalRequests = 2_000;
      const concurrency = 25;
      let nextIdx = 0;
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          for (;;) {
            const idx = nextIdx++;
            if (idx >= totalRequests) return;
            const res = await proxyHttpRequest(broker.port, `http://127.0.0.1:9/req-${idx}`);
            expect(res.status).toBe(403);
          }
        }),
      );

      const brokerReceipts = broker.getReceipts();
      expect(brokerReceipts.length).toBe(MAX_RECEIPTS_PER_LEASE);
      expect(broker.droppedReceipts).toBe(totalRequests - MAX_RECEIPTS_PER_LEASE);
      expect(broker.getMeteringStats().blockedRequests).toBe(totalRequests);
      expect(broker.getMeteringStats().droppedReceipts).toBe(totalRequests - MAX_RECEIPTS_PER_LEASE);

      // Verify QuietBrowserControl also bounds its cdpReceipts array with FIFO ring eviction
      const handlers = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
      const mockCdp = {
        isClosed: false,
        browserVersion: "test",
        on(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void) {
          let set = handlers.get(method);
          if (!set) {
            set = new Set();
            handlers.set(method, set);
          }
          set.add(handler);
          return () => set?.delete(handler);
        },
        async send() {
          return {};
        },
        async getMainFrameId() {
          return "frame-main";
        },
      } as unknown as QuietCdpClient;

      const emit = (method: string, params: Record<string, unknown>) => {
        for (const fn of handlers.get(method) ?? []) {
          fn(params, "sess-cap");
        }
      };

      const control = await QuietBrowserControl.attach({
        leaseId: "lease-cap",
        principalId: "tenant-cap",
        generation: 1,
        capability: "read",
        deadlineMs: Date.now() + 60_000,
        cdp: mockCdp,
        sessionId: "sess-cap",
        preEnabled: true,
        initialMainFrameId: "frame-main",
        broker,
        egressPolicy: { followOffsiteRedirects: true },
        readiness: {
          leaseId: "lease-cap",
          generation: 1,
          bootMode: "warm_pool",
          isolationClass: "process_single_use",
          engineVersion: "test",
          engineDigest: "test",
          reboundAtMs: Date.now(),
          phases: {
            queueMs: 0,
            allocateMs: 0,
            rebindMs: 0,
            contextMs: 1,
            totalReadyMs: 1,
          },
        },
        assertActive: () => {},
      });

      try {
        for (let i = 0; i < totalRequests; i++) {
          const reqId = `cdp-req-${i}`;
          emit("Network.requestWillBeSent", {
            requestId: reqId,
            type: "Fetch",
            request: { url: `https://example.invalid/item-${i}`, method: "GET", headers: {} },
          });
          emit("Network.loadingFinished", {
            requestId: reqId,
            encodedDataLength: 10,
          });
        }

        // Control's unified receipt ring is bounded to 2 * MAX_RECEIPTS_PER_LEASE (FIFO: newest 2000 kept)
        const combined = control.networkReceipts();
        const cdpOnly = combined.filter((r) => r.requestId.startsWith("cdp-req-"));
        expect(combined.length).toBe(MAX_RECEIPTS_PER_LEASE * 2);
        expect(cdpOnly.length).toBe(MAX_RECEIPTS_PER_LEASE * 2);
        expect(cdpOnly[0]?.requestId).toBe("cdp-req-0");
        expect(cdpOnly[cdpOnly.length - 1]?.requestId).toBe(`cdp-req-${totalRequests - 1}`);
        expect(control.droppedReceipts).toBe(totalRequests - MAX_RECEIPTS_PER_LEASE + broker.droppedReceipts);
        expect(control.egressMeteringStats().droppedReceipts).toBe(control.droppedReceipts);

        // Long-lived in-flight request started before >MAX_RECEIPTS_PER_LEASE concurrent requests
        // must NOT be evicted from inFlight tracking before it finishes (B7).
        emit("Network.requestWillBeSent", {
          requestId: "cdp-long-lived",
          type: "Fetch",
          request: { url: "https://example.invalid/stream", method: "GET", headers: {} },
        });
        for (let i = 0; i < MAX_RECEIPTS_PER_LEASE + 50; i++) {
          emit("Network.requestWillBeSent", {
            requestId: `cdp-concurrent-${i}`,
            type: "Fetch",
            request: { url: `https://example.invalid/concurrent-${i}`, method: "GET", headers: {} },
          });
        }
        const bytesBefore = control.bytesByResourceType().fetch;
        emit("Network.loadingFinished", {
          requestId: "cdp-long-lived",
          encodedDataLength: 4_321,
        });
        expect(control.bytesByResourceType().fetch).toBe(bytesBefore + 4_321);
        const latestCdp = control.networkReceipts().filter((r) => r.requestId === "cdp-long-lived");
        expect(latestCdp.length).toBe(1);
        expect(latestCdp[0]?.bytesReceived).toBe(4_321);
      } finally {
        await control.close();
      }
    } finally {
      await broker.close();
    }
  });

  test("HostEgressBroker handles malformed upstream responses cleanly with zero unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    // Raw TCP server that sends a malformed HTTP response or resets mid-response
    let mode: "malformed_header" | "ok" = "malformed_header";
    const rawOrigin = net.createServer((socket) => {
      socket.once("data", () => {
        if (mode === "malformed_header") {
          socket.write("HTTP/1.1 200 OK\r\nBad Header\x00Name: val\r\nContent-Length: 2\r\n\r\nok");
          socket.end();
        } else {
          socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nok");
          socket.end();
        }
      });
    });
    rawOrigin.listen(0, "127.0.0.1");
    await once(rawOrigin, "listening");
    const originPort = (rawOrigin.address() as net.AddressInfo).port;

    const broker = await HostEgressBroker.start({ upstreamTimeoutMs: 2_000 });
    try {
      broker.bind("lease-malformed", 1, {
        allowLoopbackOrigins: [`http://127.0.0.1:${originPort}`],
        allowPublicInternet: false,
      });

      const badRes = await proxyHttpRequest(broker.port, `http://127.0.0.1:${originPort}/bad`).catch(() => ({
        status: 502,
        headers: {},
        body: "reset",
      }));
      expect(badRes.status).toBe(502);

      mode = "ok";
      const goodRes = await proxyHttpRequest(broker.port, `http://127.0.0.1:${originPort}/good`);
      expect(goodRes.status).toBe(200);
      expect(goodRes.body).toBe("ok");

      await new Promise((r) => setTimeout(r, 25));
      expect(unhandled).toEqual([]);
    } finally {
      await broker.close();
      await new Promise<void>((r) => rawOrigin.close(() => r()));
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("parseConnectAuthority enforces strict 1..65535 port digits and UpstreamProxyPool captures now() once", () => {
    expect(parseConnectAuthority("example.com:443")).toEqual({
      protocol: "https:",
      hostname: "example.com",
      port: 443,
      origin: "https://example.com",
      hostPort: "example.com:443",
    });
    expect(parseConnectAuthority("[::1]:8443")).toEqual({
      protocol: "https:",
      hostname: "::1",
      port: 8443,
      origin: "https://[::1]:8443",
      hostPort: "[::1]:8443",
    });
    expect(parseConnectAuthority("example.com:443abc")).toBeNull();
    expect(parseConnectAuthority("[::1]443")).toBeNull();
    expect(parseConnectAuthority("example.com:0")).toBeNull();
    expect(parseConnectAuthority("example.com:0443")).toBeNull();
    expect(parseConnectAuthority("example.com:65536")).toBeNull();

    let nowCalls = 0;
    const pool = new UpstreamProxyPool(
      parseUpstreamProxyPool("http://u:p@proxy-a.invalid:8080", "residential"),
      {
        now: () => {
          nowCalls += 1;
          return 100_000;
        },
      },
    );
    pool.recordDomainBlock(0, "example.com", "blocked", { cooldownMs: 10_000 });

    nowCalls = 0;
    expect(pool.isDomainBlocked(0, "example.com")).toBe(true);
    expect(nowCalls).toBe(1);

    nowCalls = 0;
    expect(pool.select({ domain: "example.com" })).not.toBeNull();
    expect(nowCalls).toBe(1);

    nowCalls = 0;
    expect(pool.getHealthSummary().length).toBe(1);
    expect(nowCalls).toBe(1);
  });

  test("BoundedRing preserves FIFO order across wrap-around, counts dropped items, and clears cleanly", () => {
    expect(() => new BoundedRing<number>(0)).toThrow(RangeError);
    const ring = new BoundedRing<number>(3);
    expect(ring.capacity).toBe(3);
    expect(ring.size).toBe(0);
    expect(ring.dropped).toBe(0);
    expect(ring.toArray()).toEqual([]);

    ring.push(1);
    ring.push(2);
    expect(ring.toArray()).toEqual([1, 2]);
    expect(ring.dropped).toBe(0);

    ring.push(3);
    ring.push(4);
    ring.push(5);
    expect(ring.size).toBe(3);
    expect(ring.dropped).toBe(2);
    expect(ring.toArray()).toEqual([3, 4, 5]);

    ring.clear();
    expect(ring.size).toBe(0);
    expect(ring.dropped).toBe(0);
    expect(ring.toArray()).toEqual([]);
  });
});

describe("HostEgressBroker upstream connection drops", () => {
  const PROXY_USER = "drop-user-41";
  const PROXY_PASS = "drop-pass-secret-77";
  let dropper: net.Server;
  let dropPort = 0;
  let dropOrigin = "";

  beforeAll(async () => {
    // Commits to the request (reads its head), then drops the TCP connection without answering.
    dropper = net.createServer((sock) => {
      sock.once("data", () => sock.destroy());
      sock.on("error", () => sock.destroy());
    });
    dropper.listen(0, "127.0.0.1");
    await once(dropper, "listening");
    dropPort = (dropper.address() as net.AddressInfo).port;
    dropOrigin = `http://127.0.0.1:${dropPort}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => dropper.close(() => resolve()));
  });

  test("a direct upstream commit-then-drop resets the client connection instead of synthesizing 502", async () => {
    const broker = await HostEgressBroker.start({ upstreamTimeoutMs: 2_000 });
    try {
      broker.bind("lease-direct-drop", 1, { allowLoopbackOrigins: [dropOrigin] });
      const outcome = await proxyHttpRequest(broker.port, `${dropOrigin}/order`).then(
        (res) => ({ status: res.status, error: "" }),
        (err: Error & { code?: string }) => ({ status: 0, error: err.code ?? err.message }),
      );
      expect(outcome.status).toBe(0);
      expect(outcome.error).toMatch(/ECONNRESET|socket hang up/i);
    } finally {
      await broker.close();
    }
  });

  test("a delayed POST drop (RST or FIN) after body end sends zero bytes and never synthesizes HTTP 200", async () => {
    for (const mode of ["rst", "fin"] as const) {
      const delayedDropper = http.createServer((req) => {
        req.resume();
        req.once("end", () => {
          setTimeout(() => {
            if (mode === "rst") req.socket.resetAndDestroy();
            else req.socket.destroy();
          }, 30);
        });
      });
      delayedDropper.listen(0, "127.0.0.1");
      await once(delayedDropper, "listening");
      const port = (delayedDropper.address() as net.AddressInfo).port;
      const origin = `http://127.0.0.1:${port}`;
      const broker = await HostEgressBroker.start({ upstreamTimeoutMs: 2_000 });
      try {
        broker.bind("lease-post-drop", 1, { allowLoopbackOrigins: [origin] });
        const raw = await new Promise<{ bytes: string; error: string }>((resolve) => {
          let bytes = "";
          let error = "";
          const sock = net.connect(broker.port, "127.0.0.1", () => {
            const payload = JSON.stringify({ claim: "EXP-5581" });
            sock.write(
              `POST ${origin}/submit HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
            );
          });
          sock.on("data", (chunk) => {
            bytes += chunk.toString("utf8");
          });
          sock.on("error", (err: NodeJS.ErrnoException) => {
            error = err.code ?? err.message;
          });
          sock.on("close", () => resolve({ bytes, error }));
        });
        expect(raw.bytes).toBe("");
        expect(raw.bytes).not.toContain("200 OK");
        expect(raw.bytes).not.toContain("502");
      } finally {
        await broker.close();
        await new Promise<void>((resolve) => delayedDropper.close(() => resolve()));
      }
    }
  });

  test("an upstream proxy that drops the connection still answers 502 without leaking credentials", async () => {
    const broker = await HostEgressBroker.start({
      upstreamTimeoutMs: 2_000,
      upstreamProxy: { url: `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${dropPort}`, tier: "isp" },
    });
    try {
      broker.bind("lease-proxy-drop", 1, { allowLoopbackOrigins: [dropOrigin] });
      const res = await proxyHttpRequest(broker.port, `${dropOrigin}/order`);
      expect(res.status).toBe(502);
      const dump = JSON.stringify({ body: res.body, headers: res.headers, receipts: broker.getReceipts() });
      expect(dump).not.toContain(PROXY_USER);
      expect(dump).not.toContain(PROXY_PASS);
    } finally {
      await broker.close();
    }
  });

  test("Cold-Eyes P2-5: egress metering counts HTTP headers and upstream-proxy CONNECT handshakes toward maxBytes and cost", async () => {
    let originHits = 0;
    const emptyBodyOrigin = http.createServer((_req, res) => {
      originHits += 1;
      res.writeHead(204, { "x-origin-pad": "p".repeat(120) });
      res.end();
    });
    emptyBodyOrigin.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => emptyBodyOrigin.once("listening", resolve));
    const emptyPort = (emptyBodyOrigin.address() as net.AddressInfo).port;
    const emptyOriginUrl = `http://127.0.0.1:${emptyPort}`;

    let proxyConnectHits = 0;
    const mockProxy = net.createServer((client) => {
      let buf = "";
      client.on("data", (chunk) => {
        buf += chunk.toString("latin1");
        if (buf.includes("\r\n\r\n")) {
          proxyConnectHits += 1;
          client.write("HTTP/1.1 200 Connection Established\r\nX-Proxy-Pad: ok\r\n\r\n");
          client.end();
        }
      });
    });
    mockProxy.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => mockProxy.once("listening", resolve));
    const mockProxyPort = (mockProxy.address() as net.AddressInfo).port;

    const broker = await HostEgressBroker.start({ upstreamTimeoutMs: 2_000 });
    const proxyBroker = await HostEgressBroker.start({
      upstreamTimeoutMs: 2_000,
      upstreamProxy: {
        url: `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${mockProxyPort}`,
        tier: "isp",
        costUsdPerGb: 2.0,
      },
    });
    try {
      // 1. Empty-body HTTP 204 counts both request and response header bytes while keeping bodyMeta.contentLength=0.
      broker.bind("lease-http-headers", 1, {
        allowLoopbackOrigins: [emptyOriginUrl],
        maxBytes: 600,
      });
      const r1 = await proxyHttpRequest(broker.port, `${emptyOriginUrl}/ping`);
      expect(r1.status).toBe(204);
      const stats1 = broker.getMeteringStats();
      expect(stats1.egressBytes).toBeGreaterThan(0);
      expect(stats1.ingressBytes).toBeGreaterThan(120);
      expect(stats1.totalBilledBytes).toBe(stats1.egressBytes + stats1.ingressBytes);
      const firstReceipt = broker.getReceipts().find((r) => r.allowed && r.status === 204);
      expect(firstReceipt?.bytesSent).toBeGreaterThan(0);
      expect(firstReceipt?.bytesReceived).toBeGreaterThan(120);
      expect(firstReceipt?.bodyMeta?.contentLength).toBe(0);

      // Repeated header-only requests must trip maxBytes BEFORE reaching upstream.
      let blockedCount = 0;
      for (let i = 0; i < 6; i++) {
        try {
          await proxyHttpRequest(broker.port, `${emptyOriginUrl}/ping?i=${i}`);
        } catch {
          blockedCount += 1;
        }
      }
      expect(blockedCount).toBeGreaterThan(0);
      expect(originHits).toBeLessThan(7);
      expect(broker.getReceipts().some((r) => !r.allowed && r.blockedReason === "max_bytes_exceeded")).toBe(
        true,
      );

      // 2. Upstream-proxy CONNECT handshake request and response headers are counted even with zero tunnel payload.
      proxyBroker.bind("lease-proxy-connect-headers", 1, {
        allowLoopbackOrigins: [`https://127.0.0.1:${emptyPort}`],
        maxBytes: 2_000,
      });
      await new Promise<void>((resolve) => {
        const sock = net.connect(proxyBroker.port, "127.0.0.1", () => {
          sock.write(`CONNECT 127.0.0.1:${emptyPort} HTTP/1.1\r\nHost: 127.0.0.1:${emptyPort}\r\n\r\n`);
        });
        sock.on("data", () => {});
        sock.once("close", () => resolve());
        sock.once("error", () => resolve());
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const pStats = proxyBroker.getMeteringStats();
      expect(proxyConnectHits).toBe(1);
      expect(pStats.egressBytes).toBeGreaterThan(40);
      expect(pStats.ingressBytes).toBeGreaterThan(40);
      expect(pStats.totalBilledBytes).toBe(pStats.egressBytes + pStats.ingressBytes);
      expect(pStats.estimatedTrafficCostUsd).toBeGreaterThan(0);

      // Tight maxBytes below handshake size blocks CONNECT BEFORE writing the handshake to upstream proxy.
      proxyBroker.revoke();
      proxyBroker.bind("lease-proxy-connect-cap", 2, {
        allowLoopbackOrigins: [`https://127.0.0.1:${emptyPort}`],
        maxBytes: 16,
      });
      await new Promise<void>((resolve) => {
        const sock = net.connect(proxyBroker.port, "127.0.0.1", () => {
          sock.write(`CONNECT 127.0.0.1:${emptyPort} HTTP/1.1\r\nHost: 127.0.0.1:${emptyPort}\r\n\r\n`);
        });
        sock.once("close", () => resolve());
        sock.once("error", () => resolve());
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(proxyConnectHits).toBe(1);
      expect(
        proxyBroker.getReceipts().some((r) => !r.allowed && r.blockedReason === "max_bytes_exceeded"),
      ).toBe(true);
    } finally {
      await broker.close();
      await proxyBroker.close();
      await new Promise<void>((resolve) => emptyBodyOrigin.close(() => resolve()));
      await new Promise<void>((resolve) => mockProxy.close(() => resolve()));
    }
  });
});
