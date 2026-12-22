// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { durationText, WIRE_LIMITS } from "@belljar/contracts";

export const RECORDING_EXPORT_ERROR_CODES = [
  "recording_not_enabled",
  "recording_in_progress",
  "recording_tab_not_found",
  "recording_empty",
  "recording_too_long",
  "recording_export_in_progress",
  "recording_export_aborted",
  "recording_subscriber_limit",
  "recording_closed",
  /** Client side: the export reply was not an MP4 with valid `x-belljar-recording` metadata. */
  "recording_export_invalid",
  "ffmpeg_unavailable",
  "ffmpeg_failed",
] as const;
export type RecordingExportErrorCode = (typeof RECORDING_EXPORT_ERROR_CODES)[number];

export class RecordingExportError extends Error {
  readonly code: RecordingExportErrorCode;
  constructor(code: RecordingExportErrorCode, message: string) {
    super(`${message} (${code})`);
    this.name = "RecordingExportError";
    this.code = code;
  }
}

export interface RecordedVideoFrame {
  filePath: string;
  capturedAtMs: number;
  /** JPEG pixel size, read from the bytes when the frame was saved (export never re-reads frames). */
  width: number;
  height: number;
}

export interface EncodeRecordingVideoInput {
  /** Frames in capture order; each shows until the next one, the last until `endAtMs`. */
  frames: readonly RecordedVideoFrame[];
  endAtMs: number;
  outPath: string;
  /** Defaults to `BELLJAR_FFMPEG`, else `ffmpeg` on PATH. */
  ffmpegPath?: string;
  timeoutMs?: number;
  /** Kills ffmpeg (typed `recording_export_aborted`), e.g. when the HTTP caller disconnects. */
  signal?: AbortSignal;
}

const FPS = 25;
/** A recording can span its whole session. The encode's time follows the number of frames, which is capped. */
export const MAX_EXPORT_DURATION_MS = WIRE_LIMITS.MAX_REVIEWED_SESSION_MS;
const quote = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;

/** Pixel size from a JPEG's start-of-frame marker, or undefined when the bytes are not a JPEG. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff; ) {
    const marker = bytes[i + 1] ?? 0;
    const length = ((bytes[i + 2] ?? 0) << 8) | (bytes[i + 3] ?? 0);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = ((bytes[i + 5] ?? 0) << 8) | (bytes[i + 6] ?? 0);
      return { width: ((bytes[i + 7] ?? 0) << 8) | (bytes[i + 8] ?? 0), height };
    }
    i += 2 + length;
  }
  return undefined;
}

/**
 * An ffconcat list on a fixed 25 fps grid: each frame shows from its capture slot until the next frame's,
 * the last until `endAtMs`. The final slot is its own entry so the encoder emits the held tail too.
 */
export function concatList(
  frames: readonly Pick<RecordedVideoFrame, "filePath" | "capturedAtMs">[],
  endAtMs: number,
): { list: string; slots: number } {
  if (frames.some((f) => /[\r\n]/.test(f.filePath))) {
    throw new Error("Recording frame path contains a line break");
  }
  const t0 = frames[0]?.capturedAtMs ?? endAtMs;
  const slotOf = (ms: number) => Math.round(((ms - t0) * FPS) / 1000);
  const slots = Math.max(1, slotOf(endAtMs));
  const runs: Array<{ filePath: string; slots: number }> = [];
  frames.forEach((frame, i) => {
    const from = Math.min(slotOf(frame.capturedAtMs), slots - 1);
    const until = Math.min(slots, i + 1 < frames.length ? slotOf(frames[i + 1]?.capturedAtMs ?? 0) : slots);
    const last = runs.at(-1);
    if (until <= from && i + 1 < frames.length) return;
    const n = Math.max(1, until - from);
    if (last && last.filePath === frame.filePath) last.slots += n;
    else runs.push({ filePath: frame.filePath, slots: n });
  });
  const tail = runs.at(-1);
  if (tail && tail.slots > 1) {
    tail.slots -= 1;
    runs.push({ filePath: tail.filePath, slots: 1 });
  }
  const lines = ["ffconcat version 1.0"];
  for (const run of runs)
    lines.push(`file ${quote(run.filePath)}`, `duration ${(run.slots / FPS).toFixed(3)}`);
  return { list: `${lines.join("\n")}\n`, slots };
}

function runFfmpeg(ffmpeg: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((done, reject) => {
    execFile(ffmpeg, args, { timeout: timeoutMs, signal }, (error, _stdout, stderr) => {
      if (!error) return done();
      if (signal?.aborted) {
        return reject(new RecordingExportError("recording_export_aborted", "The export was cancelled"));
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return reject(new RecordingExportError("ffmpeg_unavailable", `ffmpeg not found (${ffmpeg})`));
      }
      reject(new RecordingExportError("ffmpeg_failed", String(stderr).trim().slice(-500) || error.message));
    });
  });
}

/**
 * Encodes JPEG frames to an H.264 MP4 (yuv420p, limited range, faststart) as long as the recorded span.
 * Timestamps sit on a 25 fps grid but the stream is variable-rate: a frame held for minutes is one encoded
 * frame, not thousands of duplicates. Every frame is padded onto one even-sized canvas: libx264 refuses odd
 * sizes (headless viewports are often odd-height) and a mid-stream size change would otherwise end the
 * video early.
 */
export async function encodeRecordingVideo(
  input: EncodeRecordingVideoInput,
): Promise<{ bytes: number; durationMs: number }> {
  if (input.frames.length === 0) {
    throw new RecordingExportError("recording_empty", "The recording has no frames to export");
  }
  const spanMs = input.endAtMs - (input.frames[0]?.capturedAtMs ?? input.endAtMs);
  if (spanMs > MAX_EXPORT_DURATION_MS) {
    throw new RecordingExportError(
      "recording_too_long",
      `The span is ${Math.round(spanMs / 1000)} s; exports are limited to ${durationText(MAX_EXPORT_DURATION_MS)}`,
    );
  }
  let width = 2;
  let height = 2;
  for (const frame of input.frames) {
    width = Math.max(width, Math.ceil(frame.width / 2) * 2);
    height = Math.max(height, Math.ceil(frame.height / 2) * 2);
  }
  const { list, slots } = concatList(input.frames, input.endAtMs);
  // Absolute, and `file:` below, so a name like `-x.mp4` or `tcp://…` is never an ffmpeg option or URL.
  const outPath = resolve(input.outPath);
  mkdirSync(dirname(outPath), { recursive: true });
  const partial = `${outPath}.${randomUUID()}.partial`;
  const listPath = `${partial}.ffconcat`;
  writeFileSync(listPath, list, { mode: 0o600 });
  const ffmpeg = input.ffmpegPath ?? process.env.BELLJAR_FFMPEG ?? "ffmpeg";
  const args = [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", listPath],
    ...["-vf", `pad=${width}:${height}:0:0,scale=out_range=tv,format=yuv420p`, "-fps_mode", "vfr"],
    // No B-frames: with reordering the MP4 muxer drops the held tail from the stream duration.
    ...["-enc_time_base", `1/${FPS}`, "-bf", "0", "-c:v", "libx264", "-preset", "veryfast"],
    ...["-movflags", "+faststart", "-f", "mp4", `file:${partial}`],
  ];
  try {
    await runFfmpeg(ffmpeg, args, input.timeoutMs ?? 120_000, input.signal);
    renameSync(partial, outPath);
  } finally {
    rmSync(listPath, { force: true });
    rmSync(partial, { force: true });
  }
  return { bytes: statSync(outPath).size, durationMs: (slots * 1000) / FPS };
}
