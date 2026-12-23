// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIRE_LIMITS } from "@belljar/contracts";
import { type Screencast, type ScreencastFrame, TooManyWatchersError } from "@belljar/engine/internal";
import { Recorder, type SecretWatch } from "../src/recorder.ts";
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

function packetCount(path: string): number {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-count_packets",
      "-show_entries",
      "stream=nb_read_packets",
      path,
    ],
    { encoding: "utf8" },
  );
  return Number(out.match(/nb_read_packets=(\d+)/)?.[1] ?? Number.NaN);
}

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

/**
 * Names the dominant color of pixel (5,5) on screen at `seconds` into the video. Decodes onto a 25 fps
 * grid first: a variable-rate stream holds a frame for its whole duration, and an input seek would skip it.
 */
function colorAt(path: string, seconds: number): string {
  const rgb = execFileSync("ffmpeg", [
    ...["-v", "error", "-i", path, "-frames:v", "1"],
    ...["-vf", `fps=25,trim=start=${seconds},format=rgb24,crop=1:1:5:5`, "-f", "rawvideo", "-"],
  ]);
  const [r = 0, g = 0, b = 0] = rgb;
  if (r > 180 && g > 180 && b < 90) return "yellow";
  if (r > 180 && g < 90 && b < 90) return "red";
  if (g > 90 && r < 90 && b < 90) return "green";
  if (b > 180 && r < 90 && g < 90) return "blue";
  return `rgb(${r},${g},${b})`;
}

/** A frame with the pixel size the recorder takes from the JPEG while its bytes are in memory. */
function sized(filePath: string, capturedAtMs: number) {
  const size = existsSync(filePath) ? jpegSize(readFileSync(filePath)) : undefined;
  return { filePath, capturedAtMs, width: size?.width ?? 0, height: size?.height ?? 0 };
}

/** A recorder of whatever frames the test pushes. Each `watch` starts when the test says, or at once. */
function fakeRecorder({ isSlow = false, secrets }: { isSlow?: boolean; secrets?: SecretWatch } = {}) {
  const watchers = new Set<(frame: ScreencastFrame) => void>();
  const starts: { ok: () => void; fail: (error: Error) => void }[] = [];
  const screencast = {
    async watch({ onFrame }: { onFrame: (frame: ScreencastFrame) => void }) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      starts.push({ ok: resolve, fail: reject });
      if (!isSlow) resolve();
      await promise;
      watchers.add(onFrame);
      return () => watchers.delete(onFrame);
    },
  } as unknown as Screencast;
  const push = (frame: Partial<ScreencastFrame> = {}) => {
    const whole = { index: 0, capturedAtMs: Date.now(), width: 1, height: 1, data: "AA==", ...frame };
    for (const watcher of [...watchers]) watcher(whole as ScreencastFrame);
  };
  const recorder = new Recorder(() => screencast, { leaseId: "lease-1", generation: 1 }, secrets);
  return { recorder, push, watchers, starts };
}

describe("a recording of a session with secrets", () => {
  const picture = { capturedAtMs: 0, width: 1, height: 1, data: "AA==" } as ScreencastFrame;
  const never = () => new Promise<never>(() => {});

  // Nothing here ends when it is told to, so only the recorder's own limits can.
  for (const [what, secrets] of [
    ["the page never says what is on it", { showsSecret: never, cleanFrame: never }],
    ["Chrome never takes the picture", { showsSecret: async () => false, cleanFrame: never }],
  ] as const)
    test.concurrent(`a stop ends and says what is missing when ${what}`, async () => {
      const { recorder, push } = fakeRecorder({ secrets: { hasSecrets: true, ...secrets } });
      await recorder.start();
      push();
      await Bun.sleep(20);
      push();
      const asked = Date.now();
      const { frames, gaps, stoppedAtMs = 0, startedAtMs } = await recorder.finish();
      expect(Date.now() - asked).toBeLessThan(6_000);
      expect(frames).toEqual([]);
      expect(gaps).toEqual([
        {
          reason: "page_unanswered",
          startOffsetMs: expect.any(Number),
          endOffsetMs: stoppedAtMs - startedAtMs,
        },
      ]);
      recorder.close();
    }, 15_000);

  test("the manifest says from when to when a secret kept pictures out, and its hash covers that", async () => {
    let isShown = false;
    const secrets = { hasSecrets: true, showsSecret: async () => isShown, cleanFrame: async () => picture };
    const { recorder, push } = fakeRecorder({ secrets });
    const { startedAtMs } = await recorder.start();
    const at = async (offsetMs: number, shows: boolean) => {
      isShown = shows;
      Object.assign(picture, { capturedAtMs: startedAtMs + offsetMs });
      push({ capturedAtMs: startedAtMs + offsetMs });
      await Bun.sleep(5);
    };
    await at(10, false);
    expect(recorder.manifest().gaps).toBeUndefined();
    await at(20, true);
    const open = recorder.manifest();
    expect(open.gaps).toEqual([{ reason: "secret_shown", startOffsetMs: 20 }]);
    await at(30, true);
    await at(40, false);
    const { gaps, frameCount, manifestSha256 } = await recorder.finish();
    expect(gaps).toEqual([{ reason: "secret_shown", startOffsetMs: 20, endOffsetMs: 40 }]);
    expect(frameCount).toBe(2);
    expect(manifestSha256).not.toBe(open.manifestSha256);
    recorder.close();
  });
});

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
        `color=c=${color === "big" ? "yellow" : color}:s=${size},format=yuvj444p`,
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
      frames: [sized(frame, 0)],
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
        sized(jpeg.red ?? "", 10_000),
        sized(jpeg.green ?? "", 10_040),
        sized(jpeg.blue ?? "", 12_500),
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
    const frames = [sized(jpeg.red ?? "", 0), sized(jpeg.big ?? "", 1_000), sized(jpeg.blue ?? "", 2_000)];
    await encodeRecordingVideo({ frames, endAtMs: 3_000, outPath: out });
    const info = probe(out);
    expect(info).toMatchObject({ width: 640, height: 482 });
    expect(Math.abs(info.duration * 1000 - 3_000)).toBeLessThan(100);
    expect([0.5, 1.5, 2.9].map((t) => colorAt(out, t))).toEqual(["red", "yellow", "blue"]);
  });

  test.skipIf(!hasFfmpeg)(
    "per-tab spans, status guards and close stop the tab's video at its close",
    async () => {
      const { recorder: rec, push } = fakeRecorder();
      const out = join(dir, "tab.mp4");
      const notEnabled = await rec.exportVideo(out).catch((e: unknown) => e);
      expect((notEnabled as RecordingExportError).code).toBe("recording_not_enabled");

      await rec.start();
      const t0 = Date.now();
      const frame = (tabId: string, color: string, atMs: number) => ({
        capturedAtMs: atMs,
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
  test("a frame path with a line break cannot reach the concat list", () => {
    expect(() => concatList([{ filePath: "/x\nfile /etc/passwd", capturedAtMs: 0 }], 1_000)).toThrow(
      /line break/,
    );
    expect(() => concatList([{ filePath: "/x\r.jpg", capturedAtMs: 0 }], 1_000)).toThrow(/line break/);
  });

  test("a span past the export cap is refused as recording_too_long before ffmpeg runs", async () => {
    const err = await encodeRecordingVideo({
      frames: [sized(join(dir, "fake.jpg"), 0)],
      endAtMs: WIRE_LIMITS.MAX_REVIEWED_SESSION_MS + 1,
      outPath: join(dir, "long.mp4"),
      ffmpegPath: join(dir, "no-such-ffmpeg"),
    }).catch((e: unknown) => e);
    expect((err as RecordingExportError).code).toBe("recording_too_long");
  });

  test.skipIf(!hasFfmpeg)(
    "a static 10-minute recording encodes its distinct frames, not 15,000 slots",
    async () => {
      const out = join(dir, "static.mp4");
      const frames = [sized(jpeg.red ?? "", 0), sized(jpeg.blue ?? "", 300_000)];
      const video = await encodeRecordingVideo({ frames, endAtMs: 600_000, outPath: out });
      expect(video.durationMs).toBe(600_000);
      expect(packetCount(out)).toBeLessThanOrEqual(4);
      expect(Math.abs(probe(out).duration - 600)).toBeLessThan(0.1);
      expect([1, 299.9, 300.1, 599.9].map((t) => colorAt(out, t))).toEqual(["red", "red", "blue", "blue"]);
    },
    30_000,
  );

  test.skipIf(!hasFfmpeg)(
    "a recording of the longest session there can be still becomes a video",
    async () => {
      const out = join(dir, "day.mp4");
      const lasts = WIRE_LIMITS.MAX_REVIEWED_SESSION_MS;
      const frames = [sized(jpeg.red ?? "", 0), sized(jpeg.blue ?? "", lasts / 2)];
      const video = await encodeRecordingVideo({ frames, endAtMs: lasts, outPath: out });
      expect(video.durationMs).toBe(lasts);
      expect(packetCount(out)).toBeLessThanOrEqual(4);
      expect(Math.abs(probe(out).duration - lasts / 1000)).toBeLessThan(0.1);
    },
  );

  test.skipIf(!hasFfmpeg)("the canvas comes from recorded sizes, never from re-reading frames", async () => {
    const out = join(dir, "canvas.mp4");
    const frames = [{ filePath: jpeg.red ?? "", capturedAtMs: 0, width: 401, height: 301 }];
    await encodeRecordingVideo({ frames, endAtMs: 1_000, outPath: out });
    expect(probe(out)).toMatchObject({ width: 402, height: 302 });
  });

  test.skipIf(!hasFfmpeg)(
    "relative output paths starting with '-' or a URL scheme write local files",
    async () => {
      const cwd = process.cwd();
      process.chdir(dir);
      try {
        for (const [outPath, expectedFile] of [
          ["-dash.mp4", join(dir, "-dash.mp4")],
          ["tcp://127.0.0.1:1/x.mp4", join(dir, "tcp:/127.0.0.1:1/x.mp4")],
        ] as const) {
          const video = await encodeRecordingVideo({
            frames: [sized(jpeg.red ?? "", 0)],
            endAtMs: 1_000,
            outPath,
          });
          expect(video.bytes).toBeGreaterThan(0);
          expect(existsSync(expectedFile)).toBe(true);
        }
      } finally {
        process.chdir(cwd);
      }
    },
  );

  test.skipIf(!hasFfmpeg)("an aborted export kills ffmpeg and leaves no output", async () => {
    const slow = join(dir, "slow-ffmpeg.sh");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(slow, 0o755);
    const controller = new AbortController();
    const started = Date.now();
    const pending = encodeRecordingVideo({
      frames: [sized(jpeg.red ?? "", 0)],
      endAtMs: 1_000,
      outPath: join(dir, "aborted.mp4"),
      ffmpegPath: slow,
      signal: controller.signal,
    }).catch((e: unknown) => e);
    setTimeout(() => controller.abort(), 100);
    const err = await pending;
    expect((err as RecordingExportError).code).toBe("recording_export_aborted");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(join(dir, "aborted.mp4"))).toBe(false);
  });

  test("start is refused while an export is encoding, so the encode keeps its frames", async () => {
    const slow = join(dir, "slow-fail-ffmpeg.sh");
    writeFileSync(slow, "#!/bin/sh\nsleep 1\nexit 1\n");
    chmodSync(slow, 0o755);
    const prior = process.env.BELLJAR_FFMPEG;
    process.env.BELLJAR_FFMPEG = slow;
    const { recorder: rec, push } = fakeRecorder();
    try {
      await rec.start();
      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 9, 0, 17, 3, 0, 0]);
      push({ data: Buffer.from(bytes).toString("base64") });
      const before = await rec.stop();
      const exporting = rec.exportVideo(join(dir, "race.mp4")).catch((e: unknown) => e);
      const refused = await rec.start().catch((e: unknown) => e);
      expect((refused as RecordingExportError).code).toBe("recording_export_in_progress");
      expect(((await exporting) as RecordingExportError).code).toBe("ffmpeg_failed");
      expect(rec.manifest()).toMatchObject({ recordingId: before.recordingId, frameCount: 1 });
      expect(rec.manifest().frames[0]).not.toHaveProperty("width");
      expect((await rec.start()).recordingId).not.toBe(before.recordingId);
    } finally {
      if (prior === undefined) delete process.env.BELLJAR_FFMPEG;
      else process.env.BELLJAR_FFMPEG = prior;
      await rec.close();
    }
  });

  test("the manifest hash covers per-tab spans", async () => {
    const { recorder: rec, push } = fakeRecorder();
    await rec.start();
    push({ tabId: "T" });
    const open = rec.manifest().manifestSha256;
    rec.noteTabClosed("T");
    expect(rec.manifest().manifestSha256).not.toBe(open);
    rec.close();
  });

  test("a full screencast and a closed session refuse a start by name", async () => {
    const { recorder: rec, starts } = fakeRecorder({ isSlow: true });
    const full = rec.start().catch((e: unknown) => e);
    starts[0]?.fail(new TooManyWatchersError());
    expect(((await full) as RecordingExportError).code).toBe("recording_subscriber_limit");
    expect(rec.dir).toBeNull();
    rec.close();
    const closed = await rec.start().catch((e: unknown) => e);
    expect((closed as RecordingExportError).code).toBe("recording_closed");
  });

  test("frames are private files that go when the session ends", async () => {
    const { recorder: rec, push } = fakeRecorder();
    const { tempDir } = await rec.start({ maxFrames: 2 });
    for (let index = 0; index < 3; index++) push();
    const { frames, cappedBy } = rec.stop();
    expect({ count: frames.length, cappedBy }).toEqual({ count: 2, cappedBy: "max_frames" });
    expect(statSync(tempDir).mode & 0o777).toBe(0o700);
    expect(statSync(frames[0]?.filePath ?? "").mode & 0o777).toBe(0o600);
    const copy = rec.exportTo(join(dir, "copy"));
    rec.close();
    expect(existsSync(tempDir)).toBe(false);
    expect(copy.frames.every(({ filePath }) => existsSync(filePath))).toBe(true);
  });

  for (const order of [
    [0, 1],
    [1, 0],
  ] as const)
    test(`start, stop, start keeps one watcher, whichever start is done first (${order})`, async () => {
      const { recorder: rec, push, watchers, starts } = fakeRecorder({ isSlow: true });
      const first = rec.start();
      rec.stop();
      const second = rec.start();
      for (const index of order) starts[index]?.ok();
      const [, { tempDir }] = await Promise.all([first, second]);
      expect(watchers.size).toBe(1);
      push();
      expect(rec.manifest()).toMatchObject({ frameCount: 1, tempDir });
      rec.stop();
      expect(watchers.size).toBe(0);
      rec.close();
    });

  test("an old start failing late leaves the new recording alone", async () => {
    const { recorder: rec, push, starts } = fakeRecorder({ isSlow: true });
    const first = rec.start();
    rec.stop();
    const second = rec.start();
    starts[1]?.ok();
    const { tempDir } = await second;
    starts[0]?.fail(new Error("late failure"));
    await expect(first).rejects.toThrow("late failure");
    push();
    expect(rec.manifest()).toMatchObject({ frameCount: 1, tempDir });
    expect(existsSync(tempDir)).toBe(true);
    rec.close();
  });
});
