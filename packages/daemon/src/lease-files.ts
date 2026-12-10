// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { RuntimeSession } from "@belljar/runtime";
import { DaemonHttpError } from "./ops.ts";

export interface LeaseDownloadEntry {
  filename: string;
  bytes: number;
  suggestedFilename?: string;
  sha256?: string;
}

export interface LeaseUploadReceipt {
  uploadId: string;
  filename: string;
  path: string;
  bytes: number;
  sha256: string;
}

/** The slice of a managed lease that owns its isolated files directory. */
export interface LeaseFilesHolder {
  downloadDir?: string;
}

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Per-lease upload quota so one full-capability holder cannot fill the host disk. */
export const MAX_LEASE_UPLOAD_FILES = 16;
export const MAX_LEASE_UPLOAD_TOTAL_BYTES = 25 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Single path segment only: no separators, dot segments, NUL, or control characters. */
export function isSafeBasename(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    !name.includes("..") &&
    !/[/\\]/.test(name) &&
    ![...name].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  );
}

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

export function listLeaseDownloads(holder: LeaseFilesHolder, runtime: RuntimeSession): LeaseDownloadEntry[] {
  const receipts = new Map(runtime.downloads().map((r) => [r.filePath, r]));
  const out: LeaseDownloadEntry[] = [];
  for (const dir of downloadDirs(holder, runtime)) {
    for (const filename of readdirSync(dir).sort()) {
      const path = join(dir, filename);
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st?.isFile()) continue;
      const receipt = receipts.get(path);
      out.push({
        filename,
        bytes: st.size,
        ...(receipt ? { suggestedFilename: receipt.suggestedFilename, sha256: receipt.sha256 } : {}),
      });
    }
  }
  return out;
}

/** Resolves a downloaded file to a real path strictly inside the lease's download directories. */
export function resolveLeaseDownload(
  holder: LeaseFilesHolder,
  runtime: RuntimeSession,
  filename: string,
): { path: string; bytes: number } {
  if (!isSafeBasename(filename)) {
    throw new DaemonHttpError(400, "bad_request", "invalid_filename");
  }
  for (const dir of downloadDirs(holder, runtime)) {
    const path = join(dir, filename);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isFile() || !realpathSync(path).startsWith(realpathSync(dir) + sep)) break;
    return { path, bytes: st.size };
  }
  throw new DaemonHttpError(404, "not_found", "download_not_found");
}

export function writeLeaseUpload(
  holder: LeaseFilesHolder,
  filename: string,
  contentBase64: string,
): LeaseUploadReceipt {
  if (!isSafeBasename(filename)) {
    throw new DaemonHttpError(400, "bad_request", "invalid_filename");
  }
  if (contentBase64.length % 4 !== 0 || !BASE64_RE.test(contentBase64)) {
    throw new DaemonHttpError(400, "bad_request", "invalid_base64");
  }
  const size = (contentBase64.length / 4) * 3 - (contentBase64.match(/=+$/)?.[0].length ?? 0);
  if (size > MAX_UPLOAD_BYTES) {
    throw new DaemonHttpError(413, "payload_too_large", "upload_too_large");
  }
  const dir = join(leaseFilesDir(holder), "uploads");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, filename);
  // Quota counts what is on disk minus the file being replaced, so overwrites never double-count.
  let files = 1;
  let total = size;
  for (const name of readdirSync(dir)) {
    if (name === filename) continue;
    files += 1;
    total += lstatSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0;
  }
  if (files > MAX_LEASE_UPLOAD_FILES || total > MAX_LEASE_UPLOAD_TOTAL_BYTES) {
    throw new DaemonHttpError(413, "payload_too_large", "lease_upload_quota_exceeded");
  }
  const bytes = Buffer.from(contentBase64, "base64");
  rmSync(path, { force: true });
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
  return {
    uploadId: randomUUID(),
    filename,
    path,
    bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}
