// SPDX-License-Identifier: Apache-2.0
// P21 Q04-compatible record & chunked AES-256-GCM immutable blob store.
// Reuses the exact ADR 03 / Q04 record format (`belljar.record/1`, probes/Q04/record.ts):
//   <root>/<stream>/<seq:012>            - immutable Q04 record (O_EXCL, <= 4096 B inline)
//   <root>/blobs/<sha256>.blob           - content-addressed chunked AES-256-GCM blob ("BJB1")
//   <root>/blobs/.staging/<uploadId>.tmp - staged upload, unlinked immediately on abort/refusal

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const SCHEMA = "belljar.record/1";
export const MAX_INLINE_RECORD_BYTES = 4096;
export const DEFAULT_CHUNK_SIZE = 64 * 1024; // 64 KiB bounded chunk
export const DEFAULT_MAX_TRANSFER_BYTES = 100 * 1024 * 1024; // 100 MiB hard cap (99 MiB ok, 101 MiB refused)
export const BLOB_MAGIC = Buffer.from("BJB1", "ascii");
export const BLOB_FILE_HEADER_BYTES = 16; // 4 magic + 4 chunkSize + 4 flags + 4 reserved
export const BLOB_CHUNK_HEADER_BYTES = 36; // 4 idx + 4 plainLen + 12 iv + 16 tag

const RECORD_KEY = createHash("sha256").update("q04-probe-key").digest(); // matches probes/Q04/record.ts
const BLOB_KEY = createHash("sha256").update("q04-probe-blob-key").digest();

export const sha256Hex = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
export const slotName = (seq: number): string => String(seq).padStart(12, "0");
export const slotKey = (stream: string, seq: number): string => `${stream}/${slotName(seq)}`;

export type Q04Kind =
  | "prepare"
  | "confirm_prepare"
  | "confirm"
  | "aborted_before_dispatch"
  | "delegation"
  | "receipt";

export interface Q04BlobRef {
  key: string;
  sha256: string;
  size: number;
  contentType: string;
  chunkSize: number;
  chunks: number;
  encoding: "bjb1-aes256gcm" | "whole-aes256gcm";
  uploadId: string;
}

export interface Q04Record {
  schema: string;
  seq: number;
  pred: string;
  epoch: number;
  inc: number;
  writer: string;
  kind: Q04Kind;
  confirm?: { key: string; outcome: string };
  prepare?: { key: string; arg: string; delegation: { owner: string; inc: number } };
  ref?: Q04BlobRef;
  payload: string;
}

export interface CopyAccounting {
  payloadBytes: number;
  userBufferCopiesBytes: number;
  cryptoOutputBytes: number;
  diskWriteBytes: number;
  diskReadBytes: number;
  wireTxBytes: number;
  wireRxBytes: number;
  base64Bytes: number;
  wholeObjectBuffers: number;
}

export function emptyCopyAccounting(): CopyAccounting {
  return {
    payloadBytes: 0,
    userBufferCopiesBytes: 0,
    cryptoOutputBytes: 0,
    diskWriteBytes: 0,
    diskReadBytes: 0,
    wireTxBytes: 0,
    wireRxBytes: 0,
    base64Bytes: 0,
    wholeObjectBuffers: 0,
  };
}

export function encodeQ04Record(r: Omit<Q04Record, "schema" | "payload">, secret: object): Uint8Array {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", RECORD_KEY, iv);
  cipher.setAAD(Buffer.from(`${r.seq}|${r.pred}|${r.epoch}`));
  const ct = Buffer.concat([cipher.update(JSON.stringify(secret)), cipher.final(), cipher.getAuthTag()]);
  const full: Q04Record = {
    schema: SCHEMA,
    ...r,
    payload: Buffer.concat([iv, ct]).toString("base64"),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(full));
  if (bytes.length > MAX_INLINE_RECORD_BYTES) {
    throw new Error(`Q04 record ${bytes.length} B exceeds ${MAX_INLINE_RECORD_BYTES} B inline limit`);
  }
  return bytes;
}

export function decodeQ04Record(raw: Uint8Array): { record: Q04Record; secret: Record<string, unknown>; digest: string } {
  const digest = sha256Hex(raw);
  const record = JSON.parse(new TextDecoder().decode(raw)) as Q04Record;
  if (record.schema !== SCHEMA) throw new Error(`unexpected schema: ${record.schema}`);
  const blob = Buffer.from(record.payload, "base64");
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(blob.length - 16);
  const ct = blob.subarray(12, blob.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", RECORD_KEY, iv);
  decipher.setAAD(Buffer.from(`${record.seq}|${record.pred}|${record.epoch}`));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  return { record, secret: JSON.parse(plain) as Record<string, unknown>, digest };
}

function fsyncDir(dirPath: string): void {
  try {
    const fd = openSync(dirPath, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems disallow fsync on directory fd
  }
}

export class Q04Store {
  readonly root: string;
  readonly stream: string;
  readonly blobsDir: string;
  readonly stagingDir: string;
  readonly streamDir: string;
  readonly epoch: number;
  readonly inc: number;
  readonly writer: string;
  seq = 0;
  pred = "genesis";
  maxInlineRecordBytes = 0;
  committedRecords = 0;

  constructor(root: string, stream = "dep/proj/p21", writer = "p21-owner") {
    this.root = root;
    this.stream = stream;
    this.writer = writer;
    this.epoch = 1;
    this.inc = 1;
    this.blobsDir = join(root, "blobs");
    this.stagingDir = join(root, "blobs", ".staging");
    this.streamDir = join(root, stream);
    mkdirSync(this.blobsDir, { recursive: true });
    mkdirSync(this.stagingDir, { recursive: true });
    mkdirSync(this.streamDir, { recursive: true });
  }

  appendRecord(
    fields: Pick<Q04Record, "kind" | "confirm" | "prepare" | "ref">,
    secret: object,
  ): { seq: number; digest: string; bytesLen: number; path: string } {
    const nextSeq = this.seq + 1;
    const raw = encodeQ04Record(
      {
        seq: nextSeq,
        pred: this.pred,
        epoch: this.epoch,
        inc: this.inc,
        writer: this.writer,
        ...fields,
      },
      secret,
    );
    const outPath = join(this.streamDir, slotName(nextSeq));
    mkdirSync(dirname(outPath), { recursive: true });
    const fd = openSync(outPath, "wx", 0o600); // atomic O_EXCL create (If-None-Match: *)
    try {
      writeSync(fd, raw);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    fsyncDir(this.streamDir);
    const dig = sha256Hex(raw);
    this.seq = nextSeq;
    this.pred = dig;
    this.committedRecords += 1;
    if (raw.length > this.maxInlineRecordBytes) this.maxInlineRecordBytes = raw.length;
    return { seq: nextSeq, digest: dig, bytesLen: raw.length, path: outPath };
  }

  readRecord(seq: number): { record: Q04Record; secret: Record<string, unknown>; digest: string; bytesLen: number } | null {
    const p = join(this.streamDir, slotName(seq));
    if (!existsSync(p)) return null;
    const raw = readFileSync(p);
    return { ...decodeQ04Record(raw), bytesLen: raw.length };
  }

  verifyChain(): { ok: boolean; count: number; maxInlineBytes: number; error?: string } {
    const files = readdirSync(this.streamDir)
      .filter((f) => /^\d{12}$/.test(f))
      .sort();
    let expectedPred = "genesis";
    let maxInline = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i]!;
      const expectedSeq = i + 1;
      const raw = readFileSync(join(this.streamDir, f));
      if (raw.length > MAX_INLINE_RECORD_BYTES) {
        return { ok: false, count: i, maxInlineBytes: maxInline, error: `record ${f} exceeds 4096 B` };
      }
      if (raw.length > maxInline) maxInline = raw.length;
      const { record, digest } = decodeQ04Record(raw);
      if (record.seq !== expectedSeq) {
        return { ok: false, count: i, maxInlineBytes: maxInline, error: `seq gap at ${expectedSeq}, got ${record.seq}` };
      }
      if (record.pred !== expectedPred) {
        return { ok: false, count: i, maxInlineBytes: maxInline, error: `pred mismatch at seq ${expectedSeq}` };
      }
      expectedPred = digest;
    }
    return { ok: true, count: files.length, maxInlineBytes: maxInline };
  }

  stagingFileCount(): number {
    if (!existsSync(this.stagingDir)) return 0;
    return readdirSync(this.stagingDir).length;
  }

  blobPathForRef(ref: Q04BlobRef): string {
    return join(this.root, ref.key);
  }
}

export class PayloadTooLargeError extends Error {
  readonly code = "PAYLOAD_TOO_LARGE";
  constructor(
    readonly receivedBytes: number,
    readonly maxBytes: number,
  ) {
    super(`transfer ${receivedBytes} B exceeds max ${maxBytes} B`);
  }
}

export class BlobIntegrityError extends Error {
  readonly code = "BLOB_INTEGRITY_ERROR";
  constructor(message: string) {
    super(message);
  }
}

/**
 * Bounded chunk-streaming encrypted blob writer (Alt A).
 * Holds at most 1 chunk buffer (`chunkSize`, default 64 KiB) in memory regardless of payload size.
 * Periodic synchronous reclaim (`gcEveryChunks`) bounds Bun/JSC lazy external-Buffer accumulation.
 */
export class StreamingBlobWriter {
  readonly uploadId = randomUUID();
  readonly stagingPath: string;
  private fd: number;
  private readonly chunkBuf: Buffer;
  private readonly hdrBuf = Buffer.allocUnsafe(BLOB_CHUNK_HEADER_BYTES);
  private readonly hash = createHash("sha256");
  private chunkOff = 0;
  private chunkIdx = 0;
  private totalBytes = 0;
  private closed = false;

  constructor(
    private readonly store: Q04Store,
    private readonly maxBytes: number,
    private readonly chunkSize: number,
    private readonly gcEveryChunks: number,
    private readonly copy: CopyAccounting,
  ) {
    this.chunkBuf = Buffer.allocUnsafe(chunkSize);
    this.stagingPath = join(store.stagingDir, `${this.uploadId}.tmp`);
    this.fd = openSync(this.stagingPath, "wx", 0o600);
    const fileHdr = Buffer.alloc(BLOB_FILE_HEADER_BYTES);
    BLOB_MAGIC.copy(fileHdr, 0);
    fileHdr.writeUInt32BE(chunkSize, 4);
    fileHdr.writeUInt32BE(1, 8); // flags: v1 chunked AEAD
    writeSync(this.fd, fileHdr, 0, BLOB_FILE_HEADER_BYTES);
    this.copy.diskWriteBytes += BLOB_FILE_HEADER_BYTES;
  }

  get bytesWritten(): number {
    return this.totalBytes;
  }

  write(data: Uint8Array): void {
    if (this.closed) throw new Error("writer already closed");
    if (this.totalBytes + data.byteLength > this.maxBytes) {
      const attempted = this.totalBytes + data.byteLength;
      this.abort();
      throw new PayloadTooLargeError(attempted, this.maxBytes);
    }
    const src = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    let off = 0;
    while (off < src.length) {
      const space = this.chunkSize - this.chunkOff;
      const take = Math.min(src.length - off, space);
      src.copy(this.chunkBuf, this.chunkOff, off, off + take);
      this.copy.userBufferCopiesBytes += take;
      this.chunkOff += take;
      off += take;
      this.totalBytes += take;
      this.copy.payloadBytes += take;
      if (this.chunkOff === this.chunkSize) {
        this.flushChunk(this.chunkOff, false);
        this.chunkOff = 0;
      }
    }
  }

  private flushChunk(len: number, isFinal: boolean): void {
    const slice = this.chunkBuf.subarray(0, len);
    this.hash.update(slice);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", BLOB_KEY, iv);
    const idx = this.chunkIdx;
    cipher.setAAD(Buffer.from(`${this.uploadId}|${idx}|${len}|${isFinal ? 1 : 0}`));
    const ct = cipher.update(slice);
    const fin = cipher.final();
    const tag = cipher.getAuthTag();

    this.hdrBuf.writeUInt32BE(idx >>> 0, 0);
    this.hdrBuf.writeUInt32BE(((len & 0x7fffffff) | (isFinal ? 0x80000000 : 0)) >>> 0, 4);
    iv.copy(this.hdrBuf, 8);
    tag.copy(this.hdrBuf, 20);

    writeSync(this.fd, this.hdrBuf, 0, BLOB_CHUNK_HEADER_BYTES);
    if (ct.length > 0) writeSync(this.fd, ct);
    if (fin.length > 0) writeSync(this.fd, fin);
    const outLen = ct.length + fin.length;
    this.copy.cryptoOutputBytes += outLen;
    this.copy.diskWriteBytes += BLOB_CHUNK_HEADER_BYTES + outLen;
    this.chunkIdx += 1;
    if (this.gcEveryChunks > 0 && this.chunkIdx % this.gcEveryChunks === 0) {
      Bun.gc(true);
    }
  }

  finish(contentType: string): Q04BlobRef {
    if (this.closed) throw new Error("writer already closed");
    // Always write a final-flagged chunk (even 0-byte final marker if exact multiple of chunkSize)
    // so truncation of trailing chunks is always cryptographically detected by AEAD AAD.
    this.flushChunk(this.chunkOff, true);
    this.chunkOff = 0;
    fsyncSync(this.fd);
    closeSync(this.fd);
    this.closed = true;

    const sha256 = this.hash.digest("hex");
    const relKey = `blobs/${sha256}-${this.uploadId.slice(0, 8)}.blob`;
    const finalPath = join(this.store.root, relKey);
    renameSync(this.stagingPath, finalPath);
    fsyncDir(this.store.blobsDir);
    if (this.gcEveryChunks > 0) Bun.gc(true);

    return {
      key: relKey,
      sha256,
      size: this.totalBytes,
      contentType,
      chunkSize: this.chunkSize,
      chunks: this.chunkIdx,
      encoding: "bjb1-aes256gcm",
      uploadId: this.uploadId,
    };
  }

  abort(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(this.stagingPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Bounded chunk-streaming blob reader (Alt A).
 * Reads and verifies one chunk at a time from a committed Q04 blob ref using a fixed buffer.
 * Detects bit flips (AEAD tag) and truncation (missing final flag or SHA-256 mismatch).
 */
export class StreamingBlobReader {
  private fd: number;
  private filePos = BLOB_FILE_HEADER_BYTES;
  private readonly fileSize: number;
  private readonly hdrBuf = Buffer.allocUnsafe(BLOB_CHUNK_HEADER_BYTES);
  private readonly ctBuf: Buffer;
  private readonly hash = createHash("sha256");
  private expectedIdx = 0;
  private totalPlainBytes = 0;
  private sawFinal = false;
  private closed = false;

  constructor(
    readonly blobPath: string,
    readonly ref: Q04BlobRef,
    private readonly gcEveryChunks: number,
    private readonly copy: CopyAccounting,
  ) {
    if (ref.encoding !== "bjb1-aes256gcm") {
      throw new BlobIntegrityError(`unsupported streaming encoding: ${ref.encoding}`);
    }
    this.fileSize = statSync(blobPath).size;
    this.fd = openSync(blobPath, "r");
    const fileHdr = Buffer.allocUnsafe(BLOB_FILE_HEADER_BYTES);
    const n = readSync(this.fd, fileHdr, 0, BLOB_FILE_HEADER_BYTES, 0);
    if (n !== BLOB_FILE_HEADER_BYTES || !fileHdr.subarray(0, 4).equals(BLOB_MAGIC)) {
      this.close();
      throw new BlobIntegrityError("invalid BJB1 blob file header");
    }
    const storedChunkSize = fileHdr.readUInt32BE(4);
    this.ctBuf = Buffer.allocUnsafe(Math.max(storedChunkSize, ref.chunkSize));
    this.copy.diskReadBytes += BLOB_FILE_HEADER_BYTES;
  }

  nextChunk(): Buffer | null {
    if (this.closed) return null;
    if (this.sawFinal) {
      this.close();
      return null;
    }
    if (this.filePos >= this.fileSize) {
      this.close();
      throw new BlobIntegrityError(`truncated blob before final chunk (read ${this.totalPlainBytes}/${this.ref.size} B)`);
    }
    const hn = readSync(this.fd, this.hdrBuf, 0, BLOB_CHUNK_HEADER_BYTES, this.filePos);
    if (hn !== BLOB_CHUNK_HEADER_BYTES) {
      this.close();
      throw new BlobIntegrityError("truncated chunk header");
    }
    this.filePos += BLOB_CHUNK_HEADER_BYTES;
    this.copy.diskReadBytes += BLOB_CHUNK_HEADER_BYTES;

    const idx = this.hdrBuf.readUInt32BE(0);
    const lenWord = this.hdrBuf.readUInt32BE(4);
    const isFinal = (lenWord & 0x80000000) !== 0;
    const plainLen = lenWord & 0x7fffffff;
    const iv = this.hdrBuf.subarray(8, 20);
    const tag = this.hdrBuf.subarray(20, 36);

    if (idx !== this.expectedIdx) {
      this.close();
      throw new BlobIntegrityError(`chunk index mismatch: expected ${this.expectedIdx}, got ${idx}`);
    }
    if (plainLen > this.ctBuf.length) {
      this.close();
      throw new BlobIntegrityError(`chunk length ${plainLen} exceeds buffer ${this.ctBuf.length}`);
    }

    if (plainLen > 0) {
      const cn = readSync(this.fd, this.ctBuf, 0, plainLen, this.filePos);
      if (cn !== plainLen) {
        this.close();
        throw new BlobIntegrityError(`truncated chunk body at idx=${idx}: got ${cn}/${plainLen}`);
      }
      this.filePos += plainLen;
      this.copy.diskReadBytes += plainLen;
    }

    let plain: Buffer;
    try {
      const decipher = createDecipheriv("aes-256-gcm", BLOB_KEY, iv);
      decipher.setAAD(Buffer.from(`${this.ref.uploadId}|${idx}|${plainLen}|${isFinal ? 1 : 0}`));
      decipher.setAuthTag(tag);
      const p1 = plainLen > 0 ? decipher.update(this.ctBuf.subarray(0, plainLen)) : Buffer.alloc(0);
      const p2 = decipher.final();
      plain = p2.length > 0 ? Buffer.concat([p1, p2]) : p1;
    } catch (err) {
      this.close();
      throw new BlobIntegrityError(`AEAD verification failed at chunk ${idx}: ${String(err)}`);
    }

    this.expectedIdx += 1;
    this.totalPlainBytes += plain.length;
    this.copy.cryptoOutputBytes += plain.length;
    if (plain.length > 0) this.hash.update(plain);

    if (this.gcEveryChunks > 0 && this.expectedIdx % this.gcEveryChunks === 0) {
      Bun.gc(true);
    }

    if (isFinal) {
      this.sawFinal = true;
      const gotSha = this.hash.digest("hex");
      const extraBytes = this.fileSize - this.filePos;
      this.close();
      if (extraBytes !== 0) {
        throw new BlobIntegrityError(`unexpected trailing ${extraBytes} bytes after final chunk`);
      }
      if (this.totalPlainBytes !== this.ref.size) {
        throw new BlobIntegrityError(`size mismatch: got ${this.totalPlainBytes}, expected ${this.ref.size}`);
      }
      if (gotSha !== this.ref.sha256) {
        throw new BlobIntegrityError(`sha256 mismatch: got ${gotSha}, expected ${this.ref.sha256}`);
      }
    }

    return plain;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      // ignore
    }
  }
}

/**
 * Whole-object buffered blob writer (Alt B negative/competing alternative).
 * Buffers the entire payload in memory, concatenates, encrypts whole buffer in RAM, then writes.
 */
export class BufferedBlobWriter {
  readonly uploadId = randomUUID();
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(
    private readonly store: Q04Store,
    private readonly maxBytes: number,
    private readonly copy: CopyAccounting,
  ) {}

  get bytesWritten(): number {
    return this.totalBytes;
  }

  write(data: Uint8Array): void {
    // Naive buffered implementation copies each chunk into an unbounded array in RAM.
    const copied = Buffer.from(data);
    this.chunks.push(copied);
    this.totalBytes += copied.length;
    this.copy.payloadBytes += copied.length;
    this.copy.userBufferCopiesBytes += copied.length;
  }

  finish(contentType: string): Q04BlobRef {
    if (this.totalBytes > this.maxBytes) {
      this.chunks.length = 0;
      throw new PayloadTooLargeError(this.totalBytes, this.maxBytes);
    }
    const whole = Buffer.concat(this.chunks);
    this.copy.userBufferCopiesBytes += whole.length;
    this.copy.wholeObjectBuffers += 1;
    this.chunks.length = 0;

    const sha256 = sha256Hex(whole);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", BLOB_KEY, iv);
    cipher.setAAD(Buffer.from(`${this.uploadId}|whole|${whole.length}`));
    const ct = Buffer.concat([iv, cipher.update(whole), cipher.final(), cipher.getAuthTag()]);
    this.copy.cryptoOutputBytes += ct.length;
    this.copy.wholeObjectBuffers += 1;

    const relKey = `blobs/${sha256}-${this.uploadId.slice(0, 8)}.whole`;
    const stagingPath = join(this.store.stagingDir, `${this.uploadId}.tmp`);
    const finalPath = join(this.store.root, relKey);
    const fd = openSync(stagingPath, "wx", 0o600);
    try {
      writeSync(fd, ct);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(stagingPath, finalPath);
    fsyncDir(this.store.blobsDir);
    this.copy.diskWriteBytes += ct.length;

    return {
      key: relKey,
      sha256,
      size: whole.length,
      contentType,
      chunkSize: whole.length,
      chunks: 1,
      encoding: "whole-aes256gcm",
      uploadId: this.uploadId,
    };
  }

  abort(): void {
    this.chunks.length = 0;
  }
}

export function readBufferedBlob(blobPath: string, ref: Q04BlobRef, copy: CopyAccounting): Buffer {
  const raw = readFileSync(blobPath);
  copy.diskReadBytes += raw.length;
  copy.wholeObjectBuffers += 1;
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", BLOB_KEY, iv);
  decipher.setAAD(Buffer.from(`${ref.uploadId}|whole|${ref.size}`));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  copy.cryptoOutputBytes += plain.length;
  copy.wholeObjectBuffers += 1;
  const gotSha = sha256Hex(plain);
  if (plain.length !== ref.size || gotSha !== ref.sha256) {
    throw new BlobIntegrityError(`whole blob mismatch: len=${plain.length}/${ref.size}, sha=${gotSha}`);
  }
  return plain;
}

/**
 * Deterministic byte stream generator (32-bit LCG stepped per 4-byte word) so 99/101 MiB transfers
 * can be generated and verified 100% byte-for-byte without holding 99 MiB in client RAM.
 */
export function fillDeterministicBlock(buf: Buffer, byteOffset: number, seed: number): void {
  let state = (seed ^ Math.imul((byteOffset >>> 0) + 1, 0x9e3779b1)) >>> 0;
  const len = buf.length;
  let i = 0;
  while (i + 4 <= len) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf.writeUInt32LE(state, i);
    i += 4;
  }
  while (i < len) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i++] = (state >>> 24) & 0xff;
  }
}

export class DeterministicPatternStream {
  private readonly blockSize = 64 * 1024;
  private readonly blockBuf = Buffer.allocUnsafe(64 * 1024);
  private currentBlockIdx = -1;

  constructor(private readonly seed: number) {}

  private ensureBlock(blockIdx: number): void {
    if (this.currentBlockIdx !== blockIdx) {
      fillDeterministicBlock(this.blockBuf, blockIdx * this.blockSize, this.seed);
      this.currentBlockIdx = blockIdx;
    }
  }

  fill(dst: Buffer, streamOffset: number, len: number): void {
    let written = 0;
    while (written < len) {
      const pos = streamOffset + written;
      const bIdx = Math.floor(pos / this.blockSize);
      const bOff = pos - bIdx * this.blockSize;
      this.ensureBlock(bIdx);
      const take = Math.min(len - written, this.blockSize - bOff);
      this.blockBuf.copy(dst, written, bOff, bOff + take);
      written += take;
    }
  }

  verify(data: Uint8Array, streamOffset: number): { ok: boolean; mismatchOffset?: number } {
    let checked = 0;
    while (checked < data.byteLength) {
      const pos = streamOffset + checked;
      const bIdx = Math.floor(pos / this.blockSize);
      const bOff = pos - bIdx * this.blockSize;
      this.ensureBlock(bIdx);
      const take = Math.min(data.byteLength - checked, this.blockSize - bOff);
      for (let j = 0; j < take; j++) {
        if (data[checked + j] !== this.blockBuf[bOff + j]) {
          return { ok: false, mismatchOffset: pos + j };
        }
      }
      checked += take;
    }
    return { ok: true };
  }
}
