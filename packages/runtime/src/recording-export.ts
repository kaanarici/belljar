// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const RECORDING_EXPORT_ERROR_CODES = [
  "recording_not_enabled",
  "recording_in_progress",
  "recording_tab_not_found",
  "recording_empty",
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
}

export interface EncodeRecordingVideoInput {
  /** Frames in capture order; each shows until the next one, the last until `endAtMs`. */
  frames: readonly RecordedVideoFrame[];
  endAtMs: number;
  outPath: string;
  /** Defaults to `BELLJAR_FFMPEG`, else `ffmpeg` on PATH. */
  ffmpegPath?: string;
  timeoutMs?: number;
}

const FPS = 25;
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
  frames: readonly RecordedVideoFrame[],
  endAtMs: number,
): { list: string; slots: number } {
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

/**
 * Encodes JPEG frames to a 25 fps H.264 MP4 (yuv420p, limited range, faststart) as long as the recorded
 * span. Every frame is padded onto one even-sized canvas: libx264 refuses odd sizes (headless viewports
 * are often odd-height) and a mid-stream size change would otherwise end the video early.
 */
export async function encodeRecordingVideo(
  input: EncodeRecordingVideoInput,
): Promise<{ bytes: number; durationMs: number }> {
  if (input.frames.length === 0) {
    throw new RecordingExportError("recording_empty", "The recording has no frames to export");
  }
  let width = 2;
  let height = 2;
  for (const frame of input.frames) {
    const size = jpegSize(readFileSync(frame.filePath));
    width = Math.max(width, Math.ceil((size?.width ?? 0) / 2) * 2);
    height = Math.max(height, Math.ceil((size?.height ?? 0) / 2) * 2);
  }
  const { list, slots } = concatList(input.frames, input.endAtMs);
  mkdirSync(dirname(input.outPath), { recursive: true });
  const partial = `${input.outPath}.${randomUUID()}.partial`;
  const listPath = `${partial}.ffconcat`;
  writeFileSync(listPath, list, { mode: 0o600 });
  const ffmpeg = input.ffmpegPath ?? process.env.BELLJAR_FFMPEG ?? "ffmpeg";
  const args = [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", listPath],
    ...["-vf", `pad=${width}:${height}:0:0,scale=out_range=tv,format=yuv420p`, "-fps_mode", "cfr"],
    ...["-r", String(FPS), "-frames:v", String(slots), "-c:v", "libx264", "-preset", "veryfast"],
    ...["-movflags", "+faststart", "-f", "mp4", partial],
  ];
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(ffmpeg, args, { timeout: input.timeoutMs ?? 120_000 }, (error, _stdout, stderr) => {
        if (!error) return resolve();
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return reject(new RecordingExportError("ffmpeg_unavailable", `ffmpeg not found (${ffmpeg})`));
        }
        reject(new RecordingExportError("ffmpeg_failed", String(stderr).trim().slice(-500) || error.message));
      });
    });
    renameSync(partial, input.outPath);
  } finally {
    rmSync(listPath, { force: true });
    rmSync(partial, { force: true });
  }
  return { bytes: statSync(input.outPath).size, durationMs: (slots * 1000) / FPS };
}
