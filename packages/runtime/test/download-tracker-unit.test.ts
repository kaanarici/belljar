// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDownloadFiles } from "@belljar/contracts";
import { DownloadTracker } from "../src/network-downloads.ts";
import { listDownloads, readDownload } from "../src/session-files.ts";

const guid = "3f0c1a52-0000-4000-8000-000000000001";
let tracker: DownloadTracker;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "download-tracker-"));
  tracker = new DownloadTracker();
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

test("a file saved under its suggested name is listed only after it finishes", async () => {
  writeFileSync(join(dir, "report.pdf"), "half");
  expect(await listDownloads(tracker)).toEqual([]);
  await expect(readDownload(tracker, "report.pdf")).rejects.toThrow("download_not_found");
  writeFileSync(join(dir, "report.pdf"), "whole");
  tracker.onProgress({ guid, state: "completed" });
  expect(await listDownloads(tracker)).toMatchObject([{ filename: "report.pdf", bytes: 5 }]);
});

test("a repeated start does not hide a finished download", async () => {
  writeFileSync(join(dir, "report.pdf"), "whole");
  tracker.onProgress({ guid, state: "completed" });
  tracker.onBegin({ guid, suggestedFilename: "report.pdf" });
  expect(await listDownloads(tracker)).toHaveLength(1);
  expect(tracker.isBusy).toBe(false);
});

test("a file Chrome never announced is still listed", async () => {
  writeFileSync(join(dir, "from-a-driver.csv"), "a,b");
  expect(await listDownloads(tracker)).toMatchObject([{ filename: "from-a-driver.csv", bytes: 3 }]);
});

test("a finished download resolves every waiter, a closed tracker rejects them", async () => {
  const waits = [tracker.wait(1_000), tracker.wait(1_000)];
  tracker.onProgress({ guid, state: "completed" });
  expect((await Promise.all(waits)).map((r) => r.guid)).toEqual([guid, guid]);
  const other = new DownloadTracker();
  const pending = other.wait(1_000);
  other.close();
  await expect(pending).rejects.toThrow("closed while waiting");
});

test("a download that starts while an earlier directory is hashed stays out of the listing", async () => {
  const second = mkdtempSync(join(tmpdir(), "download-tracker-second-"));
  try {
    writeFileSync(join(dir, "first.csv"), "a,b");
    const listing = listDownloadFiles([dir, second], [], new Set());
    writeFileSync(join(second, "started-later"), "");
    expect((await listing).map((d) => d.filename)).toEqual(["first.csv"]);
  } finally {
    rmSync(second, { recursive: true, force: true });
  }
});
