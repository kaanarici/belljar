// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeSession } from "@belljar/runtime";
import { streamLeaseUpload } from "../src/lease-files.ts";

let root: string;
let runtime: RuntimeSession;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lease-files-commit-"));
  runtime = {
    enableDownloads: async () => root,
    downloadDirectory: root,
    downloads: () => [],
  } as unknown as RuntimeSession;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const partials = () => readdirSync(join(root, ".partials"));
const upload = (name: string, body: ReadableStream<Uint8Array> | null, declared?: number) =>
  streamLeaseUpload({}, runtime, name, body, declared).catch((e: unknown) => e);

function stream(parts: Uint8Array[], fail?: Error) {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = parts.shift();
      if (next) controller.enqueue(next);
      else if (fail) controller.error(fail);
      else controller.close();
    },
  });
}

test("a committed upload leaves nothing in the partials directory", async () => {
  const receipt = await upload("ok.txt", stream([new TextEncoder().encode("hello")]));
  expect(receipt).toMatchObject({ filename: "ok.txt", bytes: 5 });
  expect(readdirSync(join(root, "uploads"))).toEqual(["ok.txt"]);
  expect(partials()).toEqual([]);
});

test("an aborted body leaves no partial", async () => {
  const error = await upload("abort.bin", stream([new Uint8Array(1024)], new Error("client went away")));
  expect(String(error)).toContain("client went away");
  expect(readdirSync(join(root, "uploads"))).toEqual([]);
  expect(partials()).toEqual([]);
});

test("a body streamed past its declared size is 413 and leaves no partial", async () => {
  const error = await upload("big.bin", stream([new Uint8Array(64 * 1024)]), 1024);
  expect(error).toMatchObject({ status: 413 });
  expect(readdirSync(join(root, "uploads"))).toEqual([]);
  expect(partials()).toEqual([]);
});

test("a failed commit removes the staged partial and keeps the original error", async () => {
  // The destination is a non-empty directory, so the final rename fails after the whole body was staged.
  mkdirSync(join(root, "uploads", "taken", "inner"), { recursive: true });
  const error = await upload("taken", stream([new Uint8Array(4096).fill(1)]));
  expect(error).toBeInstanceOf(Error);
  expect((error as NodeJS.ErrnoException).code).toMatch(/^(EISDIR|ENOTEMPTY|EEXIST|ENOTDIR)$/);
  expect(partials()).toEqual([]);
  expect(readdirSync(join(root, "uploads", "taken"))).toEqual(["inner"]);
});
