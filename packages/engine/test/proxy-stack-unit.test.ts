import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { StaleGenerationError } from "@belljar/contracts";
import { extractSpkiPinsFromPem } from "@belljar/contracts/proxy";
import { BrowserSlots } from "../src/browser-slots.ts";
import { buildChromeArgs, buildChromeEnv, mergeSpkiPins, writeCaBundleFile } from "../src/chrome.ts";
import { sanitizeBlockReason } from "../src/egress/proxy-config.ts";
import { buildSocks5AuthRequest, buildSocks5ConnectRequest } from "../src/egress/socks5.ts";
import {
  dialSocks5,
  HostEgressBroker,
  matchesProxyDomainPattern,
  parseUpstreamProxyConfig,
  parseUpstreamProxyPool,
  resolveProxyChainForHost,
  Socks5Error,
} from "../src/egress.ts";
import { LocalLeaseProvider } from "../src/pool.ts";

// --- In-process RFC 1928 / RFC 1929 SOCKS5 server --------------------------------------------------

interface SocksRequestLog {
  atyp: number;
  host: string;
  port: number;
}

interface SocksServer {
  port: number;
  connections: number;
  requests: SocksRequestLog[];
  sockets: Set<net.Socket>;
  close(): Promise<void>;
}

interface SocksServerOptions {
  auth?: { username: string; password: string };
  /** ATYP used in the CONNECT reply's BND.ADDR, to exercise the client's variable-length parser. */
  replyAtyp?: 0x01 | 0x03 | 0x04;
  /** Non-zero REP code to answer every CONNECT with. */
  replyCode?: number;
  /** Wait for the destination's first bytes and send them in the same write as the CONNECT reply. */
  coalesceFirstBytes?: boolean;
}

function boundAddress(atyp: number): Buffer {
  if (atyp === 0x04) return Buffer.concat([Buffer.from([0x04]), Buffer.alloc(16), Buffer.from([0x04, 0x38])]);
  if (atyp === 0x03) {
    const name = Buffer.from("bnd.proxy.test");
    return Buffer.concat([Buffer.from([0x03, name.length]), name, Buffer.from([0x04, 0x38])]);
  }
  return Buffer.from([0x01, 127, 0, 0, 1, 0x04, 0x38]);
}

function parseSocksAddress(buf: Buffer, offset: number): { host: string; next: number } | null {
  const atyp = buf[offset];
  if (atyp === 0x01) {
    if (buf.length < offset + 5) return null;
    return { host: [...buf.subarray(offset + 1, offset + 5)].join("."), next: offset + 5 };
  }
  if (atyp === 0x04) {
    if (buf.length < offset + 17) return null;
    const groups: string[] = [];
    for (let i = 0; i < 8; i++) groups.push(buf.readUInt16BE(offset + 1 + i * 2).toString(16));
    return { host: groups.join(":").replace(/(^|:)0(:0)+(:|$)/, "::"), next: offset + 17 };
  }
  if (atyp === 0x03) {
    const len = buf[offset + 1] ?? 0;
    if (buf.length < offset + 2 + len) return null;
    return { host: buf.subarray(offset + 2, offset + 2 + len).toString("utf8"), next: offset + 2 + len };
  }
  return null;
}

async function startSocksServer(options: SocksServerOptions = {}): Promise<SocksServer> {
  const sockets = new Set<net.Socket>();
  const server: SocksServer = { port: 0, connections: 0, requests: [], sockets, close: async () => {} };
  const tcp = net.createServer((client) => {
    server.connections += 1;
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
        const wanted = options.auth ? 0x02 : 0x00;
        if (!methods.includes(wanted)) {
          client.end(Buffer.from([0x05, 0xff]));
          return;
        }
        client.write(Buffer.from([0x05, wanted]));
        phase = options.auth ? "auth" : "request";
      }
      if (phase === "auth") {
        const ulen = buf[1] ?? 0;
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen] ?? 0;
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString("utf8");
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
        buf = buf.subarray(3 + ulen + plen);
        if (user !== options.auth?.username || pass !== options.auth?.password) {
          client.end(Buffer.from([0x01, 0x01]));
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
        phase = "request";
      }
      if (phase === "request") {
        if (buf.length < 4) return;
        const addr = parseSocksAddress(buf, 3);
        if (!addr || buf.length < addr.next + 2) return;
        const atyp = buf[3] ?? 0;
        const port = buf.readUInt16BE(addr.next);
        const rest = buf.subarray(addr.next + 2);
        server.requests.push({ atyp, host: addr.host, port });
        phase = "relay";
        client.off("data", onData);
        client.pause();
        const reply = Buffer.concat([
          Buffer.from([0x05, options.replyCode ?? 0x00, 0x00]),
          boundAddress(options.replyAtyp ?? 0x01),
        ]);
        if (options.replyCode) {
          client.end(reply);
          return;
        }
        const upstream = net.connect(
          port,
          atyp === 0x03 && addr.host !== "localhost" ? "127.0.0.1" : addr.host,
        );
        sockets.add(upstream);
        upstream.on("close", () => sockets.delete(upstream));
        upstream.on("error", () => client.destroy());
        const relay = (first?: Buffer) => {
          client.write(first ? Buffer.concat([reply, first]) : reply);
          if (rest.length > 0) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        };
        upstream.once("connect", () => {
          if (options.coalesceFirstBytes) upstream.once("data", (first: Buffer) => relay(first));
          else relay();
        });
      }
    };
    client.on("data", onData);
  });
  tcp.listen(0, "127.0.0.1");
  await once(tcp, "listening");
  server.port = (tcp.address() as net.AddressInfo).port;
  server.close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => tcp.close(() => resolve()));
  };
  return server;
}

// --- Fixtures and client helpers ---------------------------------------------------------------------

interface CertFixture {
  dir: string;
  caPem: string;
  serverKey: Buffer;
  serverCert: Buffer;
}

function generateCorporateCa(): CertFixture {
  const dir = mkdtempSync(join(tmpdir(), "belljar-corp-ca-"));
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
    "1",
    "-subj",
    "/CN=Belljar Test Corporate Root",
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
    "/CN=localhost",
  ]);
  writeFileSync(
    p("srv.ext"),
    "subjectAltName=DNS:localhost,DNS:*.a.localhost,DNS:a.localhost,IP:127.0.0.1,IP:0:0:0:0:0:0:0:1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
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
    "1",
    "-extfile",
    p("srv.ext"),
  ]);
  return {
    dir,
    caPem: readFileSync(p("ca.crt"), "utf8"),
    serverKey: readFileSync(p("srv.key")),
    serverCert: readFileSync(p("srv.crt")),
  };
}

async function viaBroker(
  brokerPort: number,
  url: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: brokerPort, method: "GET", path: url, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Sends CONNECT and resolves with the broker's response head plus the connected socket. */
async function connectViaBroker(
  brokerPort: number,
  authority: string,
): Promise<{ head: string; socket: net.Socket; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(brokerPort, "127.0.0.1", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.off("data", onData);
      socket.pause();
      resolve({ head: buf.subarray(0, end).toString("latin1"), socket, rest: buf.subarray(end + 4) });
    };
    socket.on("data", onData);
    socket.on("error", reject);
  });
}

/** CONNECT through the broker, then a real TLS handshake and HTTPS GET against the destination. */
async function httpsViaConnect(
  brokerPort: number,
  host: string,
  port: number,
  ca: string,
  path = "/secure",
): Promise<string> {
  const { head, socket } = await connectViaBroker(brokerPort, `${host}:${port}`);
  if (!head.includes(" 200 ")) {
    socket.destroy();
    return head;
  }
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, ca, ...(net.isIP(host) ? {} : { servername: host }) }, () => {
      secure.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    secure.on("data", (c: Buffer) => chunks.push(c));
    secure.once("end", () => {
      secure.end();
      socket.end();
    });
    secure.once("close", () => resolve(Buffer.concat(chunks).toString()));
    secure.on("error", reject);
  });
}

const SECRET_USER = "alice-user";
const SECRET_PASS = "s3cr3t-Pa55";

let certs: CertFixture;
let targetHttp: http.Server;
let targetHttps: https.Server;
let httpPort = 0;
let httpsPort = 0;

beforeAll(async () => {
  certs = generateCorporateCa();
  targetHttp = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`plain:${req.url}:${req.headers.host}:${req.headers["proxy-authorization"] ?? "none"}`);
  });
  targetHttp.listen(0);
  await once(targetHttp, "listening");
  httpPort = (targetHttp.address() as net.AddressInfo).port;
  targetHttps = https.createServer({ key: certs.serverKey, cert: certs.serverCert }, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`secure:${req.url}`);
  });
  targetHttps.listen(0);
  await once(targetHttps, "listening");
  httpsPort = (targetHttps.address() as net.AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => targetHttp.close(() => resolve()));
  await new Promise<void>((resolve) => targetHttps.close(() => resolve()));
  rmSync(certs.dir, { recursive: true, force: true });
});

const loopbackPolicy = (...hosts: string[]) => ({
  allowLoopbackOrigins: hosts.flatMap((h) => [`http://${h}:${httpPort}`, `https://${h}:${httpsPort}`]),
});

function expectNoCredentials(...values: unknown[]) {
  const text = JSON.stringify(values);
  expect(text).not.toContain(SECRET_USER);
  expect(text).not.toContain(SECRET_PASS);
  expect(text).not.toMatch(/socks5h?:\/\//);
}

// --- Tests -------------------------------------------------------------------------------------------

describe("SOCKS5 wire encoding", () => {
  test("CONNECT uses ATYP 0x01/0x04 for IP literals and 0x03 only for remote resolution", () => {
    expect([...buildSocks5ConnectRequest("127.0.0.1", 443, false)]).toEqual([
      5, 1, 0, 1, 127, 0, 0, 1, 1, 187,
    ]);
    const v6 = buildSocks5ConnectRequest("::1", 80, false);
    expect([...v6.subarray(0, 4)]).toEqual([5, 1, 0, 4]);
    expect(v6.length).toBe(4 + 16 + 2);
    expect(v6[19]).toBe(1);
    const named = buildSocks5ConnectRequest("example.com", 80, true);
    expect([...named.subarray(0, 5)]).toEqual([5, 1, 0, 3, 11]);
    expect(named.subarray(5, 16).toString()).toBe("example.com");
    expect(() => buildSocks5ConnectRequest("example.com", 80, false)).toThrow(Socks5Error);
    expect(() => buildSocks5ConnectRequest("a".repeat(256), 80, true)).toThrow(Socks5Error);
    expect([...buildSocks5AuthRequest("u", "pw")]).toEqual([1, 1, 117, 2, 112, 119]);
    expect(() => buildSocks5AuthRequest("é".repeat(128), "x")).toThrow("upstream_socks5_auth_failed");
  });

  test("dialSocks5 parses every BND.ADDR form, keeps coalesced bytes, and redacts failures", async () => {
    const banner = net.createServer((sock) => sock.end("BANNER-HELLO\n"));
    banner.listen(0, "127.0.0.1");
    await once(banner, "listening");
    const bannerPort = (banner.address() as net.AddressInfo).port;
    const servers = await Promise.all([
      startSocksServer({ replyAtyp: 0x04, coalesceFirstBytes: true }),
      startSocksServer({ replyAtyp: 0x03, coalesceFirstBytes: true }),
      startSocksServer({ replyAtyp: 0x01, coalesceFirstBytes: true }),
    ]);
    try {
      for (const server of servers) {
        const conn = await dialSocks5({
          proxyHost: "127.0.0.1",
          proxyPort: server.port,
          destinationHost: "127.0.0.1",
          destinationPort: bannerPort,
          resolveRemotely: false,
          timeoutMs: 2_000,
        });
        expect(conn.initialBytes.toString()).toBe("BANNER-HELLO\n");
        expect(conn.bytesSent).toBe(3 + 10);
        expect(conn.bytesReceived).toBeGreaterThanOrEqual(10);
        conn.socket.destroy();
      }
      const refused = await startSocksServer({ replyCode: 0x05 });
      const err = await dialSocks5({
        proxyHost: "127.0.0.1",
        proxyPort: refused.port,
        destinationHost: "127.0.0.1",
        destinationPort: bannerPort,
        resolveRemotely: false,
        timeoutMs: 2_000,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Socks5Error);
      expect((err as Socks5Error).code).toBe("upstream_socks5_refused");
      await refused.close();
      const silent = net.createServer(() => undefined);
      silent.listen(0, "127.0.0.1");
      await once(silent, "listening");
      const timeout = await dialSocks5({
        proxyHost: "127.0.0.1",
        proxyPort: (silent.address() as net.AddressInfo).port,
        auth: { username: SECRET_USER, password: SECRET_PASS },
        destinationHost: "127.0.0.1",
        destinationPort: bannerPort,
        resolveRemotely: false,
        timeoutMs: 100,
      }).catch((e: unknown) => e);
      expect((timeout as Socks5Error).code).toBe("upstream_socks5_timeout");
      expect(String((timeout as Error).message)).toBe("upstream_socks5_timeout");
      silent.close();
    } finally {
      for (const s of servers) await s.close();
      banner.close();
    }
  });

  test("proxy config accepts socks5/socks5h URLs, default port 1080, and redacts them", () => {
    const pinned = parseUpstreamProxyConfig({
      url: `socks5://${SECRET_USER}:${SECRET_PASS}@10.0.0.9`,
      tier: "isp",
    });
    expect(pinned.protocol).toBe("socks5:");
    expect(pinned.port).toBe(1080);
    expect(pinned.allowUpstreamHostnameResolution).toBe(false);
    expect(pinned.socksAuth).toEqual({ username: SECRET_USER, password: SECRET_PASS });
    expect(pinned.proxyAuthHeader).toBeUndefined();
    const remote = parseUpstreamProxyConfig({ url: "socks5h://10.0.0.9:9050", tier: "residential" });
    expect(remote.allowUpstreamHostnameResolution).toBe(true);
    expect(remote.port).toBe(9050);
    const pool = parseUpstreamProxyPool(
      "socks5h://u:p@10.0.0.1:1080, vendor=acme socks5://u:p@10.0.0.2",
      "isp",
    );
    expect(pool.map((e) => e.allowUpstreamHostnameResolution)).toEqual([true, false]);
    expect(pool[1]?.vendor).toBe("acme");
    expect(sanitizeBlockReason(`bad socks5h://${SECRET_USER}:${SECRET_PASS}@10.0.0.9:1080`)).not.toContain(
      SECRET_PASS,
    );
  });
});

describe("HostEgressBroker over SOCKS5", () => {
  test("socks5:// pins HTTP and HTTPS CONNECT to the host-validated IP", async () => {
    const socks = await startSocksServer({ replyAtyp: 0x04 });
    const broker = await HostEgressBroker.start({
      upstreamProxy: { url: `socks5://127.0.0.1:${socks.port}`, tier: "isp", costUsdPerGb: 4 },
    });
    try {
      broker.bind("lease-socks-pinned", 1, loopbackPolicy("localhost", "127.0.0.1"));
      const plain = await viaBroker(broker.port, `http://localhost:${httpPort}/hello?q=1`);
      expect(plain.status).toBe(200);
      expect(plain.body).toBe(`plain:/hello?q=1:localhost:${httpPort}:none`);
      const ipLiteral = await viaBroker(broker.port, `http://127.0.0.1:${httpPort}/ip`);
      expect(ipLiteral.status).toBe(200);
      const secure = await httpsViaConnect(broker.port, "localhost", httpsPort, certs.caPem);
      expect(secure).toContain("secure:/secure");

      expect(socks.requests).toHaveLength(3);
      for (const r of socks.requests) {
        expect([0x01, 0x04]).toContain(r.atyp);
        expect(net.isIP(r.host)).not.toBe(0);
      }
      expect(socks.requests[1]).toEqual({ atyp: 0x01, host: "127.0.0.1", port: httpPort });
      expect(socks.requests[2]?.port).toBe(httpsPort);

      const deadline = Date.now() + 2_000;
      while (broker.getReceipts().filter((r) => r.status === 200).length < 3 && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      const stats = broker.getMeteringStats();
      expect(stats.tier).toBe("isp");
      expect(stats.egressBytes).toBeGreaterThan(3 * 13);
      expect(stats.ingressBytes).toBeGreaterThan(3 * 10);
      expect(broker.getReceipts().filter((r) => r.status === 200)).toHaveLength(3);
    } finally {
      await broker.close();
      await socks.close();
    }
  });

  test("socks5h:// sends the hostname (ATYP 0x03) with RFC 1929 auth; a wrong password fails redacted", async () => {
    const socks = await startSocksServer({
      auth: { username: SECRET_USER, password: SECRET_PASS },
      replyAtyp: 0x03,
    });
    const good = await HostEgressBroker.start({
      upstreamProxy: {
        url: `socks5h://${SECRET_USER}:${SECRET_PASS}@127.0.0.1:${socks.port}`,
        tier: "residential",
      },
    });
    const bad = await HostEgressBroker.start({
      upstreamProxy: {
        url: `socks5h://${SECRET_USER}:wrong-pass@127.0.0.1:${socks.port}`,
        tier: "residential",
      },
    });
    try {
      good.bind("lease-socks5h", 1, loopbackPolicy("localhost"));
      const plain = await viaBroker(good.port, `http://localhost:${httpPort}/named`);
      expect(plain.status).toBe(200);
      expect(plain.body).toContain(":none");
      const secure = await httpsViaConnect(good.port, "localhost", httpsPort, certs.caPem);
      expect(secure).toContain("secure:/secure");
      expect(socks.requests).toEqual([
        { atyp: 0x03, host: "localhost", port: httpPort },
        { atyp: 0x03, host: "localhost", port: httpsPort },
      ]);
      expectNoCredentials(good.getReceipts(), good.getMeteringStats());

      bad.bind("lease-socks5h-bad", 1, loopbackPolicy("localhost"));
      const refusedHttp = await viaBroker(bad.port, `http://localhost:${httpPort}/named`);
      expect(refusedHttp.status).toBe(502);
      expect(refusedHttp.body).toBe("upstream_error: upstream_socks5_auth_failed");
      const refusedConnect = await connectViaBroker(bad.port, `localhost:${httpsPort}`);
      refusedConnect.socket.destroy();
      expect(refusedConnect.head).toContain("502 Bad Gateway");
      expect(refusedConnect.head).toContain("X-Belljar-Egress: upstream_socks5_auth_failed");
      expect(socks.requests).toHaveLength(2);
      const receipts = bad.getReceipts();
      expect(receipts.map((r) => r.blockedReason)).toEqual([
        "upstream_socks5_auth_failed",
        "upstream_socks5_auth_failed",
      ]);
      expectNoCredentials(receipts, bad.getMeteringStats(), refusedHttp, refusedConnect.head);
    } finally {
      await good.close();
      await bad.close();
      await socks.close();
    }
  });

  test("SSRF, private-IP and metadata targets are refused before the SOCKS5 proxy is dialed", async () => {
    const socks = await startSocksServer();
    const broker = await HostEgressBroker.start({
      upstreamProxy: { url: `socks5h://127.0.0.1:${socks.port}`, tier: "isp" },
    });
    try {
      broker.bind("lease-socks-ssrf", 1, { allowPublicInternet: true });
      for (const url of [
        `http://127.0.0.1:${httpPort}/`,
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/",
        `http://localhost:${httpPort}/`,
        "http://[::1]/",
      ]) {
        const res = await viaBroker(broker.port, url);
        expect(res.status).toBe(403);
      }
      for (const authority of ["192.168.1.1:443", "169.254.169.254:443", `localhost:${httpsPort}`]) {
        const res = await connectViaBroker(broker.port, authority);
        res.socket.destroy();
        expect(res.head).toContain("403");
      }
      expect(socks.connections).toBe(0);
      expect(broker.getReceipts().every((r) => r.allowed === false)).toBe(true);
    } finally {
      await broker.close();
      await socks.close();
    }
  });
});

describe("per-domain proxy routing", () => {
  test("domain patterns match exact hosts and dot-boundary suffixes, never IP suffixes", () => {
    expect(matchesProxyDomainPattern("x.a.test", "*.a.test")).toBe(true);
    expect(matchesProxyDomainPattern("deep.x.a.test", "*.a.test")).toBe(true);
    expect(matchesProxyDomainPattern("a.test", "*.a.test")).toBe(true);
    expect(matchesProxyDomainPattern("A.Test.", "*.a.test")).toBe(true);
    expect(matchesProxyDomainPattern("nota.test", "*.a.test")).toBe(false);
    expect(matchesProxyDomainPattern("a.test.evil", "*.a.test")).toBe(false);
    expect(matchesProxyDomainPattern("127.0.0.1", "*.0.0.1")).toBe(false);
    expect(matchesProxyDomainPattern("direct.test", "direct.test")).toBe(true);
    expect(matchesProxyDomainPattern("x.direct.test", "direct.test")).toBe(false);
    expect(matchesProxyDomainPattern("anything.example", "*")).toBe(true);
    expect(matchesProxyDomainPattern("a.test", "*.*.test")).toBe(false);

    const a = parseUpstreamProxyConfig({
      url: "socks5://10.0.0.1:1080",
      tier: "isp",
      label: "a",
      fallbackProxies: [{ url: "http://10.0.0.3:80", tier: "isp", label: "a-fb" }],
    });
    const b = parseUpstreamProxyConfig({ url: "http://10.0.0.2:80", tier: "residential", label: "b" });
    const fb = parseUpstreamProxyConfig({ url: "http://10.0.0.4:80", tier: "isp", label: "b-fb" }, false);
    const routes = [
      { domainPattern: "*.a.test", proxy: a },
      { domainPattern: "direct.test", proxy: "direct" as const },
    ];
    const labels = (host: string, def = b) =>
      resolveProxyChainForHost(host, def, routes, [fb]).map((p) => p?.label ?? null);
    expect(labels("x.a.test")).toEqual(["a", "a-fb"]);
    expect(labels("direct.test")).toEqual([null]);
    expect(labels("nota.test")).toEqual(["b", "b-fb"]);
    expect(resolveProxyChainForHost("nota.test", null, routes, [fb])).toEqual([null]);
  });

  test("broker routes *.a.localhost via proxy A, direct.localhost directly, and everything else via default B", async () => {
    const proxyA = await startSocksServer();
    const proxyB = await startSocksServer();
    const broker = await HostEgressBroker.start({
      upstreamProxy: { url: `socks5://127.0.0.1:${proxyB.port}`, tier: "residential", label: "exit-b" },
      proxyRoutes: [
        {
          domainPattern: "*.a.localhost",
          proxy: { url: `socks5h://127.0.0.1:${proxyA.port}`, tier: "isp", label: "exit-a" },
        },
        { domainPattern: "direct.localhost", proxy: "direct" },
      ],
    });
    try {
      broker.bind(
        "lease-routes",
        1,
        loopbackPolicy("x.a.localhost", "a.localhost", "direct.localhost", "nota.localhost"),
      );
      const hit = async (host: string) =>
        (await viaBroker(broker.port, `http://${host}:${httpPort}/r`)).status;
      expect(await hit("x.a.localhost")).toBe(200);
      expect(await hit("a.localhost")).toBe(200);
      expect(proxyA.requests.map((r) => r.host)).toEqual(["x.a.localhost", "a.localhost"]);
      expect(await hit("direct.localhost")).toBe(200);
      expect(proxyA.connections + proxyB.connections).toBe(2);
      expect(await hit("nota.localhost")).toBe(200);
      expect(proxyB.connections).toBe(1);
      expect(net.isIP(proxyB.requests[0]?.host ?? "")).not.toBe(0);
      expect(await httpsViaConnect(broker.port, "x.a.localhost", httpsPort, certs.caPem)).toContain(
        "secure:",
      );
      expect(proxyA.requests.at(-1)).toEqual({ atyp: 0x03, host: "x.a.localhost", port: httpsPort });
    } finally {
      await broker.close();
      await proxyA.close();
      await proxyB.close();
    }
  });
});

describe("mid-session proxy rotation", () => {
  test("rotateProxy moves traffic A -> B -> direct without revoking the lease or leaking credentials", async () => {
    const proxyA = await startSocksServer();
    const proxyB = await startSocksServer({ auth: { username: SECRET_USER, password: SECRET_PASS } });
    const broker = await HostEgressBroker.start({
      upstreamProxy: { url: `socks5://127.0.0.1:${proxyA.port}`, tier: "isp", label: "exit-a" },
    });
    try {
      broker.bind("lease-rotate", 7, loopbackPolicy("localhost"));
      expect((await viaBroker(broker.port, `http://localhost:${httpPort}/one`)).status).toBe(200);
      expect(proxyA.connections).toBe(1);

      const tunnel = await connectViaBroker(broker.port, `localhost:${httpsPort}`);
      expect(tunnel.head).toContain(" 200 ");
      const tunnelClosed = once(tunnel.socket, "close");
      tunnel.socket.resume();

      const toB = broker.rotateProxy({
        url: `socks5://${SECRET_USER}:${SECRET_PASS}@127.0.0.1:${proxyB.port}`,
        tier: "residential",
        label: "exit-b",
        costUsdPerGb: 8,
      });
      expect(toB).toEqual({
        ok: true,
        tier: "residential",
        egressLabel: "exit-b",
        hasUpstreamProxy: true,
        rotationCount: 1,
      });
      await tunnelClosed;
      expect((await viaBroker(broker.port, `http://localhost:${httpPort}/two`)).status).toBe(200);
      expect(proxyA.connections).toBe(2);
      expect(proxyB.connections).toBe(1);

      const toDirect = broker.rotateProxy(null);
      expect(toDirect).toEqual({
        ok: true,
        tier: "direct",
        egressLabel: "direct",
        hasUpstreamProxy: false,
        rotationCount: 2,
      });
      expect((await viaBroker(broker.port, `http://localhost:${httpPort}/three`)).status).toBe(200);
      expect(proxyA.connections + proxyB.connections).toBe(3);

      const stats = broker.getMeteringStats();
      expect(stats.proxyRotations).toBe(2);
      expect(stats.tier).toBe("direct");
      const receipts = broker.getReceipts();
      expect(receipts.map((r) => r.leaseId)).toEqual(Array(receipts.length).fill("lease-rotate"));
      expect(receipts.filter((r) => r.status === 200).length).toBe(4);
      expectNoCredentials(toB, toDirect, receipts, stats);

      broker.revoke();
      broker.bind("lease-next", 8, loopbackPolicy("localhost"));
      expect(broker.getMeteringStats().proxyRotations).toBeUndefined();
      expect(broker.getMeteringStats().egressLabel).toBe("exit-a");
    } finally {
      await broker.close();
      await proxyA.close();
      await proxyB.close();
    }
  });

  test("rotateProxy(null) clears default proxyRoutes while rotateProxy(nextProxy) preserves them", async () => {
    const proxyA = await startSocksServer();
    const proxyB = await startSocksServer();
    const broker = await HostEgressBroker.start({
      proxyRoutes: [
        {
          domainPattern: "localhost",
          proxy: { url: `socks5://127.0.0.1:${proxyA.port}`, tier: "isp", label: "route-a" },
        },
      ],
    });
    try {
      broker.bind("lease-clear-routes", 1, loopbackPolicy("localhost"));
      expect((await viaBroker(broker.port, `http://localhost:${httpPort}/r1`)).status).toBe(200);
      expect(proxyA.connections).toBe(1);

      // Switching default proxy to proxyB preserves operator-configured defaultProxyRoutes.
      broker.rotateProxy({ url: `socks5://127.0.0.1:${proxyB.port}`, tier: "residential", label: "exit-b" });
      expect((await viaBroker(broker.port, `http://localhost:${httpPort}/r1b`)).status).toBe(200);
      expect(proxyA.connections).toBe(2);
      expect(proxyB.connections).toBe(0);

      // Rotating to null (direct) clears defaultProxyRoutes so traffic goes strictly direct.
      broker.rotateProxy(null);
      expect((await viaBroker(broker.port, `http://localhost:${httpPort}/r2`)).status).toBe(200);
      expect(proxyA.connections).toBe(2);
      expect(proxyB.connections).toBe(0);
    } finally {
      await broker.close();
      await proxyA.close();
      await proxyB.close();
    }
  });

  test("rotateProxy(closeActiveConnections: true) aborts in-flight SOCKS5 handshakes before they reach old proxy", async () => {
    let releaseGreeting: (() => void) | undefined;
    const greetingSeen = new Promise<void>((resolve) => {
      releaseGreeting = resolve;
    });
    let holdClient: net.Socket | undefined;
    const stallingSocks = net.createServer((client) => {
      holdClient = client;
      client.once("data", () => {
        releaseGreeting?.();
        // Stall greeting reply until after rotateProxy runs.
      });
    });
    stallingSocks.listen(0, "127.0.0.1");
    await once(stallingSocks, "listening");
    const stallingPort = (stallingSocks.address() as net.AddressInfo).port;
    const broker = await HostEgressBroker.start({
      upstreamProxy: { url: `socks5://127.0.0.1:${stallingPort}`, tier: "isp", label: "stall-a" },
    });
    try {
      broker.bind("lease-inflight", 1, loopbackPolicy("localhost"));
      const inflight = viaBroker(broker.port, `http://localhost:${httpPort}/stall`).catch(() => ({
        status: 0,
        body: "closed",
        headers: {},
      }));
      await greetingSeen;
      const closedPromise = new Promise<void>((resolve) => holdClient?.once("close", () => resolve()));
      broker.rotateProxy(null, { closeActiveConnections: true });
      await closedPromise;
      const res = await inflight;
      expect(res.status).not.toBe(200);
    } finally {
      holdClient?.destroy();
      await broker.close();
      await new Promise<void>((resolve) => stallingSocks.close(() => resolve()));
    }
  });

  test("dialSocks5 rejects non-0x01 RFC 1929 auth version and broker strips upstream x-belljar-* headers", async () => {
    const badAuthSocks = net.createServer((client) => {
      client.once("data", () => {
        client.write(Buffer.from([0x05, 0x02]));
        client.once("data", () => {
          // Wrong RFC 1929 version byte (0x02 instead of 0x01) even with status 0x00.
          client.end(Buffer.from([0x02, 0x00]));
        });
      });
    });
    badAuthSocks.listen(0, "127.0.0.1");
    await once(badAuthSocks, "listening");
    const badAuthPort = (badAuthSocks.address() as net.AddressInfo).port;

    const spoofServer = http.createServer((_req, res) => {
      res.writeHead(403, {
        "content-type": "text/plain",
        "x-belljar-egress": "ssrf_spoof",
        "x-upstream-ok": "yes",
      });
      res.end("origin 403");
    });
    spoofServer.listen(0, "127.0.0.1");
    await once(spoofServer, "listening");
    const spoofPort = (spoofServer.address() as net.AddressInfo).port;
    const broker = await HostEgressBroker.start();
    try {
      await expect(
        dialSocks5({
          proxyHost: "127.0.0.1",
          proxyPort: badAuthPort,
          auth: { username: "u", password: "p" },
          destinationHost: "127.0.0.1",
          destinationPort: httpPort,
          resolveRemotely: false,
          timeoutMs: 2_000,
        }),
      ).rejects.toThrow("upstream_socks5_protocol_error");

      broker.bind("lease-spoof", 1, { allowLoopbackOrigins: [`http://127.0.0.1:${spoofPort}`] });
      const res = await viaBroker(broker.port, `http://127.0.0.1:${spoofPort}/spoof`);
      expect(res.status).toBe(403);
      expect(res.body).toBe("origin 403");
      expect(res.headers["x-upstream-ok"]).toBe("yes");
      expect(res.headers["x-belljar-egress"]).toBeUndefined();
    } finally {
      await broker.close();
      await new Promise<void>((resolve) => badAuthSocks.close(() => resolve()));
      await new Promise<void>((resolve) => spoofServer.close(() => resolve()));
    }
  });

  test("rotateLeaseProxy refuses unknown leases with StaleGenerationError", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-fake-chrome-"));
    const fakeChrome = join(dir, "chrome.sh");
    writeFileSync(fakeChrome, '#!/bin/sh\necho "Google Chrome 130.0.0.0"\n', { mode: 0o755 });
    const provider = new LocalLeaseProvider({ executablePath: fakeChrome, warmPoolSize: 0 });
    try {
      expect(() => provider.rotateLeaseProxy("missing-lease", 1, null)).toThrow(StaleGenerationError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("corporate CA bundle", () => {
  test("caBundlePem lets the broker trust an HTTPS upstream proxy signed by the corporate root", async () => {
    const proxy = https.createServer({ key: certs.serverKey, cert: certs.serverCert }, (req, res) => {
      const target = new URL(req.url ?? "");
      const fwd = http.request(
        {
          host: target.hostname.replace(/^\[|\]$/g, ""),
          port: Number(target.port),
          path: `${target.pathname}${target.search}`,
          headers: { host: String(req.headers.host) },
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, { ...up.headers, "x-corp-proxy": "yes" });
          up.pipe(res);
        },
      );
      req.pipe(fwd);
    });
    proxy.on("connect", (req, client: net.Socket, head) => {
      const [host, port] = (req.url ?? "").split(/:(?=\d+$)/);
      const up = net.connect(Number(port), (host ?? "").replace(/^\[|\]$/g, ""), () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.write(head);
        client.pipe(up);
        up.pipe(client);
      });
      up.on("error", () => client.destroy());
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyUrl = `https://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
    const trusted = await HostEgressBroker.start({
      upstreamProxy: { url: proxyUrl, tier: "isp" },
      caBundlePem: certs.caPem,
    });
    const untrusted = await HostEgressBroker.start({ upstreamProxy: { url: proxyUrl, tier: "isp" } });
    try {
      trusted.bind("lease-ca", 1, loopbackPolicy("localhost"));
      const plain = await viaBroker(trusted.port, `http://localhost:${httpPort}/corp`);
      expect(plain.status).toBe(200);
      expect(plain.headers["x-corp-proxy"]).toBe("yes");
      expect(await httpsViaConnect(trusted.port, "localhost", httpsPort, certs.caPem)).toContain("secure:");

      untrusted.bind("lease-no-ca", 1, loopbackPolicy("localhost"));
      const refused = await viaBroker(untrusted.port, `http://localhost:${httpPort}/corp`);
      expect(refused.status).toBe(502);
      expect(refused.body).toBe("upstream_error: upstream_proxy_tls_error");
      await expect(HostEgressBroker.start({ caBundlePem: "not a pem" })).rejects.toThrow("no valid PEM");
    } finally {
      await trusted.close();
      await untrusted.close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  test("Chrome merges bundle SPKI pins into --ignore-certificate-errors-spki-list and gets SSL_CERT_FILE", () => {
    const bundlePin = extractSpkiPinsFromPem(certs.caPem)[0] ?? "missing-pin";
    expect(bundlePin).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    const args = buildChromeArgs(
      {
        renderProfile: { mode: "headless-new" },
        proxyPort: 4321,
        spkiPins: ["explicitPin="],
        caBundlePem: certs.caPem,
      },
      "/tmp/profile",
    );
    const pinArg = args.find((a) => a.startsWith("--ignore-certificate-errors-spki-list="));
    expect(
      pinArg
        ?.slice(pinArg.indexOf("=") + 1)
        .split(",")
        .sort(),
    ).toEqual([bundlePin, "explicitPin="].sort());
    expect(args).not.toContain("--disable-infobars");
    expect(mergeSpkiPins(["explicitPin=", bundlePin], certs.caPem)).toEqual(
      [bundlePin, "explicitPin="].sort(),
    );

    const dir = mkdtempSync(join(tmpdir(), "belljar-ca-file-"));
    try {
      const path = writeCaBundleFile(dir, certs.caPem);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path, "utf8")).toContain(certs.caPem.trim());
      expect(
        buildChromeEnv({ PATH: "/bin", HTTPS_PROXY: "http://evil" }, undefined, undefined, "linux", path),
      ).toEqual({ PATH: "/bin", SSL_CERT_FILE: path });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const fakeDir = mkdtempSync(join(tmpdir(), "belljar-fake-chrome-"));
    const fakeChrome = join(fakeDir, "chrome.sh");
    writeFileSync(fakeChrome, '#!/bin/sh\necho "Google Chrome 130.0.0.0"\n', { mode: 0o755 });
    try {
      const slots = new BrowserSlots(
        { executablePath: fakeChrome, caBundlePem: certs.caPem, defaultSpkiPins: ["explicitPin="] },
        [],
        new Set(),
        () => false,
      );
      expect([...slots.defaultSpkiPins]).toEqual([bundlePin, "explicitPin="].sort());
      expect(slots.caBundlePem).toBe(certs.caPem);
    } finally {
      rmSync(fakeDir, { recursive: true, force: true });
    }
  });
});
