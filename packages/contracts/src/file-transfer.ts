// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, renameSync, rmSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { dirname } from "node:path";
import { ignored } from "./process.ts";

/** Header naming a streamed upload when the `filename` query parameter is absent. */
export const UPLOAD_FILENAME_HEADER = "x-belljar-filename";

/** One path segment of 1..255 UTF-8 bytes: no separators, dot segments, NUL or control characters. */
export function isSafeBasename(name: string): boolean {
  const bytes = Buffer.byteLength(name);
  return bytes > 0 && bytes <= 255 && name !== "." && !/[/\\\p{Cc}]|\.\./u.test(name);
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

/** Streams `source` to a private `.partial` beside `destPath`, then moves it into place. */
export async function saveAtomically(
  destPath: string,
  source: AsyncIterable<Uint8Array> | Uint8Array,
  maxBytes: number,
): Promise<WrittenFile> {
  mkdirSync(dirname(destPath), { recursive: true });
  const partial = `${destPath}.${randomUUID()}.partial`;
  const written = await writePrivateFile(partial, source, maxBytes);
  try {
    renameSync(partial, destPath);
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
