import { constants as cryptoConstants } from "node:crypto";
import { once } from "node:events";
import http2 from "node:http2";
import net from "node:net";
import { json } from "node:stream/consumers";
import type { TLSSocket } from "node:tls";
import { generateLoopbackTlsCert } from "./cert.ts";
import { ORACLE_PAGE_HTML, ORACLE_SW_JS } from "./oracle-page.ts";
import { parseTlsClientHello, type TlsClientHelloInfo } from "./tls.ts";

export interface HttpRequestCapture {
  alpnProtocol: string | null;
  h2Settings: object | null;
  tlsClientHello: TlsClientHelloInfo | null;
  headerOrder: string[];
  headers: Record<string, string>;
}

export interface OracleCapture {
  profile: string;
  engine: string;
  executablePath: string;
  browserVersion: string;
  durationMs: number;
  documentRequest: HttpRequestCapture | null;
  fetchRequest: HttpRequestCapture | null;
  /** What the probe page reported; see `oracle-page.ts`. */
  inPage: object;
}

const ACCEPT_CH = [
  "Sec-CH-UA",
  "Sec-CH-UA-Mobile",
  "Sec-CH-UA-Platform",
  "Sec-CH-UA-Platform-Version",
  "Sec-CH-UA-Arch",
  "Sec-CH-UA-Bitness",
  "Sec-CH-UA-Full-Version-List",
  "Sec-CH-UA-Model",
].join(", ");

export interface OracleServer {
  readonly origin: string;
  readonly pin: string;
  /** Forgets the captured requests and waits for a new report. */
  reset(): void;
  resetReport(): void;
  waitForReport(timeoutMs?: number): Promise<object>;
  captured(): Pick<OracleCapture, "documentRequest" | "fetchRequest">;
  close(): Promise<void>;
}

function captureFromRequest(
  req: http2.Http2ServerRequest,
  clientHellos: Map<number, TlsClientHelloInfo>,
): HttpRequestCapture {
  const socket = req.socket as TLSSocket;
  const headerOrder: string[] = [];
  const headers: Record<string, string> = {};
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = String(req.rawHeaders[i]).toLowerCase();
    headerOrder.push(name);
    headers[name] = String(req.rawHeaders[i + 1]);
  }
  return {
    alpnProtocol: socket.alpnProtocol || null,
    h2Settings: req.stream?.session?.remoteSettings ?? null,
    tlsClientHello: clientHellos.get(socket.remotePort ?? 0) ?? null,
    headerOrder,
    headers,
  };
}

export async function startOracleServer(): Promise<OracleServer> {
  const tls = generateLoopbackTlsCert();
  const clientHellos = new Map<number, TlsClientHelloInfo>();
  const sockets = new Set<net.Socket>();
  let documentRequest: HttpRequestCapture | null = null;
  let fetchRequest: HttpRequestCapture | null = null;
  let report = Promise.withResolvers<object>();

  const h2Server = http2.createSecureServer(
    {
      key: tls.key,
      cert: tls.cert,
      allowHTTP1: true,
      // Without session tickets every connection sends a full ClientHello, never a resumption.
      secureOptions: cryptoConstants.SSL_OP_NO_TICKET,
    },
    async (req, res) => {
      const reply = (type: string, body: string, headers = {}) => {
        res.writeHead(200, { "content-type": type, "cache-control": "no-store", ...headers });
        res.end(body);
      };
      const path = req.url.split("?")[0];
      if (path === "/") {
        const capture = captureFromRequest(req, clientHellos);
        // Critical-CH makes Chrome ask twice, and the second connection may resume TLS: keep the full hello.
        const resumed = capture.tlsClientHello?.extensions.includes("0029");
        if (resumed && documentRequest) capture.tlsClientHello = documentRequest.tlsClientHello;
        documentRequest = capture;
        reply("text/html; charset=utf-8", ORACLE_PAGE_HTML, {
          "accept-ch": ACCEPT_CH,
          "critical-ch": "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch",
        });
      } else if (path === "/sw.js") {
        reply("application/javascript; charset=utf-8", ORACLE_SW_JS);
      } else if (path === "/echo") {
        fetchRequest = captureFromRequest(req, clientHellos);
        reply("application/json", "{}");
      } else if (path === "/report") {
        report.resolve((await json(req)) as object);
        reply("application/json", "{}");
      } else {
        res.writeHead(404).end();
      }
    },
  );
  const internalPort = await listenOnLoopback(h2Server);
  const sniffer = createConnectionSniffer(sockets, internalPort, clientHellos);
  const port = await listenOnLoopback(sniffer);

  const resetReport = () => {
    fetchRequest = null;
    report = Promise.withResolvers();
  };
  return {
    origin: `https://127.0.0.1:${port}`,
    pin: tls.pin,
    reset() {
      documentRequest = null;
      resetReport();
    },
    resetReport,
    async waitForReport(timeoutMs = 10_000) {
      const timer = setTimeout(
        () => report.reject(new Error(`Timed out after ${timeoutMs}ms waiting for oracle /report`)),
        timeoutMs,
      );
      return report.promise.finally(() => clearTimeout(timer));
    },
    captured: () => ({ documentRequest, fetchRequest }),
    async close() {
      for (const socket of sockets) socket.destroy();
      sniffer.close();
      h2Server.close();
    },
  };
}

async function listenOnLoopback(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}

function createConnectionSniffer(
  sockets: Set<net.Socket>,
  internalPort: number,
  clientHellos: Map<number, TlsClientHelloInfo>,
) {
  return net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => {});

    let peek: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      peek = peek.length === 0 ? chunk : Buffer.concat([peek, chunk]);
      if (peek.length < 5) return;
      if (peek[0] === 0x16 && peek.length < 5 + peek.readUInt16BE(3) && peek.length < 16389) return;
      client.off("data", onData);
      client.pause();
      const parsed = parseTlsClientHello(peek);
      const upstream = net.connect(internalPort, "127.0.0.1");
      sockets.add(upstream);
      upstream.on("close", () => {
        sockets.delete(upstream);
        if (upstream.localPort) clientHellos.delete(upstream.localPort);
        client.destroy();
      });
      client.on("close", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      upstream.once("connect", () => {
        if (parsed && upstream.localPort) clientHellos.set(upstream.localPort, parsed);
        upstream.write(peek);
        client.pipe(upstream).pipe(client);
        client.resume();
      });
    };
    client.on("data", onData);
  });
}
