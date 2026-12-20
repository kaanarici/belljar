// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import type { LatencySummary } from "../../arch-suite/src/adapter.ts";
import { r2, r3, summarizeLatencies } from "../../arch-suite/src/metrics.ts";
import { launchRawChrome } from "./chrome.ts";
import { MultiSessionWsCdp } from "./ws-cdp.ts";

export interface TransportRttRow {
  readonly transport: string;
  readonly command: string;
  readonly n: number;
  readonly latency: LatencySummary;
  readonly throughputOpsPerSec: number;
  readonly txBytesPerOp: number;
  readonly rxBytesPerOp: number;
  readonly note?: string;
}

export interface CdpTransportResult {
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd: readonly number[];
  readonly method: string;
  readonly rows: readonly TransportRttRow[];
}

const WARMUP = 50;
const SAMPLES = 1_000;

export async function runCdpTransportBench(): Promise<CdpTransportResult> {
  const loadAvgStart = loadavg().map(r2);
  const rows: TransportRttRow[] = [];

  // 1. Pipe JSON (Browser.getVersion + Runtime.evaluate)
  {
    const chrome = await launchRawChrome({ transport: "pipe-json" });
    try {
      const pipe = chrome.pipeClient;
      if (!pipe) throw new Error("Missing pipe client");

      // Browser-process-only trivial command
      for (let i = 0; i < WARMUP; i++) await pipe.send("Browser.getVersion");
      const s0 = pipe.stats();
      const bSamples: number[] = [];
      const bt0 = performance.now();
      for (let i = 0; i < SAMPLES; i++) {
        const t0 = performance.now();
        await pipe.send("Browser.getVersion");
        bSamples.push(performance.now() - t0);
      }
      const bElapsedS = (performance.now() - bt0) / 1000;
      const s1 = pipe.stats();
      rows.push({
        transport: "pipe-json",
        command: "Browser.getVersion",
        n: SAMPLES,
        latency: summarizeLatencies(bSamples),
        throughputOpsPerSec: r2(SAMPLES / bElapsedS),
        txBytesPerOp: r2((s1.txBytes - s0.txBytes) / SAMPLES),
        rxBytesPerOp: r2((s1.rxBytes - s0.rxBytes) / SAMPLES),
      });

      // Attach to page target for renderer-round-trip Runtime.evaluate("1+1")
      const targets = await pipe.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
        "Target.getTargets",
      );
      const pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
      if (!pageId) throw new Error("No page target");
      const attached = await pipe.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: pageId,
        flatten: true,
      });

      for (let i = 0; i < WARMUP; i++) {
        await pipe.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, attached.sessionId);
      }
      const r0 = pipe.stats();
      const rSamples: number[] = [];
      const rt0 = performance.now();
      for (let i = 0; i < SAMPLES; i++) {
        const t0 = performance.now();
        await pipe.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, attached.sessionId);
        rSamples.push(performance.now() - t0);
      }
      const rElapsedS = (performance.now() - rt0) / 1000;
      const r1 = pipe.stats();
      rows.push({
        transport: "pipe-json",
        command: "Runtime.evaluate(1+1)",
        n: SAMPLES,
        latency: summarizeLatencies(rSamples),
        throughputOpsPerSec: r2(SAMPLES / rElapsedS),
        txBytesPerOp: r2((r1.txBytes - r0.txBytes) / SAMPLES),
        rxBytesPerOp: r2((r1.rxBytes - r0.rxBytes) / SAMPLES),
      });
    } finally {
      await chrome.close();
    }
  }

  // 2. Pipe CBOR (Browser.getVersion + Runtime.evaluate)
  {
    const chrome = await launchRawChrome({ transport: "pipe-cbor" });
    try {
      const pipe = chrome.pipeClient;
      if (!pipe) throw new Error("Missing pipe client");

      for (let i = 0; i < WARMUP; i++) await pipe.send("Browser.getVersion");
      const s0 = pipe.stats();
      const bSamples: number[] = [];
      const bt0 = performance.now();
      for (let i = 0; i < SAMPLES; i++) {
        const t0 = performance.now();
        await pipe.send("Browser.getVersion");
        bSamples.push(performance.now() - t0);
      }
      const bElapsedS = (performance.now() - bt0) / 1000;
      const s1 = pipe.stats();
      rows.push({
        transport: "pipe-cbor",
        command: "Browser.getVersion",
        n: SAMPLES,
        latency: summarizeLatencies(bSamples),
        throughputOpsPerSec: r2(SAMPLES / bElapsedS),
        txBytesPerOp: r2((s1.txBytes - s0.txBytes) / SAMPLES),
        rxBytesPerOp: r2((s1.rxBytes - s0.rxBytes) / SAMPLES),
      });

      const targets = await pipe.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
        "Target.getTargets",
      );
      const pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
      if (!pageId) throw new Error("No page target");
      const attached = await pipe.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: pageId,
        flatten: true,
      });

      for (let i = 0; i < WARMUP; i++) {
        await pipe.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, attached.sessionId);
      }
      const r0 = pipe.stats();
      const rSamples: number[] = [];
      const rt0 = performance.now();
      for (let i = 0; i < SAMPLES; i++) {
        const t0 = performance.now();
        await pipe.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, attached.sessionId);
        rSamples.push(performance.now() - t0);
      }
      const rElapsedS = (performance.now() - rt0) / 1000;
      const r1 = pipe.stats();
      rows.push({
        transport: "pipe-cbor",
        command: "Runtime.evaluate(1+1)",
        n: SAMPLES,
        latency: summarizeLatencies(rSamples),
        throughputOpsPerSec: r2(SAMPLES / rElapsedS),
        txBytesPerOp: r2((r1.txBytes - r0.txBytes) / SAMPLES),
        rxBytesPerOp: r2((r1.rxBytes - r0.rxBytes) / SAMPLES),
      });
    } finally {
      await chrome.close();
    }
  }

  // 3. Direct WebSocket (ws://127.0.0.1) + In-browser Extension Service Worker & Extension Page
  const extRoot = mkdtempSync(join(tmpdir(), "belljar-ext-"));
  const extDir = join(extRoot, "ext");
  mkdirSync(extDir);
  writeFileSync(
    join(extDir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "cdp-rtt-bench",
      version: "0.1",
      permissions: ["debugger", "tabs"],
      background: { service_worker: "sw.js" },
    }),
  );
  const benchScript = `
    async function runDebuggerRtt(warmup, n) {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => t.url === "about:blank") || tabs[0];
      const target = { tabId: tab.id };
      await chrome.debugger.attach(target, "1.3");
      try {
        for (let i = 0; i < warmup; i++) {
          await chrome.debugger.sendCommand(target, "Runtime.evaluate", { expression: "1+1", returnByValue: true });
        }
        const samples = new Array(n);
        const tStart = performance.now();
        for (let i = 0; i < n; i++) {
          const t0 = performance.now();
          await chrome.debugger.sendCommand(target, "Runtime.evaluate", { expression: "1+1", returnByValue: true });
          samples[i] = performance.now() - t0;
        }
        const totalMs = performance.now() - tStart;
        return { samples, totalMs };
      } finally {
        await chrome.debugger.detach(target);
      }
    }
    globalThis.__runDebuggerRtt = runDebuggerRtt;
  `;
  writeFileSync(join(extDir, "sw.js"), benchScript);
  writeFileSync(join(extDir, "page.html"), "<!doctype html><script src='page.js'></script>");
  writeFileSync(join(extDir, "page.js"), benchScript);

  const chrome = await launchRawChrome({
    transport: "ws",
    enableUnsafeExtensionDebugging: true,
  });
  try {
    const wsUrl = chrome.wsUrl;
    if (!wsUrl) throw new Error("Missing WS URL");
    const cdp = await MultiSessionWsCdp.connect(wsUrl);
    try {
      // 3a. Direct WS Browser.getVersion
      for (let i = 0; i < WARMUP; i++) await cdp.send("Browser.getVersion");
      const s0 = cdp.stats();
      const bSamples: number[] = [];
      const bt0 = performance.now();
      for (let i = 0; i < SAMPLES; i++) {
        const t0 = performance.now();
        await cdp.send("Browser.getVersion");
        bSamples.push(performance.now() - t0);
      }
      const bElapsedS = (performance.now() - bt0) / 1000;
      const s1 = cdp.stats();
      rows.push({
        transport: "websocket-direct",
        command: "Browser.getVersion",
        n: SAMPLES,
        latency: summarizeLatencies(bSamples),
        throughputOpsPerSec: r2(SAMPLES / bElapsedS),
        txBytesPerOp: r2((s1.txBytes - s0.txBytes) / SAMPLES),
        rxBytesPerOp: r2((s1.rxBytes - s0.rxBytes) / SAMPLES),
      });

      // 3b. Direct WS Runtime.evaluate(1+1)
      const targets = await cdp.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
        "Target.getTargets",
      );
      const pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
      if (!pageId) throw new Error("No page target");
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: pageId,
        flatten: true,
      });

      for (let i = 0; i < WARMUP; i++) {
        await cdp.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, attached.sessionId);
      }
      const r0 = cdp.stats();
      const rSamples: number[] = [];
      const rt0 = performance.now();
      for (let i = 0; i < SAMPLES; i++) {
        const t0 = performance.now();
        await cdp.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, attached.sessionId);
        rSamples.push(performance.now() - t0);
      }
      const rElapsedS = (performance.now() - rt0) / 1000;
      const r1 = cdp.stats();
      rows.push({
        transport: "websocket-direct",
        command: "Runtime.evaluate(1+1)",
        n: SAMPLES,
        latency: summarizeLatencies(rSamples),
        throughputOpsPerSec: r2(SAMPLES / rElapsedS),
        txBytesPerOp: r2((r1.txBytes - r0.txBytes) / SAMPLES),
        rxBytesPerOp: r2((r1.rxBytes - r0.rxBytes) / SAMPLES),
      });

      // Detach our external WS session from page target before extension attaches chrome.debugger
      await cdp.send("Target.detachFromTarget", { sessionId: attached.sessionId });

      // 4. In-browser Extension Page & Service Worker (chrome.debugger.sendCommand)
      const loadedExt = await cdp.send<{ id: string }>("Extensions.loadUnpacked", { path: extDir });
      const extPage = await cdp.send<{ targetId: string }>("Target.createTarget", {
        url: `chrome-extension://${loadedExt.id}/page.html`,
      });
      const extPageAttach = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: extPage.targetId,
        flatten: true,
      });
      await Bun.sleep(400);

      const pageBench = await cdp.send<{
        result?: { value?: { samples: number[]; totalMs: number } };
      }>(
        "Runtime.evaluate",
        {
          expression: `globalThis.__runDebuggerRtt(${WARMUP}, ${SAMPLES})`,
          awaitPromise: true,
          returnByValue: true,
        },
        extPageAttach.sessionId,
        30_000,
      );
      const pVal = pageBench.result?.value;
      if (pVal) {
        rows.push({
          transport: "in-browser-extension-page",
          command: "chrome.debugger Runtime.evaluate(1+1)",
          n: pVal.samples.length,
          latency: summarizeLatencies(pVal.samples),
          throughputOpsPerSec: r2(pVal.samples.length / (pVal.totalMs / 1000)),
          txBytesPerOp: 0,
          rxBytesPerOp: 0,
          note: `in-Chrome Mojo IPC (no socket); performance.now() coarsened to 0.1ms; amortized mean=${r3(pVal.totalMs / pVal.samples.length)}ms`,
        });
      }

      // Extension Service Worker
      const allTargets = await cdp.send<{
        targetInfos?: Array<{ targetId: string; type: string; url: string }>;
      }>("Target.getTargets");
      const swTarget = allTargets.targetInfos?.find(
        (t) => t.type === "service_worker" && t.url.includes(loadedExt.id),
      );
      if (swTarget) {
        const swAttach = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: swTarget.targetId,
          flatten: true,
        });
        const swBench = await cdp.send<{
          result?: { value?: { samples: number[]; totalMs: number } };
        }>(
          "Runtime.evaluate",
          {
            expression: `globalThis.__runDebuggerRtt(${WARMUP}, ${SAMPLES})`,
            awaitPromise: true,
            returnByValue: true,
          },
          swAttach.sessionId,
          30_000,
        );
        const swVal = swBench.result?.value;
        if (swVal) {
          rows.push({
            transport: "in-browser-extension-sw",
            command: "chrome.debugger Runtime.evaluate(1+1)",
            n: swVal.samples.length,
            latency: summarizeLatencies(swVal.samples),
            throughputOpsPerSec: r2(swVal.samples.length / (swVal.totalMs / 1000)),
            txBytesPerOp: 0,
            rxBytesPerOp: 0,
            note: `MV3 service worker Mojo IPC; performance.now() coarsened to 0.1ms; amortized mean=${r3(swVal.totalMs / swVal.samples.length)}ms`,
          });
        }
      }
    } finally {
      await cdp.close();
    }
  } finally {
    await chrome.close();
    rmSync(extRoot, { recursive: true, force: true });
  }

  return {
    loadAvgStart,
    loadAvgEnd: loadavg().map(r2),
    method:
      "n=1000 sequential round-trips after 50 warmups per transport against raw Chrome (`--headless=new --use-mock-keychain`, temp HOME). Compares stdio pipe (JSON and CBOR), direct loopback WebSocket, and in-browser MV3 extension page & service worker via `chrome.debugger.sendCommand`.",
    rows,
  };
}
