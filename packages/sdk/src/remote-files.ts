// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { openAsBlob, statSync } from "node:fs";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { CatalogOpError, isSafeBasename, saveAtomically, WIRE_LIMITS } from "@belljar/contracts";
import type { RemoteBrowserControl } from "./remote-control.ts";

const enc = encodeURIComponent;

/** The on-disk name the daemon served (`filename*=UTF-8''...`), else the requested one. */
function servedName(res: Response, requested: string): string {
  const match = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get("content-disposition") ?? "");
  try {
    return match?.[1] ? decodeURIComponent(match[1]) : requested;
  } catch {
    return requested;
  }
}

export async function listRemoteDownloads(
  control: RemoteBrowserControl,
): Promise<Contracts.LeaseDownloadEntry[]> {
  const res = await control.leaseRequest("/downloads", { operation: "listDownloads", method: "GET" });
  return ((await res.json()) as { downloads: Contracts.LeaseDownloadEntry[] }).downloads;
}

/** Fetches a download by on-disk or unique suggested filename; with `destPath` it streams to disk atomically. */
export async function downloadRemoteFile(
  control: RemoteBrowserControl,
  filename: string,
  destPath?: string,
): Promise<Contracts.DownloadedFile> {
  if (!isSafeBasename(filename)) throw new CatalogOpError("invalid_argument", "invalid_filename");
  const res = await control.leaseRequest(`/downloads/${enc(filename)}`, {
    operation: "downloadFile",
    method: "GET",
  });
  const name = servedName(res, filename);
  if (destPath) {
    const written = await saveAtomically(destPath, res.body ?? new Uint8Array(0), Number.POSITIVE_INFINITY);
    return { filename: name, ...written, path: destPath };
  }
  const tooLarge = () =>
    new CatalogOpError("payload_too_large", "download_too_large", "Pass destPath to stream it to disk");
  const limit = WIRE_LIMITS.MAX_UPLOAD_BYTES;
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (declared > limit) {
    await res.body
      ?.cancel()
      .catch((e: unknown) => debuglog("belljar")(`download: cancel failed: ${String(e)}`));
    throw tooLarge();
  }
  // One destination sized to the declared length (or grown by doubling), never past the limit. Every chunk
  // is counted first: a chunked reply (no Content-Length) must not be buffered past the limit either.
  let data = new Uint8Array(Number.isSafeInteger(declared) && declared >= 0 ? declared : 64 * 1024);
  const hash = createHash("sha256");
  let bytes = 0;
  // Leaving the loop early cancels the body, so the rest is never pulled.
  for await (const chunk of res.body ?? []) {
    const end = bytes + chunk.byteLength;
    if (end > limit) throw tooLarge();
    if (end > data.byteLength) {
      const grown = new Uint8Array(Math.min(limit, Math.max(end, data.byteLength * 2)));
      grown.set(data.subarray(0, bytes));
      data = grown;
    }
    data.set(chunk, bytes);
    hash.update(chunk);
    bytes = end;
  }
  return { filename: name, bytes, sha256: hash.digest("hex"), data: data.subarray(0, bytes) };
}

/** Streams bytes or a local file to the lease as `application/octet-stream` (up to `MAX_UPLOAD_BYTES`). */
export async function uploadRemoteFile(
  control: RemoteBrowserControl,
  filename: string,
  source: Uint8Array | string,
): Promise<Contracts.LeaseUploadReceipt> {
  if (!isSafeBasename(filename)) throw new CatalogOpError("invalid_argument", "invalid_filename");
  const size = typeof source === "string" ? statSync(source).size : source.byteLength;
  if (size > WIRE_LIMITS.MAX_UPLOAD_BYTES) throw new CatalogOpError("payload_too_large", "upload_too_large");
  const body = typeof source === "string" ? await openAsBlob(source) : (source as Uint8Array<ArrayBuffer>);
  const res = await control.leaseRequest(`/uploads?filename=${enc(filename)}`, {
    operation: "uploadFile",
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body,
  });
  return (await res.json()) as Contracts.LeaseUploadReceipt;
}
