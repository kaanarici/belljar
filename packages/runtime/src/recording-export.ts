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
/** Longer spans are refused up front: an encode must finish well inside one request. */
export const MAX_EXPORT_DURATION_MS = WIRE_LIMITS.MAX_REVIEWED_SESSION_MS;

/** Pixel size from a JPEG's start-of-frame marker, or undefined when the bytes are not a JPEG. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const word = (at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
  for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff; i += 2 + word(i + 2)) {
    const marker = bytes[i + 1] ?? 0;
    // The others in this range hold tables.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { width: word(i + 7), height: word(i + 5) };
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
  const startMs = frames[0]?.capturedAtMs ?? endAtMs;
  const slotOf = (ms: number) => Math.round(((ms - startMs) * FPS) / 1000);
  const slots = Math.max(1, slotOf(endAtMs));
  const starts = frames.map(({ capturedAtMs }) => Math.min(slotOf(capturedAtMs), slots - 1));
  const lines = frames.flatMap(({ filePath }, i) => {
    if (/[\r\n]/.test(filePath)) throw new Error("Recording frame path contains a line break");
    const held = (starts[i + 1] ?? slots) - (starts[i] ?? 0);
    const entry = (count: number) => [
      `file '${filePath.replaceAll("'", "'\\''")}'`,
      `duration ${(count / FPS).toFixed(3)}`,
    ];
    if (i < frames.length - 1) return held ? entry(held) : [];
    return held > 1 ? [...entry(held - 1), ...entry(1)] : entry(1);
  });
  return { list: `${["ffconcat version 1.0", ...lines].join("\n")}\n`, slots };
}

function runFfmpeg(ffmpeg: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(ffmpeg, args, { timeout: timeoutMs, signal, killSignal: "SIGKILL" }, (error, _, stderr) => {
      const fail = (code: RecordingExportErrorCode, message: string) =>
        reject(new RecordingExportError(code, message));
      if (!error) resolve();
      else if (signal?.aborted) fail("recording_export_aborted", "The export was cancelled");
      else if ((error as NodeJS.ErrnoException).code === "ENOENT")
        fail("ffmpeg_unavailable", `ffmpeg not found (${ffmpeg})`);
      else fail("ffmpeg_failed", String(stderr).trim().slice(-500) || error.message);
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
export async function encodeRecordingVideo({
  frames,
  endAtMs,
  outPath,
  ffmpegPath = process.env.BELLJAR_FFMPEG ?? "ffmpeg",
  timeoutMs = 120_000,
  signal,
}: EncodeRecordingVideoInput): Promise<{ bytes: number; durationMs: number }> {
  const [first] = frames;
  if (!first) throw new RecordingExportError("recording_empty", "The recording has no frames to export");
  const spanMs = endAtMs - first.capturedAtMs;
  if (spanMs > MAX_EXPORT_DURATION_MS)
    throw new RecordingExportError(
      "recording_too_long",
      `The span is ${Math.round(spanMs / 1000)} s; exports are limited to ${durationText(MAX_EXPORT_DURATION_MS)}`,
    );
  const largest = (side: "width" | "height") =>
    2 * frames.reduce((most, frame) => Math.max(most, Math.ceil(frame[side] / 2)), 1);
  const { list, slots } = concatList(frames, endAtMs);
  // Absolute, and `file:` below, so a name like `-x.mp4` or `tcp://…` is never an ffmpeg option or URL.
  const path = resolve(outPath);
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.${randomUUID()}.partial`;
  const listPath = `${partial}.ffconcat`;
  writeFileSync(listPath, list, { mode: 0o600 });
  const pad = `pad=${largest("width")}:${largest("height")}:0:0,scale=out_range=tv,format=yuv420p`;
  const args = [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", listPath],
    ...["-vf", pad, "-fps_mode", "vfr"],
    // No B-frames: with reordering the MP4 muxer drops the held tail from the stream duration.
    ...["-enc_time_base", `1/${FPS}`, "-bf", "0", "-c:v", "libx264", "-preset", "veryfast"],
    ...["-movflags", "+faststart", "-f", "mp4", `file:${partial}`],
  ];
  try {
    await runFfmpeg(ffmpegPath, args, timeoutMs, signal);
    renameSync(partial, path);
  } finally {
    for (const file of [listPath, partial]) rmSync(file, { force: true });
  }
  return { bytes: statSync(path).size, durationMs: (slots * 1000) / FPS };
}
