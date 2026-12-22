// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import {
  CatalogOpError,
  FileTooLargeError,
  isSafeBasename,
  listDownloadFiles,
  resolveDownloadFile,
  saveAtomically,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { DownloadTracker } from "./network-downloads.ts";

export function listDownloads(downloads: DownloadTracker): Promise<Contracts.LeaseDownloadEntry[]> {
  return downloads.dir
    ? listDownloadFiles([downloads.dir], downloads.receipts(), downloads.unfinishedNames())
    : Promise.resolve([]);
}

/** Reads a download into memory (bounded by `MAX_UPLOAD_BYTES`) or streams it atomically to `destPath`. */
export async function readDownload(
  downloads: DownloadTracker,
  name: string,
  destPath?: string,
): Promise<Contracts.DownloadedFile> {
  const found = downloads.dir
    ? resolveDownloadFile([downloads.dir], downloads.receipts(), downloads.unfinishedNames(), name)
    : ({ ok: false, reason: "download_not_found" } as const);
  if (!found.ok) {
    throw new CatalogOpError(
      found.reason === "invalid_filename" ? "invalid_argument" : "not_found",
      found.reason,
    );
  }
  if (destPath) {
    const written = await saveAtomically(destPath, createReadStream(found.path), Number.POSITIVE_INFINITY);
    return { filename: found.filename, ...written, path: destPath };
  }
  if (found.bytes > WIRE_LIMITS.MAX_UPLOAD_BYTES)
    throw new CatalogOpError("payload_too_large", "download_too_large");
  const data = new Uint8Array(readFileSync(found.path));
  const sha256 = createHash("sha256").update(data).digest("hex");
  return { filename: found.filename, bytes: data.byteLength, sha256, data };
}

/** Stages bytes, or a local file's bytes, under `<root>/uploads/` (an upload root) as `filename`. */
export async function stageUpload(
  root: string,
  filename: string,
  source: Uint8Array | string,
): Promise<Contracts.LeaseUploadReceipt> {
  if (!isSafeBasename(filename)) throw new CatalogOpError("invalid_argument", "invalid_filename");
  const dir = join(root, "uploads");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, filename);
  try {
    const input = typeof source === "string" ? createReadStream(source) : source;
    const written = await saveAtomically(path, input, WIRE_LIMITS.MAX_UPLOAD_BYTES);
    return { uploadId: randomUUID(), filename, path, ...written };
  } catch (error) {
    if (error instanceof FileTooLargeError) throw new CatalogOpError("payload_too_large", "upload_too_large");
    throw error;
  }
}
