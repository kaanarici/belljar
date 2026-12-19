// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScreencastFrame, ScreencastFrameListener, SharedScreencast } from "@belljar/engine/internal";
import { sweepStaleRecordingDirs } from "../src/index.ts";
import { HeadlessScreencastRecorder } from "../src/recorder.ts";
import { RECORDING_TEMP_FORMAT } from "../src/recording-temp.ts";

let root: string;
let base: string;
const old = new Date(Date.now() - 49 * 3600_000);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sweep-test-"));
  base = join(root, "recordings");
  mkdirSync(base);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const v1 = (pid: number) =>
  JSON.stringify({ format: RECORDING_TEMP_FORMAT, pid, startedAtMs: old.getTime(), recordingId: "r" });

function directory(name: string, stamp?: string, aged = true) {
  const dir = join(base, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "data.bin"), "user data");
  if (stamp !== undefined) writeFileSync(join(dir, ".owner"), stamp);
  if (aged) utimesSync(dir, old, old);
  return dir;
}

test("only a v1-stamped directory whose owner is dead is removed", () => {
  const live = directory("belljar-rec-live", v1(process.pid));
  const dead = directory("belljar-rec-dead", v1(123));
  const removed = sweepStaleRecordingDirs(base, (pid) => pid === process.pid);
  expect(removed).toBe(1);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(dead)).toBe(false);
  sweepStaleRecordingDirs(base);
  expect(existsSync(live)).toBe(true);
});

test("unstamped, legacy-stamped and unrelated directories survive at any age", () => {
  const exportDir = directory("belljar-rec-export-foo");
  const user = directory("belljar-rec-user");
  const fresh = directory("belljar-rec-fresh", undefined, false);
  const legacy = directory("belljar-rec-legacy", JSON.stringify({ pid: 123, startedAtMs: 1 }));
  const wrongFormat = directory("belljar-rec-other-format", v1(123).replace(RECORDING_TEMP_FORMAT, "v0"));
  const torn = directory("belljar-rec-torn", v1(123).slice(0, 20));
  const unrelated = directory("other", v1(123));
  expect(sweepStaleRecordingDirs(base, () => false)).toBe(0);
  for (const dir of [exportDir, user, fresh, legacy, wrongFormat, torn, unrelated]) {
    expect(readFileSync(join(dir, "data.bin"), "utf8")).toBe("user data");
  }
});

test("refuses symlink entries and symlink owner stamps", () => {
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, ".owner"), v1(123));
  const link = join(base, "belljar-rec-link");
  symlinkSync(outside, link);
  const dir = directory("belljar-rec-other");
  symlinkSync(join(outside, ".owner"), join(dir, ".owner"));
  expect(sweepStaleRecordingDirs(base, () => false)).toBe(0);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(existsSync(join(outside, ".owner"))).toBe(true);
  expect(existsSync(dir)).toBe(true);
});

test("a stamp that changes between the liveness check and removal keeps the directory", () => {
  const dir = directory("belljar-rec-swapped", v1(123));
  const removed = sweepStaleRecordingDirs(base, () => {
    writeFileSync(join(dir, ".owner"), JSON.stringify({ note: "now owned by someone else" }));
    return false;
  });
  expect(removed).toBe(0);
  expect(existsSync(join(dir, "data.bin"))).toBe(true);
});

test("start writes a private v1 stamp matching the live recorder and close removes it", async () => {
  const cast = { addFrameListener: async () => () => undefined } as unknown as SharedScreencast;
  const recorder = new HeadlessScreencastRecorder(cast, "test", 1);
  try {
    const manifest = await recorder.start();
    const owner = join(manifest.tempDir, ".owner");
    expect(lstatSync(owner).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(owner, "utf8"))).toEqual({
      format: RECORDING_TEMP_FORMAT,
      pid: process.pid,
      startedAtMs: manifest.startedAtMs,
      recordingId: manifest.recordingId,
    });
    await recorder.close();
    expect(existsSync(manifest.tempDir)).toBe(false);
  } finally {
    recorder.cleanupSync();
  }
});

const frame = (index: number): ScreencastFrame => ({
  index,
  capturedAtMs: Date.now(),
  width: 1,
  height: 1,
  mimeType: "image/jpeg",
  data: Buffer.from(`frame-${index}`).toString("base64"),
});

/** A screencast whose attaches resolve only when the test says so. */
function delayedCast() {
  const listeners = new Set<ScreencastFrameListener>();
  const pending: Array<{ attach: () => void; fail: (e: Error) => void }> = [];
  const cast = {
    addFrameListener: (listener: ScreencastFrameListener) =>
      new Promise<() => void>((resolve, reject) => {
        pending.push({
          attach: () => {
            listeners.add(listener);
            resolve(() => void listeners.delete(listener));
          },
          fail: reject,
        });
      }),
  } as unknown as SharedScreencast;
  const emit = (f: ScreencastFrame) => {
    for (const listener of [...listeners]) listener(f);
  };
  return { cast, listeners, pending, emit };
}

for (const order of ["first-attach-last", "first-attach-first"] as const)
  test(`start, stop, start with a delayed attach (${order}) keeps one listener on the live attempt`, async () => {
    const fake = delayedCast();
    const recorder = new HeadlessScreencastRecorder(fake.cast, "race", 1);
    try {
      const a = recorder.start();
      await recorder.stop();
      const b = recorder.start();
      const [first, second] = fake.pending;
      if (!first || !second) throw new Error("both attaches should be pending");
      if (order === "first-attach-first") {
        first.attach();
        await a;
        second.attach();
      } else {
        second.attach();
        first.attach();
        await a;
      }
      const manifest = await b;
      expect(fake.listeners.size).toBe(1);
      fake.emit(frame(1));
      expect(recorder.manifest().frameCount).toBe(1);
      expect(recorder.tempDirectory).toBe(manifest.tempDir);
      expect(readdirSync(manifest.tempDir).sort()).toEqual([".owner", "frame-0001.jpg"]);
      await recorder.stop();
      expect(fake.listeners.size).toBe(0);
    } finally {
      recorder.cleanupSync();
    }
  });

test("a late attach failure from an obsolete start leaves the live attempt and its directory alone", async () => {
  const fake = delayedCast();
  const recorder = new HeadlessScreencastRecorder(fake.cast, "race", 1);
  try {
    const a = recorder.start();
    await recorder.stop();
    const b = recorder.start();
    fake.pending[1]?.attach();
    const manifest = await b;
    fake.pending[0]?.fail(new Error("late failure"));
    await expect(a).rejects.toThrow("late failure");
    expect(recorder.isRecording).toBe(true);
    expect(existsSync(join(manifest.tempDir, ".owner"))).toBe(true);
    fake.emit(frame(1));
    expect(recorder.manifest().frameCount).toBe(1);
  } finally {
    recorder.cleanupSync();
  }
});
