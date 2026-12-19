// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveAtomically, writePrivateFile } from "../src/index.ts";

let dir: string;
let proto: FileHandle;
let realWrite: FileHandle["write"];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "file-transfer-unit-"));
  const probe = await open(join(dir, "probe"), "w");
  proto = Object.getPrototypeOf(probe) as FileHandle;
  realWrite = proto.write;
  await probe.close();
  rmSync(join(dir, "probe"));
});
afterEach(() => {
  proto.write = realWrite;
  rmSync(dir, { recursive: true, force: true });
});

/** Every write stores at most `cap` bytes, as a full pipe or a signal-interrupted write can. */
function shortWrites(cap: number) {
  const calls = { count: 0 };
  const bytesWrite = realWrite as (this: FileHandle, b: Uint8Array, o: number, l: number) => Promise<unknown>;
  proto.write = function (this: FileHandle, buffer: Uint8Array, offset = 0, length = buffer.byteLength) {
    calls.count += 1;
    return bytesWrite.call(this, buffer, offset, Math.min(cap, length));
  } as FileHandle["write"];
  return calls;
}

async function* chunks(...parts: string[]) {
  for (const part of parts) yield new TextEncoder().encode(part);
}

test("short writes are resumed until every byte the receipt attests is on disk", async () => {
  const calls = shortWrites(3);
  const path = join(dir, "out.bin");
  const written = await writePrivateFile(path, chunks("hello ", "short ", "writes"), 1024);
  const expected = "hello short writes";
  expect(readFileSync(path, "utf8")).toBe(expected);
  expect(written).toEqual({
    bytes: expected.length,
    sha256: createHash("sha256").update(expected).digest("hex"),
  });
  expect(calls.count).toBeGreaterThan(3);
});

test("a write that makes no progress fails and leaves no file", async () => {
  proto.write = (async () => ({
    bytesWritten: 0,
    buffer: new Uint8Array(),
  })) as unknown as FileHandle["write"];
  const path = join(dir, "stuck.bin");
  await expect(writePrivateFile(path, chunks("data"), 1024)).rejects.toThrow("no progress");
  expect(readdirSync(dir)).toEqual([]);
});

test("saveAtomically publishes the complete content despite short writes", async () => {
  shortWrites(2);
  const dest = join(dir, "nested", "file.txt");
  await saveAtomically(dest, chunks("abc", "defg"), 1024, { exclusive: true });
  expect(readFileSync(dest, "utf8")).toBe("abcdefg");
  expect(readdirSync(join(dir, "nested"))).toEqual(["file.txt"]);
});
