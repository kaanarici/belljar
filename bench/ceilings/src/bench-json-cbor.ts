// SPDX-License-Identifier: Apache-2.0
import { loadavg } from "node:os";
import type { LatencySummary } from "../../arch-suite/src/adapter.ts";
import type { LocalFixtureServer } from "../../arch-suite/src/fixtures.ts";
import { r2, r3, summarizeLatencies } from "../../arch-suite/src/metrics.ts";
import { decodeCdpCbor, encodeCdpCbor } from "./cbor.ts";
import { launchRawChrome } from "./chrome.ts";
import { listProcessTree } from "./footprint.ts";
import type { PipeCdpClient, PipeEncoding } from "./pipe-cdp.ts";

export interface RateProfileRow {
  readonly encoding: PipeEncoding;
  readonly payloadKind: "small_eval" | "medium_4k_obj" | "screenshot_jpeg80";
  readonly targetRateMsgPerSec: number | "unpaced";
  readonly n: number;
  readonly achievedRateMsgPerSec: number;
  readonly latency: LatencySummary;
  readonly txBytesPerMsg: number;
  readonly rxBytesPerMsg: number;
  readonly driverCpuMsPer1k: number;
  readonly chromeCpuMsPer1k: number;
  readonly binaryFieldType?: string;
}

export interface CodecMicroRow {
  readonly codec: "json" | "cbor_js";
  readonly payloadKind: "small_eval" | "medium_4k_obj";
  readonly n: number;
  readonly wireBytes: number;
  readonly roundTripLatencyUs: { readonly p50: number; readonly p99: number };
}

export interface JsonVsCborResult {
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd: readonly number[];
  readonly method: string;
  readonly rows: readonly RateProfileRow[];
  readonly codecMicro: readonly CodecMicroRow[];
}

function sumTreeCpuMs(rootPid: number): number {
  let total = 0;
  for (const p of listProcessTree(rootPid)) total += p.cpuMs;
  return total;
}

async function waitUntil(targetMs: number): Promise<void> {
  for (;;) {
    const remaining = targetMs - performance.now();
    if (remaining <= 0) return;
    if (remaining >= 1.5) {
      await Bun.sleep(Math.floor(remaining));
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

async function runPacedRate(
  pipe: PipeCdpClient,
  chromePid: number,
  sessionId: string,
  targetRate: number | "unpaced",
  n: number,
  expression: string,
  payloadKind: "small_eval" | "medium_4k_obj",
): Promise<RateProfileRow> {
  // Warmup
  for (let i = 0; i < 20; i++) {
    await pipe.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
  }

  const samples: number[] = [];
  const wireBefore = pipe.stats();
  const cpuBefore = process.cpuUsage();
  const chromeCpuBefore = sumTreeCpuMs(chromePid);
  const tStart = performance.now();

  if (targetRate === "unpaced") {
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      await pipe.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
      samples.push(performance.now() - t0);
    }
  } else {
    const intervalMs = 1_000 / targetRate;
    for (let i = 0; i < n; i++) {
      const due = tStart + i * intervalMs;
      if (i > 0) await waitUntil(due);
      const sendAt = performance.now();
      await pipe.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
      samples.push(performance.now() - sendAt);
    }
  }

  const elapsedS = (performance.now() - tStart) / 1000;
  const cpuDelta = process.cpuUsage(cpuBefore);
  const chromeCpuAfter = sumTreeCpuMs(chromePid);
  const wireAfter = pipe.stats();

  const driverCpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
  const chromeCpuDelta = Math.max(0, chromeCpuAfter - chromeCpuBefore);

  return {
    encoding: pipe.encoding,
    payloadKind,
    targetRateMsgPerSec: targetRate,
    n: samples.length,
    achievedRateMsgPerSec: r2(samples.length / elapsedS),
    latency: summarizeLatencies(samples),
    txBytesPerMsg: r2((wireAfter.txBytes - wireBefore.txBytes) / n),
    rxBytesPerMsg: r2((wireAfter.rxBytes - wireBefore.rxBytes) / n),
    driverCpuMsPer1k: r2((driverCpuMs / n) * 1000),
    chromeCpuMsPer1k: r2((chromeCpuDelta / n) * 1000),
  };
}

function runCodecMicroBench(): CodecMicroRow[] {
  const smallMsg: Record<string, unknown> = {
    id: 42,
    sessionId: "ABCDEF0123456789ABCDEF0123456789",
    result: { result: { type: "number", value: 2, description: "2" } },
  };
  const items = Array.from({ length: 48 }, (_, i) => ({
    id: i + 1,
    sku: `SKU-${String(i + 1).padStart(5, "0")}`,
    price: 1299 + i * 17,
    stock: 40 + (i % 15),
    tags: ["tier-1", "region-2"],
  }));
  const medMsg: Record<string, unknown> = {
    id: 43,
    sessionId: "ABCDEF0123456789ABCDEF0123456789",
    result: { result: { type: "object", value: { items } } },
  };

  const out: CodecMicroRow[] = [];
  const n = 2_000;

  for (const [kind, obj] of [
    ["small_eval", smallMsg],
    ["medium_4k_obj", medMsg],
  ] as const) {
    // JSON
    let jsonLen = 0;
    const jsonSamplesUs: number[] = [];
    for (let i = 0; i < 100; i++) JSON.parse(JSON.stringify(obj));
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const s = JSON.stringify(obj);
      jsonLen = Buffer.byteLength(s, "utf8") + 1;
      JSON.parse(s);
      jsonSamplesUs.push((performance.now() - t0) * 1000);
    }
    const jSum = summarizeLatencies(jsonSamplesUs);
    out.push({
      codec: "json",
      payloadKind: kind,
      n,
      wireBytes: jsonLen,
      roundTripLatencyUs: { p50: r3(jSum.p50Ms), p99: r3(jSum.p99Ms) },
    });

    // CBOR (pure JS implementation)
    let cborLen = 0;
    const cborSamplesUs: number[] = [];
    for (let i = 0; i < 100; i++) decodeCdpCbor(encodeCdpCbor(obj));
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const b = encodeCdpCbor(obj);
      cborLen = b.length;
      decodeCdpCbor(b);
      cborSamplesUs.push((performance.now() - t0) * 1000);
    }
    const cSum = summarizeLatencies(cborSamplesUs);
    out.push({
      codec: "cbor_js",
      payloadKind: kind,
      n,
      wireBytes: cborLen,
      roundTripLatencyUs: { p50: r3(cSum.p50Ms), p99: r3(cSum.p99Ms) },
    });
  }

  return out;
}

export async function runJsonVsCborBench(fixture: LocalFixtureServer): Promise<JsonVsCborResult> {
  const loadAvgStart = loadavg().map(r2);
  const rows: RateProfileRow[] = [];

  const smallExpr = "1+1";
  const mediumExpr =
    "(() => { const a = []; for (let i = 0; i < 48; i++) a.push({ id: i, sku: 'SKU-' + i, price: 1000 + i * 17, stock: i % 50, tags: ['tier-1', 'region-2'] }); return { items: a }; })()";

  for (const mode of ["pipe-json", "pipe-cbor"] as const) {
    const chrome = await launchRawChrome({ transport: mode });
    try {
      const pipe = chrome.pipeClient;
      if (!pipe) throw new Error("Missing pipe client");

      const targets = await pipe.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
        "Target.getTargets",
      );
      const pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
      if (!pageId) throw new Error("Missing page target");
      const attached = await pipe.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: pageId,
        flatten: true,
      });
      await pipe.send("Page.enable", undefined, attached.sessionId);
      const loaded = pipe.waitForEvent("Page.loadEventFired", 15_000);
      await pipe.send("Page.navigate", { url: `${fixture.origin}/flow?sid=cbor&page=1` }, attached.sessionId);
      await loaded;

      // 1 msg/s (n=15)
      rows.push(await runPacedRate(pipe, chrome.pid, attached.sessionId, 1, 15, smallExpr, "small_eval"));
      // 100 msg/s (n=300)
      rows.push(await runPacedRate(pipe, chrome.pid, attached.sessionId, 100, 300, smallExpr, "small_eval"));
      // 1000 msg/s (n=2000)
      rows.push(
        await runPacedRate(pipe, chrome.pid, attached.sessionId, 1000, 2000, smallExpr, "small_eval"),
      );
      // 1000 msg/s medium ~4 KiB object payload (n=1000)
      rows.push(
        await runPacedRate(pipe, chrome.pid, attached.sessionId, 1000, 1000, mediumExpr, "medium_4k_obj"),
      );
      // Unpaced max sequential small (n=1000)
      rows.push(
        await runPacedRate(pipe, chrome.pid, attached.sessionId, "unpaced", 1000, smallExpr, "small_eval"),
      );

      // Binary payload check: Page.captureScreenshot (jpeg q=80, n=25)
      for (let w = 0; w < 3; w++) {
        await pipe.send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, attached.sessionId);
      }
      const sw0 = pipe.stats();
      const sc0 = process.cpuUsage();
      const ch0 = sumTreeCpuMs(chrome.pid);
      const sSamples: number[] = [];
      let binaryFieldType = "unknown";
      const st0 = performance.now();
      const shotN = 25;
      for (let i = 0; i < shotN; i++) {
        const t0 = performance.now();
        const res = await pipe.send<{ data?: unknown }>(
          "Page.captureScreenshot",
          { format: "jpeg", quality: 80 },
          attached.sessionId,
        );
        sSamples.push(performance.now() - t0);
        if (i === 0) {
          binaryFieldType =
            res.data instanceof Uint8Array
              ? "cbor_byte_string(raw_binary)"
              : typeof res.data === "string"
                ? "base64_string"
                : typeof res.data;
        }
      }
      const sElapsed = (performance.now() - st0) / 1000;
      const scDelta = process.cpuUsage(sc0);
      const ch1 = sumTreeCpuMs(chrome.pid);
      const sw1 = pipe.stats();
      rows.push({
        encoding: pipe.encoding,
        payloadKind: "screenshot_jpeg80",
        targetRateMsgPerSec: "unpaced",
        n: shotN,
        achievedRateMsgPerSec: r2(shotN / sElapsed),
        latency: summarizeLatencies(sSamples),
        txBytesPerMsg: r2((sw1.txBytes - sw0.txBytes) / shotN),
        rxBytesPerMsg: r2((sw1.rxBytes - sw0.rxBytes) / shotN),
        driverCpuMsPer1k: r2(((scDelta.user + scDelta.system) / 1000 / shotN) * 1000),
        chromeCpuMsPer1k: r2((Math.max(0, ch1 - ch0) / shotN) * 1000),
        binaryFieldType,
      });
    } finally {
      await chrome.close();
    }
  }

  return {
    loadAvgStart,
    loadAvgEnd: loadavg().map(r2),
    method:
      "Raw Chrome stdio pipe (`--remote-debugging-pipe` JSON vs `--remote-debugging-pipe=cbor` CBOR) paced at 1 msg/s (n=15), 100 msg/s (n=300), 1000 msg/s (n=2000 small, n=1000 medium 4 KiB object), unpaced sequential (n=1000), and binary `Page.captureScreenshot` (n=25). Also micro-benchmarks codec round-trip cost in JS.",
    rows,
    codecMicro: runCodecMicroBench(),
  };
}
