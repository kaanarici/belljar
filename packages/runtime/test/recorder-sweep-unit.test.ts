// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SharedScreencast } from "@belljar/engine/internal";
import { sweepStaleRecordingDirs } from "../src/index.ts";
import { HeadlessScreencastRecorder } from "../src/recorder.ts";

let root: string;
let base: string;
const old = new Date(Date.now() - 25 * 3600_000);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sweep-test-"));
  base = join(root, "recordings");
  mkdirSync(base);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function directory(name: string, pid?: number) {
  const dir = join(base, name);
  mkdirSync(dir);
  if (pid) writeFileSync(join(dir, ".owner"), JSON.stringify({ pid, startedAtMs: old.getTime() }));
  return dir;
}

test("dead owners are swept immediately while live recordings survive even after a day", () => {
  const live = directory("belljar-rec-live", process.pid);
  const dead = directory("belljar-rec-dead", 123);
  utimesSync(live, old, old);
  sweepStaleRecordingDirs(base, (pid) => pid === process.pid);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(dead)).toBe(false);
  sweepStaleRecordingDirs(base);
  expect(existsSync(live)).toBe(true);
});

test("only expired unowned recordings are swept", () => {
  const fresh = directory("belljar-rec-fresh");
  const expired = directory("belljar-rec-old");
  const unrelated = directory("other", 123);
  utimesSync(expired, old, old);
  sweepStaleRecordingDirs(base, () => false);
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(expired)).toBe(false);
  expect(existsSync(unrelated)).toBe(true);
});

test("refuses symlink entries and symlink owner stamps", () => {
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, ".owner"), JSON.stringify({ pid: 123, startedAtMs: 1 }));
  const link = join(base, "belljar-rec-link");
  symlinkSync(outside, link);
  const dir = directory("belljar-rec-other");
  symlinkSync(join(outside, ".owner"), join(dir, ".owner"));
  utimesSync(dir, old, old);
  sweepStaleRecordingDirs(base, () => false);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(existsSync(join(outside, ".owner"))).toBe(true);
  expect(existsSync(dir)).toBe(true);
});

test("start writes a private stamp matching the live recorder and close removes it", async () => {
  const cast = { addFrameListener: async () => () => undefined } as unknown as SharedScreencast;
  const recorder = new HeadlessScreencastRecorder(cast, "test", 1);
  try {
    const manifest = await recorder.start();
    const owner = join(manifest.tempDir, ".owner");
    expect(lstatSync(owner).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(owner, "utf8"))).toEqual({
      pid: process.pid,
      startedAtMs: manifest.startedAtMs,
    });
    await recorder.close();
    expect(existsSync(manifest.tempDir)).toBe(false);
  } finally {
    recorder.cleanupSync();
  }
});
