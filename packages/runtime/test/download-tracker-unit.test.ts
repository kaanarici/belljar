// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Downloads } from "../src/downloads.ts";
import { finishedDownloads, readDownload } from "../src/session-files.ts";

const listDownloads = async (downloads: Downloads) =>
  (await finishedDownloads(downloads)).map(({ entry }) => entry);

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

test("the finished download is listed and served by the name the site gave it", async () => {
  writeFileSync(join(dir, guid), "whole");
  tracker.onProgress({ guid, state: "completed", totalBytes: 5, receivedBytes: 5 });
  expect(await listDownloads(tracker)).toMatchObject([{ filename: "report.pdf", bytes: 5 }]);
  expect(Buffer.from((await readDownload(tracker, "report.pdf")).data ?? []).toString()).toBe("whole");
  await expect(readDownload(tracker, guid)).rejects.toThrow("download_not_found");
});

test("a second file of a name is told apart as a browser does, and one without a usable name keeps its id", async () => {
  const [second, third, nameless, long] = [2, 3, 4, 5].map((n) => guid.replace(/1$/, `${n}`));
  const longName = `${"é".repeat(125)}.pdf`;
  const names = {
    [guid]: "",
    [`${second}`]: "report.pdf",
    [`${third}`]: "report.pdf",
    [`${nameless}`]: "../x",
  };
  for (const [id, suggestedFilename] of [
    ...Object.entries(names),
    [long, longName],
    [`${long}b`, longName],
  ]) {
    writeFileSync(join(dir, `${id}`), `${id}`);
    if (id !== guid) tracker.onBegin({ guid: `${id}`, suggestedFilename });
    tracker.onProgress({ guid: `${id}`, state: "completed" });
  }
  const listed = (await listDownloads(tracker)).map(({ filename }) => filename);
  expect(listed.slice(0, 5)).toEqual([
    "report.pdf",
    "report (1).pdf",
    "report (2).pdf",
    `${nameless}`,
    longName,
  ]);
  expect(listed[5]).toEndWith("é (1).pdf");
  expect(Buffer.byteLength(listed[5] ?? "")).toBeLessThanOrEqual(255);
  expect(Buffer.from((await readDownload(tracker, "report (2).pdf")).data ?? []).toString()).toBe(`${third}`);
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

test("thousands of downloads of one name cost about what as many different names do", () => {
  const many = (nameOf: (n: number) => string): number => {
    const downloads = new Downloads();
    const startedAt = performance.now();
    for (let n = 0; n < 2_000; n++) {
      downloads.onBegin({ guid: `${n}`, suggestedFilename: nameOf(n) });
      downloads.onProgress({ guid: `${n}`, state: "completed" });
    }
    expect(new Set(downloads.receipts().map(({ filename }) => filename)).size).toBe(2_000);
    return performance.now() - startedAt;
  };
  const long = "a".repeat(230);
  const different = many((n) => `${n}.txt`);
  // One name, and names that are one as soon as they are cut to make room for a number.
  for (const nameOf of [
    () => `${long}.txt`,
    (n: number) => `${long}${n % 1_000}`.padEnd(251, "b").concat(".txt"),
  ])
    expect(many(nameOf)).toBeLessThan(different * 10 + 250);
});

test("a name is cut between characters, and half of one is not kept", () => {
  const smile = "\u{1F600}".repeat(62);
  for (const suggestedFilename of [`${smile}.txt`, `a${smile}.tx`, "half \ud83d.txt", `x.${"é".repeat(120)}`])
    for (const id of ["one", "two", "three"]) {
      tracker.onBegin({ guid: `${id} ${suggestedFilename}`, suggestedFilename });
      tracker.onProgress({ guid: `${id} ${suggestedFilename}`, state: "completed" });
    }
  const names = tracker.receipts().map(({ filename }) => filename);
  expect(new Set(names).size).toBe(12);
  for (const name of names) {
    expect([name, name.isWellFormed(), name.includes("\ufffd")]).toEqual([
      name,
      true,
      name.startsWith("half"),
    ]);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
  }
});
