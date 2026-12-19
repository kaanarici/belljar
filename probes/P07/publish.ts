// SPDX-License-Identifier: Apache-2.0
/**
 * P07 Publish & Storage Primitives:
 *   - Alt A ("conditional-heads"): Immutable encrypted blob segments + per-stream conditional heads (reusing P04's CAS contract).
 *   - Alt B ("fenced-manifest"): Immutable encrypted blob segments + single epoch-fenced manifest publisher (reusing P04's epoch fencing).
 *   - Negative Control ("negative-control"): SQL-primary ack + blob-list rebuild (violates I4; proves harness detects lost acks & orphan promotions).
 *
 * Also supports `--worker` mode so restore.ts can spawn real independent OS processes and deliver real SIGKILL cuts at each boundary.
 */
import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { sha256Hex } from "../P04/profile.ts";

export { sha256Hex };

export type StoreMode = "conditional-heads" | "fenced-manifest" | "negative-control";
export type StreamType = "run" | "session" | "upload" | "config";
export type RecordStatus = "committed" | "tombstone";
export type CutBoundary =
  | "none"
  | "after_blob_before_head"
  | "after_head_before_db"
  | "after_db_before_ack"
  | "after_ack";

export interface SegmentHeader {
  readonly schema: "belljar.p07.seg.v1";
  readonly projectId: string;
  readonly streamType: StreamType;
  readonly streamId: string;
  readonly seq: number;
  readonly previousDigest: string;
  readonly fenceEpoch: number;
  readonly dedupeKey: string;
  readonly retention: "durable";
  readonly status: RecordStatus;
  readonly expiresAtMs: number | null;
  readonly objectDigests: { readonly payload: string };
  readonly payloadBytes: number;
  readonly payloadSha256: string;
  readonly ivHex: string;
  readonly authTagHex: string;
  readonly createdAtMs: number;
}

export interface CommittedRecord {
  readonly projectId: string;
  readonly streamType: StreamType;
  readonly streamId: string;
  readonly seq: number;
  readonly previousDigest: string;
  readonly fenceEpoch: number;
  readonly dedupeKey: string;
  readonly status: RecordStatus;
  readonly expiresAtMs: number | null;
  readonly segmentKey: string;
  readonly segmentSha256: string;
  readonly payloadSha256: string;
  readonly payloadBytes: number;
  readonly updatedAtMs: number;
}

export interface StreamHead {
  readonly schema: "belljar.p07.head.v1";
  readonly projectId: string;
  readonly streamType: StreamType;
  readonly streamId: string;
  readonly seq: number;
  readonly previousDigest: string;
  readonly fenceEpoch: number;
  readonly dedupeKey: string;
  readonly status: RecordStatus;
  readonly expiresAtMs: number | null;
  readonly segmentKey: string;
  readonly segmentSha256: string;
  readonly payloadSha256: string;
  readonly payloadBytes: number;
  readonly updatedAtMs: number;
  readonly history: readonly CommittedRecord[];
  readonly headSha256: string;
}

export interface ManifestDeltaSegment {
  readonly schema: "belljar.p07.mdelta.v1";
  readonly publisherEpoch: number;
  readonly manifestSeq: number;
  readonly previousDigest: string;
  readonly entries: readonly CommittedRecord[];
  readonly createdAtMs: number;
}

export interface ManifestCheckpoint {
  readonly schema: "belljar.p07.mckpt.v1";
  readonly publisherEpoch: number;
  readonly coveredSeq: number;
  readonly entryCount: number;
  readonly entries: readonly CommittedRecord[];
  readonly createdAtMs: number;
}

export interface ManifestDeltaRef {
  readonly seq: number;
  readonly key: string;
  readonly sha256: string;
  readonly previousDigest: string;
}

export interface ManifestHead {
  readonly schema: "belljar.p07.mhead.v1";
  readonly publisherEpoch: number;
  readonly manifestSeq: number;
  readonly checkpointKey: string | null;
  readonly checkpointSha256: string | null;
  readonly checkpointCoveredSeq: number;
  readonly tailDeltas: readonly ManifestDeltaRef[];
  readonly latestDeltaDigest: string;
  readonly updatedAtMs: number;
}

export interface EpochFence {
  readonly epoch: number;
  readonly updatedAtMs: number;
}

export interface PublishRequest {
  readonly projectId: string;
  readonly streamType: StreamType;
  readonly streamId: string;
  readonly dedupeKey: string;
  readonly payload: Buffer;
  readonly status?: RecordStatus;
  readonly expiresAtMs?: number | null;
  readonly cutAt?: CutBoundary;
  readonly cutId?: string;
}

export interface PublishReply {
  readonly ok: boolean;
  readonly status: number;
  readonly code: string;
  readonly error?: string;
  readonly deduplicated?: boolean;
  readonly record?: CommittedRecord;
  readonly timingMs?: number;
}

export interface RebuildStats {
  readonly mode: StoreMode;
  readonly durationMs: number;
  readonly activeObjects: number;
  readonly activeStreams: number;
  readonly tombstonesFiltered: number;
  readonly expiredFiltered: number;
  readonly orphansIgnored: number;
  readonly verifiedDigests: number;
  readonly digestMismatches: number;
  readonly headsScanned: number;
  readonly manifestSegmentsScanned: number;
  readonly fenceEpoch: number;
}

// ============================================================================
// Durable Disk & Error Helpers
// ============================================================================

export function isEnospcError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  if (code === "ENOSPC" || code === "EDQUOT") return true;
  const msg = (err as { message?: string }).message ?? "";
  return msg.includes("ENOSPC") || msg.includes("No space left");
}

export function fsyncDirBestEffort(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Best-effort on filesystems that disallow directory fsync.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function atomicWriteDurable(
  dir: string,
  targetPath: string,
  data: Buffer | string,
  syncDir = true,
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    let offset = 0;
    while (offset < buf.byteLength) {
      const written = writeSync(fd, buf, offset, buf.byteLength - offset);
      if (written <= 0) {
        const err = new Error("ENOSPC: short write") as NodeJS.ErrnoException;
        err.code = "ENOSPC";
        throw err;
      }
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, targetPath);
    renamed = true;
    if (syncDir) fsyncDirBestEffort(dir);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
}

export function deleteCatalogCompletely(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const p = `${dbPath}${suffix}`;
    try {
      unlinkSync(p);
    } catch {
      // ignore if absent
    }
  }
}

// ============================================================================
// Self-Describing Encrypted Segments (Invariant I4)
// ============================================================================

function buildSegmentAad(params: {
  projectId: string;
  streamType: StreamType;
  streamId: string;
  seq: number;
  previousDigest: string;
  fenceEpoch: number;
  dedupeKey: string;
  status: RecordStatus;
  expiresAtMs: number | null;
  payloadSha256: string;
}): Buffer {
  return Buffer.from(
    [
      params.projectId,
      params.streamType,
      params.streamId,
      String(params.seq),
      params.previousDigest,
      String(params.fenceEpoch),
      params.dedupeKey,
      params.status,
      params.expiresAtMs === null ? "null" : String(params.expiresAtMs),
      params.payloadSha256,
    ].join("|"),
    "utf8",
  );
}

export function encodeEncryptedSegment(
  masterKey: Buffer,
  params: {
    projectId: string;
    streamType: StreamType;
    streamId: string;
    seq: number;
    previousDigest: string;
    fenceEpoch: number;
    dedupeKey: string;
    status: RecordStatus;
    expiresAtMs: number | null;
    payload: Buffer;
  },
): { segmentBytes: Buffer; segmentSha256: string; payloadSha256: string; header: SegmentHeader } {
  const payloadSha256 = sha256Hex(params.payload);
  const iv = randomBytes(12);
  const aad = buildSegmentAad({
    projectId: params.projectId,
    streamType: params.streamType,
    streamId: params.streamId,
    seq: params.seq,
    previousDigest: params.previousDigest,
    fenceEpoch: params.fenceEpoch,
    dedupeKey: params.dedupeKey,
    status: params.status,
    expiresAtMs: params.expiresAtMs,
    payloadSha256,
  });

  const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
  cipher.setAAD(aad);
  const c1 = cipher.update(params.payload);
  const c2 = cipher.final();
  const authTag = cipher.getAuthTag();

  const header: SegmentHeader = {
    schema: "belljar.p07.seg.v1",
    projectId: params.projectId,
    streamType: params.streamType,
    streamId: params.streamId,
    seq: params.seq,
    previousDigest: params.previousDigest,
    fenceEpoch: params.fenceEpoch,
    dedupeKey: params.dedupeKey,
    retention: "durable",
    status: params.status,
    expiresAtMs: params.expiresAtMs,
    objectDigests: { payload: payloadSha256 },
    payloadBytes: params.payload.byteLength,
    payloadSha256,
    ivHex: iv.toString("hex"),
    authTagHex: authTag.toString("hex"),
    createdAtMs: Date.now(),
  };

  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const lenPrefix = Buffer.allocUnsafe(4);
  lenPrefix.writeUInt32BE(headerBytes.byteLength, 0);
  const segmentBytes = Buffer.concat([lenPrefix, headerBytes, c1, c2]);
  const segmentSha256 = sha256Hex(segmentBytes);
  return { segmentBytes, segmentSha256, payloadSha256, header };
}

export function decodeAndVerifySegment(
  masterKey: Buffer,
  segmentBytes: Buffer,
  expected?: {
    segmentSha256?: string;
    payloadSha256?: string;
    projectId?: string;
    streamId?: string;
    seq?: number;
  },
): { header: SegmentHeader; payload: Buffer; segmentSha256: string } {
  const actualSegSha = sha256Hex(segmentBytes);
  if (expected?.segmentSha256 && actualSegSha !== expected.segmentSha256) {
    throw new Error(`segment sha256 mismatch: expected ${expected.segmentSha256} got ${actualSegSha}`);
  }
  if (segmentBytes.byteLength < 8) {
    throw new Error("segment truncated (<8 bytes)");
  }
  const headerLen = segmentBytes.readUInt32BE(0);
  if (headerLen <= 0 || 4 + headerLen > segmentBytes.byteLength) {
    throw new Error(`invalid segment header length: ${headerLen}`);
  }
  const header = JSON.parse(segmentBytes.subarray(4, 4 + headerLen).toString("utf8")) as SegmentHeader;
  if (header.schema !== "belljar.p07.seg.v1") {
    throw new Error(`unexpected segment schema: ${String(header.schema)}`);
  }
  if (expected?.projectId && header.projectId !== expected.projectId) {
    throw new Error(`project mismatch: ${header.projectId}`);
  }
  if (expected?.streamId && header.streamId !== expected.streamId) {
    throw new Error(`streamId mismatch: ${header.streamId}`);
  }
  if (expected?.seq !== undefined && header.seq !== expected.seq) {
    throw new Error(`seq mismatch: ${header.seq}`);
  }

  const ciphertext = segmentBytes.subarray(4 + headerLen);
  const aad = buildSegmentAad({
    projectId: header.projectId,
    streamType: header.streamType,
    streamId: header.streamId,
    seq: header.seq,
    previousDigest: header.previousDigest,
    fenceEpoch: header.fenceEpoch,
    dedupeKey: header.dedupeKey,
    status: header.status,
    expiresAtMs: header.expiresAtMs,
    payloadSha256: header.payloadSha256,
  });
  const decipher = createDecipheriv("aes-256-gcm", masterKey, Buffer.from(header.ivHex, "hex"));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(header.authTagHex, "hex"));
  const p1 = decipher.update(ciphertext);
  const p2 = decipher.final();
  const payload = Buffer.concat([p1, p2]);
  const actualPayloadSha = sha256Hex(payload);
  if (actualPayloadSha !== header.payloadSha256) {
    throw new Error(`payload sha256 mismatch vs header: ${actualPayloadSha} != ${header.payloadSha256}`);
  }
  if (expected?.payloadSha256 && actualPayloadSha !== expected.payloadSha256) {
    throw new Error(`payload sha256 mismatch vs expected: ${actualPayloadSha} != ${expected.payloadSha256}`);
  }
  return { header, payload, segmentSha256: actualSegSha };
}

export function computeHeadSelfDigest(head: Omit<StreamHead, "headSha256">): string {
  return sha256Hex(
    JSON.stringify({
      schema: head.schema,
      projectId: head.projectId,
      streamType: head.streamType,
      streamId: head.streamId,
      seq: head.seq,
      previousDigest: head.previousDigest,
      fenceEpoch: head.fenceEpoch,
      dedupeKey: head.dedupeKey,
      status: head.status,
      expiresAtMs: head.expiresAtMs,
      segmentKey: head.segmentKey,
      segmentSha256: head.segmentSha256,
      payloadSha256: head.payloadSha256,
      payloadBytes: head.payloadBytes,
      updatedAtMs: head.updatedAtMs,
      historyLen: head.history.length,
    }),
  );
}

export function projectNamespace(projectId: string): string {
  return sha256Hex(projectId).slice(0, 16);
}

export function streamKeyHash(projectId: string, streamType: StreamType, streamId: string): string {
  return sha256Hex(`${projectId}|${streamType}|${streamId}`);
}

export function shardOf(hex: string): string {
  return hex.slice(0, 2);
}

// ============================================================================
// Disposable SQLite Catalog (Derived Index Only)
// ============================================================================

export class DisposableCatalog {
  private db: Database | null = null;
  private unavailable = false;

  constructor(public readonly dbPath: string) {
    this.open();
  }

  open(): void {
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    const db = new Database(this.dbPath, { create: true });
    db.run("PRAGMA journal_mode = WAL;");
    db.run("PRAGMA synchronous = NORMAL;");
    db.run("PRAGMA temp_store = MEMORY;");
    db.run(`
      CREATE TABLE IF NOT EXISTS objects (
        project_id TEXT NOT NULL,
        stream_type TEXT NOT NULL,
        stream_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        previous_digest TEXT NOT NULL,
        fence_epoch INTEGER NOT NULL,
        dedupe_key TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at_ms INTEGER,
        segment_key TEXT NOT NULL,
        segment_sha256 TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        payload_bytes INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (project_id, stream_type, stream_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_objects_dedupe ON objects(dedupe_key);
      CREATE INDEX IF NOT EXISTS idx_objects_stream ON objects(project_id, stream_type, stream_id);
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
    this.db = db;
    this.unavailable = false;
  }

  setUnavailable(flag: boolean): void {
    this.unavailable = flag;
    if (flag && this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    } else if (!flag && !this.db) {
      this.open();
    }
  }

  isAvailable(): boolean {
    return !this.unavailable && this.db !== null;
  }

  private requireDb(): Database {
    if (this.unavailable || !this.db) {
      const err = new Error("CATALOG_UNAVAILABLE") as Error & { code: string; httpStatus: number };
      err.code = "CATALOG_UNAVAILABLE";
      err.httpStatus = 503;
      throw err;
    }
    return this.db;
  }

  indexRecord(rec: CommittedRecord): void {
    const db = this.requireDb();
    db.query(`
      INSERT OR REPLACE INTO objects (
        project_id, stream_type, stream_id, seq, previous_digest, fence_epoch,
        dedupe_key, status, expires_at_ms, segment_key, segment_sha256,
        payload_sha256, payload_bytes, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.projectId,
      rec.streamType,
      rec.streamId,
      rec.seq,
      rec.previousDigest,
      rec.fenceEpoch,
      rec.dedupeKey,
      rec.status,
      rec.expiresAtMs,
      rec.segmentKey,
      rec.segmentSha256,
      rec.payloadSha256,
      rec.payloadBytes,
      rec.updatedAtMs,
    );
  }

  bulkIndexRecords(records: readonly CommittedRecord[]): void {
    const db = this.requireDb();
    const stmt = db.query(`
      INSERT OR REPLACE INTO objects (
        project_id, stream_type, stream_id, seq, previous_digest, fence_epoch,
        dedupe_key, status, expires_at_ms, segment_key, segment_sha256,
        payload_sha256, payload_bytes, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = db.transaction((items: readonly CommittedRecord[]) => {
      for (const rec of items) {
        stmt.run(
          rec.projectId,
          rec.streamType,
          rec.streamId,
          rec.seq,
          rec.previousDigest,
          rec.fenceEpoch,
          rec.dedupeKey,
          rec.status,
          rec.expiresAtMs,
          rec.segmentKey,
          rec.segmentSha256,
          rec.payloadSha256,
          rec.payloadBytes,
          rec.updatedAtMs,
        );
      }
    });
    tx(records);
  }

  deleteStreamRows(projectId: string, streamType: StreamType, streamId: string): void {
    const db = this.requireDb();
    db.query("DELETE FROM objects WHERE project_id = ? AND stream_type = ? AND stream_id = ?").run(
      projectId,
      streamType,
      streamId,
    );
  }

  getByDedupeKey(dedupeKey: string): CommittedRecord | null {
    const db = this.requireDb();
    const row = db
      .query(
        `SELECT project_id, stream_type, stream_id, seq, previous_digest, fence_epoch,
                dedupe_key, status, expires_at_ms, segment_key, segment_sha256,
                payload_sha256, payload_bytes, updated_at_ms
         FROM objects WHERE dedupe_key = ? LIMIT 1`,
      )
      .get(dedupeKey) as Record<string, unknown> | null;
    if (!row) return null;
    return mapCatalogRow(row);
  }

  getLatestStreamRecord(projectId: string, streamType: StreamType, streamId: string): CommittedRecord | null {
    const db = this.requireDb();
    const row = db
      .query(
        `SELECT project_id, stream_type, stream_id, seq, previous_digest, fence_epoch,
                dedupe_key, status, expires_at_ms, segment_key, segment_sha256,
                payload_sha256, payload_bytes, updated_at_ms
         FROM objects WHERE project_id = ? AND stream_type = ? AND stream_id = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(projectId, streamType, streamId) as Record<string, unknown> | null;
    if (!row) return null;
    return mapCatalogRow(row);
  }

  listAllActive(): CommittedRecord[] {
    const db = this.requireDb();
    const rows = db
      .query(
        `SELECT project_id, stream_type, stream_id, seq, previous_digest, fence_epoch,
                dedupe_key, status, expires_at_ms, segment_key, segment_sha256,
                payload_sha256, payload_bytes, updated_at_ms
         FROM objects WHERE status = 'committed'
         ORDER BY project_id, stream_type, stream_id, seq`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapCatalogRow);
  }

  countActive(): number {
    const db = this.requireDb();
    const row = db.query("SELECT COUNT(*) AS c FROM objects WHERE status = 'committed'").get() as {
      c: number;
    };
    return row.c;
  }

  setMeta(k: string, v: string): void {
    const db = this.requireDb();
    db.query("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(k, v);
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }
}

function mapCatalogRow(row: Record<string, unknown>): CommittedRecord {
  return {
    projectId: String(row.project_id),
    streamType: String(row.stream_type) as StreamType,
    streamId: String(row.stream_id),
    seq: Number(row.seq),
    previousDigest: String(row.previous_digest),
    fenceEpoch: Number(row.fence_epoch),
    dedupeKey: String(row.dedupe_key),
    status: String(row.status) as RecordStatus,
    expiresAtMs: row.expires_at_ms === null ? null : Number(row.expires_at_ms),
    segmentKey: String(row.segment_key),
    segmentSha256: String(row.segment_sha256),
    payloadSha256: String(row.payload_sha256),
    payloadBytes: Number(row.payload_bytes),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

// ============================================================================
// Blob Store & Linearization Primitives (Alt A + Alt B + Negative Control)
// ============================================================================

export class BlobStore {
  public readonly blobsDir: string;
  public readonly headsDir: string;
  public readonly manifestsDir: string;
  public readonly deltasDir: string;
  public readonly checkpointsDir: string;
  public readonly epochsDir: string;
  public readonly configDir: string;

  constructor(public readonly rootDir: string) {
    this.blobsDir = join(rootDir, "blobs");
    this.headsDir = join(rootDir, "heads");
    this.manifestsDir = join(rootDir, "manifests");
    this.deltasDir = join(this.manifestsDir, "deltas");
    this.checkpointsDir = join(this.manifestsDir, "checkpoints");
    this.epochsDir = join(rootDir, "epochs");
    this.configDir = join(rootDir, "config");
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.headsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.deltasDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.checkpointsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.epochsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
  }

  // ---- Global Epoch Fence ----

  readEpochFence(): EpochFence {
    const p = join(this.epochsDir, "fence.json");
    if (!existsSync(p)) return { epoch: 1, updatedAtMs: 0 };
    return JSON.parse(readFileSync(p, "utf8")) as EpochFence;
  }

  advanceEpochFence(): EpochFence {
    const cur = this.readEpochFence();
    const next: EpochFence = { epoch: cur.epoch + 1, updatedAtMs: Date.now() };
    atomicWriteDurable(this.epochsDir, join(this.epochsDir, "fence.json"), JSON.stringify(next), true);
    return next;
  }

  // ---- Encrypted Project Config (recoverable from blob store) ----

  writeProjectConfig(masterKey: Buffer, projectId: string, config: Record<string, unknown>): string {
    const payload = Buffer.from(JSON.stringify(config), "utf8");
    const enc = encodeEncryptedSegment(masterKey, {
      projectId,
      streamType: "config",
      streamId: "project-config",
      seq: 1,
      previousDigest: "GENESIS",
      fenceEpoch: this.readEpochFence().epoch,
      dedupeKey: `config:${projectId}`,
      status: "committed",
      expiresAtMs: null,
      payload,
    });
    const file = join(this.configDir, `${projectNamespace(projectId)}.cfg.seg`);
    atomicWriteDurable(this.configDir, file, enc.segmentBytes, true);
    return enc.segmentSha256;
  }

  // ---- Immutable Blob Segments ----

  blobPathForKey(segmentKey: string): string {
    return join(this.blobsDir, segmentKey);
  }

  putBlobImmutable(projectId: string, segmentBytes: Buffer, segmentSha256: string, durable = true): string {
    const ns = projectNamespace(projectId);
    const shard = shardOf(segmentSha256);
    const relKey = `${ns}/${shard}/${segmentSha256}.seg`;
    const dir = join(this.blobsDir, ns, shard);
    const targetPath = join(this.blobsDir, relKey);
    if (existsSync(targetPath)) return relKey;
    if (durable) {
      atomicWriteDurable(dir, targetPath, segmentBytes, false);
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(targetPath, segmentBytes);
    }
    return relKey;
  }

  readBlob(segmentKey: string): Buffer {
    return readFileSync(this.blobPathForKey(segmentKey));
  }

  blobExists(segmentKey: string): boolean {
    return existsSync(this.blobPathForKey(segmentKey));
  }

  // ---- Alt A: Conditional Per-Stream Head ----

  headPathFor(projectId: string, streamType: StreamType, streamId: string): { dir: string; path: string } {
    const keyHash = streamKeyHash(projectId, streamType, streamId);
    const shard = shardOf(keyHash);
    const dir = join(this.headsDir, shard);
    return { dir, path: join(dir, `${keyHash}.head.json`) };
  }

  readHead(projectId: string, streamType: StreamType, streamId: string): StreamHead | null {
    const { path } = this.headPathFor(projectId, streamType, streamId);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as StreamHead;
  }

  putHeadConditional(head: StreamHead, expectedPrevHeadSha: string | null): void {
    const fence = this.readEpochFence();
    if (head.fenceEpoch < fence.epoch) {
      const err = new Error(
        `FENCED_WRITER: head epoch ${head.fenceEpoch} < current ${fence.epoch}`,
      ) as Error & { code: string; httpStatus: number };
      err.code = "FENCED_WRITER";
      err.httpStatus = 412;
      throw err;
    }
    const { dir, path } = this.headPathFor(head.projectId, head.streamType, head.streamId);
    const existing = this.readHead(head.projectId, head.streamType, head.streamId);
    if (expectedPrevHeadSha === null) {
      if (existing !== null) {
        const err = new Error("PRECONDITION_FAILED: head already exists") as Error & {
          code: string;
          httpStatus: number;
        };
        err.code = "PRECONDITION_FAILED";
        err.httpStatus = 412;
        throw err;
      }
    } else {
      if (!existing || existing.headSha256 !== expectedPrevHeadSha) {
        const err = new Error(
          `PRECONDITION_FAILED: expected ${expectedPrevHeadSha} actual ${existing?.headSha256 ?? "null"}`,
        ) as Error & { code: string; httpStatus: number };
        err.code = "PRECONDITION_FAILED";
        err.httpStatus = 412;
        throw err;
      }
    }
    atomicWriteDurable(dir, path, JSON.stringify(head), true);
  }

  // ---- Alt B: Fenced Manifest Publisher ----

  manifestHeadPath(): string {
    return join(this.manifestsDir, "head.json");
  }

  readManifestHead(): ManifestHead | null {
    const p = this.manifestHeadPath();
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8")) as ManifestHead;
  }

  publishManifestDelta(
    publisherEpoch: number,
    entries: readonly CommittedRecord[],
    options?: { compactThreshold?: number },
  ): ManifestHead {
    const fence = this.readEpochFence();
    if (publisherEpoch < fence.epoch) {
      const err = new Error(`FENCED_PUBLISHER: epoch ${publisherEpoch} < fenced ${fence.epoch}`) as Error & {
        code: string;
        httpStatus: number;
      };
      err.code = "FENCED_PUBLISHER";
      err.httpStatus = 412;
      throw err;
    }

    const prev = this.readManifestHead();
    if (prev && publisherEpoch < prev.publisherEpoch) {
      const err = new Error(
        `FENCED_PUBLISHER: epoch ${publisherEpoch} < manifest head epoch ${prev.publisherEpoch}`,
      ) as Error & { code: string; httpStatus: number };
      err.code = "FENCED_PUBLISHER";
      err.httpStatus = 412;
      throw err;
    }

    const nextSeq = (prev?.manifestSeq ?? 0) + 1;
    const prevDigest = prev?.latestDeltaDigest ?? "GENESIS";
    const delta: ManifestDeltaSegment = {
      schema: "belljar.p07.mdelta.v1",
      publisherEpoch,
      manifestSeq: nextSeq,
      previousDigest: prevDigest,
      entries,
      createdAtMs: Date.now(),
    };
    const deltaBytes = Buffer.from(JSON.stringify(delta), "utf8");
    const deltaSha = sha256Hex(deltaBytes);
    const deltaKey = `deltas/e${publisherEpoch}-s${String(nextSeq).padStart(8, "0")}-${deltaSha.slice(0, 12)}.json`;
    atomicWriteDurable(this.deltasDir, join(this.manifestsDir, deltaKey), deltaBytes, false);

    let checkpointKey = prev?.checkpointKey ?? null;
    let checkpointSha256 = prev?.checkpointSha256 ?? null;
    let checkpointCoveredSeq = prev?.checkpointCoveredSeq ?? 0;
    let tailDeltas: ManifestDeltaRef[] = [
      ...(prev?.tailDeltas ?? []),
      { seq: nextSeq, key: deltaKey, sha256: deltaSha, previousDigest: prevDigest },
    ];

    const compactThreshold = options?.compactThreshold ?? 0;
    if (compactThreshold > 0 && tailDeltas.length >= compactThreshold) {
      const allEntries = this.loadManifestEntriesFromHead(
        {
          schema: "belljar.p07.mhead.v1",
          publisherEpoch,
          manifestSeq: nextSeq,
          checkpointKey,
          checkpointSha256,
          checkpointCoveredSeq,
          tailDeltas,
          latestDeltaDigest: deltaSha,
          updatedAtMs: Date.now(),
        },
        false,
      ).rawEntries;
      const ckpt: ManifestCheckpoint = {
        schema: "belljar.p07.mckpt.v1",
        publisherEpoch,
        coveredSeq: nextSeq,
        entryCount: allEntries.length,
        entries: allEntries,
        createdAtMs: Date.now(),
      };
      const ckptBytes = Buffer.from(JSON.stringify(ckpt), "utf8");
      const ckptSha = sha256Hex(ckptBytes);
      const ckptKey = `checkpoints/ckpt-s${String(nextSeq).padStart(8, "0")}-${ckptSha.slice(0, 12)}.json`;
      atomicWriteDurable(this.checkpointsDir, join(this.manifestsDir, ckptKey), ckptBytes, false);
      checkpointKey = ckptKey;
      checkpointSha256 = ckptSha;
      checkpointCoveredSeq = nextSeq;
      tailDeltas = [];
    }

    const nextHead: ManifestHead = {
      schema: "belljar.p07.mhead.v1",
      publisherEpoch,
      manifestSeq: nextSeq,
      checkpointKey,
      checkpointSha256,
      checkpointCoveredSeq,
      tailDeltas,
      latestDeltaDigest: deltaSha,
      updatedAtMs: Date.now(),
    };
    atomicWriteDurable(this.manifestsDir, this.manifestHeadPath(), JSON.stringify(nextHead), true);
    return nextHead;
  }

  loadManifestEntriesFromHead(
    head: ManifestHead,
    verifyChain = true,
  ): { rawEntries: CommittedRecord[]; segmentsRead: number } {
    const rawEntries: CommittedRecord[] = [];
    let segmentsRead = 0;

    if (head.checkpointKey) {
      const ckptRaw = readFileSync(join(this.manifestsDir, head.checkpointKey));
      if (verifyChain && head.checkpointSha256) {
        const actualSha = sha256Hex(ckptRaw);
        if (actualSha !== head.checkpointSha256) {
          throw new Error(`checkpoint sha mismatch: ${actualSha} != ${head.checkpointSha256}`);
        }
      }
      const ckpt = JSON.parse(ckptRaw.toString("utf8")) as ManifestCheckpoint;
      for (const e of ckpt.entries) rawEntries.push(e);
      segmentsRead++;
    }

    let expectedPrev: string | null = null;
    for (const ref of head.tailDeltas) {
      const deltaRaw = readFileSync(join(this.manifestsDir, ref.key));
      const actualSha = sha256Hex(deltaRaw);
      if (verifyChain && actualSha !== ref.sha256) {
        throw new Error(`delta sha mismatch at seq ${ref.seq}: ${actualSha} != ${ref.sha256}`);
      }
      const delta = JSON.parse(deltaRaw.toString("utf8")) as ManifestDeltaSegment;
      if (verifyChain && expectedPrev !== null && delta.previousDigest !== expectedPrev) {
        throw new Error(`delta chain break at seq ${ref.seq}: ${delta.previousDigest} != ${expectedPrev}`);
      }
      expectedPrev = actualSha;
      for (const e of delta.entries) rawEntries.push(e);
      segmentsRead++;
    }
    return { rawEntries, segmentsRead };
  }

  countTotalBlobFiles(): number {
    let count = 0;
    if (!existsSync(this.blobsDir)) return 0;
    for (const ns of readdirSync(this.blobsDir)) {
      const nsPath = join(this.blobsDir, ns);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(nsPath);
      } catch {
        continue;
      }
      if (!st.isDirectory()) {
        count++;
        continue;
      }
      for (const shard of readdirSync(nsPath)) {
        const shardPath = join(nsPath, shard);
        let sst: ReturnType<typeof statSync>;
        try {
          sst = statSync(shardPath);
        } catch {
          continue;
        }
        if (sst.isDirectory()) {
          count += readdirSync(shardPath).length;
        } else {
          count++;
        }
      }
    }
    return count;
  }
}

// ============================================================================
// Catalog Rebuild From Committed Bytes (Invariant I4)
// ============================================================================

export function rebuildCatalogFromBlobStore(params: {
  mode: StoreMode;
  blobDir: string;
  dbPath: string;
  masterKey: Buffer;
  nowMs?: number;
  verifyPayloads?: boolean;
  advanceEpoch?: boolean;
}): { stats: RebuildStats; catalog: DisposableCatalog } {
  const t0 = performance.now();
  const nowMs = params.nowMs ?? Date.now();
  const verifyPayloads = params.verifyPayloads ?? true;
  const store = new BlobStore(params.blobDir);

  deleteCatalogCompletely(params.dbPath);
  const fence = params.advanceEpoch === false ? store.readEpochFence() : store.advanceEpochFence();

  let headsScanned = 0;
  let manifestSegmentsScanned = 0;
  let tombstonesFiltered = 0;
  let expiredFiltered = 0;
  let verifiedDigests = 0;
  let digestMismatches = 0;

  const activeRecords: CommittedRecord[] = [];
  const referencedBlobs = new Set<string>();
  const activeStreamSet = new Set<string>();

  if (params.mode === "conditional-heads") {
    // Rebuild strictly from heads/ (never scanning blobs/ directly!).
    const shardDirs = existsSync(store.headsDir) ? readdirSync(store.headsDir) : [];
    for (const shard of shardDirs) {
      const shardPath = join(store.headsDir, shard);
      if (!statSync(shardPath).isDirectory()) continue;
      for (const file of readdirSync(shardPath)) {
        if (!file.endsWith(".head.json")) continue;
        headsScanned++;
        const head = JSON.parse(readFileSync(join(shardPath, file), "utf8")) as StreamHead;
        if (head.schema !== "belljar.p07.head.v1") continue;
        const { headSha256, ...rest } = head;
        const recomputed = computeHeadSelfDigest(rest);
        if (recomputed !== headSha256) {
          digestMismatches++;
          continue;
        }
        if (head.status === "tombstone") {
          tombstonesFiltered++;
          continue;
        }
        if (head.expiresAtMs !== null && head.expiresAtMs <= nowMs) {
          expiredFiltered++;
          continue;
        }
        const entries: readonly CommittedRecord[] =
          head.history && head.history.length > 0
            ? head.history
            : [
                {
                  projectId: head.projectId,
                  streamType: head.streamType,
                  streamId: head.streamId,
                  seq: head.seq,
                  previousDigest: head.previousDigest,
                  fenceEpoch: head.fenceEpoch,
                  dedupeKey: head.dedupeKey,
                  status: head.status,
                  expiresAtMs: head.expiresAtMs,
                  segmentKey: head.segmentKey,
                  segmentSha256: head.segmentSha256,
                  payloadSha256: head.payloadSha256,
                  payloadBytes: head.payloadBytes,
                  updatedAtMs: head.updatedAtMs,
                },
              ];

        for (const rec of entries) {
          if (rec.status === "tombstone") continue;
          if (rec.expiresAtMs !== null && rec.expiresAtMs <= nowMs) continue;
          referencedBlobs.add(rec.segmentKey);
          if (verifyPayloads) {
            try {
              const rawSeg = store.readBlob(rec.segmentKey);
              decodeAndVerifySegment(params.masterKey, rawSeg, {
                segmentSha256: rec.segmentSha256,
                payloadSha256: rec.payloadSha256,
                projectId: rec.projectId,
                streamId: rec.streamId,
                seq: rec.seq,
              });
              verifiedDigests++;
            } catch {
              digestMismatches++;
              continue;
            }
          } else {
            verifiedDigests++;
          }
          activeRecords.push(rec);
          activeStreamSet.add(`${rec.projectId}|${rec.streamType}|${rec.streamId}`);
        }
      }
    }
  } else if (params.mode === "fenced-manifest") {
    // Rebuild strictly from manifests/head.json -> checkpoint + chained immutable deltas.
    const mHead = store.readManifestHead();
    if (mHead) {
      headsScanned = 1;
      const loaded = store.loadManifestEntriesFromHead(mHead, true);
      manifestSegmentsScanned = loaded.segmentsRead;

      // Group by stream to apply tombstones and expiry consistently per stream.
      const byStream = new Map<string, CommittedRecord[]>();
      const tombstonedStreams = new Set<string>();
      const expiredStreams = new Set<string>();

      for (const rec of loaded.rawEntries) {
        const sk = `${rec.projectId}|${rec.streamType}|${rec.streamId}`;
        if (rec.status === "tombstone") {
          tombstonedStreams.add(sk);
          byStream.delete(sk);
          continue;
        }
        if (tombstonedStreams.has(sk)) continue;
        if (rec.expiresAtMs !== null && rec.expiresAtMs <= nowMs) {
          expiredStreams.add(sk);
          continue;
        }
        let list = byStream.get(sk);
        if (!list) {
          list = [];
          byStream.set(sk, list);
        }
        // Deduplicate by seq if compacted + replayed.
        const idx = list.findIndex((x) => x.seq === rec.seq);
        if (idx >= 0) list[idx] = rec;
        else list.push(rec);
      }

      tombstonesFiltered = tombstonedStreams.size;
      expiredFiltered = expiredStreams.size;

      for (const [sk, list] of byStream) {
        for (const rec of list) {
          referencedBlobs.add(rec.segmentKey);
          if (verifyPayloads) {
            try {
              const rawSeg = store.readBlob(rec.segmentKey);
              decodeAndVerifySegment(params.masterKey, rawSeg, {
                segmentSha256: rec.segmentSha256,
                payloadSha256: rec.payloadSha256,
                projectId: rec.projectId,
                streamId: rec.streamId,
                seq: rec.seq,
              });
              verifiedDigests++;
            } catch {
              digestMismatches++;
              continue;
            }
          } else {
            verifiedDigests++;
          }
          activeRecords.push(rec);
          activeStreamSet.add(sk);
        }
      }
    }
  } else {
    // Negative Control: violates I4 by scanning blobs/ directly (list-order heuristic)!
    // Promotes unreferenced orphans from aborted writes and resurrects tombstones.
    if (existsSync(store.blobsDir)) {
      for (const ns of readdirSync(store.blobsDir)) {
        const nsPath = join(store.blobsDir, ns);
        if (!statSync(nsPath).isDirectory()) continue;
        for (const shard of readdirSync(nsPath)) {
          const shardPath = join(nsPath, shard);
          if (!statSync(shardPath).isDirectory()) continue;
          for (const file of readdirSync(shardPath)) {
            if (!file.endsWith(".seg")) continue;
            const relKey = `${ns}/${shard}/${file}`;
            try {
              const rawSeg = store.readBlob(relKey);
              const decoded = decodeAndVerifySegment(params.masterKey, rawSeg);
              const h = decoded.header;
              if (h.status === "tombstone") {
                // Naive list-order scanner ignores tombstones or keeps older segments!
                continue;
              }
              referencedBlobs.add(relKey);
              verifiedDigests++;
              activeRecords.push({
                projectId: h.projectId,
                streamType: h.streamType,
                streamId: h.streamId,
                seq: h.seq,
                previousDigest: h.previousDigest,
                fenceEpoch: h.fenceEpoch,
                dedupeKey: h.dedupeKey,
                status: h.status,
                expiresAtMs: h.expiresAtMs,
                segmentKey: relKey,
                segmentSha256: decoded.segmentSha256,
                payloadSha256: h.payloadSha256,
                payloadBytes: h.payloadBytes,
                updatedAtMs: h.createdAtMs,
              });
              activeStreamSet.add(`${h.projectId}|${h.streamType}|${h.streamId}`);
            } catch {
              digestMismatches++;
            }
          }
        }
      }
    }
  }

  const catalog = new DisposableCatalog(params.dbPath);
  catalog.bulkIndexRecords(activeRecords);
  catalog.setMeta("rebuilt_at_ms", String(Date.now()));
  catalog.setMeta("fence_epoch", String(fence.epoch));
  catalog.setMeta("rebuilt_from_mode", params.mode);

  const totalBlobFiles = store.countTotalBlobFiles();
  const orphansIgnored = Math.max(0, totalBlobFiles - referencedBlobs.size);

  return {
    catalog,
    stats: {
      mode: params.mode,
      durationMs: performance.now() - t0,
      activeObjects: activeRecords.length,
      activeStreams: activeStreamSet.size,
      tombstonesFiltered,
      expiredFiltered,
      orphansIgnored,
      verifiedDigests,
      digestMismatches,
      headsScanned,
      manifestSegmentsScanned,
      fenceEpoch: fence.epoch,
    },
  };
}

// ============================================================================
// Publish Host Service (In-Process or Spawned Child Process for SIGKILL Cuts)
// ============================================================================

export class PublishHost {
  public readonly store: BlobStore;
  public catalog: DisposableCatalog;
  public publisherEpoch: number;
  private reconstructing = false;
  private readonly server: Server;
  private port = 0;

  constructor(
    public readonly mode: StoreMode,
    public readonly blobDir: string,
    public readonly dbPath: string,
    public readonly masterKey: Buffer,
    private readonly options: {
      compactThreshold?: number;
      onCutReady?: (boundary: CutBoundary, cutId: string) => Promise<void>;
    } = {},
  ) {
    this.store = new BlobStore(blobDir);
    this.catalog = new DisposableCatalog(dbPath);
    this.publisherEpoch = this.store.readEpochFence().epoch;
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
  }

  async start(port = 0): Promise<{ port: number; origin: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", reject);
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind PublishHost"));
          return;
        }
        this.port = addr.port;
        resolve();
      });
    });
    return { port: this.port, origin: `http://127.0.0.1:${this.port}` };
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.catalog.close();
  }

  setDbUnavailable(flag: boolean): void {
    this.catalog.setUnavailable(flag);
  }

  setReconstructing(flag: boolean): void {
    this.reconstructing = flag;
  }

  async publish(req: PublishRequest): Promise<PublishReply> {
    const t0 = performance.now();
    const cutAt = req.cutAt ?? "none";
    const cutId = req.cutId ?? req.dedupeKey;
    const status: RecordStatus = req.status ?? "committed";
    const expiresAtMs = req.expiresAtMs ?? null;

    if (this.reconstructing) {
      return {
        ok: false,
        status: 503,
        code: "RECONSTRUCTING",
        error: "Catalog reconstruction in progress; admissions paused",
        timingMs: performance.now() - t0,
      };
    }

    if (!this.catalog.isAvailable()) {
      return {
        ok: false,
        status: 503,
        code: "CATALOG_UNAVAILABLE",
        error: "Disposable catalog unavailable; refusing new admission",
        timingMs: performance.now() - t0,
      };
    }

    // Idempotent check by dedupeKey (catalog + underlying committed head/manifest).
    const existingByKey = this.lookupDedupeIdempotent(
      req.dedupeKey,
      req.projectId,
      req.streamType,
      req.streamId,
    );
    if (existingByKey) {
      // Ensure catalog is caught up if found in blob store after an after_head_before_db crash.
      this.catalog.indexRecord(existingByKey);
      return {
        ok: true,
        status: 200,
        code: "OK_DEDUPED",
        deduplicated: true,
        record: existingByKey,
        timingMs: performance.now() - t0,
      };
    }

    // Negative control: SQL-primary write before blob linearization (violates I4).
    if (this.mode === "negative-control") {
      return this.publishNegativeControl(req, cutAt, cutId, status, expiresAtMs, t0);
    }

    try {
      const prevHead =
        this.mode === "conditional-heads"
          ? this.store.readHead(req.projectId, req.streamType, req.streamId)
          : null;
      const prevCatalogRec =
        prevHead ?? this.catalog.getLatestStreamRecord(req.projectId, req.streamType, req.streamId);
      const nextSeq = (prevCatalogRec?.seq ?? 0) + 1;
      const previousDigest = prevCatalogRec?.segmentSha256 ?? "GENESIS";

      // Step 1: Encode & write immutable encrypted blob segment first.
      const encoded = encodeEncryptedSegment(this.masterKey, {
        projectId: req.projectId,
        streamType: req.streamType,
        streamId: req.streamId,
        seq: nextSeq,
        previousDigest,
        fenceEpoch: this.publisherEpoch,
        dedupeKey: req.dedupeKey,
        status,
        expiresAtMs,
        payload: req.payload,
      });

      const segmentKey = this.store.putBlobImmutable(
        req.projectId,
        encoded.segmentBytes,
        encoded.segmentSha256,
        true,
      );

      if (cutAt === "after_blob_before_head" && this.options.onCutReady) {
        await this.options.onCutReady(cutAt, cutId);
      }

      const record: CommittedRecord = {
        projectId: req.projectId,
        streamType: req.streamType,
        streamId: req.streamId,
        seq: nextSeq,
        previousDigest,
        fenceEpoch: this.publisherEpoch,
        dedupeKey: req.dedupeKey,
        status,
        expiresAtMs,
        segmentKey,
        segmentSha256: encoded.segmentSha256,
        payloadSha256: encoded.payloadSha256,
        payloadBytes: req.payload.byteLength,
        updatedAtMs: Date.now(),
      };

      // Step 2: Single linearization point (conditional head OR fenced manifest).
      if (this.mode === "conditional-heads") {
        const nextHistory = [...(prevHead?.history ?? []), record];
        const headWithoutDigest: Omit<StreamHead, "headSha256"> = {
          schema: "belljar.p07.head.v1",
          projectId: record.projectId,
          streamType: record.streamType,
          streamId: record.streamId,
          seq: record.seq,
          previousDigest: record.previousDigest,
          fenceEpoch: record.fenceEpoch,
          dedupeKey: record.dedupeKey,
          status: record.status,
          expiresAtMs: record.expiresAtMs,
          segmentKey: record.segmentKey,
          segmentSha256: record.segmentSha256,
          payloadSha256: record.payloadSha256,
          payloadBytes: record.payloadBytes,
          updatedAtMs: record.updatedAtMs,
          history: nextHistory,
        };
        const head: StreamHead = {
          ...headWithoutDigest,
          headSha256: computeHeadSelfDigest(headWithoutDigest),
        };
        this.store.putHeadConditional(head, prevHead?.headSha256 ?? null);
      } else {
        this.store.publishManifestDelta(this.publisherEpoch, [record], {
          compactThreshold: this.options.compactThreshold,
        });
      }

      if (cutAt === "after_head_before_db" && this.options.onCutReady) {
        await this.options.onCutReady(cutAt, cutId);
      }

      // Step 3: Index published manifest/head into disposable SQLite catalog.
      if (status === "tombstone") {
        this.catalog.deleteStreamRows(record.projectId, record.streamType, record.streamId);
      } else {
        this.catalog.indexRecord(record);
      }

      if (cutAt === "after_db_before_ack" && this.options.onCutReady) {
        await this.options.onCutReady(cutAt, cutId);
      }

      return {
        ok: true,
        status: 200,
        code: "OK",
        record,
        timingMs: performance.now() - t0,
      };
    } catch (err) {
      if (isEnospcError(err)) {
        return {
          ok: false,
          status: 503,
          code: "STORAGE_FULL",
          error: err instanceof Error ? err.message : String(err),
          timingMs: performance.now() - t0,
        };
      }
      const typed = err as { code?: string; httpStatus?: number; message?: string };
      return {
        ok: false,
        status: typed.httpStatus ?? 503,
        code: typed.code ?? "STORE_UNAVAILABLE",
        error: typed.message ?? String(err),
        timingMs: performance.now() - t0,
      };
    }
  }

  private async publishNegativeControl(
    req: PublishRequest,
    cutAt: CutBoundary,
    cutId: string,
    status: RecordStatus,
    expiresAtMs: number | null,
    t0: number,
  ): Promise<PublishReply> {
    const prevRec = this.catalog.getLatestStreamRecord(req.projectId, req.streamType, req.streamId);
    const nextSeq = (prevRec?.seq ?? 0) + 1;
    const previousDigest = prevRec?.segmentSha256 ?? "GENESIS";
    const encoded = encodeEncryptedSegment(this.masterKey, {
      projectId: req.projectId,
      streamType: req.streamType,
      streamId: req.streamId,
      seq: nextSeq,
      previousDigest,
      fenceEpoch: this.publisherEpoch,
      dedupeKey: req.dedupeKey,
      status,
      expiresAtMs,
      payload: req.payload,
    });

    if (cutAt === "after_blob_before_head") {
      // Writes orphan blob to blobs/ with no head, then crashes!
      this.store.putBlobImmutable(req.projectId, encoded.segmentBytes, encoded.segmentSha256, true);
      if (this.options.onCutReady) await this.options.onCutReady(cutAt, cutId);
    }

    // Violates I4: writes SQLite FIRST and ACKs before flushing durable blob/head!
    const record: CommittedRecord = {
      projectId: req.projectId,
      streamType: req.streamType,
      streamId: req.streamId,
      seq: nextSeq,
      previousDigest,
      fenceEpoch: this.publisherEpoch,
      dedupeKey: req.dedupeKey,
      status,
      expiresAtMs,
      segmentKey: `${projectNamespace(req.projectId)}/${shardOf(encoded.segmentSha256)}/${encoded.segmentSha256}.seg`,
      segmentSha256: encoded.segmentSha256,
      payloadSha256: encoded.payloadSha256,
      payloadBytes: req.payload.byteLength,
      updatedAtMs: Date.now(),
    };
    this.catalog.indexRecord(record);
    // Notice: blob is NOT durably flushed before ACK (simulating async/SQL-first store).
    return {
      ok: true,
      status: 200,
      code: "OK",
      record,
      timingMs: performance.now() - t0,
    };
  }

  private lookupDedupeIdempotent(
    dedupeKey: string,
    projectId: string,
    streamType: StreamType,
    streamId: string,
  ): CommittedRecord | null {
    const fromDb = this.catalog.getByDedupeKey(dedupeKey);
    if (fromDb) return fromDb;
    if (this.mode === "conditional-heads") {
      const head = this.store.readHead(projectId, streamType, streamId);
      if (head) {
        const match = head.history.find((r) => r.dedupeKey === dedupeKey);
        if (match) return match;
      }
    } else if (this.mode === "fenced-manifest") {
      const mHead = this.store.readManifestHead();
      if (mHead) {
        const loaded = this.store.loadManifestEntriesFromHead(mHead, false);
        const match = loaded.rawEntries.find((r) => r.dedupeKey === dedupeKey);
        if (match) return match;
      }
    }
    return null;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          epoch: this.publisherEpoch,
          dbAvailable: this.catalog.isAvailable(),
          reconstructing: this.reconstructing,
        });
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/read/")) {
        // Direct read from immutable blob store: succeeds even during db_unavailable!
        const segmentKey = decodeURIComponent(url.pathname.slice("/read/".length));
        if (!this.store.blobExists(segmentKey)) {
          sendJson(res, 404, { ok: false, code: "NOT_FOUND" });
          return;
        }
        const raw = this.store.readBlob(segmentKey);
        const decoded = decodeAndVerifySegment(this.masterKey, raw);
        sendJson(res, 200, {
          ok: true,
          segmentKey,
          segmentSha256: decoded.segmentSha256,
          payloadSha256: decoded.header.payloadSha256,
          payloadBytes: decoded.payload.byteLength,
          streamId: decoded.header.streamId,
          seq: decoded.header.seq,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/publish") {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          projectId: string;
          streamType: StreamType;
          streamId: string;
          dedupeKey: string;
          payloadBase64?: string;
          status?: RecordStatus;
          expiresAtMs?: number | null;
          cutAt?: CutBoundary;
          cutId?: string;
        };
        const payload = body.payloadBase64 ? Buffer.from(body.payloadBase64, "base64") : Buffer.alloc(0);
        const reply = await this.publish({
          projectId: body.projectId,
          streamType: body.streamType,
          streamId: body.streamId,
          dedupeKey: body.dedupeKey,
          payload,
          status: body.status,
          expiresAtMs: body.expiresAtMs,
          cutAt: body.cutAt,
          cutId: body.cutId,
        });
        sendJson(res, reply.status, reply);
        if (body.cutAt === "after_ack" && reply.ok && this.options.onCutReady) {
          // Wait for response socket flush before signaling parent to SIGKILL.
          await new Promise<void>((resolve) => setTimeout(resolve, 1));
          await this.options.onCutReady("after_ack", body.cutId ?? body.dedupeKey);
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/upload-incomplete") {
        // Simulates an interrupted file_up_down upload: writes partial staged tmp + unreferenced chunk, never swaps head.
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          projectId: string;
          streamId: string;
          dedupeKey: string;
          partialBase64: string;
        };
        const partial = Buffer.from(body.partialBase64, "base64");
        const enc = encodeEncryptedSegment(this.masterKey, {
          projectId: body.projectId,
          streamType: "upload",
          streamId: body.streamId,
          seq: 1,
          previousDigest: "GENESIS",
          fenceEpoch: this.publisherEpoch,
          dedupeKey: body.dedupeKey,
          status: "committed",
          expiresAtMs: null,
          payload: partial,
        });
        // Leave both a truncated .tmp file and an unreferenced segment file in blobs/.
        this.store.putBlobImmutable(body.projectId, enc.segmentBytes, enc.segmentSha256, true);
        const tmpStaged = join(this.store.blobsDir, `.incomplete-${body.streamId}.tmp`);
        writeFileSync(tmpStaged, partial.subarray(0, Math.max(1, Math.floor(partial.byteLength / 2))));
        sendJson(res, 503, {
          ok: false,
          status: 503,
          code: "UPLOAD_INCOMPLETE",
          error: "Upload interrupted before digest verification and head commit",
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/fault/db-unavailable") {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as { unavailable: boolean };
        this.setDbUnavailable(Boolean(body.unavailable));
        sendJson(res, 200, { ok: true, dbAvailable: this.catalog.isAvailable() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/fault/reconstructing") {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as { reconstructing: boolean };
        this.setReconstructing(Boolean(body.reconstructing));
        sendJson(res, 200, { ok: true, reconstructing: this.reconstructing });
        return;
      }

      if (req.method === "POST" && url.pathname === "/rebuild") {
        this.setReconstructing(true);
        this.catalog.close();
        const rebuilt = rebuildCatalogFromBlobStore({
          mode: this.mode,
          blobDir: this.blobDir,
          dbPath: this.dbPath,
          masterKey: this.masterKey,
          verifyPayloads: true,
          advanceEpoch: true,
        });
        this.catalog = rebuilt.catalog;
        this.publisherEpoch = rebuilt.stats.fenceEpoch;
        this.setReconstructing(false);
        sendJson(res, 200, { ok: true, stats: rebuilt.stats });
        return;
      }

      sendJson(res, 404, { ok: false, code: "NOT_FOUND" });
    } catch (err) {
      sendJson(res, 503, {
        ok: false,
        status: 503,
        code: "INTERNAL_UNAVAILABLE",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(raw)),
  });
  res.end(raw);
}

// ============================================================================
// Worker Entrypoint (`bun probes/P07/publish.ts --worker ...`)
// ============================================================================

async function runWorkerCli(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const mode = (getArg("--mode") ?? "conditional-heads") as StoreMode;
  const blobDir = getArg("--blob-dir");
  const dbPath = getArg("--db-path");
  const keyHex = getArg("--key-hex");
  const compactEvery = Number(getArg("--compact") ?? "0");
  if (!blobDir || !dbPath || !keyHex) {
    throw new Error("Missing --blob-dir, --db-path, or --key-hex");
  }
  const masterKey = Buffer.from(keyHex, "hex");

  const host = new PublishHost(mode, blobDir, dbPath, masterKey, {
    compactThreshold: compactEvery,
    onCutReady: async (boundary, cutId) => {
      // Emit deterministic signal on stdout and block forever until parent sends SIGKILL!
      process.stdout.write(`CUT_READY:${boundary}:${cutId}\n`);
      await new Promise<void>(() => {
        // intentionally never resolves; parent kills process with SIGKILL
      });
    },
  });

  const started = await host.start(0);
  process.stdout.write(`READY:${started.origin}:${process.pid}\n`);

  const shutdown = async () => {
    await host.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

if (import.meta.main && process.argv.includes("--worker")) {
  await runWorkerCli();
}
