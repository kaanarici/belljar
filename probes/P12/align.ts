// SPDX-License-Identifier: Apache-2.0
// P12 independent optical pixel-barcode oracle, timeline alignment verifier,
// on-demand MP4 exporter, and negative-control suite.
//
// Barcode layout (top-left 256x64 px of 1280x720 viewport, 16 bars x 16px wide):
//   bits 15..14 : tabIdx (0..2)
//   bits 13..4  : eventSeq (0..1023)
//   bits 3..0   : checksum = (tabIdx*7 + eventSeq*3 + (eventSeq >> 4) + 5) & 0xf

import { execFileSync, spawn } from "node:child_process";
import { statSync } from "node:fs";
import type {
  ParsedSegment,
  SegmentEventRecord,
  SegmentFrameRecord,
  SegmentGapRecord,
} from "./writer-proc.ts";

export const BARCODE_WIDTH = 256;
export const BARCODE_HEIGHT = 64;
export const BARCODE_BITS = 16;
export const BAR_WIDTH = BARCODE_WIDTH / BARCODE_BITS; // 16 px

export interface DecodedBarcode {
  readonly readable: boolean;
  readonly tabIdx: number;
  readonly eventSeq: number;
  readonly rawBits: number;
}

export function barcodeChecksum(tabIdx: number, eventSeq: number): number {
  return (tabIdx * 7 + eventSeq * 3 + (eventSeq >> 4) + 5) & 0xf;
}

export function encodeBarcodeBits(tabIdx: number, eventSeq: number): number {
  const csum = barcodeChecksum(tabIdx & 3, eventSeq & 1023);
  return ((tabIdx & 3) << 14) | ((eventSeq & 1023) << 4) | csum;
}

export function decodeBarcodeFromRgb24(rgb: Uint8Array): DecodedBarcode {
  const expectedLen = BARCODE_WIDTH * BARCODE_HEIGHT * 3;
  if (rgb.byteLength < expectedLen) {
    return { readable: false, tabIdx: -1, eventSeq: -1, rawBits: 0 };
  }
  let bits = 0;
  for (let b = 0; b < BARCODE_BITS; b++) {
    const x0 = b * BAR_WIDTH + 4;
    const x1 = b * BAR_WIDTH + BAR_WIDTH - 4;
    let sum = 0;
    let count = 0;
    for (let y = 16; y < 48; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = (y * BARCODE_WIDTH + x) * 3;
        sum += (rgb[idx]! + rgb[idx + 1]! + rgb[idx + 2]!) / 3;
        count++;
      }
    }
    const mean = sum / count;
    let bit: number;
    if (mean >= 195) bit = 1;
    else if (mean <= 60) bit = 0;
    else return { readable: false, tabIdx: -1, eventSeq: -1, rawBits: 0 };
    bits = (bits << 1) | bit;
  }
  const tabIdx = (bits >>> 14) & 3;
  const eventSeq = (bits >>> 4) & 1023;
  const csum = bits & 0xf;
  if (tabIdx > 2 || csum !== barcodeChecksum(tabIdx, eventSeq)) {
    return { readable: false, tabIdx: -1, eventSeq: -1, rawBits: bits };
  }
  return { readable: true, tabIdx, eventSeq, rawBits: bits };
}

/**
 * Batch-decode raw binary JPEG frames into cropped 256x64 RGB24 barcodes via a single ffmpeg call.
 */
export async function decodeJpegBarcodesBatch(jpegs: readonly Uint8Array[]): Promise<DecodedBarcode[]> {
  if (jpegs.length === 0) return [];
  const frameBytes = BARCODE_WIDTH * BARCODE_HEIGHT * 3;
  const proc = spawn(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-i",
      "pipe:0",
      "-vf",
      `crop=${BARCODE_WIDTH}:${BARCODE_HEIGHT}:0:0`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  const outChunks: Buffer[] = [];
  let stderr = "";
  proc.stdout.on("data", (c: Buffer) => outChunks.push(c));
  proc.stderr.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });

  const done = new Promise<void>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg barcode decode failed (code=${code}): ${stderr}`));
    });
  });

  for (const jpg of jpegs) {
    if (!proc.stdin.write(jpg)) {
      await new Promise<void>((r) => proc.stdin.once("drain", r));
    }
  }
  proc.stdin.end();
  await done;

  const raw = Buffer.concat(outChunks);
  const results: DecodedBarcode[] = [];
  for (let i = 0; i < jpegs.length; i++) {
    const start = i * frameBytes;
    const slice = raw.subarray(start, start + frameBytes);
    results.push(decodeBarcodeFromRgb24(slice));
  }
  return results;
}

/**
 * Decode barcodes directly from an exported MP4 file to verify on-demand transcode preserves visual markers.
 */
export async function decodeMp4Barcodes(mp4Path: string): Promise<DecodedBarcode[]> {
  const frameBytes = BARCODE_WIDTH * BARCODE_HEIGHT * 3;
  const proc = spawn(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      mp4Path,
      "-vf",
      `crop=${BARCODE_WIDTH}:${BARCODE_HEIGHT}:0:0`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const outChunks: Buffer[] = [];
  let stderr = "";
  proc.stdout.on("data", (c: Buffer) => outChunks.push(c));
  proc.stderr.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });
  await new Promise<void>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg mp4 barcode decode failed (code=${code}): ${stderr}`));
    });
  });
  const raw = Buffer.concat(outChunks);
  const count = Math.floor(raw.length / frameBytes);
  const results: DecodedBarcode[] = [];
  for (let i = 0; i < count; i++) {
    results.push(decodeBarcodeFromRgb24(raw.subarray(i * frameBytes, (i + 1) * frameBytes)));
  }
  return results;
}

export interface ExportMp4Result {
  readonly mp4Path: string;
  readonly exportMs: number;
  readonly mp4Bytes: number;
  readonly inputFrames: number;
  readonly probedFrames: number;
  readonly codec: string;
  readonly decodedTabs: number[];
  readonly decodedEvents: number;
}

/**
 * On-demand export (per R45): transcode committed binary BJM1 JPEG segments into a standalone offline MP4.
 */
export async function exportSegmentsToMp4(
  segments: readonly ParsedSegment[],
  mp4Path: string,
  fps = 12,
): Promise<ExportMp4Result> {
  const frames: SegmentFrameRecord[] = [];
  for (const seg of segments) {
    for (const r of seg.records) {
      if (r.type === "frame") frames.push(r);
    }
  }
  const t0 = performance.now();
  const proc = spawn(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-framerate",
      String(fps),
      "-i",
      "pipe:0",
      "-vf",
      "pad=ceil(iw/2)*2:ceil(ih/2)*2",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      mp4Path,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  proc.stdin.on("error", () => {});
  let stderr = "";
  proc.stderr.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });
  const done = new Promise<void>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg export failed (code=${code}): ${stderr}`));
    });
  });
  for (const f of frames) {
    if (!proc.stdin.write(f.jpeg)) {
      await new Promise<void>((r) => proc.stdin.once("drain", r));
    }
  }
  proc.stdin.end();
  await done;
  const exportMs = performance.now() - t0;

  const probeJson = execFileSync(
    "ffprobe",
    ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,nb_read_frames", "-of", "json", mp4Path],
    { encoding: "utf8" },
  );
  const probe = JSON.parse(probeJson) as { streams?: { codec_name?: string; nb_read_frames?: string }[] };
  const st = probe.streams?.[0];
  const barcodes = await decodeMp4Barcodes(mp4Path);
  const tabSet = new Set<number>();
  const evSet = new Set<string>();
  for (const b of barcodes) {
    if (b.readable) {
      tabSet.add(b.tabIdx);
      if (b.eventSeq > 0) evSet.add(`${b.tabIdx}:${b.eventSeq}`);
    }
  }

  return {
    mp4Path,
    exportMs: Number(exportMs.toFixed(1)),
    mp4Bytes: statSync(mp4Path).size,
    inputFrames: frames.length,
    probedFrames: Number(st?.nb_read_frames ?? 0),
    codec: st?.codec_name ?? "unknown",
    decodedTabs: [...tabSet].sort((a, b) => a - b),
    decodedEvents: evSet.size,
  };
}

export interface EventAlignmentSample {
  readonly tabIdx: number;
  readonly eventSeq: number;
  readonly eventWallMs: number;
  readonly tsFrameIdx: number;
  readonly pixelFrameIdx: number;
  readonly skewFrames: number;
  readonly pixelWallMs: number;
  readonly deltaMs: number;
}

export interface AlignmentVerification {
  readonly pass: boolean;
  readonly totalFrames: number;
  readonly readableFrames: number;
  readonly totalEventsChecked: number;
  readonly matchedEvents: number;
  readonly maxSkewFrames: number;
  readonly p50SkewFrames: number;
  readonly p95SkewFrames: number;
  readonly tabMetadataMatches: number;
  readonly tabMetadataMismatches: number;
  readonly tabsInMetadata: number[];
  readonly tabsInPixels: number[];
  readonly missingTabs: number[];
  readonly explicitGapCount: number;
  readonly explicitDroppedFrames: number;
  readonly hiddenGaps: number;
  readonly hiddenGapDetails: string[];
  readonly cleanClose: boolean;
  readonly samples: EventAlignmentSample[];
}

export async function verifyRecordingAlignment(
  segments: readonly ParsedSegment[],
  expectedTabs: readonly number[] = [0, 1, 2],
  options: { allowUnclosedKillGap?: boolean } = {},
): Promise<AlignmentVerification> {
  const frames: SegmentFrameRecord[] = [];
  const events: SegmentEventRecord[] = [];
  const gaps: SegmentGapRecord[] = [];

  for (const seg of segments) {
    for (const r of seg.records) {
      if (r.type === "frame") frames.push(r);
      else if (r.type === "event") events.push(r);
      else gaps.push(r);
    }
  }

  const barcodes = await decodeJpegBarcodesBatch(frames.map((f) => f.jpeg));

  const metaTabs = new Set<number>();
  const pixelTabs = new Set<number>();
  let readableFrames = 0;
  let tabMetadataMatches = 0;
  let tabMetadataMismatches = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    const b = barcodes[i]!;
    metaTabs.add(f.tabIdx);
    if (b.readable) {
      readableFrames++;
      pixelTabs.add(b.tabIdx);
      if (b.tabIdx === f.tabIdx) tabMetadataMatches++;
      else tabMetadataMismatches++;
    }
  }

  // Check for hidden frame sequence gaps (any jump > 1 in frameSeq must be accounted for by explicit GAP records)
  let totalMissingSeqs = 0;
  const hiddenGapDetails: string[] = [];
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1]!;
    const cur = frames[i]!;
    const diff = cur.frameSeq - prev.frameSeq;
    if (diff > 1) {
      totalMissingSeqs += diff - 1;
      const covered = gaps.some(
        (g) => g.startWallMs <= cur.hostWallMs + 50 && g.endWallMs >= prev.hostWallMs - 50 && g.droppedFrames > 0,
      );
      if (!covered) {
        hiddenGapDetails.push(
          `frameSeq jumped ${prev.frameSeq}->${cur.frameSeq} (missing ${diff - 1}) without explicit GAP record`,
        );
      }
    }
  }
  const explicitDroppedFrames = gaps.reduce((acc, g) => acc + g.droppedFrames, 0);
  if (totalMissingSeqs > explicitDroppedFrames && hiddenGapDetails.length === 0) {
    hiddenGapDetails.push(
      `total missing frameSeqs (${totalMissingSeqs}) exceeds explicit droppedFrames (${explicitDroppedFrames})`,
    );
  }

  const cleanClose = segments.length > 0 && segments[segments.length - 1]!.closed;
  if (!cleanClose && !options.allowUnclosedKillGap) {
    hiddenGapDetails.push("final segment not closed cleanly (missing close or explicit unclosed_kill gap)");
  }

  // Align structured "step_applied" events against decoded pixels
  const actionEvents = events.filter((e) => e.kind === "step_applied" && e.eventSeq > 0);
  const samples: EventAlignmentSample[] = [];
  let matchedEvents = 0;

  for (const ev of actionEvents) {
    // First frame in timeline whose decoded pixels show (ev.tabIdx, ev.eventSeq)
    let pixelFrameIdx = -1;
    for (let i = 0; i < frames.length; i++) {
      const b = barcodes[i]!;
      if (b.readable && b.tabIdx === ev.tabIdx && b.eventSeq >= ev.eventSeq) {
        pixelFrameIdx = i;
        break;
      }
    }
    if (pixelFrameIdx === -1) continue;
    matchedEvents++;

    // Nearest frame for this tab in hostWallMs to ev.hostWallMs (zero fudge window)
    let tsFrameIdx = -1;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i]!;
      if (f.tabIdx !== ev.tabIdx) continue;
      const diff = Math.abs(f.hostWallMs - ev.hostWallMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        tsFrameIdx = i;
      }
    }

    // Count frames belonging to ev.tabIdx between tsFrameIdx and pixelFrameIdx (so tab switches don't distort count)
    const lo = Math.min(tsFrameIdx, pixelFrameIdx);
    const hi = Math.max(tsFrameIdx, pixelFrameIdx);
    let skewFrames = 0;
    for (let i = lo; i < hi; i++) {
      if (frames[i]!.tabIdx === ev.tabIdx) skewFrames++;
    }
    const pf = frames[pixelFrameIdx]!;
    samples.push({
      tabIdx: ev.tabIdx,
      eventSeq: ev.eventSeq,
      eventWallMs: ev.hostWallMs,
      tsFrameIdx,
      pixelFrameIdx,
      skewFrames,
      pixelWallMs: pf.hostWallMs,
      deltaMs: Number((pf.hostWallMs - ev.hostWallMs).toFixed(2)),
    });
  }

  const skews = samples.map((s) => s.skewFrames).sort((a, b) => a - b);
  const maxSkewFrames = skews.length > 0 ? skews[skews.length - 1]! : 999;
  const p50SkewFrames = skews.length > 0 ? skews[Math.floor(skews.length * 0.5)]! : 999;
  const p95SkewFrames = skews.length > 0 ? skews[Math.min(skews.length - 1, Math.floor(skews.length * 0.95))]! : 999;

  const missingTabs = expectedTabs.filter((t) => !metaTabs.has(t) || !pixelTabs.has(t));
  const hiddenGaps = hiddenGapDetails.length;

  const pass =
    frames.length > 0 &&
    readableFrames > 0 &&
    matchedEvents === actionEvents.length &&
    actionEvents.length > 0 &&
    maxSkewFrames <= 1 &&
    tabMetadataMismatches === 0 &&
    missingTabs.length === 0 &&
    hiddenGaps === 0;

  return {
    pass,
    totalFrames: frames.length,
    readableFrames,
    totalEventsChecked: actionEvents.length,
    matchedEvents,
    maxSkewFrames,
    p50SkewFrames,
    p95SkewFrames,
    tabMetadataMatches,
    tabMetadataMismatches,
    tabsInMetadata: [...metaTabs].sort((a, b) => a - b),
    tabsInPixels: [...pixelTabs].sort((a, b) => a - b),
    missingTabs,
    explicitGapCount: gaps.length,
    explicitDroppedFrames,
    hiddenGaps,
    hiddenGapDetails,
    cleanClose,
    samples,
  };
}
