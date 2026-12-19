import { constants as cryptoConstants } from "node:crypto";
import { once } from "node:events";
import http2 from "node:http2";
import net from "node:net";
import type { TLSSocket } from "node:tls";
import { generateLoopbackTlsCert } from "./cert.ts";
import { parseTlsClientHello, type TlsClientHelloInfo } from "./tls.ts";

export interface HttpRequestCapture {
  path: string;
  httpVersion: string;
  alpnProtocol: string | null;
  tlsProtocol: string | null;
  tlsCipher: string | null;
  h2Settings: Record<string, number | boolean> | null;
  tlsClientHello: TlsClientHelloInfo | null;
  headerOrder: string[];
  headers: Record<string, string>;
}

export interface InPageSignals {
  navigator: {
    webdriver: boolean | null;
    userAgent: string;
    language: string;
    languages: string[];
    platform: string;
    vendor: string;
    hardwareConcurrency: number | null;
    deviceMemory: number | null;
    maxTouchPoints: number | null;
    pdfViewerEnabled: boolean | null;
    pluginsLength: number;
    pluginNames: string[];
    userAgentData: {
      present: boolean;
      brands: Array<{ brand: string; version: string }>;
      mobile: boolean | null;
      platform: string | null;
      highEntropy: Record<string, unknown> | null;
    };
  };
  intl: {
    timeZone: string;
    locale: string;
  };
  screen: {
    width: number;
    height: number;
    availWidth: number;
    availHeight: number;
    colorDepth: number;
    pixelDepth: number;
    innerWidth: number;
    innerHeight: number;
    outerWidth: number;
    outerHeight: number;
    devicePixelRatio: number;
  };
  graphics: {
    webgl1Present: boolean;
    webgl2Present: boolean;
    webglVendor: string | null;
    webglRenderer: string | null;
    webglUnmaskedVendor: string | null;
    webglUnmaskedRenderer: string | null;
    webglRendererClass: string;
    webglMaxTextureSize: number | null;
    webgpuPresent: boolean;
    canvasSupported: boolean;
    canvasSha256: string | null;
    audioContext: boolean;
    offlineAudioContext: boolean;
  };
  fonts: {
    probedFamilies: Record<string, number>;
    distinctFamilyCount: number;
    emojiWidth: number | null;
    metricsSha256: string | null;
  };
  audio: {
    sampleRate: number | null;
    maxChannelCount: number | null;
    offlineRenderSha256: string | null;
  };
  media: {
    h264: string;
    vp9: string;
    av1: string;
    opusWebm: string;
    aacMp4: string;
  };
  display: {
    outerGeInner: boolean;
    availLeScreen: boolean;
    screenHasWorkArea: boolean;
    documentHasFocus: boolean;
    pointerFine: boolean;
    hoverHover: boolean;
    colorGamut: string;
  };
  capabilities: {
    serviceWorkerSupported: boolean;
    serviceWorkerRegisterNative: boolean | null;
    serviceWorkerRegisterSource: string | null;
    serviceWorkerUserAgent: string | null;
    notificationPermission: string | null;
    notificationsQueryState: string | null;
    chromePresent: boolean;
    chromeKeys: string[];
  };
  cdpProbes: {
    errorStackGetterTriggered: boolean;
    consoleObjectGetterTriggered: boolean;
    leakedGlobals: string[];
  };
  timing: {
    domContentLoadedMs: number | null;
    loadMs: number | null;
  };
}

export interface OracleCapture {
  profile: string;
  engine: string;
  executablePath: string;
  browserVersion: string;
  durationMs: number;
  documentRequest: HttpRequestCapture | null;
  fetchRequest: HttpRequestCapture | null;
  inPage: InPageSignals;
  metrics?: Record<string, unknown>;
}

import { ORACLE_PAGE_HTML, ORACLE_SW_JS } from "./oracle-page.ts";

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
  readonly port: number;
  readonly pin: string;
  readonly cert: string;
  reset(): void;
  resetReport(): void;
  waitForReport(timeoutMs?: number): Promise<InPageSignals>;
  captured(): {
    documentRequest: HttpRequestCapture | null;
    fetchRequest: HttpRequestCapture | null;
    report: InPageSignals | null;
  };
  close(): Promise<void>;
}

function captureFromRequest(
  req: http2.Http2ServerRequest,
  clientHellos: Map<number, TlsClientHelloInfo>,
): HttpRequestCapture {
  const socket = req.socket as TLSSocket;
  const remotePort = socket.remotePort ?? 0;
  const headerOrder: string[] = [];
  const headers: Record<string, string> = {};

  if (req.rawHeaders.length) {
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      const rawName = req.rawHeaders[i];
      const value = req.rawHeaders[i + 1];
      if (rawName === undefined || value === undefined) continue;
      const name = rawName.toLowerCase();
      headerOrder.push(name);
      headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
    }
  } else {
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      headerOrder.push(lower);
      headers[lower] = Array.isArray(value) ? value.join(", ") : String(value);
    }
  }

  const h2Settings = req.stream?.session?.remoteSettings
    ? (Object.fromEntries(
        Object.entries(req.stream.session.remoteSettings).filter(([, value]) => value !== undefined),
      ) as Record<string, number | boolean>)
    : null;
  const cipher = typeof socket.getCipher === "function" ? socket.getCipher() : null;

  return {
    path: req.url ?? "/",
    httpVersion: req.httpVersion,
    alpnProtocol: typeof socket.alpnProtocol === "string" ? socket.alpnProtocol : null,
    tlsProtocol: typeof socket.getProtocol === "function" ? socket.getProtocol() : null,
    tlsCipher: cipher?.name ?? null,
    h2Settings,
    tlsClientHello: clientHellos.get(remotePort) ?? null,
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
  let report: InPageSignals | null = null;
  let reportWaiters: Array<(signals: InPageSignals) => void> = [];

  const h2Server = http2.createSecureServer(
    {
      key: tls.key,
      cert: tls.cert,
      allowHTTP1: true,
      secureOptions: cryptoConstants.SSL_OP_NO_TICKET,
    },
    (req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      const captured = captureFromRequest(req, clientHellos);

      if (urlPath === "/") {
        // Preserve initial full TLS handshake (without TLS 1.3 PSK resumption 0x0029) across Critical-CH retries.
        const prevHello = documentRequest?.tlsClientHello ?? null;
        const isResumed = captured.tlsClientHello?.extensions.includes("0029") ?? false;
        documentRequest = prevHello && isResumed ? { ...captured, tlsClientHello: prevHello } : captured;
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "accept-ch": ACCEPT_CH,
          "critical-ch": "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch",
          "cache-control": "no-store",
        });
        res.end(ORACLE_PAGE_HTML);
        return;
      }

      if (urlPath === "/sw.js") {
        res.writeHead(200, {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
          "service-worker-allowed": "/",
        });
        res.end(ORACLE_SW_JS);
        return;
      }

      if (urlPath === "/echo") {
        fetchRequest = captured;
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (urlPath === "/report" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          try {
            report = JSON.parse(Buffer.concat(chunks).toString("utf8")) as InPageSignals;
            const waiters = reportWaiters;
            reportWaiters = [];
            for (const resolve of waiters) resolve(report);
          } catch {
            // ignore malformed payload
          }
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }

      res.writeHead(404);
      res.end("not found");
    },
  );

  h2Server.listen(0, "127.0.0.1");
  await once(h2Server, "listening");
  const internalPort = (h2Server.address() as net.AddressInfo).port;

  const sniffer = createConnectionSniffer(sockets, internalPort, clientHellos);

  sniffer.listen(0, "127.0.0.1");
  await once(sniffer, "listening");
  const port = (sniffer.address() as net.AddressInfo).port;

  return {
    origin: `https://127.0.0.1:${port}`,
    port,
    pin: tls.pin,
    cert: tls.cert,
    reset() {
      documentRequest = null;
      fetchRequest = null;
      report = null;
      reportWaiters = [];
    },
    resetReport() {
      fetchRequest = null;
      report = null;
      reportWaiters = [];
    },
    waitForReport(timeoutMs = 10_000): Promise<InPageSignals> {
      if (report) return Promise.resolve(report);
      return new Promise<InPageSignals>((resolve, reject) => {
        const timer = setTimeout(() => {
          reportWaiters = reportWaiters.filter((fn) => fn !== onReport);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for oracle /report`));
        }, timeoutMs);
        const onReport = (signals: InPageSignals) => {
          clearTimeout(timer);
          resolve(signals);
        };
        reportWaiters.push(onReport);
      });
    },
    captured() {
      return { documentRequest, fetchRequest, report };
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await Promise.all([
        new Promise<void>((resolve) => sniffer.close(() => resolve())),
        new Promise<void>((resolve) => h2Server.close(() => resolve())),
      ]);
    },
  };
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
