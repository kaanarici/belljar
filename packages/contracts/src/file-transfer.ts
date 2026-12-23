// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, linkSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { ignored } from "./process.ts";

/** Header naming a streamed upload when the `filename` query parameter is absent. */
export const UPLOAD_FILENAME_HEADER = "x-belljar-filename";

/** One path segment of 1..255 UTF-8 bytes: no separators, dot segments, NUL or control characters. */
export function isSafeBasename(name: string): boolean {
  const bytes = Buffer.byteLength(name);
  return bytes > 0 && bytes <= 255 && name !== "." && !/[/\\\p{Cc}]|\.\./u.test(name);
}

/** `name`, or "name (1).ext" as a browser has it when that is taken, and still short enough for a name. */
export function freeName(name: string, isTaken: (name: string) => boolean): string {
  const { name: stem, ext } = parse(name);
  let free = name;
  for (let count = 1; isTaken(free); count += 1) {
    const end = ` (${count})${ext}`;
    let start = stem;
    while (start && Buffer.byteLength(start + end) > 255) start = start.slice(0, -1);
    free = start + end;
  }
  return free;
}

/** A streamed body passed `limit` bytes; the partial file is already gone. */
export class FileTooLargeError extends Error {
  readonly code = "payload_too_large" as const;
  constructor(readonly limit: number) {
    super(`file exceeds ${limit} bytes`);
    this.name = "FileTooLargeError";
  }
}

export interface WrittenFile {
  bytes: number;
  sha256: string;
}

/** `write` may store fewer bytes than asked; the receipt attests every byte, so write the rest too. */
async function writeFully(file: FileHandle, chunk: Uint8Array): Promise<void> {
  for (let done = 0; done < chunk.byteLength; ) {
    const { bytesWritten } = await file.write(chunk, done, chunk.byteLength - done);
    if (bytesWritten <= 0)
      throw new Error(`file write made no progress at byte ${done} of ${chunk.byteLength}`);
    done += bytesWritten;
  }
}

/**
 * Streams `source` into a new 0600 file at `path` (which must not exist), hashing as it goes and never
 * holding more than one chunk. Past `maxBytes`, or on any failure, the partial file is removed.
 */
export async function writePrivateFile(
  path: string,
  source: AsyncIterable<Uint8Array> | Uint8Array,
  maxBytes: number,
): Promise<WrittenFile> {
  const file = await open(path, "wx", 0o600);
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const chunk of source instanceof Uint8Array ? [source] : source) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new FileTooLargeError(maxBytes);
      hash.update(chunk);
      await writeFully(file, chunk);
    }
    await file.close();
  } catch (error) {
    await file.close().catch(ignored("file: partial close"));
    rmSync(path, { force: true });
    throw error;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Gives a finished file its name on the same drive. Fails with `EEXIST` where there is one already. */
export function moveToFree(path: string, destPath: string): void {
  try {
    linkSync(path, destPath);
  } catch (error) {
    // Some drives have no links, exFAT for one. There a file made between this look and the move is lost; to copy
    // instead could leave half a file under the name.
    const isTaken = lstatSync(destPath, { throwIfNoEntry: false }) !== undefined;
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    if (isTaken) throw Object.assign(new Error(`${destPath} already exists`), { code: "EEXIST" });
    renameSync(path, destPath);
  }
}

/** Streams `source` to a private file beside `destPath`, then moves it into place. */
export async function saveAtomically(
  destPath: string,
  source: AsyncIterable<Uint8Array> | Uint8Array,
  maxBytes: number,
  /** Fails with `EEXIST` instead of replacing a file. */
  { isNew = false } = {},
): Promise<WrittenFile> {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true });
  // Not named after the file, whose name may be as long as names can be.
  const partial = join(dir, `.${randomUUID()}.partial`);
  const written = await writePrivateFile(partial, source, maxBytes);
  try {
    if (isNew) moveToFree(partial, destPath);
    else renameSync(partial, destPath);
  } finally {
    rmSync(partial, { force: true });
  }
  return written;
}

/** SHA-256 of a file, read in chunks. */
export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
