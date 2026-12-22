// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import {
  CatalogOpError,
  FileTooLargeError,
  isSafeBasename,
  listDownloadFiles,
  type ResolvedDownload,
  resolveDownloadFile,
  saveAtomically,
  WIRE_LIMITS,
  writePrivateFile,
} from "@belljar/contracts";
import type { DownloadTracker } from "./network-downloads.ts";

export function listDownloads(downloads: DownloadTracker): Promise<Contracts.LeaseDownloadEntry[]> {
  return downloads.dir ? listDownloadFiles([downloads.dir], downloads.receipts()) : Promise.resolve([]);
}

export const resolveDownload = (downloads: DownloadTracker, name: string): ResolvedDownload =>
  resolveDownloadFile(downloads.dir ? [downloads.dir] : [], downloads.receipts(), name);

/** Reads a download into memory (bounded by `MAX_UPLOAD_BYTES`) or streams it atomically to `destPath`. */
export async function readDownload(
  downloads: DownloadTracker,
  name: string,
  destPath?: string,
): Promise<Contracts.DownloadedFile> {
  const found = resolveDownload(downloads, name);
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

/** Bytes, a stream of them, or the path of a file on this machine. */
export type UploadSource = Uint8Array | AsyncIterable<Uint8Array> | string;

/** Stages a file under `<root>/uploads/`, where `upload` steps and drivers may read it. */
export async function stageUpload(
  root: string,
  filename: string,
  source: UploadSource,
  maxBytes: number = WIRE_LIMITS.MAX_UPLOAD_BYTES,
): Promise<Contracts.LeaseUploadReceipt> {
  if (!isSafeBasename(filename)) throw new CatalogOpError("invalid_argument", "invalid_filename");
  const [dir, partials] = [join(root, "uploads"), join(root, ".partials")];
  for (const folder of [dir, partials]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(dir, filename);
  const uploadId = randomUUID();
  const partial = join(partials, uploadId);
  try {
    const input = typeof source === "string" ? createReadStream(source) : source;
    const written = await writePrivateFile(partial, input, maxBytes);
    renameSync(partial, path);
    return { uploadId, filename, path, ...written };
  } catch (error) {
    rmSync(partial, { force: true });
    if (error instanceof FileTooLargeError) throw new CatalogOpError("payload_too_large", "upload_too_large");
    throw error;
  }
}

export function listUploads(root: string | null): { filename: string; path: string; bytes: number }[] {
  const dir = join(root ?? "", "uploads");
  if (!root || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir).flatMap((filename) => {
    const path = join(dir, filename);
    const found = lstatSync(path, { throwIfNoEntry: false });
    return found?.isFile() ? [{ filename, path, bytes: found.size }] : [];
  });
}
