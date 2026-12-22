// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { debuglog } from "node:util";
import { WIRE_LIMITS } from "./http-types.ts";
import type { LeaseDownloadEntry } from "./pdf-types.ts";
import type { DownloadReceipt } from "./session-state.ts";

/** Base64 of the legacy JSON upload cap plus JSON envelope slack. */
export const MAX_JSON_UPLOAD_BODY_BYTES = Math.ceil(WIRE_LIMITS.MAX_JSON_UPLOAD_BYTES / 3) * 4 + 4096;

/** Header naming a streamed upload when the `filename` query parameter is absent. */
export const UPLOAD_FILENAME_HEADER = "x-belljar-filename";

/** One path segment of 1..255 UTF-8 bytes: no separators, dot segments, NUL or control characters. */
export function isSafeBasename(name: string): boolean {
  const bytes = Buffer.byteLength(name, "utf8");
  return (
    bytes > 0 &&
    bytes <= 255 &&
    name !== "." &&
    !name.includes("..") &&
    !/[/\\]/.test(name) &&
    ![...name].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  );
}

/**
 * What to call a saved download: the name the page gave it, or the on-disk id when that name is missing or
 * could leave the folder it is saved in.
 */
export function downloadSaveName(downloads: readonly LeaseDownloadEntry[], filename: string): string {
  const suggested = downloads.find((entry) => entry.filename === filename)?.suggestedFilename;
  return suggested && isSafeBasename(suggested) ? suggested : filename;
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
    await file.close().catch((e: unknown) => debuglog("belljar")(`file: partial close failed: ${String(e)}`));
    rmSync(path, { force: true });
    throw error;
  }
  return { bytes, sha256: hash.digest("hex") };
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

/** Moves a finished file to `destPath` on the same drive, failing with `EEXIST` instead of replacing one that is there. */
export function placeWithoutReplacing(source: string, destPath: string): void {
  try {
    linkSync(source, destPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    // exFAT and some network drives have no hard links. A file created between this check and the rename would
    // be replaced; copying instead could leave half a file under the final name.
    if (lstatSync(destPath, { throwIfNoEntry: false }))
      throw Object.assign(new Error(`EEXIST: file already exists, '${destPath}'`), { code: "EEXIST" });
    renameSync(source, destPath);
  }
}

/** Streams `source` to a private `.partial` beside `destPath`, then moves it into place. */
export async function saveAtomically(
  destPath: string,
  source: AsyncIterable<Uint8Array> | Uint8Array,
  maxBytes: number,
  /** `exclusive` fails with `EEXIST` instead of replacing a file. */
  options: { exclusive?: boolean } = {},
): Promise<WrittenFile> {
  mkdirSync(dirname(destPath), { recursive: true });
  // Not named after the file: a long name plus a suffix is more than a filesystem takes.
  const partial = join(dirname(destPath), `.${randomUUID()}.partial`);
  const written = await writePrivateFile(partial, source, maxBytes);
  try {
    if (options.exclusive) placeWithoutReplacing(partial, destPath);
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

const shaCache = new Map<string, string>();
const SHA_CACHE_MAX = 1024;

async function cachedSha(path: string, size: number, mtimeMs: number): Promise<string> {
  const key = `${path}\0${size}\0${mtimeMs}`;
  const hit = shaCache.get(key);
  if (hit) return hit;
  const sha = await sha256OfFile(path);
  if (shaCache.size >= SHA_CACHE_MAX) shaCache.delete(shaCache.keys().next().value as string);
  shaCache.set(key, sha);
  return sha;
}

/** Names Chrome gives `allowAndName` downloads. */
const GUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Chrome creates a download's file empty and fills it later: it is whole once its receipt says so. */
function isWhole(filename: string, receipts: readonly DownloadReceipt[]): boolean {
  if (GUID_RE.test(filename)) return receipts.some((r) => r.guid === filename && r.state === "completed");
  return !filename.endsWith(".crdownload");
}

/**
 * Every completed file directly inside `dirs` (subdirectories such as `uploads/` are skipped), each with its
 * size and SHA-256; `receipts` add the page's suggested filename. Same-name downloads stay separate entries.
 */
export async function listDownloadFiles(
  dirs: readonly string[],
  receipts: readonly DownloadReceipt[],
): Promise<LeaseDownloadEntry[]> {
  const byPath = new Map(receipts.filter((r) => r.filePath).map((r) => [r.filePath, r]));
  // Chrome names `allowAndName` files by guid; a driver-enabled download carries no runtime path.
  const byGuid = new Map(receipts.map((r) => [r.guid, r]));
  const out: LeaseDownloadEntry[] = [];
  for (const dir of new Set(dirs)) {
    for (const filename of readdirSync(dir).sort()) {
      if (!isWhole(filename, receipts)) continue;
      const path = join(dir, filename);
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st?.isFile()) continue;
      const receipt = byPath.get(path) ?? byGuid.get(filename);
      const sha256 =
        receipt?.sha256 && receipt.receivedBytes === st.size
          ? receipt.sha256
          : await cachedSha(path, st.size, st.mtimeMs);
      out.push({
        filename,
        bytes: st.size,
        sha256,
        ...(receipt?.suggestedFilename ? { suggestedFilename: receipt.suggestedFilename } : {}),
      });
    }
  }
  return out;
}

export type ResolvedDownload =
  | { ok: true; path: string; bytes: number; filename: string }
  | { ok: false; reason: "invalid_filename" | "download_not_found" | "download_ambiguous" };

/**
 * Resolves `name` to a real file strictly inside one of `dirs`: an on-disk filename first, otherwise the one
 * download whose suggested filename is `name` (two same-name downloads are `download_ambiguous`).
 */
export function resolveDownloadFile(
  dirs: readonly string[],
  receipts: readonly DownloadReceipt[],
  name: string,
): ResolvedDownload {
  if (!isSafeBasename(name)) return { ok: false, reason: "invalid_filename" };
  const inside = (dir: string, filename: string): ResolvedDownload | undefined => {
    if (!isWhole(filename, receipts)) return undefined;
    const path = join(dir, filename);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st?.isFile() || !realpathSync(path).startsWith(realpathSync(dir) + sep)) return undefined;
    return { ok: true, path, bytes: st.size, filename };
  };
  for (const dir of dirs) {
    const hit = inside(dir, name);
    if (hit) return hit;
  }
  const matches = receipts.filter((r) => r.state === "completed" && r.suggestedFilename === name);
  const found = matches.flatMap((r) => {
    const named = r.filePath ? dirs.filter((d) => dirname(r.filePath) === d) : dirs;
    const hit = named.map((d) => inside(d, r.filePath ? basename(r.filePath) : r.guid)).find(Boolean);
    return hit ? [hit] : [];
  });
  if (found.length > 1) return { ok: false, reason: "download_ambiguous" };
  return found[0] ?? { ok: false, reason: "download_not_found" };
}
