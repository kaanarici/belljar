// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileTooLargeError,
  isSafeBasename,
  type LeaseDownloadEntry,
  type LeaseUploadReceipt,
  listDownloadFiles,
  resolveDownloadFile,
  WIRE_LIMITS,
  writePrivateFile,
} from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";
import { DaemonHttpError } from "./ops.ts";

export { isSafeBasename, type LeaseDownloadEntry, type LeaseUploadReceipt };

/** The slice of a managed lease that owns its isolated files directory. */
export interface LeaseFilesHolder {
  downloadDir?: string;
}

export const MAX_UPLOAD_BYTES = WIRE_LIMITS.MAX_UPLOAD_BYTES;
export const MAX_LEASE_UPLOAD_FILES = WIRE_LIMITS.MAX_LEASE_UPLOAD_FILES;
export const MAX_LEASE_UPLOAD_TOTAL_BYTES = WIRE_LIMITS.MAX_LEASE_UPLOAD_TOTAL_BYTES;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
/** In-progress uploads, beside `uploads/` (never inside it), on the same filesystem so the commit is a rename. */
const PARTIALS_DIR = ".partials";
const tooLarge = (reason: string) => new DaemonHttpError(413, "payload_too_large", reason);

/** Lazily creates the lease's isolated 0700 files directory (removed when the lease is revoked). */
export function leaseFilesDir(holder: LeaseFilesHolder): string {
  holder.downloadDir ??= mkdtempSync(join(tmpdir(), "belljar-lease-dl-"));
  return holder.downloadDir;
}

/** Best-effort removal of the lease's files directory once the lease is sealed. */
export function removeLeaseFilesDir(holder: LeaseFilesHolder): void {
  const dir = holder.downloadDir;
  if (!dir) return;
  holder.downloadDir = undefined;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort isolated download directory cleanup
  }
}

function downloadDirs(holder: LeaseFilesHolder, runtime: RuntimeSession): string[] {
  const dirs = [leaseFilesDir(holder), runtime.downloadDirectory];
  return [...new Set(dirs.filter((d): d is string => typeof d === "string"))];
}

/** Every downloaded file with its SHA-256; two same-name downloads are two entries. */
export function listLeaseDownloads(
  holder: LeaseFilesHolder,
  runtime: RuntimeSession,
): Promise<LeaseDownloadEntry[]> {
  return listDownloadFiles(
    downloadDirs(holder, runtime),
    runtime.downloads(),
    runtime.unfinishedDownloadNames(),
  );
}

/** Resolves a downloaded file (by on-disk or unique suggested filename) strictly inside the lease's directories. */
export function resolveLeaseDownload(
  holder: LeaseFilesHolder,
  runtime: RuntimeSession,
  filename: string,
): { path: string; bytes: number; filename: string } {
  const found = resolveDownloadFile(
    downloadDirs(holder, runtime),
    runtime.downloads(),
    runtime.unfinishedDownloadNames(),
    filename,
  );
  if (found.ok) return found;
  if (found.reason === "invalid_filename") throw new DaemonHttpError(400, "bad_request", found.reason);
  if (found.reason === "download_ambiguous") throw new DaemonHttpError(409, "bad_request", found.reason);
  throw new DaemonHttpError(404, "not_found", found.reason);
}

/** Bytes each in-flight upload may still write, per uploads dir, so concurrent uploads share one quota. */
const inFlight = new Map<string, Set<{ bytes: number }>>();

/**
 * Reserves quota for one upload, then runs `write` with its byte cap. Uploads live under the runtime's
 * download dir: it is an `upload` step root and the CDP gateway's file root, so staged files are reachable by
 * actions and drivers alike (the lease dir only when there is no runtime dir).
 */
async function withUploadSlot(
  holder: LeaseFilesHolder,
  runtime: RuntimeSession,
  filename: string,
  want: number | undefined,
  write: (dir: string, cap: number, overLimit: string) => Promise<LeaseUploadReceipt>,
): Promise<LeaseUploadReceipt> {
  if (!isSafeBasename(filename)) throw new DaemonHttpError(400, "bad_request", "invalid_filename");
  const root = (await runtime.enableDownloads()) ?? leaseFilesDir(holder);
  const dir = join(root, "uploads");
  for (const d of [dir, join(root, PARTIALS_DIR)]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  }
  const others = inFlight.get(dir) ?? new Set<{ bytes: number }>();
  // Every committed file (minus the one this upload replaces) plus every in-flight reservation. Partials
  // live outside `uploads/`, so no user-chosen name can hide a committed file from the count.
  let files = 1 + others.size;
  let total = [...others].reduce((sum, slot) => sum + slot.bytes, 0);
  for (const name of readdirSync(dir)) {
    if (name === filename) continue;
    files += 1;
    total += lstatSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0;
  }
  if (files > MAX_LEASE_UPLOAD_FILES) throw tooLarge("lease_upload_quota_exceeded");
  const room = MAX_LEASE_UPLOAD_TOTAL_BYTES - total;
  const overLimit = room < MAX_UPLOAD_BYTES ? "lease_upload_quota_exceeded" : "upload_too_large";
  const limit = Math.max(0, Math.min(MAX_UPLOAD_BYTES, room));
  if (want !== undefined && want > limit) throw tooLarge(overLimit);
  const slot = { bytes: want ?? limit };
  others.add(slot);
  inFlight.set(dir, others);
  try {
    return await write(dir, slot.bytes, overLimit);
  } finally {
    others.delete(slot);
    if (others.size === 0) inFlight.delete(dir);
  }
}

/** Writes into the sibling partials dir, then renames into place, so a failed or oversized upload leaves nothing. */
async function commitUpload(
  dir: string,
  filename: string,
  source: AsyncIterable<Uint8Array> | Uint8Array,
  limit: number,
  overLimit: string,
): Promise<LeaseUploadReceipt> {
  const partial = join(dir, "..", PARTIALS_DIR, `${randomUUID()}.partial`);
  let written: Awaited<ReturnType<typeof writePrivateFile>>;
  try {
    written = await writePrivateFile(partial, source, limit);
  } catch (error) {
    if (error instanceof FileTooLargeError) throw tooLarge(overLimit);
    throw error;
  }
  const path = join(dir, filename);
  try {
    renameSync(partial, path);
  } catch (error) {
    // A failed commit (EXDEV, I/O) must not strand a full partial outside the counted directory.
    rmSync(partial, { force: true });
    throw error;
  }
  return { uploadId: randomUUID(), filename, path, ...written };
}

/**
 * Streams a raw `application/octet-stream` body into the lease's uploads dir, never buffering it: past
 * `MAX_UPLOAD_BYTES` (or the lease quota) it stops reading, deletes the partial file and answers 413.
 */
export function streamLeaseUpload(
  holder: LeaseFilesHolder,
  runtime: RuntimeSession,
  filename: string,
  body: ReadableStream<Uint8Array> | null,
  declaredBytes: number | undefined,
): Promise<LeaseUploadReceipt> {
  return withUploadSlot(holder, runtime, filename, declaredBytes, (dir, cap, overLimit) =>
    commitUpload(dir, filename, body ?? new Uint8Array(0), cap, overLimit),
  );
}

/** Legacy JSON `{ filename, contentBase64 }` upload, capped at `MAX_JSON_UPLOAD_BYTES`. */
export async function writeLeaseUpload(
  holder: LeaseFilesHolder,
  runtime: RuntimeSession,
  filename: string,
  contentBase64: string,
): Promise<LeaseUploadReceipt> {
  if (!isSafeBasename(filename)) throw new DaemonHttpError(400, "bad_request", "invalid_filename");
  if (contentBase64.length % 4 !== 0 || !BASE64_RE.test(contentBase64)) {
    throw new DaemonHttpError(400, "bad_request", "invalid_base64");
  }
  const size = (contentBase64.length / 4) * 3 - (contentBase64.match(/=+$/)?.[0].length ?? 0);
  if (size > WIRE_LIMITS.MAX_JSON_UPLOAD_BYTES) throw tooLarge("upload_too_large");
  return withUploadSlot(holder, runtime, filename, size, (dir, cap, overLimit) =>
    commitUpload(dir, filename, Buffer.from(contentBase64, "base64"), cap, overLimit),
  );
}
