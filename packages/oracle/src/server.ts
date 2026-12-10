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

const ORACLE_SW_JS = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  const port = event.ports && event.ports[0];
  if (port) {
    port.postMessage({ userAgent: self.navigator.userAgent });
  }
});
`;

const ORACLE_PAGE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Belljar Oracle</title></head>
<body>
<div id="status">running</div>
<div id="oracle-run-seq">run:0</div>
<button id="oracle-rerun" type="button">Re-run Oracle Probe</button>
<script type="application/json" id="oracle-result"></script>
<script>
(() => {
  let runSeq = 0;
  async function collectOracleSignals() {
  const safe = (fn, fallback = null) => {
    try { return fn(); } catch { return fallback; }
  };

  let errorStackGetterTriggered = false;
  safe(() => {
    const err = new Error("oracle-cdp-probe");
    Object.defineProperty(err, "stack", {
      configurable: true,
      get() {
        errorStackGetterTriggered = true;
        return "oracle-stack";
      },
    });
    console.debug(err);
  });

  let consoleObjectGetterTriggered = false;
  safe(() => {
    const probe = {};
    Object.defineProperty(probe, "id", {
      enumerable: true,
      get() {
        consoleObjectGetterTriggered = true;
        return "oracle";
      },
    });
    console.debug(probe);
  });

  const leakedGlobals = Object.getOwnPropertyNames(window)
    .filter((key) => /^(__playwright|__pw_|cdc_|_[A-Za-z0-9]{10,}$)/.test(key))
    .sort();

  const uad = navigator.userAgentData;
  const highEntropy = uad && typeof uad.getHighEntropyValues === "function"
    ? await uad
        .getHighEntropyValues([
          "architecture",
          "bitness",
          "brands",
          "fullVersionList",
          "model",
          "platform",
          "platformVersion",
          "uaFullVersion",
          "wow64",
        ])
        .catch(() => null)
    : null;

  const sha256Text = async (input) => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  };

  const webgl = safe(() => {
    const c1 = document.createElement("canvas");
    const gl1 = c1.getContext("webgl") || c1.getContext("experimental-webgl");
    const c2 = document.createElement("canvas");
    const gl2 = c2.getContext("webgl2");
    const gl = gl2 || gl1;
    if (!gl) {
      return {
        webgl1Present: false,
        webgl2Present: false,
        vendor: null,
        renderer: null,
        unmaskedVendor: null,
        unmaskedRenderer: null,
        rendererClass: "none",
        maxTextureSize: null,
      };
    }
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const vendor = gl.getParameter(gl.VENDOR) ?? null;
    const renderer = gl.getParameter(gl.RENDERER) ?? null;
    const unmaskedVendor = debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) ?? null : null;
    const unmaskedRenderer = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? null : null;
    const maxTextureSize = typeof gl.getParameter(gl.MAX_TEXTURE_SIZE) === "number"
      ? gl.getParameter(gl.MAX_TEXTURE_SIZE)
      : null;
    const label = String(unmaskedRenderer || renderer || "");
    let rendererClass = "hardware";
    if (/swiftshader/i.test(label)) rendererClass = "swiftshader";
    else if (/llvmpipe|softpipe/i.test(label)) rendererClass = "mesa_llvmpipe";
    else if (/vulkan/i.test(label)) rendererClass = "vulkan";
    else if (/angle/i.test(label)) rendererClass = "angle";
    return {
      webgl1Present: Boolean(gl1),
      webgl2Present: Boolean(gl2),
      vendor,
      renderer,
      unmaskedVendor,
      unmaskedRenderer,
      rendererClass,
      maxTextureSize,
    };
  }, {
    webgl1Present: false,
    webgl2Present: false,
    vendor: null,
    renderer: null,
    unmaskedVendor: null,
    unmaskedRenderer: null,
    rendererClass: "none",
    maxTextureSize: null,
  });

  const canvasInfo = await (async () => {
    try {
      const c = document.createElement("canvas");
      c.width = 240;
      c.height = 60;
      const ctx = c.getContext("2d");
      if (!ctx) return { supported: false, sha256: null };
      ctx.fillStyle = "#f0f4f8";
      ctx.fillRect(0, 0, 240, 60);
      ctx.fillStyle = "#102a43";
      ctx.font = "16px sans-serif";
      ctx.fillText("Belljar Oracle 123456", 10, 32);
      const dataUrl = c.toDataURL();
      const hex = await sha256Text(dataUrl);
      return { supported: true, sha256: hex };
    } catch {
      return { supported: false, sha256: null };
    }
  })();

  const fontInfo = await (async () => {
    try {
      const c = document.createElement("canvas");
      c.width = 512;
      c.height = 64;
      const ctx = c.getContext("2d");
      if (!ctx) {
        return { probedFamilies: {}, distinctFamilyCount: 0, emojiWidth: null, metricsSha256: null };
      }
      const sample = "mmmmmmmmmmlliWM@0123456789";
      const specs = [
        ["sans-serif", "24px sans-serif", sample],
        ["serif", "24px serif", sample],
        ["monospace", "24px monospace", sample],
        ["Arial", '24px "Arial", monospace', sample],
        ["Liberation Sans", '24px "Liberation Sans", monospace', sample],
        ["DejaVu Sans", '24px "DejaVu Sans", monospace', sample],
        ["Noto Sans", '24px "Noto Sans", monospace', sample],
        ["emoji", '24px "Apple Color Emoji", "Noto Color Emoji", "Segoe UI Emoji", sans-serif', "\\u{1F600}\\u{1F680}\\u{1F389}"],
      ];
      const probedFamilies = {};
      const textWidths = new Set();
      let emojiWidth = null;
      for (const [name, fontSpec, text] of specs) {
        ctx.font = fontSpec;
        const w = Math.round(ctx.measureText(text).width * 100) / 100;
        probedFamilies[name] = w;
        if (name === "emoji") {
          emojiWidth = w;
        } else {
          textWidths.add(w);
        }
      }
      const distinctFamilyCount = textWidths.size + (emojiWidth && emojiWidth > 0 ? 1 : 0);
      const metricsSha256 = await sha256Text(JSON.stringify(probedFamilies));
      return { probedFamilies, distinctFamilyCount, emojiWidth, metricsSha256 };
    } catch {
      return { probedFamilies: {}, distinctFamilyCount: 0, emojiWidth: null, metricsSha256: null };
    }
  })();

  const audioInfo = await (async () => {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    let sampleRate = null;
    let maxChannelCount = null;
    if (typeof AudioCtx === "function") {
      try {
        const ctx = new AudioCtx();
        sampleRate = typeof ctx.sampleRate === "number" ? ctx.sampleRate : null;
        maxChannelCount = typeof ctx.destination?.maxChannelCount === "number"
          ? ctx.destination.maxChannelCount
          : null;
        await ctx.close().catch(() => null);
      } catch {
        // ignore
      }
    }
    let offlineRenderSha256 = null;
    if (typeof OfflineCtx === "function") {
      try {
        const off = new OfflineCtx(1, 4500, 44100);
        const osc = off.createOscillator();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(10000, 0);
        const comp = off.createDynamicsCompressor();
        comp.threshold.setValueAtTime(-50, 0);
        comp.knee.setValueAtTime(40, 0);
        comp.ratio.setValueAtTime(12, 0);
        comp.attack.setValueAtTime(0, 0);
        comp.release.setValueAtTime(0.25, 0);
        osc.connect(comp);
        comp.connect(off.destination);
        osc.start(0);
        const rendered = await off.startRendering();
        const ch = rendered.getChannelData(0);
        const parts = [];
        for (let i = 4000; i < Math.min(4500, ch.length); i++) {
          parts.push(ch[i].toFixed(4));
        }
        offlineRenderSha256 = await sha256Text(parts.join(","));
      } catch {
        // ignore
      }
    }
    return { sampleRate, maxChannelCount, offlineRenderSha256 };
  })();

  const mediaInfo = safe(() => {
    const video = document.createElement("video");
    const audio = document.createElement("audio");
    return {
      h264: video.canPlayType('video/mp4; codecs="avc1.42E01E"') || "",
      vp9: video.canPlayType('video/webm; codecs="vp09.00.10.08"') || "",
      av1: video.canPlayType('video/mp4; codecs="av01.0.04M.08"') || "",
      opusWebm: audio.canPlayType('audio/webm; codecs="opus"') || "",
      aacMp4: audio.canPlayType('audio/mp4; codecs="mp4a.40.2"') || "",
    };
  }, { h264: "", vp9: "", av1: "", opusWebm: "", aacMp4: "" });

  const displayInfo = safe(() => {
    const mm = (q) => (typeof window.matchMedia === "function" ? window.matchMedia(q).matches : false);
    const colorGamut = mm("(color-gamut: rec2020)")
      ? "rec2020"
      : mm("(color-gamut: p3)")
        ? "p3"
        : mm("(color-gamut: srgb)")
          ? "srgb"
          : "none";
    return {
      outerGeInner: window.outerWidth >= window.innerWidth && window.outerHeight >= window.innerHeight,
      availLeScreen: screen.availWidth <= screen.width && screen.availHeight <= screen.height,
      screenHasWorkArea: screen.availHeight < screen.height || screen.availWidth < screen.width,
      documentHasFocus: typeof document.hasFocus === "function" ? document.hasFocus() : false,
      pointerFine: mm("(pointer: fine)"),
      hoverHover: mm("(hover: hover)"),
      colorGamut,
    };
  }, {
    outerGeInner: false,
    availLeScreen: false,
    screenHasWorkArea: false,
    documentHasFocus: false,
    pointerFine: false,
    hoverHover: false,
    colorGamut: "none",
  });

  const swRegisterSource = safe(() => navigator.serviceWorker?.register?.toString() ?? null);
  const serviceWorkerUserAgent = await (async () => {
    if (!("serviceWorker" in navigator) || typeof navigator.serviceWorker.register !== "function") {
      return null;
    }
    try {
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      const worker = reg.active || reg.waiting || reg.installing;
      if (!worker) return null;
      if (worker.state !== "activated") {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 2500);
          const onState = () => {
            if (worker.state === "activated" || worker.state === "redundant") {
              clearTimeout(timer);
              worker.removeEventListener("statechange", onState);
              resolve();
            }
          };
          worker.addEventListener("statechange", onState);
        });
      }
      const active = reg.active || worker;
      if (!active || active.state === "redundant") return null;
      return await new Promise((resolve) => {
        const ch = new MessageChannel();
        const timer = setTimeout(() => resolve(null), 2000);
        ch.port1.onmessage = (ev) => {
          clearTimeout(timer);
          resolve(typeof ev.data?.userAgent === "string" ? ev.data.userAgent : null);
        };
        active.postMessage({ probe: "ua" }, [ch.port2]);
      });
    } catch {
      return null;
    }
  })();
  const notificationsQueryState = await safe(
    () => navigator.permissions.query({ name: "notifications" }).then((status) => status.state),
    Promise.resolve(null),
  ).catch(() => null);

  await fetch("/echo", { credentials: "same-origin" }).then((r) => r.json()).catch(() => null);

  const navTiming = performance.getEntriesByType("navigation")[0];
  const intlResolved = Intl.DateTimeFormat().resolvedOptions();

  const result = {
    navigator: {
      webdriver: typeof navigator.webdriver === "boolean" ? navigator.webdriver : null,
      userAgent: navigator.userAgent,
      language: navigator.language,
      languages: Array.from(navigator.languages ?? []),
      platform: navigator.platform,
      vendor: navigator.vendor,
      hardwareConcurrency: typeof navigator.hardwareConcurrency === "number" ? navigator.hardwareConcurrency : null,
      deviceMemory: typeof navigator.deviceMemory === "number" ? navigator.deviceMemory : null,
      maxTouchPoints: typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : null,
      pdfViewerEnabled: typeof navigator.pdfViewerEnabled === "boolean" ? navigator.pdfViewerEnabled : null,
      pluginsLength: navigator.plugins?.length ?? 0,
      pluginNames: Array.from(navigator.plugins ?? []).map((plugin) => plugin.name),
      userAgentData: {
        present: Boolean(uad),
        brands: Array.isArray(uad?.brands) ? uad.brands.map((b) => ({ brand: b.brand, version: b.version })) : [],
        mobile: typeof uad?.mobile === "boolean" ? uad.mobile : null,
        platform: typeof uad?.platform === "string" ? uad.platform : null,
        highEntropy,
      },
    },
    intl: {
      timeZone: intlResolved.timeZone,
      locale: intlResolved.locale,
    },
    screen: {
      width: screen.width,
      height: screen.height,
      availWidth: screen.availWidth,
      availHeight: screen.availHeight,
      colorDepth: screen.colorDepth,
      pixelDepth: screen.pixelDepth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      devicePixelRatio: window.devicePixelRatio,
    },
    graphics: {
      webgl1Present: webgl.webgl1Present,
      webgl2Present: webgl.webgl2Present,
      webglVendor: webgl.vendor,
      webglRenderer: webgl.renderer,
      webglUnmaskedVendor: webgl.unmaskedVendor,
      webglUnmaskedRenderer: webgl.unmaskedRenderer,
      webglRendererClass: webgl.rendererClass,
      webglMaxTextureSize: webgl.maxTextureSize,
      webgpuPresent: "gpu" in navigator && Boolean(navigator.gpu),
      canvasSupported: canvasInfo.supported,
      canvasSha256: canvasInfo.sha256,
      audioContext: typeof window.AudioContext === "function" || typeof window.webkitAudioContext === "function",
      offlineAudioContext:
        typeof window.OfflineAudioContext === "function" || typeof window.webkitOfflineAudioContext === "function",
    },
    fonts: fontInfo,
    audio: audioInfo,
    media: mediaInfo,
    display: displayInfo,
    capabilities: {
      serviceWorkerSupported: "serviceWorker" in navigator,
      serviceWorkerRegisterNative: swRegisterSource ? /\\[native code\\]/.test(swRegisterSource) : null,
      serviceWorkerRegisterSource: swRegisterSource ? swRegisterSource.slice(0, 160) : null,
      serviceWorkerUserAgent,
      notificationPermission: typeof Notification === "function" ? Notification.permission : null,
      notificationsQueryState,
      chromePresent: typeof window.chrome === "object" && window.chrome !== null,
      chromeKeys: typeof window.chrome === "object" && window.chrome !== null ? Object.keys(window.chrome).sort() : [],
    },
    cdpProbes: {
      errorStackGetterTriggered,
      consoleObjectGetterTriggered,
      leakedGlobals,
    },
    timing: {
      domContentLoadedMs: navTiming ? Math.round(navTiming.domContentLoadedEventEnd) : null,
      loadMs: navTiming ? Math.round(navTiming.loadEventEnd) : null,
    },
  };

  runSeq += 1;
  document.querySelector("#oracle-result").textContent = JSON.stringify(result);
  document.querySelector("#oracle-run-seq").textContent = "run:" + runSeq;
  await fetch("/report", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(result),
  }).catch(() => null);
  document.querySelector("#status").textContent = "ready";
  }

  document.querySelector("#oracle-rerun").addEventListener("click", () => {
    document.querySelector("#status").textContent = "running";
    void collectOracleSignals();
  });

  void collectOracleSignals();
})();
</script>
</body>
</html>`;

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

  const sniffer = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => {});

    let peek: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      peek = peek.length === 0 ? chunk : Buffer.concat([peek, chunk]);
      if (peek.length < 5) return;
      if (peek[0] === 0x16 && peek.length < 5 + peek.readUInt16BE(3) && peek.length < 16_389) return;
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
