// SPDX-License-Identifier: Apache-2.0
// Zero-dependency hardened ZIP reader/writer for confined Manifest V3 Chrome extensions.
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { BelljarError } from "./errors.ts";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTED = 0x0040;
const FLAG_MASKED_CD = 0x2000;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_REGULAR_MODE = 0o100000;
const UNIX_DIR_MODE = 0o040000;

export class ZipError extends BelljarError {
  readonly code = "INVALID_ZIP" as const;
  constructor(readonly reason: string) {
    super(`Invalid zip archive: ${reason}`);
    this.name = "ZipError";
  }
}

export interface ZipLimits {
  readonly maxArchiveBytes: number;
  readonly maxUncompressedBytes: number;
  readonly maxEntries: number;
}

export interface ZipFileEntry {
  readonly path: string;
  readonly data: Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (CRC_TABLE[(crc ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates and normalizes an archive entry path; refuses traversal, backslashes, drive letters, and control chars. */
export function normalizeZipPath(raw: string): string {
  if (!raw || raw.length > 512) throw new ZipError("invalid_entry_path");
  if (raw.includes("\\") || hasControlChar(raw)) throw new ZipError("forbidden_entry_path");
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new ZipError("absolute_entry_path");
  const isDir = raw.endsWith("/");
  const trimmed = isDir ? raw.slice(0, -1) : raw;
  const parts = trimmed.split("/");
  if (parts.length === 0) throw new ZipError("invalid_entry_path");
  for (const part of parts) {
    if (!part || part === "." || part === "..") throw new ZipError("path_traversal");
  }
  return isDir ? `${parts.join("/")}/` : parts.join("/");
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, bytes.length - 22 - 65_535);
  for (let pos = bytes.length - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) !== EOCD_SIG) continue;
    const commentLen = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLen === bytes.length) return pos;
  }
  throw new ZipError("missing_eocd");
}

function validateUnixMode(versionMadeBy: number, externalAttrs: number, isDir: boolean): void {
  const hostOs = versionMadeBy >>> 8;
  // UNIX (3) or macOS/OSX (19) encode POSIX mode in the upper 16 bits.
  if (hostOs !== 3 && hostOs !== 19) return;
  const mode = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
  if (mode === 0) return;
  if (mode === UNIX_SYMLINK_MODE) throw new ZipError("symlink_not_allowed");
  if (isDir) {
    if (mode !== UNIX_DIR_MODE) throw new ZipError("unsupported_file_type");
    return;
  }
  if (mode !== UNIX_REGULAR_MODE) throw new ZipError("unsupported_file_type");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function recordEntryPath(
  normalized: string,
  isDir: boolean,
  filePaths: Set<string>,
  dirPaths: Set<string>,
): void {
  const canonical = (isDir ? normalized.slice(0, -1) : normalized).normalize("NFC").toLowerCase();
  const parts = canonical.split("/");
  const ancestorCount = isDir ? parts.length : parts.length - 1;
  for (let i = 1; i <= ancestorCount; i++) {
    const ancestor = parts.slice(0, i).join("/");
    if (filePaths.has(ancestor)) throw new ZipError("path_collision");
    dirPaths.add(ancestor);
  }
  if (!isDir) {
    if (filePaths.has(canonical)) throw new ZipError("duplicate_entry");
    if (dirPaths.has(canonical)) throw new ZipError("path_collision");
    filePaths.add(canonical);
  }
}

function readLocalEntryData(
  bytes: Uint8Array,
  view: DataView,
  cdOffset: number,
  cd: {
    localOffset: number;
    flags: number;
    method: number;
    crc: number;
    compSize: number;
    uncompSize: number;
    nameBytes: Uint8Array;
  },
): { compressed: Uint8Array; spanEnd: number } {
  const { localOffset, flags, method, crc, compSize, uncompSize, nameBytes } = cd;
  if (localOffset + 30 > cdOffset || view.getUint32(localOffset, true) !== LFH_SIG) {
    throw new ZipError("corrupt_local_header");
  }
  const localFlags = view.getUint16(localOffset + 6, true);
  const localMethod = view.getUint16(localOffset + 8, true);
  const localCrc = view.getUint32(localOffset + 14, true);
  const localCompSize = view.getUint32(localOffset + 18, true);
  const localUncompSize = view.getUint32(localOffset + 22, true);
  const localNameLen = view.getUint16(localOffset + 26, true);
  const localExtraLen = view.getUint16(localOffset + 28, true);
  const dataStart = localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + compSize;
  if (dataEnd > cdOffset) throw new ZipError("truncated_entry_data");
  if (
    localFlags !== flags ||
    localMethod !== method ||
    localCrc !== crc ||
    localCompSize !== compSize ||
    localUncompSize !== uncompSize ||
    !bytesEqual(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLen), nameBytes)
  ) {
    throw new ZipError("local_header_mismatch");
  }
  return { compressed: bytes.subarray(dataStart, dataEnd), spanEnd: dataEnd };
}

function assertNonOverlappingSpans(spans: Array<{ start: number; end: number }>): void {
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1];
    const curr = spans[i];
    if (prev && curr && curr.start < prev.end) throw new ZipError("overlapping_entries");
  }
}

/**
 * Parses a ZIP archive strictly from its Central Directory, cross-checking every Local File Header,
 * verifying CRC-32, and rejecting encryption, data descriptors, symlinks, overlapping entries,
 * path collisions, ZIP64/multi-disk archives, traversal, duplicates, and zip bombs.
 */
export function parseZipEntries(bytes: Uint8Array, limits: ZipLimits): ZipFileEntry[] {
  if (bytes.byteLength < 22) throw new ZipError("truncated_archive");
  if (bytes.byteLength > limits.maxArchiveBytes) throw new ZipError("archive_too_large");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocdOffset(bytes, view);
  const diskNum = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const entriesOnDisk = view.getUint16(eocd + 8, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);

  if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipError("multi_disk_unsupported");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError("zip64_unsupported");
  }
  if (totalEntries > limits.maxEntries) throw new ZipError("too_many_entries");
  if (cdOffset + cdSize > eocd) throw new ZipError("corrupt_central_directory");

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files: ZipFileEntry[] = [];
  const filePaths = new Set<string>();
  const dirPaths = new Set<string>();
  const spans: Array<{ start: number; end: number }> = [];
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize || view.getUint32(pos, true) !== CD_SIG) {
      throw new ZipError("corrupt_central_directory_entry");
    }
    const versionMadeBy = view.getUint16(pos + 4, true);
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const externalAttrs = view.getUint32(pos + 38, true);
    const localOffset = view.getUint32(pos + 42, true);

    if ((flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED | FLAG_MASKED_CD)) !== 0) {
      throw new ZipError("encrypted_entry_unsupported");
    }
    if ((flags & FLAG_DATA_DESCRIPTOR) !== 0) {
      throw new ZipError("data_descriptor_unsupported");
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError("zip64_unsupported");
    }
    const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdOffset + cdSize) throw new ZipError("corrupt_central_directory_entry");

    const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen);
    let rawName: string;
    try {
      rawName = decoder.decode(nameBytes);
    } catch {
      throw new ZipError("invalid_utf8_filename");
    }
    pos = entryEnd;

    const normalized = normalizeZipPath(rawName);
    const isDir = normalized.endsWith("/");
    validateUnixMode(versionMadeBy, externalAttrs, isDir);
    recordEntryPath(normalized, isDir, filePaths, dirPaths);

    const { compressed, spanEnd } = readLocalEntryData(bytes, view, cdOffset, {
      localOffset,
      flags,
      method,
      crc: expectedCrc,
      compSize,
      uncompSize,
      nameBytes,
    });
    spans.push({ start: localOffset, end: spanEnd });

    if (isDir) {
      if (compSize !== 0 || uncompSize !== 0) throw new ZipError("directory_has_payload");
      continue;
    }

    if (uncompSize > limits.maxUncompressedBytes - totalUncompressed) {
      throw new ZipError("uncompressed_size_exceeded");
    }

    let data: Uint8Array;
    if (method === METHOD_STORE) {
      if (compSize !== uncompSize) throw new ZipError("size_mismatch");
      data = new Uint8Array(compressed);
    } else if (method === METHOD_DEFLATE) {
      const remaining = limits.maxUncompressedBytes - totalUncompressed;
      try {
        const inflated = inflateRawSync(compressed, { maxOutputLength: remaining });
        data = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
      } catch {
        throw new ZipError("inflate_failed");
      }
      if (data.byteLength !== uncompSize) throw new ZipError("size_mismatch");
    } else {
      throw new ZipError("unsupported_compression_method");
    }

    if (crc32(data) !== expectedCrc) throw new ZipError("crc_mismatch");
    totalUncompressed += data.byteLength;
    files.push({ path: normalized, data });
  }

  assertNonOverlappingSpans(spans);
  return files;
}

/** Builds a deterministic standard ZIP archive (UTF-8 filenames, Deflate method 8) from file entries. */
export function packZipEntries(entries: readonly ZipFileEntry[]): Uint8Array<ArrayBuffer> {
  if (entries.length >= 0xffff) throw new ZipError("too_many_entries");
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanPath = normalizeZipPath(entry.path);
    if (cleanPath.endsWith("/")) throw new ZipError("unexpected_directory_entry");
    const nameBytes = encoder.encode(cleanPath);
    const raw = entry.data;
    const deflated = deflateRawSync(raw);
    const useDeflate = deflated.byteLength < raw.byteLength;
    const payload = useDeflate
      ? new Uint8Array(deflated.buffer, deflated.byteOffset, deflated.byteLength)
      : raw;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const crc = crc32(raw);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, LFH_SIG, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, raw.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);
    localParts.push(lfh, payload);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, CD_SIG, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, raw.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(38, (UNIX_REGULAR_MODE | 0o644) << 16, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    cdParts.push(cdh);

    offset += lfh.byteLength + payload.byteLength;
  }

  let cdSize = 0;
  for (const part of cdParts) cdSize += part.byteLength;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, EOCD_SIG, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + 22);
  let cursor = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}
