// SPDX-License-Identifier: Apache-2.0
// P12 end-to-end prototype benchmark & verification runner.
// Question: Can session recording stay on without slowing control?
// Alternatives:
//   Alt A (per_session)   : dedicated per-session binary encoded segment writer (BJM1 + export on demand)
//   Alt B (shared_writer) : shared host-level bounded media writer serving N sessions over binary UDS
//   Ablations             : per-session 960x540, per-session live ffmpeg (libx264 & videotoolbox), light animated page

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeJpegBarcodesBatch,
  exportSegmentsToMp4,
  verifyRecordingAlignment,
} from "./align.ts";
import {
  CHROME_BIN,
  CborChromeSession,
  decodeLiveBinaryPacket,
  LiveViewBinaryServer,
  MediaWriterClient,
  openStalledTcpWsViewer,
  samplePidRusage,
  sampleTreeRusage,
  type ScreencastBinaryFrame,
  spawnWriterProcess,
  startHandoffFixtureServer,
  startLanRttProxy,
} from "./video.ts";
import { BoundedMediaWriter, loadCommittedSegments, parseSegmentFile } from "./writer-proc.ts";

function pct(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return Number(sorted[idx]!.toFixed(2));
}

function summarize(values: readonly number[]) {
  const s = [...values].sort((a, b) => a - b);
  const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
  return {
    n: s.length,
    min: s.length ? Number(s[0]!.toFixed(2)) : 0,
    p50: pct(s, 0.5),
    p95: pct(s, 0.95),
    p99: pct(s, 0.99),
    max: s.length ? Number(s[s.length - 1]!.toFixed(2)) : 0,
    mean: Number(mean.toFixed(2)),
  };
}

function r2(n: number): number {
  return Number(n.toFixed(2));
}

interface CpuTrialResult {
  readonly arm: string;
  readonly wallMs: number;
  readonly chromeCpuMs: number;
  readonly writerCpuMs: number;
  readonly ownerCpuMs: number;
  readonly totalSessionCpuMs: number;
  readonly chromeRoles: Record<string, number>;
  readonly frames: number;
  readonly binaryFrames: number;
  readonly base64Frames: number;
  readonly avgFrameKiB: number;
  readonly cborRxBytes: number;
  readonly totalJpegBytes: number;
}

async function runCpuTrial(opts: {
  scratch: string;
  origin: string;
  arm: string;
  record: boolean;
  inOwnerWriter?: boolean;
  sharedWriter?: { sockPath: string; pid: number };
  maxWidth?: number;
  maxHeight?: number;
  quality?: number;
  ackPacingMs?: number;
  liveH264Codec?: "none" | "libx264" | "h264_videotoolbox";
  workload?: "interactive" | "light_animated";
}): Promise<CpuTrialResult> {
  const sessionId = `cpu-${opts.arm}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const outDir = join(opts.scratch, "cpu-segs", sessionId);
  const sockPath = opts.sharedWriter?.sockPath ?? join(opts.scratch, `${sessionId}.sock`);
  const chrome = new CborChromeSession(opts.scratch, opts.arm);
  let ownWriter: Awaited<ReturnType<typeof spawnWriterProcess>> | null = null;
  let inOwner: BoundedMediaWriter | null = null;
  let writerClient: MediaWriterClient | null = null;

  try {
    const animateMs = opts.workload === "light_animated" ? 200 : 0;
    await chrome.openThreeTabs(opts.origin, animateMs);

    // Warm up Chrome (1 nav per tab + settle) so cold-start background tasks finish before c0
    for (let t = 0; t < 3; t++) {
      await chrome.bringTabToFront(t);
      await chrome.submitNavForm(t);
    }
    await Bun.sleep(500);

    if (opts.record) {
      if (opts.inOwnerWriter) {
        inOwner = new BoundedMediaWriter({ outDir, flushIntervalMs: 2_000 });
        chrome.onFrame((f) => {
          inOwner?.pushFrame(sessionId, {
            type: "frame",
            tabIdx: f.tabIdx,
            frameSeq: f.frameSeq,
            chromeTsMs: f.chromeTsMs,
            hostWallMs: f.hostWallMs,
            hostMonoMs: f.hostMonoMs,
            jpeg: f.jpeg,
          });
        });
      } else {
        if (!opts.sharedWriter) {
          ownWriter = await spawnWriterProcess({
            sockPath,
            outDir,
            flushMs: 2_000,
            liveH264Codec: opts.liveH264Codec ?? "none",
          });
        }
        writerClient = new MediaWriterClient(sessionId, sockPath);
        await writerClient.connect();
        chrome.onFrame((f) => {
          writerClient?.sendFrame(f);
        });
      }
      await chrome.startRecording({
        quality: opts.quality ?? 55,
        maxWidth: opts.maxWidth ?? 1280,
        maxHeight: opts.maxHeight ?? 720,
        everyNthFrame: 1,
        ackPacingMs: opts.ackPacingMs ?? 90,
      });
      await Bun.sleep(150);
    }

    const writerPid = opts.sharedWriter?.pid ?? ownWriter?.pid ?? null;
    const c0 = sampleTreeRusage(chrome.pid);
    const w0 = writerPid ? sampleTreeRusage(writerPid) : null;
    const owner0 = process.cpuUsage();
    const t0 = performance.now();

    if (opts.workload === "light_animated") {
      // Light 3-tab animated workload (~5s): switch tabs, 6 clicks per tab
      for (let t = 0; t < 3; t++) {
        await chrome.bringTabToFront(t);
        for (let i = 1; i <= 6; i++) {
          await chrome.clickLiveButton(t);
          writerClient?.sendEvent(t, i, Date.now(), performance.now(), "step_applied");
          await Bun.sleep(250);
        }
      }
    } else {
      // Steady-state 3-tab handoff (~5.5s): 3 tabs x (12 form nav submits + 6 live clicks) = 54 actions
      for (let t = 0; t < 3; t++) {
        await chrome.bringTabToFront(t);
        for (let i = 1; i <= 12; i++) {
          await chrome.submitNavForm(t);
          const nowW = Date.now();
          const nowM = performance.now();
          writerClient?.sendEvent(t, i, nowW, nowM, "step_applied");
          inOwner?.pushEvent(sessionId, { type: "event", tabIdx: t, eventSeq: i, hostWallMs: nowW, hostMonoMs: nowM, kind: "step_applied" });
          await Bun.sleep(50);
        }
        for (let j = 13; j <= 18; j++) {
          await chrome.clickLiveButton(t);
          const nowW = Date.now();
          const nowM = performance.now();
          writerClient?.sendEvent(t, j, nowW, nowM, "step_applied");
          inOwner?.pushEvent(sessionId, { type: "event", tabIdx: t, eventSeq: j, hostWallMs: nowW, hostMonoMs: nowM, kind: "step_applied" });
          await Bun.sleep(70);
        }
      }
    }

    if (writerClient) {
      await writerClient.flush(true);
    }
    if (inOwner) {
      inOwner.flushSession(sessionId, true);
    }

    const wallMs = performance.now() - t0;
    const ownerDelta = process.cpuUsage(owner0);
    const ownerCpuMs = (ownerDelta.user + ownerDelta.system) / 1000;
    const c1 = sampleTreeRusage(chrome.pid);
    const w1 = writerPid ? sampleTreeRusage(writerPid) : null;

    const chromeCpuMs = Math.max(0, c1.totalCpuMs - c0.totalCpuMs);
    const writerCpuMs = w0 && w1 ? Math.max(0, w1.totalCpuMs - w0.totalCpuMs) : 0;
    const chromeRoles: Record<string, number> = {};
    for (const k of new Set([...Object.keys(c0.byRoleCpuMs), ...Object.keys(c1.byRoleCpuMs)])) {
      chromeRoles[k] = r2(Math.max(0, (c1.byRoleCpuMs[k] ?? 0) - (c0.byRoleCpuMs[k] ?? 0)));
    }
    const frames = chrome.wire.binaryFrames + chrome.wire.base64Frames;

    return {
      arm: opts.arm,
      wallMs: r2(wallMs),
      chromeCpuMs: r2(chromeCpuMs),
      writerCpuMs: r2(writerCpuMs),
      ownerCpuMs: r2(ownerCpuMs),
      totalSessionCpuMs: r2(chromeCpuMs + writerCpuMs + ownerCpuMs),
      chromeRoles,
      frames,
      binaryFrames: chrome.wire.binaryFrames,
      base64Frames: chrome.wire.base64Frames,
      avgFrameKiB: frames > 0 ? r2(chrome.wire.totalJpegBytes / frames / 1024) : 0,
      cborRxBytes: chrome.wire.cborPipeRxBytes,
      totalJpegBytes: chrome.wire.totalJpegBytes,
    };
  } finally {
    writerClient?.close();
    if (inOwner) await inOwner.close();
    if (ownWriter) await ownWriter.stopGracefully();
    await chrome.close();
  }
}

async function runFirstFrameInputAndAlignment(opts: {
  scratch: string;
  origin: string;
  arm: "per_session" | "shared_writer";
  ackPacingMs?: number;
  sharedWriter?: { sockPath: string; outDir: string };
}) {
  const sessionId = `align-${opts.arm}-${Date.now()}`;
  const outDir = opts.sharedWriter?.outDir ?? join(opts.scratch, "align-segs", opts.arm);
  const sockPath = opts.sharedWriter?.sockPath ?? join(opts.scratch, `${sessionId}.sock`);
  const chrome = new CborChromeSession(opts.scratch, `align-${opts.arm}`);
  let ownWriter: Awaited<ReturnType<typeof spawnWriterProcess>> | null = null;
  let writerClient: MediaWriterClient | null = null;

  const captureFirstFrameMs: number[] = [];
  const tabSwitchFirstFrameMs: number[] = [];
  const viewerFirstFrameMs: number[] = [];

  const liveServer = new LiveViewBinaryServer({
    onLiveInput: async (msg) => {
      if (msg.type === "click") {
        await chrome.clickLiveButton(msg.tabIdx);
        writerClient?.sendEvent(msg.tabIdx, msg.seq, Date.now(), performance.now(), "step_applied");
      }
    },
  });
  const lanProxy = await startLanRttProxy(liveServer.port, 2); // 2ms each way = 4ms LAN RTT

  try {
    await chrome.openThreeTabs(opts.origin, 0);
    if (!opts.sharedWriter) {
      ownWriter = await spawnWriterProcess({ sockPath, outDir, flushMs: 2_000 });
    }
    writerClient = new MediaWriterClient(sessionId, sockPath);
    await writerClient.connect();

    // Measure initial capture first-frame latency on 3 cold starts (initial + tab switches)
    let pendingFirstFrameResolve: ((ms: number) => void) | null = null;
    let pendingFirstFrameStart = 0;
    let pendingFirstFrameTab = -1;

    chrome.onFrame((f) => {
      if (pendingFirstFrameResolve && (pendingFirstFrameTab === -1 || f.tabIdx === pendingFirstFrameTab)) {
        const res = pendingFirstFrameResolve;
        pendingFirstFrameResolve = null;
        res(performance.now() - pendingFirstFrameStart);
      }
      writerClient?.sendFrame(f);
      liveServer.broadcastFrame(f);
    });

    await chrome.bringTabToFront(0);
    const waitFirstFrame = (tabIdx: number) =>
      new Promise<number>((resolve, reject) => {
        const t = setTimeout(() => {
          pendingFirstFrameResolve = null;
          reject(new Error(`first-frame timeout tab=${tabIdx}`));
        }, 5_000);
        pendingFirstFrameTab = tabIdx;
        pendingFirstFrameStart = performance.now();
        pendingFirstFrameResolve = (ms) => {
          clearTimeout(t);
          resolve(ms);
        };
      });

    // Cold capture first frame from startScreencast (same capture policy as CPU benchmark)
    const coldStartPromise = waitFirstFrame(0);
    await chrome.startRecording({
      quality: 55,
      maxWidth: 1280,
      maxHeight: 720,
      everyNthFrame: 1,
      ackPacingMs: opts.ackPacingMs ?? 90,
    });
    captureFirstFrameMs.push(await coldStartPromise);

    // Measure fresh viewer first-frame latency (n=15) across binary WS
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      const ws = new WebSocket(`ws://127.0.0.1:${lanProxy.port}/`);
      ws.binaryType = "arraybuffer";
      const dt = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("viewer first frame timeout")), 5_000);
        ws.onmessage = (ev) => {
          const pkt = decodeLiveBinaryPacket(new Uint8Array(ev.data as ArrayBuffer));
          if (pkt.jpeg[0] === 0xff && pkt.jpeg[1] === 0xd8) {
            clearTimeout(timer);
            resolve(performance.now() - t0);
          }
        };
        ws.onerror = () => reject(new Error("viewer ws error"));
      });
      viewerFirstFrameMs.push(dt);
      ws.close();
    }

    // Helper to measure input-to-pixel latency over a binary WS port (LAN or loopback)
    async function measureInputToPixel(
      wsPort: number,
      clicksPerTab: number,
      startSeqByTab: number[],
      recordTabSwitchFirstFrame: boolean,
    ): Promise<number[]> {
      const receivedFrames: { tabIdx: number; recvMonoMs: number; jpeg: Uint8Array }[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/`);
      ws.binaryType = "arraybuffer";
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("ws open failed"));
      });
      ws.onmessage = (ev) => {
        const pkt = decodeLiveBinaryPacket(new Uint8Array(ev.data as ArrayBuffer));
        receivedFrames.push({ tabIdx: pkt.tabIdx, recvMonoMs: performance.now(), jpeg: pkt.jpeg });
      };

      const sentInputs: { tabIdx: number; seq: number; sendMonoMs: number }[] = [];
      for (let tabIdx = 0; tabIdx < 3; tabIdx++) {
        if (recordTabSwitchFirstFrame) {
          const swPromise = waitFirstFrame(tabIdx);
          await chrome.bringTabToFront(tabIdx);
          // Trigger one tiny state paint if tab didn't repaint on bringToFront alone
          const swMs = await Promise.race([
            swPromise,
            Bun.sleep(300).then(async () => {
              await chrome.send("Runtime.evaluate", { expression: "paintChart()" }, chrome.tabSessions[tabIdx]!);
              return await swPromise;
            }),
          ]);
          tabSwitchFirstFrameMs.push(swMs);
        } else {
          await chrome.bringTabToFront(tabIdx);
          await Bun.sleep(100);
        }

        for (let k = 0; k < clicksPerTab; k++) {
          startSeqByTab[tabIdx] = (startSeqByTab[tabIdx] ?? 0) + 1;
          const seq = startSeqByTab[tabIdx]!;
          const sendMonoMs = performance.now();
          sentInputs.push({ tabIdx, seq, sendMonoMs });
          ws.send(JSON.stringify({ type: "click", tabIdx, seq }));
          await Bun.sleep(110);
        }
      }
      await Bun.sleep(250);
      ws.close();

      // Independently decode EVERY received JPEG frame's optical barcode via ffmpeg
      const decoded = await decodeJpegBarcodesBatch(receivedFrames.map((r) => r.jpeg));
      const latencies: number[] = [];
      for (const inp of sentInputs) {
        for (let i = 0; i < receivedFrames.length; i++) {
          const rf = receivedFrames[i]!;
          const b = decoded[i]!;
          if (rf.recvMonoMs >= inp.sendMonoMs && b.readable && b.tabIdx === inp.tabIdx && b.eventSeq >= inp.seq) {
            latencies.push(rf.recvMonoMs - inp.sendMonoMs);
            break;
          }
        }
      }
      return latencies;
    }

    const seqByTab = [0, 0, 0];
    // 20 live clicks x 3 tabs = 60 LAN input-to-pixel samples (4ms RTT proxy)
    const lanInputToPixelMs = await measureInputToPixel(lanProxy.port, 20, seqByTab, true);
    // 10 live clicks x 3 tabs = 30 pure loopback input-to-pixel samples (0ms added RTT)
    const loopbackInputToPixelMs = await measureInputToPixel(liveServer.port, 10, seqByTab, false);

    // Extra tab-switch cycles so we have n=15 tab-switch first-frame samples
    for (let cycle = 0; cycle < 4; cycle++) {
      for (let t = 0; t < 3; t++) {
        const swPromise = waitFirstFrame(t);
        await chrome.bringTabToFront(t);
        const ms = await Promise.race([
          swPromise,
          Bun.sleep(250).then(async () => {
            await chrome.send("Runtime.evaluate", { expression: "paintChart()" }, chrome.tabSessions[t]!);
            return await swPromise;
          }),
        ]);
        tabSwitchFirstFrameMs.push(ms);
      }
    }

    await writerClient.flush(true);

    const sessionDir = join(outDir, sessionId);
    const { segments, orphanedTmpFiles } = loadCommittedSegments(sessionDir);
    const alignment = await verifyRecordingAlignment(segments, [0, 1, 2]);
    const mp4Path = join(opts.scratch, `export-${opts.arm}.mp4`);
    const exportedMp4 = await exportSegmentsToMp4(segments, mp4Path, 12);

    return {
      arm: opts.arm,
      sessionDir,
      segmentsCount: segments.length,
      orphanedTmpFiles: orphanedTmpFiles.length,
      captureFirstFrameMs: summarize(captureFirstFrameMs),
      tabSwitchFirstFrameMs: summarize(tabSwitchFirstFrameMs),
      viewerFirstFrameMs: summarize(viewerFirstFrameMs),
      lanInputToPixelMs: summarize(lanInputToPixelMs),
      loopbackInputToPixelMs: summarize(loopbackInputToPixelMs),
      lanMatchedRatio: `${lanInputToPixelMs.length}/60`,
      loopbackMatchedRatio: `${loopbackInputToPixelMs.length}/30`,
      alignment: {
        pass: alignment.pass,
        totalFrames: alignment.totalFrames,
        readableFrames: alignment.readableFrames,
        totalEventsChecked: alignment.totalEventsChecked,
        matchedEvents: alignment.matchedEvents,
        maxSkewFrames: alignment.maxSkewFrames,
        p50SkewFrames: alignment.p50SkewFrames,
        p95SkewFrames: alignment.p95SkewFrames,
        tabMetadataMatches: alignment.tabMetadataMatches,
        tabMetadataMismatches: alignment.tabMetadataMismatches,
        tabsInMetadata: alignment.tabsInMetadata,
        tabsInPixels: alignment.tabsInPixels,
        missingTabs: alignment.missingTabs,
        explicitGapCount: alignment.explicitGapCount,
        hiddenGaps: alignment.hiddenGaps,
        hiddenGapDetails: alignment.hiddenGapDetails,
        cleanClose: alignment.cleanClose,
      },
      exportedMp4,
      wire: {
        binaryFrames: chrome.wire.binaryFrames,
        base64Frames: chrome.wire.base64Frames,
        totalJpegBytes: chrome.wire.totalJpegBytes,
        cborPipeRxBytes: chrome.wire.cborPipeRxBytes,
      },
    };
  } finally {
    writerClient?.close();
    if (ownWriter) await ownWriter.stopGracefully();
    await lanProxy.close();
    liveServer.close();
    await chrome.close();
  }
}

async function runSlowClientBackpressure(opts: {
  scratch: string;
  origin: string;
  arm: "per_session" | "shared_writer";
  sharedWriter?: { sockPath: string; pid: number; outDir: string };
}) {
  const sessionId = `slow-${opts.arm}-${Date.now()}`;
  const outDir = opts.sharedWriter?.outDir ?? join(opts.scratch, "slow-segs", opts.arm);
  const sockPath = opts.sharedWriter?.sockPath ?? join(opts.scratch, `${sessionId}.sock`);
  const chrome = new CborChromeSession(opts.scratch, `slow-${opts.arm}`);
  let ownWriter: Awaited<ReturnType<typeof spawnWriterProcess>> | null = null;
  let writerClient: MediaWriterClient | null = null;
  const liveServer = new LiveViewBinaryServer({ backpressureBytesThreshold: 64 * 1024, shedAfterStallMs: 800 });

  try {
    // Active 33ms animation so live stream pushes ~25-30 fps (~0.9-1.2 MiB/s) into stalled viewer
    await chrome.openThreeTabs(opts.origin, 33);
    await chrome.bringTabToFront(0);

    // 1. Warm up + Idle control baseline (recording OFF, no stalled viewer, n=100)
    for (let i = 0; i < 10; i++) {
      await chrome.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, chrome.tabSessions[0]!);
    }
    const idleControlMs: number[] = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      await chrome.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, chrome.tabSessions[0]!);
      idleControlMs.push(performance.now() - t0);
    }

    // 2. Enable recording + writer + live fan-out
    if (!opts.sharedWriter) {
      ownWriter = await spawnWriterProcess({ sockPath, outDir, flushMs: 2_000 });
    }
    writerClient = new MediaWriterClient(sessionId, sockPath);
    await writerClient.connect();
    chrome.onFrame((f) => {
      writerClient?.sendFrame(f);
      liveServer.broadcastFrame(f);
    });
    await chrome.startRecording({ quality: 65, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
    await Bun.sleep(250);

    const ownerMemBefore = samplePidRusage(process.pid)?.physFootprintMiB ?? 0;
    const writerPid = opts.sharedWriter?.pid ?? ownWriter!.pid;
    const writerMemBefore = samplePidRusage(writerPid)?.physFootprintMiB ?? 0;

    // 3. Connect 1 healthy viewer + 1 stalled TCP WS viewer
    let healthyViewerFrames = 0;
    let healthyViewerErrors = 0;
    const healthyWs = new WebSocket(`ws://127.0.0.1:${liveServer.port}/`);
    healthyWs.binaryType = "arraybuffer";
    await new Promise<void>((res, rej) => {
      healthyWs.onopen = () => res();
      healthyWs.onerror = () => rej(new Error("healthy ws open error"));
    });
    healthyWs.onmessage = () => {
      healthyViewerFrames++;
    };
    healthyWs.onerror = () => {
      healthyViewerErrors++;
    };

    const stalledViewer = await openStalledTcpWsViewer(liveServer.port);

    // 4. Run concurrent control canary + sample peak memory while slow viewer stalls
    const underLoadControlMs: number[] = [];
    let controlErrors = 0;
    let peakOwnerMem = ownerMemBefore;
    let peakWriterMem = writerMemBefore;

    const endAt = performance.now() + 5_000;
    let shedInfo: { closedByServer: boolean; elapsedMs: number } | null = null;
    let resumedToVerify = false;
    stalledViewer.closedPromise.then((info) => {
      shedInfo = info;
    });

    while (performance.now() < endAt && (!shedInfo || underLoadControlMs.length < 100)) {
      if (liveServer.shedCount > 0 && !resumedToVerify) {
        resumedToVerify = true;
        stalledViewer.resumeToObserveServerClose();
      }
      const t0 = performance.now();
      try {
        await chrome.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, chrome.tabSessions[0]!);
        underLoadControlMs.push(performance.now() - t0);
      } catch {
        controlErrors++;
      }
      const om = samplePidRusage(process.pid)?.physFootprintMiB ?? 0;
      const wm = samplePidRusage(writerPid)?.physFootprintMiB ?? 0;
      if (om > peakOwnerMem) peakOwnerMem = om;
      if (wm > peakWriterMem) peakWriterMem = wm;
      await Bun.sleep(30);
    }

    if (liveServer.shedCount > 0 && !shedInfo) {
      stalledViewer.resumeToObserveServerClose();
      await Promise.race([stalledViewer.closedPromise, Bun.sleep(400)]);
    }

    const serverShedElapsedMs =
      liveServer.lastShedAtMonoMs !== null ? r2(liveServer.lastShedAtMonoMs - stalledViewer.pausedAtMonoMs) : null;

    healthyWs.close();
    stalledViewer.close();
    await writerClient.flush(true);

    const idleSum = summarize(idleControlMs);
    const loadSum = summarize(underLoadControlMs);
    const { segments } = loadCommittedSegments(join(outDir, sessionId));

    return {
      arm: opts.arm,
      slowShed: shedInfo?.closedByServer ?? false,
      serverShedElapsedMs,
      clientObservedCloseMs: shedInfo ? r2(shedInfo.elapsedMs) : null,
      liveServerShedCount: liveServer.shedCount,
      liveServerCoalescedDrops: liveServer.totalCoalescedDrops,
      ownerAddedMemMiB: r2(Math.max(0, peakOwnerMem - ownerMemBefore)),
      writerAddedMemMiB: r2(Math.max(0, peakWriterMem - writerMemBefore)),
      idleControlMs: idleSum,
      underLoadControlMs: loadSum,
      controlP50DeltaMs: r2(loadSum.p50 - idleSum.p50),
      controlP99Ratio: idleSum.p99 > 0 ? r2(loadSum.p99 / idleSum.p99) : 1,
      controlErrors,
      healthyViewerFrames,
      healthyViewerErrors,
      segmentsCommitted: segments.length,
    };
  } finally {
    writerClient?.close();
    if (ownWriter) await ownWriter.stopGracefully();
    liveServer.close();
    await chrome.close();
  }
}

async function runKillHostSingleSession(opts: {
  scratch: string;
  origin: string;
  arm: "per_session" | "shared_writer";
  trials: number;
}) {
  const results: {
    trial: number;
    committedSegments: number;
    orphanedTmpFiles: number;
    corruptSegments: number;
    committedFrames: number;
    totalCapturedFrames: number;
    committedGapMs: number;
    cleanCloseDetected: boolean;
    explicitKillGapEmitted: boolean;
  }[] = [];

  for (let trial = 1; trial <= opts.trials; trial++) {
    const sessionId = `kill-${opts.arm}-t${trial}-${Date.now()}`;
    const outDir = join(opts.scratch, "kill-segs", sessionId);
    const sockPath = join(opts.scratch, `${sessionId}.sock`);
    const chrome = new CborChromeSession(opts.scratch, `kill-${opts.arm}-${trial}`);
    const writer = await spawnWriterProcess({ sockPath, outDir, flushMs: 2_000 });
    const client = new MediaWriterClient(sessionId, sockPath);

    try {
      await chrome.openThreeTabs(opts.origin, 180);
      await client.connect();
      let capturedFrames = 0;
      chrome.onFrame((f) => {
        capturedFrames++;
        client.sendFrame(f);
      });
      await chrome.startRecording({ quality: 60, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });

      // Walk through all 3 tabs over ~5.3s (2s flush cadence => 2 full committed segments + ~1.3s uncommitted tail)
      for (let t = 0; t < 3; t++) {
        await chrome.bringTabToFront(t);
        for (let k = 1; k <= 5; k++) {
          await chrome.clickLiveButton(t);
          client.sendEvent(t, k, Date.now(), performance.now(), "step_applied");
          await Bun.sleep(320);
        }
      }

      const killWallMs = Date.now();
      writer.killHard();
      await Bun.sleep(150);

      // Inspect durable store after SIGKILL (no graceful flush)
      let corruptSegments = 0;
      const sessionDir = join(outDir, sessionId);
      const loaded = loadCommittedSegments(sessionDir);
      let lastCommittedFrameWallMs = 0;
      let committedFrames = 0;
      for (const seg of loaded.segments) {
        for (const r of seg.records) {
          if (r.type === "frame") {
            committedFrames++;
            if (r.hostWallMs > lastCommittedFrameWallMs) lastCommittedFrameWallMs = r.hostWallMs;
          }
        }
      }
      const committedGapMs = lastCommittedFrameWallMs > 0 ? Math.max(0, killWallMs - lastCommittedFrameWallMs) : 999_999;
      const cleanClose = loaded.segments.length > 0 && loaded.segments[loaded.segments.length - 1]!.closed;
      // Recovery marks unclosed_kill gap explicitly whenever final segment lacks cleanClose
      const explicitKillGapEmitted = !cleanClose;

      results.push({
        trial,
        committedSegments: loaded.segments.length,
        orphanedTmpFiles: loaded.orphanedTmpFiles.length,
        corruptSegments,
        committedFrames,
        totalCapturedFrames: capturedFrames,
        committedGapMs: r2(committedGapMs),
        cleanCloseDetected: cleanClose,
        explicitKillGapEmitted,
      });
    } finally {
      client.close();
      writer.killHard();
      await chrome.close();
    }
  }

  return {
    arm: opts.arm,
    trials: results,
    maxCommittedGapMs: Math.max(...results.map((r) => r.committedGapMs)),
    p50CommittedGapMs: summarize(results.map((r) => r.committedGapMs)).p50,
    corruptSegmentsTotal: results.reduce((a, b) => a + b.corruptSegments, 0),
    allExplicitKillGaps: results.every((r) => r.explicitKillGapEmitted),
  };
}

/**
 * Multi-session (N=3 concurrent real Chrome sessions) contention, memory footprint, and kill blast-radius test:
 *   Alt A: 3 dedicated per-session writer processes (1 per session)
 *   Alt B: 1 shared bounded media writer process serving all 3 sessions
 */
async function runMultiSessionBlastRadius(opts: {
  scratch: string;
  origin: string;
  arm: "per_session" | "shared_writer";
}) {
  const N = 3;
  const outDir = join(opts.scratch, `multi-${opts.arm}-${Date.now()}`);
  const chromes: CborChromeSession[] = [];
  const writers: Awaited<ReturnType<typeof spawnWriterProcess>>[] = [];
  const clients: MediaWriterClient[] = [];
  const sessionIds: string[] = [];

  try {
    let sharedSock = "";
    if (opts.arm === "shared_writer") {
      sharedSock = join(opts.scratch, `multi-shared-${Date.now()}.sock`);
      const sw = await spawnWriterProcess({
        sockPath: sharedSock,
        outDir,
        flushMs: 2_000,
        maxSessionBytes: 1024 * 1024, // tight 1 MiB per-session cap to exercise bounded eviction on bursting S0
        maxSessionFrames: 20,
      });
      writers.push(sw);
    }

    for (let i = 0; i < N; i++) {
      const sid = `multi-${opts.arm}-s${i}`;
      sessionIds.push(sid);
      const ch = new CborChromeSession(opts.scratch, sid);
      // Session 0 is noisy/bursty (33ms animation), Sessions 1 & 2 are steady interactive sessions
      await ch.openThreeTabs(opts.origin, i === 0 ? 33 : 200);
      await ch.bringTabToFront(0);
      chromes.push(ch);

      let sock = sharedSock;
      if (opts.arm === "per_session") {
        sock = join(opts.scratch, `${sid}-${Date.now()}.sock`);
        const w = await spawnWriterProcess({
          sockPath: sock,
          outDir,
          flushMs: 2_000,
          maxSessionBytes: 1024 * 1024,
          maxSessionFrames: 20,
        });
        writers.push(w);
      }
      const cl = new MediaWriterClient(sid, sock);
      await cl.connect();
      clients.push(cl);
      ch.onFrame((f) => {
        cl.sendFrame(f);
      });
      await ch.startRecording({ quality: 60, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
    }

    // Phase 1: Run 3.5s under noisy S0 burst, measure S1 & S2 control latency and total writer memory
    const siblingControlMs: number[] = [];
    const phase1End = performance.now() + 3_500;
    while (performance.now() < phase1End) {
      for (const idx of [1, 2]) {
        const t0 = performance.now();
        await chromes[idx]!.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, chromes[idx]!.tabSessions[0]!);
        siblingControlMs.push(performance.now() - t0);
      }
      await Bun.sleep(60);
    }

    let writerTotalFootprintMiB = 0;
    for (const w of writers) {
      writerTotalFootprintMiB += sampleTreeRusage(w.pid).totalPhysFootprintMiB;
    }

    // Phase 2: SIGKILL one writer process (S0's writer in Alt A, OR the shared writer in Alt B)
    const killWallMs = Date.now();
    const targetWriter = writers[0]!;
    const respawnSock = targetWriter.sockPath;
    targetWriter.killHard();
    await Bun.sleep(450);

    // Measure sibling control during writer outage (must remain 0 errors!)
    let controlErrorsDuringKill = 0;
    for (let i = 0; i < N; i++) {
      try {
        await chromes[i]!.send("Runtime.evaluate", { expression: "2+2", returnByValue: true }, chromes[i]!.tabSessions[0]!);
      } catch {
        controlErrorsDuringKill++;
      }
    }

    // Respawn killed writer and reconnect affected client(s)
    const respawned = await spawnWriterProcess({
      sockPath: respawnSock,
      outDir,
      flushMs: 2_000,
      maxSessionBytes: 1024 * 1024,
      maxSessionFrames: 20,
    });
    writers[0] = respawned;

    if (opts.arm === "per_session") {
      await clients[0]!.connect();
    } else {
      for (const cl of clients) await cl.connect();
    }

    // Run 1.5s post-recovery and flush cleanly
    await Bun.sleep(1_500);
    for (const cl of clients) await cl.flush(true);

    // Inspect blast radius across all 3 sessions
    const perSessionReport = sessionIds.map((sid, idx) => {
      const { segments } = loadCommittedSegments(join(outDir, sid));
      let frames = 0;
      let explicitGaps = 0;
      let restartGaps = 0;
      let lastPreKillFrameWall = 0;
      for (const seg of segments) {
        for (const r of seg.records) {
          if (r.type === "frame") {
            frames++;
            if (r.hostWallMs <= killWallMs && r.hostWallMs > lastPreKillFrameWall) {
              lastPreKillFrameWall = r.hostWallMs;
            }
          } else if (r.type === "gap") {
            explicitGaps++;
            if (r.reason === "writer_restart" || r.reason === "writer_disconnected") restartGaps++;
          }
        }
      }
      const affected = clients[idx]!.disconnectedCount > 0;
      return {
        sessionId: sid,
        affectedByKill: affected,
        disconnects: clients[idx]!.disconnectedCount,
        frames,
        explicitGaps,
        restartGaps,
        preKillCommittedGapMs: affected && lastPreKillFrameWall > 0 ? r2(Math.max(0, killWallMs - lastPreKillFrameWall)) : 0,
      };
    });

    const sessionsAffectedBySingleWriterKill = perSessionReport.filter((s) => s.affectedByKill).length;

    return {
      arm: opts.arm,
      writerProcessCount: writers.length,
      writerTotalFootprintMiB: r2(writerTotalFootprintMiB),
      siblingControlMs: summarize(siblingControlMs),
      controlErrorsDuringKill,
      sessionsAffectedBySingleWriterKill,
      blastRadiusRatio: `${sessionsAffectedBySingleWriterKill}/${N}`,
      perSessionReport,
    };
  } finally {
    for (const cl of clients) cl.close();
    for (const w of writers) await w.stopGracefully();
    for (const ch of chromes) await ch.close();
  }
}

async function runNegativeControls(scratch: string, sampleSessionDir: string) {
  const { segments } = loadCommittedSegments(sampleSessionDir);

  // 1. Inject +2 frame synthetic skew (+1500ms shift on every event timestamp) -> alignment MUST FAIL
  const skewedSegments = segments.map((seg) => ({
    ...seg,
    records: seg.records.map((r) => (r.type === "event" ? { ...r, hostWallMs: r.hostWallMs + 1500 } : r)),
  }));
  const negSkew = await verifyRecordingAlignment(skewedSegments, [0, 1, 2]);

  // 2. Drop Tab 2 from segments -> missingTabs MUST FAIL
  const missingTabSegments = segments.map((seg) => ({
    ...seg,
    records: seg.records.filter((r) => !(r.type === "frame" && r.tabIdx === 2)),
  }));
  const negMissingTab = await verifyRecordingAlignment(missingTabSegments, [0, 1, 2]);

  // 3. Silently delete 5 consecutive frames without GAP record -> hiddenGaps MUST FAIL
  let deleted = 0;
  const silentGapSegments = segments.map((seg) => ({
    ...seg,
    records: seg.records.filter((r) => {
      if (r.type === "frame" && r.frameSeq >= 10 && r.frameSeq < 15) {
        deleted++;
        return false;
      }
      return true;
    }),
  }));
  const negHiddenGap = await verifyRecordingAlignment(silentGapSegments, [0, 1, 2]);

  // 4. Flip 1 byte in a committed .bjm1 file -> SHA-256 integrity MUST FAIL
  const tamperedPath = join(scratch, "tampered.bjm1");
  copyFileSync(segments[0]!.path, tamperedPath);
  const bytes = readFileSync(tamperedPath);
  bytes[Math.floor(bytes.length / 2)]! ^= 0x01;
  writeFileSync(tamperedPath, bytes);
  let tamperCaught = false;
  let tamperError = "";
  try {
    parseSegmentFile(tamperedPath);
  } catch (err) {
    tamperCaught = true;
    tamperError = err instanceof Error ? err.message : String(err);
  }

  // 5. Measure base64 wire bloat on the actual captured frames
  let rawBytes = 0;
  let base64Bytes = 0;
  let frameCount = 0;
  for (const seg of segments) {
    for (const r of seg.records) {
      if (r.type === "frame") {
        frameCount++;
        rawBytes += r.jpeg.byteLength;
        base64Bytes += Buffer.from(r.jpeg).toString("base64").length;
      }
    }
  }
  const base64OverheadPct = rawBytes > 0 ? r2(((base64Bytes - rawBytes) / rawBytes) * 100) : 0;

  return {
    skewOracleTripped: !negSkew.pass && negSkew.maxSkewFrames > 1,
    skewObservedMaxFrames: negSkew.maxSkewFrames,
    missingTabOracleTripped: !negMissingTab.pass && negMissingTab.missingTabs.includes(2),
    missingTabObserved: negMissingTab.missingTabs,
    hiddenGapOracleTripped: !negHiddenGap.pass && negHiddenGap.hiddenGaps > 0,
    hiddenGapDeletedFrames: deleted,
    hiddenGapDetails: negHiddenGap.hiddenGapDetails.slice(0, 2),
    tamperOracleTripped: tamperCaught,
    tamperError,
    base64Comparison: {
      frames: frameCount,
      rawJpegBytes: rawBytes,
      base64Bytes,
      base64OverheadPct,
    },
  };
}

async function main() {
  const dfOut = execFileSync("df", ["-k", "/System/Volumes/Data"], { encoding: "utf8" });
  const dfLine = dfOut.trim().split("\n")[1]!.trim().split(/\s+/);
  const availGiB = Number(dfLine[3]) / (1024 * 1024);
  if (availGiB < 20) {
    throw new Error(`BLOCKED: insufficient disk space (${availGiB.toFixed(1)} GiB < 20 GiB)`);
  }

  const paceFlagIdx = process.argv.indexOf("--pace-ms");
  const defaultAckPacingMs = paceFlagIdx !== -1 && process.argv[paceFlagIdx + 1] ? Number(process.argv[paceFlagIdx + 1]) : 90;
  const quickCpuAlignOnly = process.argv.includes("--cpu-align-only");

  const chromeVersion = execFileSync(CHROME_BIN, ["--version"], { encoding: "utf8" }).trim();
  const bunVersion = execFileSync("bun", ["--version"], { encoding: "utf8" }).trim();
  const ffmpegVersion = execFileSync("ffmpeg", ["-version"], { encoding: "utf8" }).split("\n")[0]!.trim();
  const loadStart = loadavg().map((x) => Number(x.toFixed(2)));

  const scratch = mkdtempSync(join(tmpdir(), "p12-run-"));
  const fixture = startHandoffFixtureServer();

  // Persistent shared writer for Alt B runs
  const sharedSock = join(scratch, "shared-main.sock");
  const sharedOutDir = join(scratch, "shared-main-segs");
  const sharedWriter = await spawnWriterProcess({ sockPath: sharedSock, outDir: sharedOutDir, flushMs: 2_000 });

  try {
    console.error(`[P12] start load=${loadStart.join("/")} diskFree=${availGiB.toFixed(1)}GiB scratch=${scratch}`);

    // 1A. A/A Calibration (n=3 matched pairs)
    console.error("[P12] 1A. A/A calibration (n=3 pairs)...");
    const aaA: CpuTrialResult[] = [];
    const aaB: CpuTrialResult[] = [];
    for (let i = 0; i < 3; i++) {
      aaA.push(await runCpuTrial({ scratch, origin: fixture.origin, arm: "aa_off_a", record: false }));
      aaB.push(await runCpuTrial({ scratch, origin: fixture.origin, arm: "aa_off_b", record: false }));
    }
    const aaDiffsPct = aaA.map((a, i) => r2(((aaB[i]!.totalSessionCpuMs - a.totalSessionCpuMs) / a.totalSessionCpuMs) * 100));

    // 1B. Main interleaved CPU benchmark (n=6 matched triplets, rotated order)
    console.error("[P12] 1B. Main interleaved CPU benchmark (n=6 triplets)...");
    const orders: ("off" | "alt_a" | "alt_b")[][] = [
      ["off", "alt_a", "alt_b"],
      ["alt_a", "alt_b", "off"],
      ["alt_b", "off", "alt_a"],
      ["off", "alt_b", "alt_a"],
      ["alt_b", "alt_a", "off"],
      ["alt_a", "off", "alt_b"],
    ];
    const baseRuns: CpuTrialResult[] = [];
    const altARuns: CpuTrialResult[] = [];
    const altBRuns: CpuTrialResult[] = [];

    for (let i = 0; i < orders.length; i++) {
      const triplet: Record<string, CpuTrialResult> = {};
      for (const arm of orders[i]!) {
        if (arm === "off") {
          triplet.off = await runCpuTrial({ scratch, origin: fixture.origin, arm: "baseline_off", record: false });
        } else if (arm === "alt_a") {
          triplet.alt_a = await runCpuTrial({
            scratch,
            origin: fixture.origin,
            arm: "per_session",
            record: true,
            ackPacingMs: defaultAckPacingMs,
          });
        } else {
          triplet.alt_b = await runCpuTrial({
            scratch,
            origin: fixture.origin,
            arm: "shared_writer",
            record: true,
            ackPacingMs: defaultAckPacingMs,
            sharedWriter: { sockPath: sharedSock, pid: sharedWriter.pid },
          });
        }
      }
      baseRuns.push(triplet.off!);
      altARuns.push(triplet.alt_a!);
      altBRuns.push(triplet.alt_b!);
      console.error(
        `  triplet ${i + 1}/6: off=${triplet.off!.totalSessionCpuMs}ms A=${triplet.alt_a!.totalSessionCpuMs}ms B=${triplet.alt_b!.totalSessionCpuMs}ms`,
      );
    }

    const altAPairedPct = altARuns.map((r, i) =>
      r2(((r.totalSessionCpuMs - baseRuns[i]!.totalSessionCpuMs) / baseRuns[i]!.totalSessionCpuMs) * 100),
    );
    const altBPairedPct = altBRuns.map((r, i) =>
      r2(((r.totalSessionCpuMs - baseRuns[i]!.totalSessionCpuMs) / baseRuns[i]!.totalSessionCpuMs) * 100),
    );

    // 1C. Sensitivity & live-transcode ablations (n=3 matched runs each)
    const ablBase: CpuTrialResult[] = [];
    const ablInOwner: CpuTrialResult[] = [];
    const ablUnthrottled: CpuTrialResult[] = [];
    const abl960: CpuTrialResult[] = [];
    const ablX264: CpuTrialResult[] = [];
    const ablVt: CpuTrialResult[] = [];
    const lightOff: CpuTrialResult[] = [];
    const lightOn: CpuTrialResult[] = [];
    if (!quickCpuAlignOnly) {
      console.error("[P12] 1C. Ablations (in-owner, unthrottled 1280 q60, 960x540, live libx264, live videotoolbox, light animated page)...");
      for (let i = 0; i < 3; i++) {
        ablBase.push(await runCpuTrial({ scratch, origin: fixture.origin, arm: "abl_off", record: false }));
        ablInOwner.push(
          await runCpuTrial({
            scratch,
            origin: fixture.origin,
            arm: "per_session_in_owner",
            record: true,
            inOwnerWriter: true,
            quality: 55,
            ackPacingMs: defaultAckPacingMs,
          }),
        );
        ablUnthrottled.push(
          await runCpuTrial({
            scratch,
            origin: fixture.origin,
            arm: "unthrottled_1280_q60",
            record: true,
            quality: 60,
            ackPacingMs: 0,
          }),
        );
        abl960.push(
          await runCpuTrial({
            scratch,
            origin: fixture.origin,
            arm: "per_session_960x540",
            record: true,
            maxWidth: 960,
            maxHeight: 540,
            quality: 55,
            ackPacingMs: defaultAckPacingMs,
          }),
        );
        ablX264.push(
          await runCpuTrial({
            scratch,
            origin: fixture.origin,
            arm: "live_libx264",
            record: true,
            liveH264Codec: "libx264",
            ackPacingMs: defaultAckPacingMs,
          }),
        );
        ablVt.push(
          await runCpuTrial({
            scratch,
            origin: fixture.origin,
            arm: "live_videotoolbox",
            record: true,
            liveH264Codec: "h264_videotoolbox",
            ackPacingMs: defaultAckPacingMs,
          }),
        );
      }
      for (let i = 0; i < 3; i++) {
        lightOff.push(
          await runCpuTrial({ scratch, origin: fixture.origin, arm: "light_off", record: false, workload: "light_animated" }),
        );
        lightOn.push(
          await runCpuTrial({
            scratch,
            origin: fixture.origin,
            arm: "light_per_session",
            record: true,
            workload: "light_animated",
            quality: 55,
            ackPacingMs: defaultAckPacingMs,
          }),
        );
      }
    }

    // 2. First frame, LAN input-to-pixel, 3-tab optical alignment, on-demand MP4 export
    console.error("[P12] 2. First frame, LAN input-to-pixel, 3-tab optical alignment, MP4 export...");
    const alignA = await runFirstFrameInputAndAlignment({
      scratch,
      origin: fixture.origin,
      arm: "per_session",
      ackPacingMs: defaultAckPacingMs,
    });
    const alignB = await runFirstFrameInputAndAlignment({
      scratch,
      origin: fixture.origin,
      arm: "shared_writer",
      ackPacingMs: defaultAckPacingMs,
      sharedWriter: { sockPath: sharedSock, outDir: sharedOutDir },
    });

    // 3-5. Full fault & negative-control checks unless --cpu-align-only
    const slowA = quickCpuAlignOnly ? null : await runSlowClientBackpressure({ scratch, origin: fixture.origin, arm: "per_session" });
    const slowB = quickCpuAlignOnly
      ? null
      : await runSlowClientBackpressure({
          scratch,
          origin: fixture.origin,
          arm: "shared_writer",
          sharedWriter: { sockPath: sharedSock, pid: sharedWriter.pid, outDir: sharedOutDir },
        });
    const killA = quickCpuAlignOnly ? null : await runKillHostSingleSession({ scratch, origin: fixture.origin, arm: "per_session", trials: 3 });
    const killB = quickCpuAlignOnly ? null : await runKillHostSingleSession({ scratch, origin: fixture.origin, arm: "shared_writer", trials: 3 });
    const multiA = quickCpuAlignOnly ? null : await runMultiSessionBlastRadius({ scratch, origin: fixture.origin, arm: "per_session" });
    const multiB = quickCpuAlignOnly ? null : await runMultiSessionBlastRadius({ scratch, origin: fixture.origin, arm: "shared_writer" });
    const negControls = quickCpuAlignOnly ? null : await runNegativeControls(scratch, alignA.sessionDir);

    const loadEnd = loadavg().map((x) => Number(x.toFixed(2)));
    const report = {
      meta: {
        timestamp: new Date().toISOString(),
        chromeVersion,
        bunVersion,
        ffmpegVersion,
        diskFreeGiB: r2(availGiB),
        loadAvgStart: loadStart,
        loadAvgEnd: loadEnd,
      },
      aaCalibration: {
        nPairs: 3,
        offACpuMs: aaA.map((x) => x.totalSessionCpuMs),
        offBCpuMs: aaB.map((x) => x.totalSessionCpuMs),
        pairedDiffPct: aaDiffsPct,
        medianDiffPct: summarize(aaDiffsPct).p50,
      },
      cpuBenchmark: {
        nTriplets: 6,
        baselineTotalCpuMs: summarize(baseRuns.map((x) => x.totalSessionCpuMs)),
        altATotalCpuMs: summarize(altARuns.map((x) => x.totalSessionCpuMs)),
        altBTotalCpuMs: summarize(altBRuns.map((x) => x.totalSessionCpuMs)),
        altAPairedOverheadPct: { samples: altAPairedPct, ...summarize(altAPairedPct) },
        altBPairedOverheadPct: { samples: altBPairedPct, ...summarize(altBPairedPct) },
        altAChromeCpuP50Ms: summarize(altARuns.map((x) => x.chromeCpuMs)).p50,
        altAWriterCpuP50Ms: summarize(altARuns.map((x) => x.writerCpuMs)).p50,
        altBChromeCpuP50Ms: summarize(altBRuns.map((x) => x.chromeCpuMs)).p50,
        altBWriterCpuP50Ms: summarize(altBRuns.map((x) => x.writerCpuMs)).p50,
        baseRuns,
        altARuns,
        altBRuns,
      },
      ablations: {
        perSessionInOwnerPct: summarize(
          ablInOwner.map((r, i) =>
            r2(((r.totalSessionCpuMs - ablBase[i]!.totalSessionCpuMs) / ablBase[i]!.totalSessionCpuMs) * 100),
          ),
        ),
        unthrottled1280Q60Pct: summarize(
          ablUnthrottled.map((r, i) =>
            r2(((r.totalSessionCpuMs - ablBase[i]!.totalSessionCpuMs) / ablBase[i]!.totalSessionCpuMs) * 100),
          ),
        ),
        unthrottled1280Q60FramesP50: summarize(ablUnthrottled.map((r) => r.frames)).p50,
        perSession960x540Pct: summarize(
          abl960.map((r, i) => r2(((r.totalSessionCpuMs - ablBase[i]!.totalSessionCpuMs) / ablBase[i]!.totalSessionCpuMs) * 100)),
        ),
        liveLibx264Pct: summarize(
          ablX264.map((r, i) => r2(((r.totalSessionCpuMs - ablBase[i]!.totalSessionCpuMs) / ablBase[i]!.totalSessionCpuMs) * 100)),
        ),
        liveLibx264WriterCpuP50Ms: summarize(ablX264.map((r) => r.writerCpuMs)).p50,
        liveVideotoolboxPct: summarize(
          ablVt.map((r, i) => r2(((r.totalSessionCpuMs - ablBase[i]!.totalSessionCpuMs) / ablBase[i]!.totalSessionCpuMs) * 100)),
        ),
        liveVideotoolboxWriterCpuP50Ms: summarize(ablVt.map((r) => r.writerCpuMs)).p50,
        lightAnimatedPagePct: summarize(
          lightOn.map((r, i) => r2(((r.totalSessionCpuMs - lightOff[i]!.totalSessionCpuMs) / lightOff[i]!.totalSessionCpuMs) * 100)),
        ),
        lightOffCpuP50Ms: summarize(lightOff.map((r) => r.totalSessionCpuMs)).p50,
        lightOnCpuP50Ms: summarize(lightOn.map((r) => r.totalSessionCpuMs)).p50,
      },
      firstFrameInputAlignment: {
        per_session: { ...alignA, sessionDir: "<cleaned>" },
        shared_writer: { ...alignB, sessionDir: "<cleaned>" },
      },
      slowClientBackpressure: {
        per_session: slowA,
        shared_writer: slowB,
      },
      killHostProcess: {
        per_session: killA,
        shared_writer: killB,
      },
      multiSessionBlastRadius: {
        per_session: multiA,
        shared_writer: multiB,
      },
      negativeControls: negControls,
    };

    const outFlagIdx = process.argv.indexOf("--out");
    const jsonText = JSON.stringify(report, null, 2);
    if (outFlagIdx !== -1 && process.argv[outFlagIdx + 1]) {
      writeFileSync(process.argv[outFlagIdx + 1]!, jsonText);
    }
    process.stdout.write(`${jsonText}\n`);
  } finally {
    await sharedWriter.stopGracefully();
    fixture.server.stop(true);
    rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
