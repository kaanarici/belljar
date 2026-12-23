// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Downloads } from "../src/downloads.ts";
import { listDownloads, readDownload } from "../src/session-files.ts";

const guid = "3f0c1a52-0000-4000-8000-000000000001";
let tracker: Downloads;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "download-tracker-"));
  tracker = new Downloads();
  tracker.dir = dir;
  tracker.onBegin({ guid, url: "https://shop.test/r", suggestedFilename: "report.pdf" });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the empty file Chrome reserves is neither listed nor served", async () => {
  writeFileSync(join(dir, guid), "");
  expect(await listDownloads(tracker)).toEqual([]);
  for (const name of [guid, "report.pdf"])
    await expect(readDownload(tracker, name)).rejects.toThrow("download_not_found");
});

test("the finished download is listed with its name and served by either name", async () => {
  writeFileSync(join(dir, guid), "whole");
  tracker.onProgress({ guid, state: "completed", totalBytes: 5, receivedBytes: 5 });
  expect(await listDownloads(tracker)).toMatchObject([
    { filename: guid, bytes: 5, suggestedFilename: "report.pdf" },
  ]);
  for (const name of [guid, "report.pdf"])
    expect(Buffer.from((await readDownload(tracker, name)).data ?? []).toString()).toBe("whole");
});

test("a guid file is not listed before its start is announced, nor after it is canceled", async () => {
  const early = guid.replace(/1$/, "2");
  writeFileSync(join(dir, early), "");
  expect(await listDownloads(tracker)).toEqual([]);
  tracker.onBegin({ guid: early, suggestedFilename: "other.pdf" });
  tracker.onProgress({ guid: early, state: "canceled" });
  expect(await listDownloads(tracker)).toEqual([]);
});

test("a repeated start does not reopen a finished download", () => {
  tracker.onProgress({ guid, state: "completed" });
  tracker.onBegin({ guid, suggestedFilename: "report.pdf" });
  expect(tracker.isBusy).toBe(false);
});

test("a file Chrome never announced is still listed", async () => {
  writeFileSync(join(dir, "from-a-driver.csv"), "a,b");
  expect(await listDownloads(tracker)).toMatchObject([{ filename: "from-a-driver.csv", bytes: 3 }]);
});

test("each wait gets the next download, one a second after the first and one that was there before", async () => {
  const next = guid.replace(/1$/, "2");
  const both = [tracker.next(1_000), tracker.next(1_000)];
  tracker.onProgress({ guid, state: "completed" });
  tracker.onBegin({ guid: next, suggestedFilename: "other.pdf" });
  tracker.onProgress({ guid: next, state: "completed" });
  expect((await Promise.all(both)).map((r) => r.guid)).toEqual([guid, next]);
  await expect(tracker.next(20)).rejects.toMatchObject({ reason: "no_download" });
  tracker.onBegin({ guid: `${guid}3`, suggestedFilename: "third.pdf" });
  await expect(tracker.next(20)).rejects.toThrow("still under way");
  tracker.onProgress({ guid: `${guid}3`, state: "canceled" });
  await expect(tracker.next(20)).rejects.toThrow("The download of third.pdf was canceled");
});

test("a closed tracker rejects who waits", async () => {
  const pending = tracker.next(1_000);
  tracker.close();
  await expect(pending).rejects.toThrow("closed while waiting");
});
