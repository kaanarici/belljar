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
  assertFree,
  CatalogOpError,
  FileTooLargeError,
  isSafeBasename,
  saveAtomically,
  sha256OfFile,
  WIRE_LIMITS,
  writePrivateFile,
} from "@belljar/contracts";
import type { Downloads } from "./downloads.ts";

/** How Chrome names a download until somebody asks for another name. */
const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The files Chrome has finished, in that order, each with what it said about it. */
function filesOf({ dir, receipts }: Downloads) {
  if (!dir) return [];
  const known = receipts();
  const places = new Map(
    known.flatMap(({ filePath, guid }, at) => [[filePath, at] as const, [join(dir, guid), at] as const]),
  );
  const files = readdirSync(dir)
    .sort()
    .flatMap((onDisk) => {
      const path = join(dir, onDisk);
      const at = places.get(path) ?? -1;
      const receipt = known[at];
      // The file is there, and empty, before anything of the download is.
      const isWhole = GUID.test(onDisk) ? receipt?.state === "completed" : !onDisk.endsWith(".crdownload");
      const about = lstatSync(path, { throwIfNoEntry: false });
      const { filename } = receipt ?? { filename: onDisk };
      return isWhole && about?.isFile() ? [{ at, filename, path, bytes: about.size, receipt }] : [];
    });
  return files.sort((one, other) => one.at - other.at);
}

/** One of them, with where it is and an id that is no name of the site's. */
export interface FinishedDownload {
  readonly id: string;
  readonly path: string;
  readonly entry: Contracts.LeaseDownloadEntry;
}
export function finishedDownloads(downloads: Downloads): Promise<FinishedDownload[]> {
  const files = filesOf(downloads).map(async ({ filename, path, bytes, receipt }) => {
    const isSame = receipt?.sha256 && receipt.receivedBytes === bytes;
    const sha256 = isSame ? receipt.sha256 : await sha256OfFile(path);
    const entry = { filename, bytes, sha256, url: receipt?.url ?? "" };
    return { id: receipt?.guid ?? randomUUID(), path, entry };
  });
  return Promise.all(files);
}

export type ResolvedDownload =
  | { ok: true; path: string; bytes: number; filename: string }
  | { ok: false; reason: "invalid_filename" | "download_not_found" };

export function resolveDownload(downloads: Downloads, name: string): ResolvedDownload {
  if (!isSafeBasename(name)) return { ok: false, reason: "invalid_filename" };
  const found = filesOf(downloads).findLast(({ filename }) => filename === name);
  if (!found) return { ok: false, reason: "download_not_found" };
  const { path, bytes, filename } = found;
  return { ok: true, path, bytes, filename };
}

/** Reads a download into memory (bounded by `MAX_UPLOAD_BYTES`) or streams it atomically to `destPath`. */
export async function readDownload(
  downloads: Downloads,
  name: string,
  destPath?: string,
  { replace = false }: Contracts.SaveOptions = {},
): Promise<Contracts.DownloadedFile> {
  const found = resolveDownload(downloads, name);
  if (!found.ok) {
    throw new CatalogOpError(
      found.reason === "invalid_filename" ? "invalid_argument" : "not_found",
      found.reason,
    );
  }
  if (destPath) {
    if (!replace) assertFree(destPath);
    const source = createReadStream(found.path);
    const written = await saveAtomically(destPath, source, Number.POSITIVE_INFINITY, { isNew: !replace });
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
