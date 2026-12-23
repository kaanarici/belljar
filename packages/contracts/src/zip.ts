// SPDX-License-Identifier: Apache-2.0
// Reads and writes the ZIP files browser extensions come in. An archive can name no path outside its folder,
// link nowhere, and unpack to no more than its limits.
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { BelljarError } from "./errors.ts";

export interface ZipFile {
  readonly path: string;
  readonly data: Uint8Array;
}

export class ZipError extends BelljarError {
  readonly code = "INVALID_ZIP" as const;
  constructor(readonly reason: string) {
    super(`Invalid zip archive: ${reason}`);
    this.name = "ZipError";
  }
}

const END = Buffer.from("PK\x05\x06");
const ENTRY = 0x02014b50;
const LOCAL = 0x04034b50;
const FOLDER = 0o040000;
const FILE = 0o100000;
/** Relative, with no empty, `.` or `..` part, backslash, colon or control character. */
const SAFE_PATH = /^(?!.*(?:^|\/)\.{0,2}(?:\/|$))[^\\:\p{Cc}]{1,512}$/u;

export function unzip(archive: Uint8Array, limits: { maxFiles: number; maxBytes: number }): ZipFile[] {
  const zip = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const files: ZipFile[] = [];
  const names = new Set<string>();
  let bytes = 0;
  try {
    const end = zip.lastIndexOf(END);
    if (end < 0) throw new ZipError("missing_eocd");
    const count = zip.readUInt16LE(end + 10);
    if (count > limits.maxFiles) throw new ZipError("too_many_entries");
    for (let i = 0, at = zip.readUInt32LE(end + 16); i < count; i++) {
      if (zip.readUInt32LE(at) !== ENTRY) throw new ZipError("corrupt_central_directory_entry");
      const [flags, method] = [zip.readUInt16LE(at + 8), zip.readUInt16LE(at + 10)];
      const [crc, packedSize, size] = [at + 16, at + 20, at + 24].map((field) => zip.readUInt32LE(field));
      const [nameSize = 0, extraSize = 0, noteSize = 0] = [28, 30, 32].map((field) =>
        zip.readUInt16LE(at + field),
      );
      const kind = (zip.readUInt32LE(at + 38) >>> 16) & 0o170000;
      const local = zip.readUInt32LE(at + 42);
      const path = new TextDecoder("utf-8", { fatal: true }).decode(
        zip.subarray(at + 46, at + 46 + nameSize),
      );
      at += 46 + nameSize + extraSize + noteSize;
      if (flags & 0x2041) throw new ZipError("encrypted_entry_unsupported");
      if (kind !== 0 && kind !== FILE && kind !== FOLDER) throw new ZipError("symlink_not_allowed");
      if (!SAFE_PATH.test(path.replace(/\/$/, ""))) throw new ZipError("path_traversal");
      if (path.endsWith("/")) continue;
      // On a disk that ignores case, a second spelling would replace a file that was already checked.
      const name = path.normalize("NFC").toLowerCase();
      if (names.has(name)) throw new ZipError("duplicate_entry");
      names.add(name);
      bytes += size ?? 0;
      if (bytes > limits.maxBytes) throw new ZipError("uncompressed_size_exceeded");
      if (method !== 0 && method !== 8) throw new ZipError("unsupported_compression_method");
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const packed = zip.subarray(start, start + (packedSize ?? 0));
      const data =
        method === 8 ? inflateRawSync(packed, { maxOutputLength: size || 1 }) : Buffer.from(packed);
      if (data.byteLength !== size || crc32(data) !== crc) throw new ZipError("crc_mismatch");
      files.push({ path, data });
    }
  } catch (error) {
    throw error instanceof ZipError ? error : new ZipError("corrupt_archive");
  }
  return files;
}

/** The same files always make the same archive. */
export function zip(files: readonly ZipFile[]): Buffer<ArrayBuffer> {
  const body: Uint8Array[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const { path, data } of files) {
    const name = Buffer.from(path);
    const deflated = deflateRawSync(data);
    const isSmaller = deflated.byteLength < data.byteLength;
    const packed = isSmaller ? deflated : data;
    // Version, UTF-8 names, method, no date, checksum and sizes: the same 26 bytes in both headers.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(0x0800, 2);
    shared.writeUInt16LE(isSmaller ? 8 : 0, 4);
    shared.writeUInt32LE(crc32(data), 10);
    shared.writeUInt32LE(packed.byteLength, 14);
    shared.writeUInt32LE(data.byteLength, 18);
    shared.writeUInt16LE(name.byteLength, 22);
    const local = Buffer.alloc(4);
    local.writeUInt32LE(LOCAL);
    const entry = Buffer.alloc(6);
    entry.writeUInt32LE(ENTRY);
    entry.writeUInt16LE((3 << 8) | 20, 4);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((FILE | 0o644) << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    body.push(local, shared, name, packed);
    index.push(entry, shared, tail, name);
    offset += 30 + name.byteLength + packed.byteLength;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  END.copy(end);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, directory, end]);
}
