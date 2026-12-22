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
import { extractSpkiPinsFromPem, StaleGenerationError } from "@belljar/contracts";
import { BrowserSlots } from "../src/browser-slots.ts";
import { buildChromeArgs, buildChromeEnv, mergeSpkiPins, writeCaBundleFile } from "../src/chrome.ts";
import { dial, EgressStop } from "../src/egress/dial.ts";
import { HostEgressBroker, matchesProxyDomainPattern, parseProxy, proxiesFor } from "../src/egress.ts";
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

describe("dialing through a SOCKS5 proxy", () => {
  /** Dials `ip` through the proxy at `url`, counting what the handshake cost. */
  function through(url: string, ip: string, port: number, timeoutMs = 2_000) {
    const cost = { egress: 0, ingress: 0 };
    const socket = dial({
      destination: { hostname: "site.test", ip, family: net.isIPv6(ip) ? 6 : 4, port },
      proxy: parseProxy({ url, tier: "isp" }),
      isTunnel: true,
      timeoutMs,
      onSocket: (opened) => opened.on("error", () => {}),
      onBytes: (bytes, direction) => {
        cost[direction] += bytes;
      },
    });
    return { socket, cost };
  }
  const login = `${SECRET_USER}:${SECRET_PASS}`;
  const listen = async (server: net.Server) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as net.AddressInfo).port;
  };

  test("every form of reply is read to its end, and what the site says first is kept", async () => {
    const banner = net.createServer((sock) => sock.end("BANNER-HELLO\n"));
    const bannerPort = await listen(banner);
    for (const replyAtyp of [0x04, 0x03, 0x01] as const) {
      const server = await startSocksServer({ replyAtyp, coalesceFirstBytes: true });
      const { socket, cost } = through(`socks5://127.0.0.1:${server.port}`, "127.0.0.1", bannerPort);
      const opened = await socket;
      const chunks: Buffer[] = [];
      for await (const chunk of opened) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).toString()).toBe("BANNER-HELLO\n");
      expect(cost.egress).toBe(3 + 10);
      expect(cost.ingress).toBe(2 + { 1: 10, 3: 21, 4: 22 }[replyAtyp]);
      expect(server.requests).toEqual([{ atyp: 0x01, host: "127.0.0.1", port: bannerPort }]);
      await server.close();
    }
    banner.close();
  });

  test("an IPv6 address goes as one", async () => {
    const server = await startSocksServer({ replyCode: 0x05 });
    const { socket } = through(`socks5://127.0.0.1:${server.port}`, "2001:db8::7", 443);
    expect(await socket.catch(String)).toContain("upstream_socks5_refused");
    expect(server.requests).toEqual([{ atyp: 0x04, host: "2001:db8::7", port: 443 }]);
    await server.close();
  });

  test("a failure has a name, and never the proxy's address or login", async () => {
    const answers = (...replies: number[][]) =>
      net.createServer((client) => {
        client.on("data", () => client.write(Buffer.from(replies.shift() ?? [])));
        client.on("error", () => {});
      });
    const cases: Array<[net.Server, string]> = [
      [answers([5, 0], [5, 2, 0, 1]), "upstream_socks5_refused"],
      [answers([5, 0], [5, 4, 0, 1]), "upstream_socks5_unreachable"],
      [answers([5, 0], [5, 7, 0, 1]), "upstream_socks5_protocol_error"],
      [answers([5, 0], [5, 0, 0, 9, 1]), "upstream_socks5_protocol_error"],
      [answers([4, 0]), "upstream_socks5_protocol_error"],
      [answers([5, 0xff]), "upstream_socks5_auth_failed"],
      [answers([5, 2], [1, 1]), "upstream_socks5_auth_failed"],
      // The answer to a login has a version of its own; this one is wrong, though it says yes.
      [answers([5, 2], [2, 0]), "upstream_socks5_protocol_error"],
      [net.createServer((client) => void client.on("error", () => {})), "upstream_socks5_timeout"],
    ];
    for (const [server, reason] of cases) {
      const port = await listen(server);
      const { socket } = through(`socks5://${login}@127.0.0.1:${port}`, "127.0.0.1", 9, 150);
      const error = await socket.then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(EgressStop);
      expect((error as EgressStop).reason).toBe(reason);
      expectNoCredentials(String(error));
      server.close();
    }
  });

  test("a proxy is its URL: socks ports default to 1080, and socks5h looks names up itself", () => {
    const pinned = parseProxy({ url: `socks5://${login}@10.0.0.9`, tier: "isp" });
    expect(pinned).toMatchObject({ isSocks: true, port: 1080, resolvesNames: false });
    expect(pinned.auth).toEqual({ username: SECRET_USER, password: SECRET_PASS });
    const remote = parseProxy({ url: "socks5h://10.0.0.9:9050", tier: "residential" });
    expect(remote).toMatchObject({ isSocks: true, port: 9050, resolvesNames: true, label: "residential" });
    const named = parseProxy({ url: "http://10.0.0.9", tier: "isp", label: `http://${login}@10.0.0.9` });
    expect(named).toMatchObject({ port: 80, label: "isp" });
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

    const exit = (label: string) => ({ url: "http://10.0.0.2:80", tier: "isp" as const, label });
    const routes = [
      { domainPattern: "*.a.test", proxy: exit("a") },
      { domainPattern: "direct.test", proxy: "direct" as const },
    ];
    const fallbacks = [parseProxy(exit("default"))];
    const labels = (host: string, proxy = parseProxy({ ...exit("b"), routes })) =>
      proxiesFor(host, proxy, fallbacks).map((one) => one?.label);
    expect(labels("x.a.test")).toEqual(["a"]);
    expect(labels("direct.test")).toEqual([undefined]);
    expect(labels("nota.test")).toEqual(["b", "default"]);
    const own = parseProxy({ ...exit("c"), fallbackProxies: [exit("own")] });
    expect(labels("nota.test", own)).toEqual(["c", "own"]);
    expect(proxiesFor("nota.test", undefined, fallbacks)).toEqual([undefined]);
  });

  test("broker routes *.a.localhost via proxy A, direct.localhost directly, and everything else via default B", async () => {
    const proxyA = await startSocksServer();
    const proxyB = await startSocksServer();
    const broker = await HostEgressBroker.start({
      upstreamProxy: {
        url: `socks5://127.0.0.1:${proxyB.port}`,
        tier: "residential",
        label: "exit-b",
        routes: [
          {
            domainPattern: "*.a.localhost",
            proxy: { url: `socks5h://127.0.0.1:${proxyA.port}`, tier: "isp", label: "exit-a" },
          },
          { domainPattern: "direct.localhost", proxy: "direct" },
        ],
      },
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
      expect(broker.getMeteringStats().proxyRotations).toBe(0);
      expect(broker.getMeteringStats().egressLabel).toBe("exit-a");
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

  test("a site cannot answer in the broker's name", async () => {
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
      broker.bind("lease-spoof", 1, { allowLoopbackOrigins: [`http://127.0.0.1:${spoofPort}`] });
      const res = await viaBroker(broker.port, `http://127.0.0.1:${spoofPort}/spoof`);
      expect(res.status).toBe(403);
      expect(res.body).toBe("origin 403");
      expect(res.headers["x-upstream-ok"]).toBe("yes");
      expect(res.headers["x-belljar-egress"]).toBeUndefined();
    } finally {
      await broker.close();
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
