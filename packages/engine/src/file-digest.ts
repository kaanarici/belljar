// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";

const CHUNK_BYTES = 1024 * 1024;
const MAX_ATTEMPTS = 3;

/** Tells a file from what stood there before or comes after. */
export function fileIdentity(path: string): string {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs].join("|");
}

const known = new Map<string, { readonly identity: string; readonly sha256: string }>();

/** The SHA-256 of a file, read again only when the file has changed. */
export function fileSha256(path: string): string {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const identity = fileIdentity(path);
    const before = known.get(path);
    if (before?.identity === identity) return before.sha256;
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    const file = openSync(path, "r");
    try {
      for (let size = 1; size > 0; hash.update(chunk.subarray(0, size))) size = readSync(file, chunk);
    } finally {
      closeSync(file);
    }
    const sha256 = hash.digest("hex");
    if (fileIdentity(path) === identity) {
      known.set(path, { identity, sha256 });
      return sha256;
    }
  }
  throw new Error(`${path} kept changing while it was read`);
}
