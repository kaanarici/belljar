// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScreencastFrame, SharedScreencast } from "@belljar/engine/internal";
import { HeadlessScreencastRecorder } from "../src/recorder.ts";
import { concatList, encodeRecordingVideo, jpegSize, RecordingExportError } from "../src/recording-export.ts";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function probe(path: string): {
  codec: string;
  pixFmt: string;
  width: number;
  height: number;
  duration: number;
} {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,pix_fmt,width,height:format=duration",
    ].concat(["-of", "json", path]),
    { encoding: "utf8" },
  );
  const json = JSON.parse(out) as {
    streams: Array<{ codec_name: string; pix_fmt: string; width: number; height: number }>;
    format: { duration: string };
  };
  const [s] = json.streams;
  if (!s) throw new Error(`no video stream in ${path}`);
  return {
    codec: s.codec_name,
    pixFmt: s.pix_fmt,
    width: s.width,
    height: s.height,
    duration: Number(json.format.duration),
  };
}

/** Names the dominant color of pixel (5,5) at `seconds` into the video. */
function colorAt(path: string, seconds: number): string {
  const rgb = execFileSync("ffmpeg", [
    ...["-v", "error", "-ss", String(seconds), "-i", path, "-frames:v", "1"],
    ...["-vf", "format=rgb24,crop=1:1:5:5", "-f", "rawvideo", "-"],
  ]);
  const [r = 0, g = 0, b = 0] = rgb;
  if (r > 180 && g > 180 && b < 90) return "yellow";
  if (r > 180 && g < 90 && b < 90) return "red";
  if (g > 90 && r < 90 && b < 90) return "green";
  if (b > 180 && r < 90 && g < 90) return "blue";
  return `rgb(${r},${g},${b})`;
}

/** A fake shared screencast: the test pushes frames; `frame()` returns the current screen. */
function fakeScreencast() {
  let listener: ((f: ScreencastFrame) => void) | undefined;
  const screencast = {
    addFrameListener: async (l: (f: ScreencastFrame) => void) => {
      listener = l;
      return () => {
        listener = undefined;
      };
    },
    frame: async () => null,
  };
  return {
    screencast: screencast as unknown as SharedScreencast,
    push: (f: ScreencastFrame) => listener?.(f),
  };
}

describe("recording MP4 export", () => {
  let dir = "";
  const jpeg: Record<string, string> = {};

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "belljar-rec-unit-"));
    if (!hasFfmpeg) return;
    for (const [color, size] of [
      ["red", "321x241"],
      ["green", "321x241"],
      ["blue", "321x241"],
      ["big", "640x481"],
    ] as const) {
      jpeg[color] = join(dir, `${color}.jpg`);
      // Odd height on purpose: headless viewports are often odd, which libx264 yuv420p refuses unpadded.
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=${color === "big" ? "yellow" : color}:s=${size}`,
        "-frames:v",
        "1",
        "-y",
        jpeg[color] ?? "",
      ]);
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("concat list is a 25 fps grid: frames hold until the next, a frame superseded in its slot drops", () => {
    const { list, slots } = concatList(
      [
        { filePath: "/a b/1.jpg", capturedAtMs: 1_000 },
        { filePath: "/a b/later.jpg", capturedAtMs: 1_015 },
        { filePath: "/it's/2.jpg", capturedAtMs: 1_250 },
      ],
      3_000,
    );
    expect(slots).toBe(50);
    expect(list.split("\n")).toEqual([
      "ffconcat version 1.0",
      "file '/a b/later.jpg'",
      "duration 0.240",
      "file '/it'\\''s/2.jpg'",
      "duration 1.720",
      "file '/it'\\''s/2.jpg'",
      "duration 0.040",
      "",
    ]);
  });

  test("jpegSize reads the start-of-frame marker", () => {
    expect(jpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0x01, 0xf1, 0x02, 0x81, 3]))).toEqual({
      width: 641,
      height: 497,
    });
    expect(jpegSize(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });

  test("missing ffmpeg is a typed ffmpeg_unavailable refusal", async () => {
    const frame = join(dir, "fake.jpg");
    writeFileSync(frame, new Uint8Array([0xff, 0xd8]));
    const err = await encodeRecordingVideo({
      frames: [{ filePath: frame, capturedAtMs: 0 }],
      endAtMs: 1_000,
      outPath: join(dir, "never.mp4"),
      ffmpegPath: join(dir, "no-such-ffmpeg"),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecordingExportError);
    expect((err as RecordingExportError).code).toBe("ffmpeg_unavailable");
  });

  test.skipIf(!hasFfmpeg)(
    "odd-size frames encode to even-padded H.264 lasting the wall-clock span",
    async () => {
      const out = join(dir, "span.mp4");
      const frames = [
        { filePath: jpeg.red ?? "", capturedAtMs: 10_000 },
        { filePath: jpeg.green ?? "", capturedAtMs: 10_040 },
        { filePath: jpeg.blue ?? "", capturedAtMs: 12_500 },
      ];
      const video = await encodeRecordingVideo({ frames, endAtMs: 15_700, outPath: out });
      expect(Math.abs(video.durationMs - 5_700)).toBeLessThanOrEqual(20);
      const info = probe(out);
      expect(info).toMatchObject({ codec: "h264", pixFmt: "yuv420p", width: 322, height: 242 });
      expect(Math.abs(info.duration * 1000 - 5_700)).toBeLessThan(100);
      expect(readFileSync(out).subarray(4, 8).toString()).toBe("ftyp");
      expect([0, 1.2, 2.35, 2.6, 5.6].map((t) => colorAt(out, t))).toEqual([
        "red",
        "green",
        "green",
        "blue",
        "blue",
      ]);
    },
  );

  test.skipIf(!hasFfmpeg)("a mid-recording size change keeps the full length on one canvas", async () => {
    const out = join(dir, "mixed.mp4");
    const frames = [
      { filePath: jpeg.red ?? "", capturedAtMs: 0 },
      { filePath: jpeg.big ?? "", capturedAtMs: 1_000 },
      { filePath: jpeg.blue ?? "", capturedAtMs: 2_000 },
    ];
    await encodeRecordingVideo({ frames, endAtMs: 3_000, outPath: out });
    const info = probe(out);
    expect(info).toMatchObject({ width: 640, height: 482 });
    expect(Math.abs(info.duration * 1000 - 3_000)).toBeLessThan(100);
    expect([0.5, 1.5, 2.9].map((t) => colorAt(out, t))).toEqual(["red", "yellow", "blue"]);
  });

  test.skipIf(!hasFfmpeg)(
    "per-tab spans, status guards and close stop the tab's video at its close",
    async () => {
      const { screencast, push } = fakeScreencast();
      const rec = new HeadlessScreencastRecorder(screencast, "lease-1", 1);
      const out = join(dir, "tab.mp4");
      const notEnabled = await rec.exportVideo(out).catch((e: unknown) => e);
      expect((notEnabled as RecordingExportError).code).toBe("recording_not_enabled");

      await rec.start();
      const t0 = Date.now();
      const frame = (tabId: string, color: string, atMs: number): ScreencastFrame => ({
        index: 0,
        capturedAtMs: atMs,
        width: 321,
        height: 241,
        mimeType: "image/jpeg",
        data: readFileSync(jpeg[color] ?? "").toString("base64"),
        tabId,
      });
      push(frame("A", "red", t0));
      push(frame("B", "green", t0 + 30));
      const inProgress = await rec.exportVideo(out).catch((e: unknown) => e);
      expect((inProgress as RecordingExportError).code).toBe("recording_in_progress");
      await new Promise((r) => setTimeout(r, 1_200));
      rec.noteTabClosed("B");
      push(frame("B", "blue", Date.now()));
      await new Promise((r) => setTimeout(r, 800));
      const manifest = await rec.stop();

      expect(manifest.frames.map((f) => f.tabId)).toEqual(["A", "B"]);
      const [a, b] = manifest.tabs ?? [];
      const lifetime = (manifest.stoppedAtMs ?? 0) - manifest.startedAtMs;
      expect(a).toMatchObject({ tabId: "A", frameCount: 1, endOffsetMs: lifetime });
      expect(b).toMatchObject({ tabId: "B", frameCount: 1, closed: true });
      expect(b?.endOffsetMs).toBeGreaterThanOrEqual(1_200);
      expect(b?.endOffsetMs).toBeLessThan(lifetime - 500);

      const unknown = await rec.exportVideo(out, { tabId: "Z" }).catch((e: unknown) => e);
      expect((unknown as RecordingExportError).code).toBe("recording_tab_not_found");

      const videoB = await rec.exportVideo(out, { tabId: "B" });
      expect(
        Math.abs(probe(out).duration * 1000 - ((b?.endOffsetMs ?? 0) - (b?.firstOffsetMs ?? 0))),
      ).toBeLessThan(100);
      expect(videoB).toMatchObject({ tabId: "B", codec: "h264", frameCount: 1 });

      const whole = await rec.exportVideo(join(dir, "whole.mp4"));
      expect(Math.abs(probe(whole.path).duration * 1000 - lifetime)).toBeLessThan(100);
      await rec.close();
    },
  );
});
