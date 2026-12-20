// SPDX-License-Identifier: Apache-2.0
import { loadavg } from "node:os";
import type { LatencySummary } from "../../arch-suite/src/adapter.ts";
import { r2, summarizeLatencies } from "../../arch-suite/src/metrics.ts";
import { launchRawChrome } from "./chrome.ts";
import { kib } from "./footprint.ts";
import { MultiSessionWsCdp } from "./ws-cdp.ts";

export interface ScreenshotRow {
  readonly transport: "ws-json" | "pipe-cbor";
  readonly format: "png" | "jpeg" | "webp";
  readonly quality: number | null;
  readonly n: number;
  readonly latency: LatencySummary;
  readonly decodedBytesP50: number;
  readonly wireRxBytesP50: number;
  readonly wireOverheadPct: number;
  readonly maxFps: number;
}

export interface ScreencastRow {
  readonly format: "jpeg" | "png";
  readonly quality: number | null;
  readonly durationMs: number;
  readonly framesReceived: number;
  readonly deliveredFps: number;
  readonly interFrameLatency: LatencySummary;
  readonly decodedBytesP50: number;
  readonly decodedBytesP99: number;
  readonly wireBytesP50: number;
  readonly sustainedWireMiBPerSec: number;
  readonly sustainedDecodedMiBPerSec: number;
}

export interface CopyCountStage {
  readonly stage: string;
  readonly description: string;
  readonly multiplierVsDecoded: number;
}

export interface CopyCountModel {
  readonly topology: string;
  readonly copyCount: number;
  readonly totalBytesTouchedMultiplier: number;
  readonly stages: readonly CopyCountStage[];
}

export interface MediaBenchResult {
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd: readonly number[];
  readonly method: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly screenshots: readonly ScreenshotRow[];
  readonly screencasts: readonly ScreencastRow[];
  readonly copyCountModels: readonly CopyCountModel[];
}

/** Deterministic 1280x720 rich dashboard page with canvas texture + text + rAF motion. */
function buildVisualFixtureHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Visual Ceiling Fixture</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, sans-serif; }
  body { width: 1280px; height: 720px; overflow: hidden; background: #0f172a; color: #e2e8f0; display: grid; grid-template-columns: 260px 1fr; }
  aside { background: #1e293b; padding: 20px; border-right: 1px solid #334155; }
  aside h1 { font-size: 18px; margin-bottom: 16px; color: #38bdf8; }
  aside li { list-style: none; padding: 8px 10px; margin-bottom: 6px; border-radius: 6px; background: #0f172a; font-size: 13px; }
  main { padding: 20px; display: grid; grid-template-rows: 110px 300px 1fr; gap: 16px; }
  .cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 14px; }
  .card .k { font-size: 12px; color: #94a3b8; }
  .card .v { font-size: 26px; font-weight: 700; margin-top: 6px; color: #f8fafc; }
  canvas { width: 980px; height: 300px; border-radius: 8px; border: 1px solid #334155; display: block; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; background: #1e293b; border-radius: 8px; overflow: hidden; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #334155; }
  th { color: #94a3b8; }
</style>
</head>
<body>
  <aside>
    <h1>Belljar Visual Fixture</h1>
    <ul>
      <li>Active Sessions: 48</li>
      <li>CDP Relay: Healthy</li>
      <li>Frame Ticker: <span id="tick">0</span></li>
      <li>Viewport: 1280x720</li>
      <li>Region: local-loopback</li>
      <li>Profile: deterministic</li>
      <li>Build: physics-ceilings</li>
    </ul>
  </aside>
  <main>
    <div class="cards">
      <div class="card"><div class="k">Requests / sec</div><div class="v" id="c1">1,248</div></div>
      <div class="card"><div class="k">p50 RTT</div><div class="v" id="c2">0.31 ms</div></div>
      <div class="card"><div class="k">Footprint</div><div class="v" id="c3">352 MiB</div></div>
      <div class="card"><div class="k">Frame #</div><div class="v" id="c4">0</div></div>
    </div>
    <canvas id="chart" width="980" height="300"></canvas>
    <table>
      <thead><tr><th>Session</th><th>Origin</th><th>Method</th><th>Bytes</th><th>Status</th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
  </main>
  <script>
    const tbody = document.getElementById("rows");
    for (let i = 1; i <= 7; i++) {
      const tr = document.createElement("tr");
      tr.innerHTML = "<td>sess-" + i + "</td><td>https://app-" + i + ".local</td><td>Runtime.evaluate</td><td>" + (1200 + i * 311) + " B</td><td>OK</td>";
      tbody.appendChild(tr);
    }
    const canvas = document.getElementById("chart");
    const ctx = canvas.getContext("2d");
    let frame = 0;
    function draw(animate) {
      const grad = ctx.createLinearGradient(0, 0, 980, 300);
      grad.addColorStop(0, "#0b1120");
      grad.addColorStop(0.5, "#172554");
      grad.addColorStop(1, "#0f172a");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 980, 300);
      // Grid + multi-series sine curves with high-frequency detail
      ctx.strokeStyle = "rgba(148,163,184,0.18)";
      for (let x = 0; x < 980; x += 49) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 300); ctx.stroke(); }
      for (let y = 0; y < 300; y += 50) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(980, y); ctx.stroke(); }
      const colors = ["#38bdf8", "#34d399", "#f472b6", "#facc15"];
      for (let s = 0; s < 4; s++) {
        ctx.strokeStyle = colors[s];
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let x = 0; x < 980; x += 4) {
          const y = 150 + Math.sin((x + frame * 6 + s * 40) * 0.025) * (45 + s * 12) + Math.cos((x - frame * 3) * 0.09) * 14;
          if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      if (animate) {
        frame++;
        document.getElementById("tick").textContent = String(frame);
        document.getElementById("c4").textContent = String(frame);
        requestAnimationFrame(() => draw(true));
      }
    }
    draw(false);
    window.__startAnim = () => draw(true);
  </script>
</body>
</html>`;
}

function buildCopyCountModels(): CopyCountModel[] {
  const baseChromeStages: CopyCountStage[] = [
    {
      stage: "1. GPU readback (CopyOutputRequest)",
      description: "Compositor RGBA surface (1280x720x4 = 3.69 MiB raw) copied to CPU SkBitmap",
      multiplierVsDecoded: 0, // tracked separately as raw RGBA readback; below tracks encoded frame copies
    },
    {
      stage: "2. Image encode (JPEG/PNG/WebP)",
      description: "Skia encodes RGBA bitmap into compressed byte buffer in browser/viz process",
      multiplierVsDecoded: 1.0,
    },
  ];

  return [
    {
      topology: "Direct WebSocket (JSON CDP, base64)",
      copyCount: 6,
      totalBytesTouchedMultiplier: 7.33,
      stages: [
        ...baseChromeStages,
        {
          stage: "3. Base64 encode in Chrome",
          description: "Compressed bytes expanded +33.3% into ASCII base64 string",
          multiplierVsDecoded: 1.33,
        },
        {
          stage: "4. JSON serialize + WS frame write",
          description: "Wrapped in JSON envelope + kernel loopback socket write (user->kernel)",
          multiplierVsDecoded: 1.33,
        },
        {
          stage: "5. Client WS read + JSON.parse",
          description: "Kernel->user read, WS frame decode, JS string allocation for base64 field",
          multiplierVsDecoded: 2.67,
        },
        {
          stage: "6. Client base64 decode",
          description: "Buffer.from(data, 'base64') to recover raw image bytes",
          multiplierVsDecoded: 1.0,
        },
      ],
    },
    {
      topology: "1-Hop CDP Relay (Host daemon WS proxy, JSON)",
      copyCount: 8,
      totalBytesTouchedMultiplier: 10.0,
      stages: [
        ...baseChromeStages,
        { stage: "3. Base64 encode in Chrome", description: "+33.3% expansion", multiplierVsDecoded: 1.33 },
        {
          stage: "4. Chrome -> Relay socket write/read",
          description: "Kernel loopback copy + relay RX buffer",
          multiplierVsDecoded: 1.33,
        },
        {
          stage: "5. Relay WS unmask / re-frame",
          description: "Relay allocates outbound WS frame buffer",
          multiplierVsDecoded: 1.33,
        },
        {
          stage: "6. Relay -> Client socket write",
          description: "User->kernel->user transfer to caller",
          multiplierVsDecoded: 1.33,
        },
        {
          stage: "7. Client WS read + JSON.parse",
          description: "JSON parse + base64 string allocation",
          multiplierVsDecoded: 2.67,
        },
        {
          stage: "8. Client base64 decode",
          description: "Recover raw image bytes",
          multiplierVsDecoded: 1.0,
        },
      ],
    },
    {
      topology: "2-Hop CDP Proxy (Router + Host Daemon, JSON)",
      copyCount: 10,
      totalBytesTouchedMultiplier: 12.67,
      stages: [
        ...baseChromeStages,
        { stage: "3. Base64 encode in Chrome", description: "+33.3% expansion", multiplierVsDecoded: 1.33 },
        {
          stage: "4. Chrome -> Daemon socket",
          description: "Loopback/pipe copy into daemon",
          multiplierVsDecoded: 1.33,
        },
        {
          stage: "5. Daemon WS re-frame -> Router",
          description: "Daemon frame buffer + socket transfer",
          multiplierVsDecoded: 2.67,
        },
        {
          stage: "6. Router WS re-frame -> Client",
          description: "Router frame buffer + socket transfer",
          multiplierVsDecoded: 2.67,
        },
        {
          stage: "7. Client WS read + JSON.parse",
          description: "JSON parse + base64 string allocation",
          multiplierVsDecoded: 2.67,
        },
        {
          stage: "8. Client base64 decode",
          description: "Recover raw image bytes",
          multiplierVsDecoded: 1.0,
        },
      ],
    },
    {
      topology: "Direct CBOR Pipe or Binary WS Frame (no base64, no JSON)",
      copyCount: 4,
      totalBytesTouchedMultiplier: 4.0,
      stages: [
        ...baseChromeStages,
        {
          stage: "3. Binary envelope write (pipe/WS)",
          description: "Raw bytes written once to kernel pipe/socket (0% base64 bloat)",
          multiplierVsDecoded: 1.0,
        },
        {
          stage: "4. Client binary read",
          description: "Zero-decode Uint8Array slice directly usable as JPEG/PNG/WebP",
          multiplierVsDecoded: 1.0,
        },
      ],
    },
  ];
}

export async function runMediaBench(): Promise<MediaBenchResult> {
  const loadAvgStart = loadavg().map(r2);
  const html = buildVisualFixtureHtml();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  const url = `http://127.0.0.1:${server.port}/`;
  const screenshots: ScreenshotRow[] = [];
  const screencasts: ScreencastRow[] = [];

  try {
    // 1. WebSocket JSON screenshots & screencasts
    const chrome = await launchRawChrome({ transport: "ws" });
    try {
      const wsUrl = chrome.wsUrl;
      if (!wsUrl) throw new Error("Missing WS URL");
      const cdp = await MultiSessionWsCdp.connect(wsUrl);
      try {
        const targets = await cdp.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
          "Target.getTargets",
        );
        const pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
        if (!pageId) throw new Error("No page target");
        const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: pageId,
          flatten: true,
        });
        const sid = attached.sessionId;
        await cdp.send("Page.enable", undefined, sid);
        await cdp.send(
          "Emulation.setDeviceMetricsOverride",
          { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
          sid,
        );
        const loaded = cdp.waitForEvent("Page.loadEventFired", sid, 15_000);
        await cdp.send("Page.navigate", { url }, sid);
        await loaded;
        await Bun.sleep(250);

        const configs: ReadonlyArray<{ format: "png" | "jpeg" | "webp"; quality: number | null }> = [
          { format: "png", quality: null },
          { format: "jpeg", quality: 80 },
          { format: "jpeg", quality: 60 },
          { format: "webp", quality: 80 },
        ];
        const shotN = 40;

        for (const cfg of configs) {
          const params: Record<string, unknown> = { format: cfg.format };
          if (cfg.quality !== null) params.quality = cfg.quality;
          // Warmup
          for (let w = 0; w < 3; w++) await cdp.send("Page.captureScreenshot", params, sid);

          const latencies: number[] = [];
          const decodedSizes: number[] = [];
          const wireSizes: number[] = [];
          const tAll = performance.now();

          for (let i = 0; i < shotN; i++) {
            const w0 = cdp.stats().rxBytes;
            const t0 = performance.now();
            const res = await cdp.send<{ data?: string }>("Page.captureScreenshot", params, sid);
            latencies.push(performance.now() - t0);
            const w1 = cdp.stats().rxBytes;
            wireSizes.push(w1 - w0);
            const decoded = Buffer.from(res.data ?? "", "base64").length;
            decodedSizes.push(decoded);
          }
          const elapsedS = (performance.now() - tAll) / 1000;
          decodedSizes.sort((a, b) => a - b);
          wireSizes.sort((a, b) => a - b);
          const decP50 = decodedSizes[Math.floor(decodedSizes.length * 0.5)] ?? 0;
          const wireP50 = wireSizes[Math.floor(wireSizes.length * 0.5)] ?? 0;

          screenshots.push({
            transport: "ws-json",
            format: cfg.format,
            quality: cfg.quality,
            n: shotN,
            latency: summarizeLatencies(latencies),
            decodedBytesP50: decP50,
            wireRxBytesP50: wireP50,
            wireOverheadPct: decP50 > 0 ? r2(((wireP50 - decP50) / decP50) * 100) : 0,
            maxFps: r2(shotN / elapsedS),
          });
        }

        // Start continuous rAF animation for screencast measurement
        await cdp.send("Runtime.evaluate", { expression: "window.__startAnim()" }, sid);

        const castConfigs: ReadonlyArray<{ format: "jpeg" | "png"; quality: number | null }> = [
          { format: "jpeg", quality: 75 },
          { format: "jpeg", quality: 50 },
          { format: "png", quality: null },
        ];
        const castDurationMs = 4_000;

        for (const cfg of castConfigs) {
          const decodedArr: number[] = [];
          const wireArr: number[] = [];
          const interFrameMs: number[] = [];
          let lastFrameAt: number | null = null;
          let lastRxBytes = cdp.stats().rxBytes;

          const off = cdp.onEvent("Page.screencastFrame", (params, eventSid) => {
            if (eventSid && eventSid !== sid) return;
            const now = performance.now();
            if (lastFrameAt !== null) interFrameMs.push(now - lastFrameAt);
            lastFrameAt = now;
            const curRx = cdp.stats().rxBytes;
            wireArr.push(Math.max(0, curRx - lastRxBytes));
            lastRxBytes = curRx;
            const b64 = typeof params.data === "string" ? params.data : "";
            decodedArr.push(Buffer.from(b64, "base64").length);
            const sessionIdNum = typeof params.sessionId === "number" ? params.sessionId : 0;
            void cdp.send("Page.screencastFrameAck", { sessionId: sessionIdNum }, sid).catch(() => {});
          });

          const startParams: Record<string, unknown> = {
            format: cfg.format,
            maxWidth: 1280,
            maxHeight: 720,
            everyNthFrame: 1,
          };
          if (cfg.quality !== null) startParams.quality = cfg.quality;

          const wireStart = cdp.stats().rxBytes;
          const t0 = performance.now();
          await cdp.send("Page.startScreencast", startParams, sid);
          await Bun.sleep(castDurationMs);
          await cdp.send("Page.stopScreencast", undefined, sid);
          const actualMs = performance.now() - t0;
          const wireTotal = cdp.stats().rxBytes - wireStart;
          off();
          await Bun.sleep(150);

          const sortedDec = [...decodedArr].sort((a, b) => a - b);
          const sortedWire = [...wireArr].sort((a, b) => a - b);
          const totalDecoded = decodedArr.reduce((a, b) => a + b, 0);
          const decP50 = sortedDec[Math.floor(sortedDec.length * 0.5)] ?? 0;
          const decP99 =
            sortedDec[Math.min(sortedDec.length - 1, Math.ceil(sortedDec.length * 0.99) - 1)] ?? 0;
          const wireP50 = sortedWire[Math.floor(sortedWire.length * 0.5)] ?? 0;

          screencasts.push({
            format: cfg.format,
            quality: cfg.quality,
            durationMs: r2(actualMs),
            framesReceived: decodedArr.length,
            deliveredFps: r2(decodedArr.length / (actualMs / 1000)),
            interFrameLatency: summarizeLatencies(interFrameMs),
            decodedBytesP50: decP50,
            decodedBytesP99: decP99,
            wireBytesP50: wireP50,
            sustainedWireMiBPerSec: r2(wireTotal / (1024 * 1024) / (actualMs / 1000)),
            sustainedDecodedMiBPerSec: r2(totalDecoded / (1024 * 1024) / (actualMs / 1000)),
          });
        }
      } finally {
        await cdp.close();
      }
    } finally {
      await chrome.close();
    }

    // 2. Compare JPEG q=80 screenshot over CBOR pipe (raw binary vs base64!)
    const cborChrome = await launchRawChrome({ transport: "pipe-cbor" });
    try {
      const pipe = cborChrome.pipeClient;
      if (!pipe) throw new Error("Missing pipe client");
      const targets = await pipe.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
        "Target.getTargets",
      );
      const pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
      if (!pageId) throw new Error("No page target");
      const attached = await pipe.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: pageId,
        flatten: true,
      });
      const sid = attached.sessionId;
      await pipe.send("Page.enable", undefined, sid);
      await pipe.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
        sid,
      );
      const loaded = pipe.waitForEvent("Page.loadEventFired", 15_000);
      await pipe.send("Page.navigate", { url }, sid);
      await loaded;
      await Bun.sleep(250);

      for (let w = 0; w < 3; w++) {
        await pipe.send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, sid);
      }
      const shotN = 40;
      const latencies: number[] = [];
      const decodedSizes: number[] = [];
      const wireSizes: number[] = [];
      const tAll = performance.now();
      for (let i = 0; i < shotN; i++) {
        const w0 = pipe.stats().rxBytes;
        const t0 = performance.now();
        const res = await pipe.send<{ data?: unknown }>(
          "Page.captureScreenshot",
          { format: "jpeg", quality: 80 },
          sid,
        );
        latencies.push(performance.now() - t0);
        wireSizes.push(pipe.stats().rxBytes - w0);
        const decoded =
          res.data instanceof Uint8Array
            ? res.data.length
            : typeof res.data === "string"
              ? Buffer.from(res.data, "base64").length
              : 0;
        decodedSizes.push(decoded);
      }
      const elapsedS = (performance.now() - tAll) / 1000;
      decodedSizes.sort((a, b) => a - b);
      wireSizes.sort((a, b) => a - b);
      const decP50 = decodedSizes[Math.floor(decodedSizes.length * 0.5)] ?? 0;
      const wireP50 = wireSizes[Math.floor(wireSizes.length * 0.5)] ?? 0;
      screenshots.push({
        transport: "pipe-cbor",
        format: "jpeg",
        quality: 80,
        n: shotN,
        latency: summarizeLatencies(latencies),
        decodedBytesP50: decP50,
        wireRxBytesP50: wireP50,
        wireOverheadPct: decP50 > 0 ? r2(((wireP50 - decP50) / decP50) * 100) : 0,
        maxFps: r2(shotN / elapsedS),
      });
    } finally {
      await cborChrome.close();
    }
  } finally {
    server.stop(true);
  }

  // Reference kib helper usage kept clean
  void kib;

  return {
    loadAvgStart,
    loadAvgEnd: loadavg().map(r2),
    method:
      "Local deterministic 1280x720 dashboard fixture (canvas chart + cards + table + rAF ticker) served over loopback. `Page.captureScreenshot` n=40 per format (PNG, JPEG q80/q60, WebP q80 over WS-JSON, plus JPEG q80 over CBOR pipe); `Page.startScreencast` 4s continuous rAF capture acking every frame.",
    viewport: { width: 1280, height: 720 },
    screenshots,
    screencasts,
    copyCountModels: buildCopyCountModels(),
  };
}
