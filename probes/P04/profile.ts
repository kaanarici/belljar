// SPDX-License-Identifier: Apache-2.0
/**
 * P04 Probe: What serializes profile publication across workers?
 *
 * Compares:
 *   - Alternative A: Conditional revision and writer head (S3-style If-Match CAS head + immutable blobs)
 *   - Alternative B: Fenced single publisher (single serialized publisher process + epoch-fenced store)
 *   - Negative Control: Unfenced blind overwrite (proves the race harness trips when serialization is absent)
 *
 * Run:
 *   bun probes/P04/profile.ts [--races 100] [--out /tmp/p04.json]
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { TcpFaultProxy } from "../../bench/arch-suite/src/tcp-proxy.ts";

export const PROFILE_PAYLOAD_BYTES = 20 * 1024 * 1024; // 20 MiB exact

export interface ProfileIdentity {
  principalId: string;
  profileId: string;
  browserBuild: string;
  fingerprintHash: string;
  locale: string;
  timezone: string;
  region: string;
  extensionVersion: string;
}

export interface ProfileMetadataFrame {
  cookies: Array<{ name: string; value: string; domain: string; path: string }>;
  origins: Array<{ origin: string; localStorage: Record<string, string> }>;
  extensionState: { version: string; storageHash: string };
  writerId: string;
  raceId: number;
  savedAtMs: number;
}

export interface SegmentHeader {
  schema: "belljar.profile.seg.v1";
  principalId: string;
  profileId: string;
  baseRevision: number;
  targetRevision: number;
  previousDigest: string;
  writerId: string;
  writerGen: number;
  identity: ProfileIdentity;
  identityDigest: string;
  allowedOrigins: string[];
  payloadBytes: number;
  payloadSha256: string;
  ivHex: string;
  authTagHex: string;
  retention: "durable";
  createdAtMs: number;
}

export interface ProfileHead {
  schema: "belljar.profile.head.v1";
  principalId: string;
  profileId: string;
  headRev: number;
  committedRev: number;
  writerGen: number;
  activeWriterId: string | null;
  activeLeaseExpiresAtMs: number | null;
  committedBlobKey: string | null;
  committedPayloadSha256: string | null;
  committedSegmentSha256: string | null;
  committedWriterId: string | null;
  committedWriterGen: number;
  identity: ProfileIdentity;
  identityDigest: string;
  publisherEpoch?: number;
  updatedAtMs: number;
}

export function sha256Hex(data: Uint8Array | Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function profileKey(principalId: string, profileId: string): string {
  const ns = sha256Hex(principalId).slice(0, 24);
  const safeId = profileId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
  return `${ns}_${safeId}`;
}

export function computeIdentityDigest(id: ProfileIdentity): string {
  const canonical = JSON.stringify([
    id.principalId,
    id.profileId,
    id.browserBuild,
    id.fingerprintHash,
    id.locale,
    id.timezone,
    id.region,
    id.extensionVersion,
  ]);
  return sha256Hex(canonical);
}

export function checkIdentityMatch(expected: ProfileIdentity, actual: ProfileIdentity): string | null {
  const fields: Array<keyof ProfileIdentity> = [
    "principalId",
    "profileId",
    "browserBuild",
    "fingerprintHash",
    "locale",
    "timezone",
    "region",
    "extensionVersion",
  ];
  for (const field of fields) {
    if (expected[field] !== actual[field]) {
      return `identity mismatch on ${field}: expected="${expected[field]}" actual="${actual[field]}"`;
    }
  }
  return null;
}

function buildSegmentAad(params: {
  principalId: string;
  profileId: string;
  targetRevision: number;
  writerGen: number;
  previousDigest: string;
  identityDigest: string;
  allowedOrigins: readonly string[];
  payloadSha256: string;
}): Buffer {
  const sortedOrigins = [...params.allowedOrigins].sort().join(",");
  return Buffer.from(
    [
      params.principalId,
      params.profileId,
      String(params.targetRevision),
      String(params.writerGen),
      params.previousDigest,
      params.identityDigest,
      sortedOrigins,
      params.payloadSha256,
    ].join("|"),
    "utf8",
  );
}

/**
 * Constructs a deterministic-size (20 MiB) realistic profile payload frame by copying a
 * high-entropy base buffer and stamping a unique JSON metadata header + race/writer watermarks.
 */
export function buildProfilePayload(
  baseRandomBuffer: Buffer,
  meta: ProfileMetadataFrame,
  targetBytes = PROFILE_PAYLOAD_BYTES,
): Buffer {
  const metaJson = Buffer.from(JSON.stringify(meta), "utf8");
  const out = Buffer.allocUnsafe(targetBytes);
  // Copy high-entropy base bytes
  const copyLen = Math.min(baseRandomBuffer.byteLength, targetBytes);
  baseRandomBuffer.copy(out, 0, 0, copyLen);
  // Frame: [4B metaLen][metaJson][unique watermarks at mid & end]
  out.writeUInt32BE(metaJson.byteLength, 0);
  metaJson.copy(out, 4);
  const stamp = Buffer.from(`|${meta.writerId}|${meta.raceId}|${meta.savedAtMs}|`, "utf8");
  const mid = Math.floor(targetBytes / 2);
  stamp.copy(out, mid);
  stamp.copy(out, targetBytes - stamp.byteLength);
  return out;
}

export function encodeEncryptedSegment(
  masterKey: Buffer,
  params: {
    payload: Buffer;
    identity: ProfileIdentity;
    baseRevision: number;
    targetRevision: number;
    previousDigest: string;
    writerId: string;
    writerGen: number;
    allowedOrigins: readonly string[];
  },
): { segmentBytes: Buffer; segmentSha256: string; payloadSha256: string; header: SegmentHeader } {
  const payloadSha256 = sha256Hex(params.payload);
  const idDigest = computeIdentityDigest(params.identity);
  const iv = randomBytes(12);
  const aad = buildSegmentAad({
    principalId: params.identity.principalId,
    profileId: params.identity.profileId,
    targetRevision: params.targetRevision,
    writerGen: params.writerGen,
    previousDigest: params.previousDigest,
    identityDigest: idDigest,
    allowedOrigins: params.allowedOrigins,
    payloadSha256,
  });

  const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
  cipher.setAAD(aad);
  const c1 = cipher.update(params.payload);
  const c2 = cipher.final();
  const authTag = cipher.getAuthTag();

  const header: SegmentHeader = {
    schema: "belljar.profile.seg.v1",
    principalId: params.identity.principalId,
    profileId: params.identity.profileId,
    baseRevision: params.baseRevision,
    targetRevision: params.targetRevision,
    previousDigest: params.previousDigest,
    writerId: params.writerId,
    writerGen: params.writerGen,
    identity: params.identity,
    identityDigest: idDigest,
    allowedOrigins: [...params.allowedOrigins].sort(),
    payloadBytes: params.payload.byteLength,
    payloadSha256,
    ivHex: iv.toString("hex"),
    authTagHex: authTag.toString("hex"),
    retention: "durable",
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
  expected: {
    identity: ProfileIdentity;
    expectedSegmentSha256: string;
    expectedPayloadSha256: string;
    expectedRevision: number;
    expectedWriterGen: number;
    allowedOrigins: readonly string[];
  },
): { header: SegmentHeader; metadata: ProfileMetadataFrame; payloadSha256: string; payloadBytes: number } {
  const actualSegSha = sha256Hex(segmentBytes);
  if (actualSegSha !== expected.expectedSegmentSha256) {
    throw new Error(
      `segment digest mismatch: expected=${expected.expectedSegmentSha256} actual=${actualSegSha}`,
    );
  }
  if (segmentBytes.byteLength < 8) {
    throw new Error("segment truncated");
  }
  const headerLen = segmentBytes.readUInt32BE(0);
  if (4 + headerLen >= segmentBytes.byteLength) {
    throw new Error("segment header length out of bounds");
  }
  const header = JSON.parse(segmentBytes.subarray(4, 4 + headerLen).toString("utf8")) as SegmentHeader;

  const idErr = checkIdentityMatch(expected.identity, header.identity);
  if (idErr) {
    throw new Error(`IDENTITY_MISMATCH: ${idErr}`);
  }
  if (header.identityDigest !== computeIdentityDigest(expected.identity)) {
    throw new Error("IDENTITY_MISMATCH: identityDigest mismatch");
  }
  if (header.targetRevision !== expected.expectedRevision) {
    throw new Error(
      `revision mismatch: expected=${expected.expectedRevision} actual=${header.targetRevision}`,
    );
  }
  if (header.writerGen !== expected.expectedWriterGen) {
    throw new Error(`writerGen mismatch: expected=${expected.expectedWriterGen} actual=${header.writerGen}`);
  }
  if (header.payloadSha256 !== expected.expectedPayloadSha256) {
    throw new Error("payload digest mismatch in header");
  }

  const ciphertext = segmentBytes.subarray(4 + headerLen);
  const iv = Buffer.from(header.ivHex, "hex");
  const authTag = Buffer.from(header.authTagHex, "hex");
  const aad = buildSegmentAad({
    principalId: expected.identity.principalId,
    profileId: expected.identity.profileId,
    targetRevision: expected.expectedRevision,
    writerGen: expected.expectedWriterGen,
    previousDigest: header.previousDigest,
    identityDigest: computeIdentityDigest(expected.identity),
    allowedOrigins: expected.allowedOrigins,
    payloadSha256: expected.expectedPayloadSha256,
  });

  const decipher = createDecipheriv("aes-256-gcm", masterKey, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  const actualPayloadSha = sha256Hex(plaintext);
  if (actualPayloadSha !== expected.expectedPayloadSha256) {
    throw new Error(
      `decrypted payload digest mismatch: expected=${expected.expectedPayloadSha256} actual=${actualPayloadSha}`,
    );
  }
  const metaLen = plaintext.readUInt32BE(0);
  const metadata = JSON.parse(plaintext.subarray(4, 4 + metaLen).toString("utf8")) as ProfileMetadataFrame;
  return {
    header,
    metadata,
    payloadSha256: actualPayloadSha,
    payloadBytes: plaintext.byteLength,
  };
}

// ============================================================================
// Worker IPC protocol types (shared with writer.ts)
// ============================================================================

export type WorkerMode = "alt-a" | "alt-b" | "negative-control";

export type WorkerCommand =
  | {
      id: number;
      op: "init";
      hostId: string;
      writerId: string;
      mode: WorkerMode;
      storeOrigin: string;
      publisherOrigin?: string;
      masterKeyHex: string;
      allowedOrigins: string[];
      payloadBytes: number;
    }
  | {
      id: number;
      op: "acquire";
      profileId: string;
      identity: ProfileIdentity;
      storageKeyOverride?: string;
      forceFence?: boolean;
      leaseMs?: number;
      startAtMs?: number;
      timeoutMs?: number;
    }
  | {
      id: number;
      op: "prepare_and_upload";
      profileId: string;
      identity: ProfileIdentity;
      raceId: number;
      baseRevision: number;
      targetRevision: number;
      previousDigest: string;
      writerGen: number;
      timeoutMs?: number;
    }
  | {
      id: number;
      op: "commit";
      profileId: string;
      identity: ProfileIdentity;
      expectedHeadRev: number;
      writerGen: number;
      targetRevision: number;
      blobKey: string;
      segmentSha256: string;
      payloadSha256: string;
      optimistic?: boolean;
      skipClientIdentityCheck?: boolean;
      startAtMs?: number;
      timeoutMs?: number;
    }
  | {
      id: number;
      op: "release";
      profileId: string;
      identity: ProfileIdentity;
      expectedHeadRev: number;
      writerGen: number;
      timeoutMs?: number;
    }
  | {
      id: number;
      op: "fence";
      profileId: string;
      identity: ProfileIdentity;
      reason: string;
      leaseMs?: number;
      timeoutMs?: number;
    }
  | {
      id: number;
      op: "uncontended_save";
      profileId: string;
      identity: ProfileIdentity;
      raceId: number;
      timeoutMs?: number;
    }
  | {
      id: number;
      op: "restore";
      profileId: string;
      identity: ProfileIdentity;
      storageKeyOverride?: string;
      timeoutMs?: number;
    }
  | {
      id: number;
      op: "shutdown";
    };

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type WorkerCommandInput = DistributiveOmit<WorkerCommand, "id">;

export interface WorkerReply {
  id: number;
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  head?: ProfileHead;
  blobKey?: string;
  segmentSha256?: string;
  payloadSha256?: string;
  payloadBytes?: number;
  metadata?: ProfileMetadataFrame;
  identity?: ProfileIdentity;
  timingMs?: {
    totalMs: number;
    encryptMs?: number;
    uploadMs?: number;
    commitMs?: number;
    acquireMs?: number;
    restoreMs?: number;
  };
}

// ============================================================================
// Durable Disk Primitives (fsync + atomic rename + dir fsync)
// ============================================================================

function fsyncDirBestEffort(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems do not support fsync on directory fds.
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

function atomicWriteDurable(dir: string, targetPath: string, data: Buffer | string, syncDir = false): void {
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

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(raw)),
    ...extraHeaders,
  });
  res.end(raw);
}

// ============================================================================
// Alternative A Server: Conditional Object Store (S3-style If-Match CAS)
// ============================================================================

class ConditionalObjectStoreServer {
  private readonly server: Server;
  private readonly blobsDir: string;
  private readonly headsDir: string;
  private readonly heads = new Map<string, ProfileHead>();
  private readonly blobMeta = new Map<string, { sha256: string; bytes: number }>();
  private listenPort = 0;

  constructor(
    rootDir: string,
    private readonly options: { blindOverwrite?: boolean } = {},
  ) {
    this.blobsDir = join(rootDir, "blobs");
    this.headsDir = join(rootDir, "heads");
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.headsDir, { recursive: true, mode: 0o700 });
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<{ port: number; origin: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind ConditionalObjectStoreServer"));
          return;
        }
        this.listenPort = addr.port;
        resolve();
      });
    });
    return { port: this.listenPort, origin: `http://127.0.0.1:${this.listenPort}` };
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  getHeadSync(key: string): ProfileHead | null {
    return this.heads.get(key) ?? null;
  }

  corruptBlobByte(blobKey: string): void {
    const filePath = join(this.blobsDir, `${blobKey}.seg`);
    const raw = readFileSync(filePath);
    const copy = Buffer.from(raw);
    const idx = copy.byteLength - 17;
    copy[idx] = (copy[idx] ?? 0) ^ 0xff;
    atomicWriteDurable(this.blobsDir, filePath, copy, false);
  }

  deleteBlobSync(blobKey: string): void {
    this.blobMeta.delete(blobKey);
    const filePath = join(this.blobsDir, `${blobKey}.seg`);
    try {
      unlinkSync(filePath);
    } catch {
      // ignore
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const parts = url.pathname.split("/").filter(Boolean);
      const kind = parts[0];
      const key = parts[1] ? decodeURIComponent(parts[1]) : "";

      if (kind === "blobs" && key) {
        const filePath = join(this.blobsDir, `${key}.seg`);
        if (req.method === "PUT") {
          const body = await readBodyBuffer(req);
          const digest = sha256Hex(body);
          atomicWriteDurable(this.blobsDir, filePath, body, false);
          this.blobMeta.set(key, { sha256: digest, bytes: body.byteLength });
          sendJson(res, 200, { blobKey: key, segmentSha256: digest, bytes: body.byteLength });
          return;
        }
        if (req.method === "HEAD") {
          const meta = this.blobMeta.get(key);
          if (!meta || !existsSync(filePath)) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, {
            "x-segment-sha256": meta.sha256,
            "content-length": String(meta.bytes),
          });
          res.end();
          return;
        }
        if (req.method === "GET") {
          if (!existsSync(filePath)) {
            sendJson(res, 404, { code: "NOT_FOUND" });
            return;
          }
          const buf = readFileSync(filePath);
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(buf.byteLength),
          });
          res.end(buf);
          return;
        }
        if (req.method === "DELETE") {
          this.deleteBlobSync(key);
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      if (kind === "heads" && key) {
        const filePath = join(this.headsDir, `${key}.head.json`);
        if (req.method === "GET") {
          const current = this.heads.get(key) ?? null;
          if (!current) {
            sendJson(res, 404, { code: "NOT_FOUND" });
            return;
          }
          sendJson(res, 200, { head: current }, { etag: `"rev-${current.headRev}"` });
          return;
        }
        if (req.method === "PUT") {
          const bodyBuf = await readBodyBuffer(req);
          const next = JSON.parse(bodyBuf.toString("utf8")) as ProfileHead;
          const current = this.heads.get(key) ?? null;

          // S3-style If-Match / If-None-Match conditional CAS (pure ETag check, no app logic).
          if (!this.options.blindOverwrite) {
            const ifNoneMatch = req.headers["if-none-match"];
            const ifMatch = req.headers["if-match"];
            if (ifNoneMatch === "*") {
              if (current !== null) {
                sendJson(res, 412, { code: "PRECONDITION_FAILED", currentHead: current });
                return;
              }
            } else if (typeof ifMatch === "string" && ifMatch.length > 0) {
              const expectedEtag = current ? `"rev-${current.headRev}"` : null;
              if (expectedEtag !== ifMatch) {
                sendJson(res, 412, {
                  code: "PRECONDITION_FAILED",
                  expected: ifMatch,
                  actual: expectedEtag,
                  currentHead: current,
                });
                return;
              }
            } else {
              sendJson(res, 400, { code: "MISSING_PRECONDITION" });
              return;
            }
          }

          atomicWriteDurable(this.headsDir, filePath, JSON.stringify(next), true);
          this.heads.set(key, next);
          sendJson(res, 200, { head: next }, { etag: `"rev-${next.headRev}"` });
          return;
        }
      }

      sendJson(res, 404, { code: "ROUTE_NOT_FOUND" });
    } catch (err) {
      sendJson(res, 500, { code: "INTERNAL_ERROR", error: err instanceof Error ? err.message : String(err) });
    }
  }
}

// ============================================================================
// Alternative B Servers: Epoch-Fenced Backing Store + Single Fenced Publisher
// ============================================================================

class EpochFencedBackingStoreServer {
  private readonly server: Server;
  private readonly blobsDir: string;
  private readonly headsDir: string;
  private readonly epochPath: string;
  private readonly heads = new Map<string, ProfileHead>();
  private readonly blobMeta = new Map<string, { sha256: string; bytes: number }>();
  private acceptedPublisherEpoch = 0;
  private listenPort = 0;

  constructor(private readonly rootDir: string) {
    this.blobsDir = join(rootDir, "blobs");
    this.headsDir = join(rootDir, "heads");
    this.epochPath = join(rootDir, "publisher-epoch.json");
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.headsDir, { recursive: true, mode: 0o700 });
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<{ port: number; origin: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind EpochFencedBackingStoreServer"));
          return;
        }
        this.listenPort = addr.port;
        resolve();
      });
    });
    return { port: this.listenPort, origin: `http://127.0.0.1:${this.listenPort}` };
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  getHeadSync(key: string): ProfileHead | null {
    return this.heads.get(key) ?? null;
  }

  corruptBlobByte(blobKey: string): void {
    const filePath = join(this.blobsDir, `${blobKey}.seg`);
    const raw = readFileSync(filePath);
    const copy = Buffer.from(raw);
    const idx = copy.byteLength - 17;
    copy[idx] = (copy[idx] ?? 0) ^ 0xff;
    atomicWriteDurable(this.blobsDir, filePath, copy, false);
  }

  deleteBlobSync(blobKey: string): void {
    this.blobMeta.delete(blobKey);
    const filePath = join(this.blobsDir, `${blobKey}.seg`);
    try {
      unlinkSync(filePath);
    } catch {
      // ignore
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const parts = url.pathname.split("/").filter(Boolean);
      const kind = parts[0];
      const key = parts[1] ? decodeURIComponent(parts[1]) : "";

      if (kind === "fence-publisher" && req.method === "POST") {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as { epoch: number };
        if (!Number.isInteger(body.epoch) || body.epoch <= this.acceptedPublisherEpoch) {
          sendJson(res, 412, {
            code: "STALE_PUBLISHER_EPOCH",
            acceptedEpoch: this.acceptedPublisherEpoch,
            requestedEpoch: body.epoch,
          });
          return;
        }
        this.acceptedPublisherEpoch = body.epoch;
        atomicWriteDurable(this.rootDir, this.epochPath, JSON.stringify({ epoch: body.epoch }), true);
        sendJson(res, 200, { acceptedEpoch: this.acceptedPublisherEpoch });
        return;
      }

      if (kind === "blobs" && key) {
        const filePath = join(this.blobsDir, `${key}.seg`);
        if (req.method === "PUT") {
          const body = await readBodyBuffer(req);
          const digest = sha256Hex(body);
          atomicWriteDurable(this.blobsDir, filePath, body, false);
          this.blobMeta.set(key, { sha256: digest, bytes: body.byteLength });
          sendJson(res, 200, { blobKey: key, segmentSha256: digest, bytes: body.byteLength });
          return;
        }
        if (req.method === "HEAD") {
          const meta = this.blobMeta.get(key);
          if (!meta || !existsSync(filePath)) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, {
            "x-segment-sha256": meta.sha256,
            "content-length": String(meta.bytes),
          });
          res.end();
          return;
        }
        if (req.method === "GET") {
          if (!existsSync(filePath)) {
            sendJson(res, 404, { code: "NOT_FOUND" });
            return;
          }
          const buf = readFileSync(filePath);
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(buf.byteLength),
          });
          res.end(buf);
          return;
        }
        if (req.method === "DELETE") {
          this.deleteBlobSync(key);
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      if (kind === "heads" && key) {
        const filePath = join(this.headsDir, `${key}.head.json`);
        if (req.method === "GET") {
          const current = this.heads.get(key) ?? null;
          if (!current) {
            sendJson(res, 404, { code: "NOT_FOUND" });
            return;
          }
          sendJson(res, 200, { head: current });
          return;
        }
        if (req.method === "PUT") {
          const epochHeader = Number(req.headers["x-publisher-epoch"] ?? "0");
          if (!Number.isInteger(epochHeader) || epochHeader !== this.acceptedPublisherEpoch) {
            sendJson(res, 412, {
              code: "FENCED_PUBLISHER",
              acceptedEpoch: this.acceptedPublisherEpoch,
              receivedEpoch: epochHeader,
            });
            return;
          }
          const next = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as ProfileHead;
          atomicWriteDurable(this.headsDir, filePath, JSON.stringify(next), true);
          this.heads.set(key, next);
          sendJson(res, 200, { head: next });
          return;
        }
      }

      sendJson(res, 404, { code: "ROUTE_NOT_FOUND" });
    } catch (err) {
      sendJson(res, 500, { code: "INTERNAL_ERROR", error: err instanceof Error ? err.message : String(err) });
    }
  }
}

class FencedPublisherServer {
  private readonly server: Server;
  private readonly heads = new Map<string, ProfileHead>();
  private readonly queues = new Map<string, Promise<void>>();
  private listenPort = 0;

  constructor(
    private readonly backingStoreOrigin: string,
    readonly publisherEpoch: number,
  ) {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<{ port: number; origin: string }> {
    // Fence any prior publisher at the backing store before accepting traffic.
    const fenceRes = await fetch(`${this.backingStoreOrigin}/fence-publisher`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ epoch: this.publisherEpoch }),
    });
    if (!fenceRes.ok) {
      throw new Error(
        `Publisher epoch ${this.publisherEpoch} failed to fence backing store: ${fenceRes.status}`,
      );
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind FencedPublisherServer"));
          return;
        }
        this.listenPort = addr.port;
        resolve();
      });
    });
    return { port: this.listenPort, origin: `http://127.0.0.1:${this.listenPort}` };
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    let releaseNext!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    const chained = prev.then(() => gate);
    this.queues.set(key, chained);
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        releaseNext();
      }
    });
  }

  private async loadHead(key: string): Promise<ProfileHead | null> {
    const cached = this.heads.get(key);
    if (cached) return cached;
    const res = await fetch(`${this.backingStoreOrigin}/heads/${encodeURIComponent(key)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`backing store GET head failed: ${res.status}`);
    const json = (await res.json()) as { head: ProfileHead };
    this.heads.set(key, json.head);
    return json.head;
  }

  private async persistHead(
    key: string,
    next: ProfileHead,
  ): Promise<{ ok: true } | { ok: false; status: number; code: string }> {
    const stamped: ProfileHead = { ...next, publisherEpoch: this.publisherEpoch };
    const res = await fetch(`${this.backingStoreOrigin}/heads/${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-publisher-epoch": String(this.publisherEpoch),
      },
      body: JSON.stringify(stamped),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { code?: string };
      return { ok: false, status: res.status, code: body.code ?? "STORE_ERROR" };
    }
    this.heads.set(key, stamped);
    return { ok: true };
  }

  private async verifyBlobExists(blobKey: string, expectedSegmentSha256: string): Promise<boolean> {
    const res = await fetch(`${this.backingStoreOrigin}/blobs/${encodeURIComponent(blobKey)}`, {
      method: "HEAD",
    });
    if (!res.ok) return false;
    return res.headers.get("x-segment-sha256") === expectedSegmentSha256;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] !== "profiles" || !parts[1] || !parts[2]) {
        sendJson(res, 404, { code: "ROUTE_NOT_FOUND" });
        return;
      }
      const key = decodeURIComponent(parts[1]);
      const action = parts[2];

      if (action === "head" && req.method === "GET") {
        const head = await this.enqueue(key, () => this.loadHead(key));
        if (!head) {
          sendJson(res, 404, { code: "NOT_FOUND" });
          return;
        }
        sendJson(res, 200, { head });
        return;
      }

      const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as Record<string, unknown>;

      if (action === "acquire" && req.method === "POST") {
        await this.enqueue(key, async () => {
          const writerId = String(body.writerId);
          const identity = body.identity as ProfileIdentity;
          const forceFence = Boolean(body.forceFence);
          const leaseMs = Number(body.leaseMs ?? 30_000);
          const current = await this.loadHead(key);
          const now = Date.now();

          if (current) {
            const idErr = checkIdentityMatch(current.identity, identity);
            if (idErr) {
              sendJson(res, 422, { code: "IDENTITY_MISMATCH", error: idErr });
              return;
            }
            const leaseActive =
              current.activeWriterId !== null &&
              current.activeLeaseExpiresAtMs !== null &&
              current.activeLeaseExpiresAtMs > now;
            if (leaseActive && !forceFence) {
              sendJson(res, 409, { code: "CONFLICT", currentHead: current });
              return;
            }
          }

          const next: ProfileHead = current
            ? {
                ...current,
                headRev: current.headRev + 1,
                writerGen: current.writerGen + 1,
                activeWriterId: writerId,
                activeLeaseExpiresAtMs: now + leaseMs,
                updatedAtMs: now,
              }
            : {
                schema: "belljar.profile.head.v1",
                principalId: identity.principalId,
                profileId: identity.profileId,
                headRev: 1,
                committedRev: 0,
                writerGen: 1,
                activeWriterId: writerId,
                activeLeaseExpiresAtMs: now + leaseMs,
                committedBlobKey: null,
                committedPayloadSha256: null,
                committedSegmentSha256: null,
                committedWriterId: null,
                committedWriterGen: 0,
                identity,
                identityDigest: computeIdentityDigest(identity),
                updatedAtMs: now,
              };

          const saved = await this.persistHead(key, next);
          if (!saved.ok) {
            sendJson(res, saved.status, { code: saved.code });
            return;
          }
          sendJson(res, 200, { head: next });
        });
        return;
      }

      if (action === "fence" && req.method === "POST") {
        await this.enqueue(key, async () => {
          const requesterId = String(body.requesterId);
          const identity = body.identity as ProfileIdentity;
          const leaseMs = Number(body.leaseMs ?? 30_000);
          const current = await this.loadHead(key);
          if (!current) {
            sendJson(res, 404, { code: "NOT_FOUND" });
            return;
          }
          const idErr = checkIdentityMatch(current.identity, identity);
          if (idErr) {
            sendJson(res, 422, { code: "IDENTITY_MISMATCH", error: idErr });
            return;
          }
          const now = Date.now();
          const next: ProfileHead = {
            ...current,
            headRev: current.headRev + 1,
            writerGen: current.writerGen + 1,
            activeWriterId: requesterId,
            activeLeaseExpiresAtMs: now + leaseMs,
            updatedAtMs: now,
          };
          const saved = await this.persistHead(key, next);
          if (!saved.ok) {
            sendJson(res, saved.status, { code: saved.code });
            return;
          }
          sendJson(res, 200, { head: next });
        });
        return;
      }

      if (action === "commit" && req.method === "POST") {
        await this.enqueue(key, async () => {
          const writerId = String(body.writerId);
          const writerGen = Number(body.writerGen);
          const expectedHeadRev = Number(body.expectedHeadRev);
          const blobKey = String(body.blobKey);
          const segmentSha256 = String(body.segmentSha256);
          const payloadSha256 = String(body.payloadSha256);
          const identity = body.identity as ProfileIdentity;
          const optimistic = Boolean(body.optimistic);
          const current = await this.loadHead(key);
          const now = Date.now();

          if (current) {
            const idErr = checkIdentityMatch(current.identity, identity);
            if (idErr) {
              sendJson(res, 422, { code: "IDENTITY_MISMATCH", error: idErr });
              return;
            }
            if (optimistic) {
              if (current.headRev !== expectedHeadRev || current.activeWriterId !== null) {
                sendJson(res, 409, { code: "CONFLICT", currentHead: current });
                return;
              }
            } else {
              if (
                current.headRev !== expectedHeadRev ||
                current.activeWriterId !== writerId ||
                current.writerGen !== writerGen
              ) {
                sendJson(res, 412, { code: "FENCED", currentHead: current });
                return;
              }
            }
          } else if (expectedHeadRev !== 0) {
            sendJson(res, 409, { code: "CONFLICT", currentHead: null });
            return;
          }

          const blobOk = await this.verifyBlobExists(blobKey, segmentSha256);
          if (!blobOk) {
            sendJson(res, 422, { code: "BLOB_DIGEST_MISSING_OR_MISMATCH" });
            return;
          }

          const nextWriterGen = optimistic ? (current ? current.writerGen + 1 : 1) : writerGen;
          const next: ProfileHead = {
            schema: "belljar.profile.head.v1",
            principalId: identity.principalId,
            profileId: identity.profileId,
            headRev: (current?.headRev ?? 0) + 1,
            committedRev: (current?.committedRev ?? 0) + 1,
            writerGen: nextWriterGen,
            // Synchronous release on commit.
            activeWriterId: null,
            activeLeaseExpiresAtMs: null,
            committedBlobKey: blobKey,
            committedPayloadSha256: payloadSha256,
            committedSegmentSha256: segmentSha256,
            committedWriterId: writerId,
            committedWriterGen: nextWriterGen,
            identity,
            identityDigest: computeIdentityDigest(identity),
            updatedAtMs: now,
          };

          const saved = await this.persistHead(key, next);
          if (!saved.ok) {
            sendJson(res, saved.status, { code: saved.code });
            return;
          }
          sendJson(res, 200, { head: next });
        });
        return;
      }

      if (action === "release" && req.method === "POST") {
        await this.enqueue(key, async () => {
          const writerId = String(body.writerId);
          const writerGen = Number(body.writerGen);
          const current = await this.loadHead(key);
          if (!current || current.activeWriterId !== writerId || current.writerGen !== writerGen) {
            sendJson(res, 412, { code: "FENCED", currentHead: current });
            return;
          }
          const next: ProfileHead = {
            ...current,
            headRev: current.headRev + 1,
            activeWriterId: null,
            activeLeaseExpiresAtMs: null,
            updatedAtMs: Date.now(),
          };
          const saved = await this.persistHead(key, next);
          if (!saved.ok) {
            sendJson(res, saved.status, { code: saved.code });
            return;
          }
          sendJson(res, 200, { head: next });
        });
        return;
      }

      sendJson(res, 404, { code: "ROUTE_NOT_FOUND" });
    } catch (err) {
      sendJson(res, 500, { code: "INTERNAL_ERROR", error: err instanceof Error ? err.message : String(err) });
    }
  }
}

// ============================================================================
// Child Worker Process Harness (real separate OS processes)
// ============================================================================

class WorkerProcessClient {
  private readonly proc: ChildProcess;
  private readonly pending = new Map<number, (reply: WorkerReply) => void>();
  private nextId = 1;
  private closed = false;

  constructor(
    readonly hostId: string,
    readonly writerId: string,
    tempHome: string,
  ) {
    const writerPath = fileURLToPath(new URL("./writer.ts", import.meta.url));
    this.proc = spawn(process.execPath, [writerPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        HOME: tempHome,
      },
    });

    if (!this.proc.stdout || !this.proc.stdin) {
      throw new Error("Failed to open worker stdio pipes");
    }

    const rl = createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const reply = JSON.parse(line) as WorkerReply;
        const cb = this.pending.get(reply.id);
        if (cb) {
          this.pending.delete(reply.id);
          cb(reply);
        }
      } catch {
        // ignore non-JSON diagnostic lines
      }
    });

    this.proc.on("exit", () => {
      this.closed = true;
      for (const [id, cb] of this.pending) {
        cb({ id, ok: false, code: "WORKER_EXITED", error: "worker exited unexpectedly" });
      }
      this.pending.clear();
    });
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  call(cmd: WorkerCommandInput): Promise<WorkerReply> {
    if (this.closed || !this.proc.stdin) {
      return Promise.resolve({ id: 0, ok: false, code: "WORKER_CLOSED", error: "worker closed" });
    }
    const id = this.nextId++;
    return new Promise<WorkerReply>((resolve) => {
      this.pending.set(id, resolve);
      const payload = `${JSON.stringify({ ...cmd, id })}\n`;
      this.proc.stdin?.write(payload);
    });
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    try {
      await Promise.race([
        this.call({ op: "shutdown" }),
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ]);
    } catch {
      // ignore
    }
    if (!this.closed) {
      this.proc.kill("SIGKILL");
    }
  }
}

// ============================================================================
// Stats & Benchmark Helpers
// ============================================================================

interface LatencySummary {
  n: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

function summarizeMs(samples: number[]): LatencySummary {
  if (samples.length === 0) {
    return { n: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return round2(sorted[idx] ?? 0);
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    minMs: round2(sorted[0] ?? 0),
    p50Ms: pct(50),
    p95Ms: pct(95),
    p99Ms: pct(99),
    maxMs: round2(sorted[sorted.length - 1] ?? 0),
    meanMs: round2(sum / sorted.length),
  };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function baseIdentity(profileId: string): ProfileIdentity {
  return {
    principalId: "proj-belljar-p04",
    profileId,
    browserBuild: "chromium-135.0.7049.42",
    fingerprintHash: "fp_mac_arm64_enUS_ny_v1",
    locale: "en-US",
    timezone: "America/New_York",
    region: "us-east-1",
    extensionVersion: "ext-0.4.2",
  };
}

function isConflictReply(r: WorkerReply): boolean {
  return (
    !r.ok &&
    (r.status === 409 ||
      r.status === 412 ||
      r.code === "CONFLICT" ||
      r.code === "FENCED" ||
      r.code === "PRECONDITION_FAILED")
  );
}

interface AlternativeMetrics {
  alternative: "alt-a" | "alt-b" | "negative-control";
  label: string;
  racesTotal: number;
  exactOneWinnerRaces: number;
  zeroWinnerRaces: number;
  multiWinnerRaces: number;
  loserConflicts: number;
  fencedSavesApplied: number;
  delayedReleaseCorruptions: number;
  partitionCutsConfirmed: number;
  orphanBlobsReferenced: number;
  crossHostRestoresVerified: number;
  crossHostRestoresTotal: number;
  identityMismatchProbes: number;
  identityMismatchAccepts: number;
  rogueWorkerHeadMismatchAccepts: number;
  tamperedBlobAccepts: number;
  publisherFailoverCycles: number;
  publisherFailoverFencedSaves: number;
  uncontendedSave20Mb: LatencySummary;
  uncontendedEncryptMs: LatencySummary;
  uncontendedUploadMs: LatencySummary;
  uncontendedCommitMs: LatencySummary;
  raceWinnerSave20Mb: LatencySummary;
  crossHostRestore20Mb: LatencySummary;
  errors: string[];
  pass: boolean;
}

// ============================================================================
// Suite Execution per Alternative
// ============================================================================

async function runAlternative(
  alt: "alt-a" | "alt-b" | "negative-control",
  opts: { races: number; uncontendedRuns: number; failoverCycles: number },
): Promise<AlternativeMetrics> {
  const workDir = mkdtempSync(join(tmpdir(), `belljar-p04-${alt}-`));
  const homeA = join(workDir, "home-host-a");
  const homeB = join(workDir, "home-host-b");
  mkdirSync(homeA, { recursive: true, mode: 0o700 });
  mkdirSync(homeB, { recursive: true, mode: 0o700 });

  const masterKey = randomBytes(32);
  const masterKeyHex = masterKey.toString("hex");
  const allowedOrigins = ["https://app.example.test", "https://auth.example.test"];

  let storeA: ConditionalObjectStoreServer | undefined;
  let storeB: EpochFencedBackingStoreServer | undefined;
  let publisherB: FencedPublisherServer | undefined;
  let proxyA: TcpFaultProxy | undefined;
  let workerA: WorkerProcessClient | undefined;
  let workerB: WorkerProcessClient | undefined;

  const errors: string[] = [];
  let exactOneWinnerRaces = 0;
  let zeroWinnerRaces = 0;
  let multiWinnerRaces = 0;
  let loserConflicts = 0;
  let fencedSavesApplied = 0;
  let delayedReleaseCorruptions = 0;
  let partitionCutsConfirmed = 0;
  let orphanBlobsReferenced = 0;
  let crossHostRestoresVerified = 0;
  let crossHostRestoresTotal = 0;
  let identityMismatchProbes = 0;
  let identityMismatchAccepts = 0;
  let rogueWorkerHeadMismatchAccepts = 0;
  let tamperedBlobAccepts = 0;
  let publisherFailoverCycles = 0;
  let publisherFailoverFencedSaves = 0;

  const uncontendedTotalMs: number[] = [];
  const uncontendedEncryptMs: number[] = [];
  const uncontendedUploadMs: number[] = [];
  const uncontendedCommitMs: number[] = [];
  const raceWinnerSaveMs: number[] = [];
  const restoreMs: number[] = [];

  const getHead = (pKey: string): ProfileHead | null => {
    return alt === "alt-b" ? (storeB?.getHeadSync(pKey) ?? null) : (storeA?.getHeadSync(pKey) ?? null);
  };
  const deleteBlob = (blobKey: string | undefined): void => {
    if (!blobKey) return;
    if (alt === "alt-b") storeB?.deleteBlobSync(blobKey);
    else storeA?.deleteBlobSync(blobKey);
  };
  const corruptBlob = (blobKey: string): void => {
    if (alt === "alt-b") storeB?.corruptBlobByte(blobKey);
    else storeA?.corruptBlobByte(blobKey);
  };

  try {
    let workerAStoreOrigin = "";
    let workerBStoreOrigin = "";
    let workerAPubOrigin: string | undefined;
    let workerBPubOrigin: string | undefined;

    if (alt === "alt-a" || alt === "negative-control") {
      storeA = new ConditionalObjectStoreServer(join(workDir, "store"), {
        blindOverwrite: alt === "negative-control",
      });
      const started = await storeA.start();
      proxyA = new TcpFaultProxy("127.0.0.1", started.port);
      const proxied = await proxyA.start();
      workerAStoreOrigin = proxied.origin;
      workerBStoreOrigin = started.origin;
    } else {
      storeB = new EpochFencedBackingStoreServer(join(workDir, "store"));
      const startedStore = await storeB.start();
      publisherB = new FencedPublisherServer(startedStore.origin, 1);
      const startedPub = await publisherB.start();
      proxyA = new TcpFaultProxy("127.0.0.1", startedPub.port);
      const proxiedPub = await proxyA.start();
      workerAStoreOrigin = startedStore.origin;
      workerBStoreOrigin = startedStore.origin;
      workerAPubOrigin = proxiedPub.origin;
      workerBPubOrigin = startedPub.origin;
    }

    workerA = new WorkerProcessClient("host-1", "worker-a", homeA);
    workerB = new WorkerProcessClient("host-2", "worker-b", homeB);

    const [initA, initB] = await Promise.all([
      workerA.call({
        op: "init",
        hostId: "host-1",
        writerId: "worker-a",
        mode: alt,
        storeOrigin: workerAStoreOrigin,
        ...(workerAPubOrigin ? { publisherOrigin: workerAPubOrigin } : {}),
        masterKeyHex,
        allowedOrigins,
        payloadBytes: PROFILE_PAYLOAD_BYTES,
      }),
      workerB.call({
        op: "init",
        hostId: "host-2",
        writerId: "worker-b",
        mode: alt,
        storeOrigin: workerBStoreOrigin,
        ...(workerBPubOrigin ? { publisherOrigin: workerBPubOrigin } : {}),
        masterKeyHex,
        allowedOrigins,
        payloadBytes: PROFILE_PAYLOAD_BYTES,
      }),
    ]);
    if (!initA.ok || !initB.ok) {
      throw new Error(`worker init failed: A=${initA.error ?? "ok"} B=${initB.error ?? "ok"}`);
    }

    // ------------------------------------------------------------------
    // 1. Uncontended 20 MiB Save Latency Benchmark (skip for neg control)
    // ------------------------------------------------------------------
    if (alt !== "negative-control") {
      const benchProfileId = `bench-20mb-${alt}`;
      const benchIdentity = baseIdentity(benchProfileId);
      // 2 unmeasured warmup saves so JIT / HTTP connection pools are symmetric across alternatives.
      for (let w = 0; w < 2; w++) {
        const warm = await workerB.call({
          op: "uncontended_save",
          profileId: benchProfileId,
          identity: benchIdentity,
          raceId: 9_000 + w,
        });
        deleteBlob(warm.blobKey);
      }
      for (let i = 0; i < opts.uncontendedRuns; i++) {
        const res = await workerB.call({
          op: "uncontended_save",
          profileId: benchProfileId,
          identity: benchIdentity,
          raceId: 10_000 + i,
        });
        if (!res.ok) {
          errors.push(`uncontended save ${i} failed: ${res.code} ${res.error}`);
        } else if (res.timingMs) {
          uncontendedTotalMs.push(res.timingMs.totalMs);
          if (res.timingMs.encryptMs !== undefined) uncontendedEncryptMs.push(res.timingMs.encryptMs);
          if (res.timingMs.uploadMs !== undefined) uncontendedUploadMs.push(res.timingMs.uploadMs);
          if (res.timingMs.commitMs !== undefined) uncontendedCommitMs.push(res.timingMs.commitMs);
        }
        deleteBlob(res.blobKey);
      }
    }

    // ------------------------------------------------------------------
    // 2. Two-Writer Races with Delayed Release & 20 MiB Profile
    // ------------------------------------------------------------------
    // Distribution across N races (for N=100):
    //   - 25% Simultaneous acquire race + stale late commit & delayed release
    //   - 25% Simultaneous optimistic 20 MiB upload-and-commit race (orphan blob test)
    //   - 25% Network partition (TCP blackhole) + fence takeover + delayed commit & release
    //   - 25% Network partition (TCP reset) + fence takeover + delayed commit & release
    const q1 = Math.floor(opts.races * 0.25);
    const q2 = Math.floor(opts.races * 0.5);
    const q3 = Math.floor(opts.races * 0.75);

    for (let i = 0; i < opts.races; i++) {
      const profileId = `race-${alt}-${i}`;
      const identity = baseIdentity(profileId);
      const pKey = profileKey(identity.principalId, profileId);
      const blobsToClean: string[] = [];

      // Seed initial committed rev=1 so every race starts from a real committed head.
      const seed = await workerB.call({
        op: "uncontended_save",
        profileId,
        identity,
        raceId: -1 - i,
      });
      if (!seed.ok || !seed.head) {
        errors.push(`race ${i}: seed failed: ${seed.code} ${seed.error}`);
        continue;
      }
      if (seed.blobKey) blobsToClean.push(seed.blobKey);
      const baseHead = seed.head;
      const baseDigest = baseHead.committedPayloadSha256 ?? "genesis";

      let winner: {
        worker: WorkerProcessClient;
        otherWorker: WorkerProcessClient;
        writerId: string;
        payloadSha256: string;
        blobKey: string;
        head: ProfileHead;
      } | null = null;
      let loserPayloadSha256 = "";
      let loserBlobKey: string | undefined;

      if (i < q1) {
        // ---- Pattern 1A: Simultaneous acquire race + delayed stale commit/release ----
        const startAtMs = Date.now() + 25;
        const [acqA, acqB] = await Promise.all([
          workerA.call({ op: "acquire", profileId, identity, startAtMs }),
          workerB.call({ op: "acquire", profileId, identity, startAtMs }),
        ]);

        let winnersCount = 0;
        if (acqA.ok && acqA.head) winnersCount += 1;
        if (acqB.ok && acqB.head) winnersCount += 1;

        if (winnersCount === 1) {
          exactOneWinnerRaces += 1;
          const aWon = Boolean(acqA.ok && acqA.head);
          const winAcq = aWon ? acqA : acqB;
          const loseAcq = aWon ? acqB : acqA;
          const winWorker = aWon ? workerA : workerB;
          const loseWorker = aWon ? workerB : workerA;
          if (isConflictReply(loseAcq)) loserConflicts += 1;

          const winHead = winAcq.head as ProfileHead;
          const tSaveStart = performance.now();
          const winUpload = await winWorker.call({
            op: "prepare_and_upload",
            profileId,
            identity,
            raceId: i,
            baseRevision: baseHead.committedRev,
            targetRevision: baseHead.committedRev + 1,
            previousDigest: baseDigest,
            writerGen: winHead.writerGen,
          });
          if (winUpload.blobKey) blobsToClean.push(winUpload.blobKey);

          const winCommit = await winWorker.call({
            op: "commit",
            profileId,
            identity,
            expectedHeadRev: winHead.headRev,
            writerGen: winHead.writerGen,
            targetRevision: baseHead.committedRev + 1,
            blobKey: winUpload.blobKey ?? "",
            segmentSha256: winUpload.segmentSha256 ?? "",
            payloadSha256: winUpload.payloadSha256 ?? "",
          });
          raceWinnerSaveMs.push(performance.now() - tSaveStart);

          if (!winCommit.ok || !winCommit.head) {
            errors.push(`race ${i} (1A): winner commit failed: ${winCommit.code} ${winCommit.error}`);
          } else {
            winner = {
              worker: winWorker,
              otherWorker: loseWorker,
              writerId: winWorker.writerId,
              payloadSha256: winUpload.payloadSha256 ?? "",
              blobKey: winUpload.blobKey ?? "",
              head: winCommit.head,
            };
          }

          // Loser attempts a delayed stale commit + delayed stale release using stale baseHead/writerGen.
          const loseUpload = await loseWorker.call({
            op: "prepare_and_upload",
            profileId,
            identity,
            raceId: i,
            baseRevision: baseHead.committedRev,
            targetRevision: baseHead.committedRev + 1,
            previousDigest: baseDigest,
            writerGen: baseHead.writerGen,
          });
          loserPayloadSha256 = loseUpload.payloadSha256 ?? "";
          loserBlobKey = loseUpload.blobKey;
          if (loseUpload.blobKey) blobsToClean.push(loseUpload.blobKey);

          const staleCommit = await loseWorker.call({
            op: "commit",
            profileId,
            identity,
            expectedHeadRev: baseHead.headRev,
            writerGen: baseHead.writerGen,
            targetRevision: baseHead.committedRev + 1,
            blobKey: loseUpload.blobKey ?? "",
            segmentSha256: loseUpload.segmentSha256 ?? "",
            payloadSha256: loseUpload.payloadSha256 ?? "",
          });
          if (staleCommit.ok) fencedSavesApplied += 1;

          const staleRelease = await loseWorker.call({
            op: "release",
            profileId,
            identity,
            expectedHeadRev: baseHead.headRev,
            writerGen: baseHead.writerGen,
          });
          if (staleRelease.ok) delayedReleaseCorruptions += 1;
        } else if (winnersCount === 0) {
          zeroWinnerRaces += 1;
        } else {
          // Both acquired (e.g. negative control blind overwrite): both upload and commit!
          multiWinnerRaces += 1;
          const [upA, upB] = await Promise.all([
            workerA.call({
              op: "prepare_and_upload",
              profileId,
              identity,
              raceId: i,
              baseRevision: baseHead.committedRev,
              targetRevision: baseHead.committedRev + 1,
              previousDigest: baseDigest,
              writerGen: acqA.head?.writerGen ?? 1,
            }),
            workerB.call({
              op: "prepare_and_upload",
              profileId,
              identity,
              raceId: i,
              baseRevision: baseHead.committedRev,
              targetRevision: baseHead.committedRev + 1,
              previousDigest: baseDigest,
              writerGen: acqB.head?.writerGen ?? 1,
            }),
          ]);
          if (upA.blobKey) blobsToClean.push(upA.blobKey);
          if (upB.blobKey) blobsToClean.push(upB.blobKey);
          const [cA, cB] = await Promise.all([
            workerA.call({
              op: "commit",
              profileId,
              identity,
              expectedHeadRev: acqA.head?.headRev ?? baseHead.headRev,
              writerGen: acqA.head?.writerGen ?? 1,
              targetRevision: baseHead.committedRev + 1,
              blobKey: upA.blobKey ?? "",
              segmentSha256: upA.segmentSha256 ?? "",
              payloadSha256: upA.payloadSha256 ?? "",
            }),
            workerB.call({
              op: "commit",
              profileId,
              identity,
              expectedHeadRev: acqB.head?.headRev ?? baseHead.headRev,
              writerGen: acqB.head?.writerGen ?? 1,
              targetRevision: baseHead.committedRev + 1,
              blobKey: upB.blobKey ?? "",
              segmentSha256: upB.segmentSha256 ?? "",
              payloadSha256: upB.payloadSha256 ?? "",
            }),
          ]);
          if (cA.ok && cB.ok) fencedSavesApplied += 1;
        }
      } else if (i < q2) {
        // ---- Pattern 1B: Simultaneous optimistic 20 MiB upload + conditional commit race ----
        const tUploadStart = performance.now();
        const [upA, upB] = await Promise.all([
          workerA.call({
            op: "prepare_and_upload",
            profileId,
            identity,
            raceId: i,
            baseRevision: baseHead.committedRev,
            targetRevision: baseHead.committedRev + 1,
            previousDigest: baseDigest,
            writerGen: baseHead.writerGen + 1,
          }),
          workerB.call({
            op: "prepare_and_upload",
            profileId,
            identity,
            raceId: i,
            baseRevision: baseHead.committedRev,
            targetRevision: baseHead.committedRev + 1,
            previousDigest: baseDigest,
            writerGen: baseHead.writerGen + 1,
          }),
        ]);
        if (upA.blobKey) blobsToClean.push(upA.blobKey);
        if (upB.blobKey) blobsToClean.push(upB.blobKey);

        const startAtMs = Date.now() + 25;
        const [comA, comB] = await Promise.all([
          workerA.call({
            op: "commit",
            profileId,
            identity,
            expectedHeadRev: baseHead.headRev,
            writerGen: baseHead.writerGen + 1,
            targetRevision: baseHead.committedRev + 1,
            blobKey: upA.blobKey ?? "",
            segmentSha256: upA.segmentSha256 ?? "",
            payloadSha256: upA.payloadSha256 ?? "",
            optimistic: true,
            startAtMs,
          }),
          workerB.call({
            op: "commit",
            profileId,
            identity,
            expectedHeadRev: baseHead.headRev,
            writerGen: baseHead.writerGen + 1,
            targetRevision: baseHead.committedRev + 1,
            blobKey: upB.blobKey ?? "",
            segmentSha256: upB.segmentSha256 ?? "",
            payloadSha256: upB.payloadSha256 ?? "",
            optimistic: true,
            startAtMs,
          }),
        ]);
        const commitElapsed = performance.now() - tUploadStart;

        const wCount = (comA.ok ? 1 : 0) + (comB.ok ? 1 : 0);
        if (wCount === 1) {
          exactOneWinnerRaces += 1;
          raceWinnerSaveMs.push(commitElapsed);
          const aWon = comA.ok;
          const loseCom = aWon ? comB : comA;
          if (isConflictReply(loseCom)) loserConflicts += 1;

          const winUp = aWon ? upA : upB;
          const loseUp = aWon ? upB : upA;
          loserPayloadSha256 = loseUp.payloadSha256 ?? "";
          loserBlobKey = loseUp.blobKey;

          winner = {
            worker: aWon ? workerA : workerB,
            otherWorker: aWon ? workerB : workerA,
            writerId: aWon ? workerA.writerId : workerB.writerId,
            payloadSha256: winUp.payloadSha256 ?? "",
            blobKey: winUp.blobKey ?? "",
            head: (aWon ? comA.head : comB.head) as ProfileHead,
          };

          // Delayed stale release from loser must fail.
          const loseWorker = aWon ? workerB : workerA;
          const lateRel = await loseWorker.call({
            op: "release",
            profileId,
            identity,
            expectedHeadRev: baseHead.headRev,
            writerGen: baseHead.writerGen,
          });
          if (lateRel.ok) delayedReleaseCorruptions += 1;
        } else if (wCount === 0) {
          zeroWinnerRaces += 1;
        } else {
          multiWinnerRaces += 1;
          fencedSavesApplied += 1;
        }
      } else {
        // ---- Pattern 2: Real TCP Network Partition (blackhole/reset) + Fencing + Delayed Release ----
        const partitionMode = i < q3 ? "blackhole" : "reset";

        // Step 1: Worker A acquires writer head and uploads its 20 MiB encrypted blob.
        const acqA = await workerA.call({ op: "acquire", profileId, identity });
        if (!acqA.ok || !acqA.head) {
          errors.push(`race ${i} (P2): worker A acquire failed: ${acqA.code} ${acqA.error}`);
          continue;
        }
        const aHead = acqA.head;
        const upA = await workerA.call({
          op: "prepare_and_upload",
          profileId,
          identity,
          raceId: i,
          baseRevision: baseHead.committedRev,
          targetRevision: baseHead.committedRev + 1,
          previousDigest: baseDigest,
          writerGen: aHead.writerGen,
        });
        loserPayloadSha256 = upA.payloadSha256 ?? "";
        loserBlobKey = upA.blobKey;
        if (upA.blobKey) blobsToClean.push(upA.blobKey);

        // Step 2: Inject real TCP partition cutting Worker A off from head/publisher!
        proxyA?.setMode(partitionMode);

        // Fire an attempt from Worker A DURING partition to verify real TCP cut (short timeout).
        const partitionedCommitPromise = workerA.call({
          op: "commit",
          profileId,
          identity,
          expectedHeadRev: aHead.headRev,
          writerGen: aHead.writerGen,
          targetRevision: baseHead.committedRev + 1,
          blobKey: upA.blobKey ?? "",
          segmentSha256: upA.segmentSha256 ?? "",
          payloadSha256: upA.payloadSha256 ?? "",
          timeoutMs: 120,
        });

        // Step 3: While Worker A is partitioned, Worker B fences Worker A, uploads 20 MiB, commits & releases.
        const tBStart = performance.now();
        const fenceB = await workerB.call({
          op: "fence",
          profileId,
          identity,
          reason: `worker-a partitioned (${partitionMode})`,
        });
        if (!fenceB.ok || !fenceB.head) {
          proxyA?.setMode("pass");
          await partitionedCommitPromise;
          errors.push(`race ${i} (P2): worker B fence failed: ${fenceB.code} ${fenceB.error}`);
          continue;
        }
        const bHead = fenceB.head;
        const upB = await workerB.call({
          op: "prepare_and_upload",
          profileId,
          identity,
          raceId: i,
          baseRevision: baseHead.committedRev,
          targetRevision: baseHead.committedRev + 1,
          previousDigest: baseDigest,
          writerGen: bHead.writerGen,
        });
        if (upB.blobKey) blobsToClean.push(upB.blobKey);

        const comB = await workerB.call({
          op: "commit",
          profileId,
          identity,
          expectedHeadRev: bHead.headRev,
          writerGen: bHead.writerGen,
          targetRevision: baseHead.committedRev + 1,
          blobKey: upB.blobKey ?? "",
          segmentSha256: upB.segmentSha256 ?? "",
          payloadSha256: upB.payloadSha256 ?? "",
        });
        raceWinnerSaveMs.push(performance.now() - tBStart);

        const partAttempt = await partitionedCommitPromise;
        if (partAttempt.ok) {
          // Should never succeed during partition!
          fencedSavesApplied += 1;
        } else {
          partitionCutsConfirmed += 1;
        }

        // Step 4: Heal partition. Worker A wakes up and sends delayed commit + delayed release with stale gen!
        proxyA?.setMode("pass");

        const delayedCommitA = await workerA.call({
          op: "commit",
          profileId,
          identity,
          expectedHeadRev: aHead.headRev,
          writerGen: aHead.writerGen,
          targetRevision: baseHead.committedRev + 1,
          blobKey: upA.blobKey ?? "",
          segmentSha256: upA.segmentSha256 ?? "",
          payloadSha256: upA.payloadSha256 ?? "",
        });

        const delayedReleaseA = await workerA.call({
          op: "release",
          profileId,
          identity,
          expectedHeadRev: aHead.headRev,
          writerGen: aHead.writerGen,
        });

        if (delayedCommitA.ok) fencedSavesApplied += 1;
        if (delayedReleaseA.ok) delayedReleaseCorruptions += 1;

        const wCount = (comB.ok ? 1 : 0) + (delayedCommitA.ok ? 1 : 0);
        if (wCount === 1) {
          exactOneWinnerRaces += 1;
          if (isConflictReply(delayedCommitA)) loserConflicts += 1;
          winner = {
            worker: workerB,
            otherWorker: workerA,
            writerId: workerB.writerId,
            payloadSha256: upB.payloadSha256 ?? "",
            blobKey: upB.blobKey ?? "",
            head: comB.head as ProfileHead,
          };
        } else if (wCount === 0) {
          zeroWinnerRaces += 1;
        } else {
          multiWinnerRaces += 1;
        }
      }

      // Verify committed head did not reference the loser's orphan blob.
      const finalHead = getHead(pKey);
      if (winner && finalHead) {
        if (loserBlobKey && finalHead.committedBlobKey === loserBlobKey) {
          orphanBlobsReferenced += 1;
          fencedSavesApplied += 1;
        }
        if (finalHead.committedPayloadSha256 !== winner.payloadSha256) {
          fencedSavesApplied += 1;
        }

        // Cross-host restore verification on the OPPOSITE worker process (fresh local state, TCP fetch + AES-GCM + SHA-256).
        crossHostRestoresTotal += 1;
        const rest = await winner.otherWorker.call({
          op: "restore",
          profileId,
          identity,
        });
        if (rest.timingMs?.restoreMs !== undefined) restoreMs.push(rest.timingMs.restoreMs);

        const idMatchOk = rest.identity ? checkIdentityMatch(identity, rest.identity) === null : false;
        const digestOk =
          rest.ok &&
          rest.payloadSha256 === winner.payloadSha256 &&
          rest.payloadSha256 !== loserPayloadSha256 &&
          rest.payloadBytes === PROFILE_PAYLOAD_BYTES &&
          rest.metadata?.writerId === winner.writerId &&
          rest.metadata?.raceId === i &&
          idMatchOk;

        if (digestOk) {
          crossHostRestoresVerified += 1;
        } else {
          errors.push(
            `race ${i}: cross-host restore mismatch: ok=${rest.ok} err=${rest.error ?? ""} digestMatch=${rest.payloadSha256 === winner.payloadSha256}`,
          );
        }
      }

      // GC temp blobs after verification so disk usage stays bounded.
      for (const bk of blobsToClean) {
        deleteBlob(bk);
      }
    }

    // ------------------------------------------------------------------
    // 3. Identity & Integrity Mismatch Rejection Matrix (Alt A & Alt B)
    // ------------------------------------------------------------------
    if (alt !== "negative-control") {
      const idProf = `id-check-${alt}`;
      const goodId = baseIdentity(idProf);
      const seeded = await workerB.call({
        op: "uncontended_save",
        profileId: idProf,
        identity: goodId,
        raceId: 99_001,
      });
      if (!seeded.ok || !seeded.head || !seeded.blobKey) {
        errors.push(`identity matrix seed failed: ${seeded.error}`);
      } else {
        const mismatches: Array<{ name: string; mutated: ProfileIdentity }> = [
          { name: "principalId", mutated: { ...goodId, principalId: "proj-other-tenant" } },
          { name: "browserBuild", mutated: { ...goodId, browserBuild: "chromium-136.0.7100.1" } },
          { name: "fingerprintHash", mutated: { ...goodId, fingerprintHash: "fp_linux_x64_deDE_v2" } },
          { name: "locale", mutated: { ...goodId, locale: "de-DE" } },
          { name: "timezone", mutated: { ...goodId, timezone: "Europe/Berlin" } },
          { name: "region", mutated: { ...goodId, region: "eu-central-1" } },
          { name: "extensionVersion", mutated: { ...goodId, extensionVersion: "ext-0.5.0-breaking" } },
        ];

        const targetStorageKey = profileKey(goodId.principalId, idProf);
        for (const m of mismatches) {
          // Restore mismatch probe on host-1 (targeting the exact stored profile key to test both head & AAD checks)
          identityMismatchProbes += 1;
          const rRes = await workerA.call({
            op: "restore",
            profileId: idProf,
            identity: m.mutated,
            storageKeyOverride: targetStorageKey,
          });
          if (rRes.ok) {
            identityMismatchAccepts += 1;
            errors.push(`identity restore accepted for ${m.name}`);
          }

          // Save/acquire mismatch probe on host-1 (targeting the exact stored profile key)
          identityMismatchProbes += 1;
          const sRes = await workerA.call({
            op: "acquire",
            profileId: idProf,
            identity: m.mutated,
            storageKeyOverride: targetStorageKey,
          });
          if (sRes.ok) {
            identityMismatchAccepts += 1;
            errors.push(`identity acquire accepted for ${m.name}`);
          }
        }

        // Rogue-worker check: attempt commit skipping client-side identity validation
        // (shows structural difference: Alt B publisher blocks pre-commit; Alt A dumb S3 would allow head write
        //  unless validated at restore via AAD/identity check).
        const rogueId: ProfileIdentity = { ...goodId, browserBuild: "chromium-999.0.0.0-rogue" };
        const rogueUp = await workerA.call({
          op: "prepare_and_upload",
          profileId: idProf,
          identity: rogueId,
          raceId: 99_999,
          baseRevision: seeded.head.committedRev,
          targetRevision: seeded.head.committedRev + 1,
          previousDigest: seeded.head.committedPayloadSha256 ?? "genesis",
          writerGen: seeded.head.writerGen + 1,
        });
        const rogueCommit = await workerA.call({
          op: "commit",
          profileId: idProf,
          identity: rogueId,
          expectedHeadRev: seeded.head.headRev,
          writerGen: seeded.head.writerGen + 1,
          targetRevision: seeded.head.committedRev + 1,
          blobKey: rogueUp.blobKey ?? "",
          segmentSha256: rogueUp.segmentSha256 ?? "",
          payloadSha256: rogueUp.payloadSha256 ?? "",
          optimistic: true,
          skipClientIdentityCheck: true,
        });
        if (rogueCommit.ok) {
          rogueWorkerHeadMismatchAccepts += 1;
          // Even if a rogue worker wrote a mismatched head in Alt A, honest restore with goodId MUST STILL reject!
          const honestRestore = await workerB.call({ op: "restore", profileId: idProf, identity: goodId });
          if (honestRestore.ok) {
            identityMismatchAccepts += 1;
            errors.push("honest restore accepted rogue-written mismatched head");
          }
        }
        deleteBlob(rogueUp.blobKey);

        // Tampered ciphertext byte check on a fresh clean profile
        const tamperProf = `tamper-check-${alt}`;
        const tamperId = baseIdentity(tamperProf);
        const tSeed = await workerB.call({
          op: "uncontended_save",
          profileId: tamperProf,
          identity: tamperId,
          raceId: 99_002,
        });
        if (tSeed.ok && tSeed.blobKey) {
          corruptBlob(tSeed.blobKey);
          const tamperRestore = await workerA.call({
            op: "restore",
            profileId: tamperProf,
            identity: tamperId,
          });
          if (tamperRestore.ok) {
            tamperedBlobAccepts += 1;
            errors.push("tampered blob was accepted on restore");
          }
          deleteBlob(tSeed.blobKey);
        }
        deleteBlob(seeded.blobKey);
      }
    }

    // ------------------------------------------------------------------
    // 4. Alt B Publisher-Failover Epoch Fencing Suite
    // ------------------------------------------------------------------
    if (alt === "alt-b" && storeB && opts.failoverCycles > 0) {
      await publisherB?.close();
      publisherB = undefined;

      const storePort = Number(new URL(workerBStoreOrigin).port);
      let currentEpoch = 2;

      for (let c = 0; c < opts.failoverCycles; c++) {
        publisherFailoverCycles += 1;
        const p1Proxy = new TcpFaultProxy("127.0.0.1", storePort);
        const p1ProxyInfo = await p1Proxy.start();
        const pub1 = new FencedPublisherServer(p1ProxyInfo.origin, currentEpoch++);
        const pub1Info = await pub1.start();

        const fProf = `pub-failover-${c}`;
        const fId = baseIdentity(fProf);

        // Point workerA at pub1, seed rev 1.
        await workerA.call({
          op: "init",
          hostId: "host-1",
          writerId: "worker-a",
          mode: "alt-b",
          storeOrigin: workerBStoreOrigin,
          publisherOrigin: pub1Info.origin,
          masterKeyHex,
          allowedOrigins,
          payloadBytes: PROFILE_PAYLOAD_BYTES,
        });
        const s1 = await workerA.call({
          op: "uncontended_save",
          profileId: fProf,
          identity: fId,
          raceId: 50_000 + c,
        });
        if (!s1.ok || !s1.head) {
          errors.push(`failover ${c}: pub1 seed failed`);
          await pub1.close();
          await p1Proxy.close();
          continue;
        }
        const acq1 = await workerA.call({ op: "acquire", profileId: fProf, identity: fId });
        const up1 = await workerA.call({
          op: "prepare_and_upload",
          profileId: fProf,
          identity: fId,
          raceId: 51_000 + c,
          baseRevision: s1.head.committedRev,
          targetRevision: s1.head.committedRev + 1,
          previousDigest: s1.head.committedPayloadSha256 ?? "genesis",
          writerGen: acq1.head?.writerGen ?? 2,
        });

        // Partition pub1 from backing store!
        p1Proxy.setMode("blackhole");

        // Promote pub2 with higher epoch -> fences pub1 at backing store!
        const pub2 = new FencedPublisherServer(workerBStoreOrigin, currentEpoch++);
        const pub2Info = await pub2.start();
        await workerB.call({
          op: "init",
          hostId: "host-2",
          writerId: "worker-b",
          mode: "alt-b",
          storeOrigin: workerBStoreOrigin,
          publisherOrigin: pub2Info.origin,
          masterKeyHex,
          allowedOrigins,
          payloadBytes: PROFILE_PAYLOAD_BYTES,
        });

        const fence2 = await workerB.call({
          op: "fence",
          profileId: fProf,
          identity: fId,
          reason: "pub1 failover",
        });
        const up2 = await workerB.call({
          op: "prepare_and_upload",
          profileId: fProf,
          identity: fId,
          raceId: 52_000 + c,
          baseRevision: s1.head.committedRev,
          targetRevision: s1.head.committedRev + 1,
          previousDigest: s1.head.committedPayloadSha256 ?? "genesis",
          writerGen: fence2.head?.writerGen ?? 3,
        });
        const com2 = await workerB.call({
          op: "commit",
          profileId: fProf,
          identity: fId,
          expectedHeadRev: fence2.head?.headRev ?? 0,
          writerGen: fence2.head?.writerGen ?? 3,
          targetRevision: s1.head.committedRev + 1,
          blobKey: up2.blobKey ?? "",
          segmentSha256: up2.segmentSha256 ?? "",
          payloadSha256: up2.payloadSha256 ?? "",
        });
        if (!com2.ok) {
          errors.push(`failover ${c}: pub2 commit failed: ${com2.code}`);
        }

        // Heal pub1's connection to backing store and attempt stale commit via pub1!
        p1Proxy.setMode("pass");
        const stalePub1Commit = await workerA.call({
          op: "commit",
          profileId: fProf,
          identity: fId,
          expectedHeadRev: acq1.head?.headRev ?? 0,
          writerGen: acq1.head?.writerGen ?? 2,
          targetRevision: s1.head.committedRev + 1,
          blobKey: up1.blobKey ?? "",
          segmentSha256: up1.segmentSha256 ?? "",
          payloadSha256: up1.payloadSha256 ?? "",
        });
        if (stalePub1Commit.ok) {
          publisherFailoverFencedSaves += 1;
          fencedSavesApplied += 1;
        }

        // Verify backing store still points to pub2's digest!
        const finalHead = storeB.getHeadSync(profileKey(fId.principalId, fProf));
        if (!finalHead || finalHead.committedPayloadSha256 !== up2.payloadSha256) {
          publisherFailoverFencedSaves += 1;
          fencedSavesApplied += 1;
        }

        deleteBlob(s1.blobKey);
        deleteBlob(up1.blobKey);
        deleteBlob(up2.blobKey);
        await pub1.close();
        await pub2.close();
        await p1Proxy.close();
      }
    }
  } finally {
    await workerA?.shutdown();
    await workerB?.shutdown();
    await proxyA?.close();
    await publisherB?.close();
    await storeA?.close();
    await storeB?.close();
    rmSync(workDir, { recursive: true, force: true });
  }

  const uncontendedSummary = summarizeMs(uncontendedTotalMs);
  const raceSaveSummary = summarizeMs(raceWinnerSaveMs);

  const pass =
    exactOneWinnerRaces === opts.races &&
    loserConflicts === opts.races &&
    fencedSavesApplied === 0 &&
    delayedReleaseCorruptions === 0 &&
    orphanBlobsReferenced === 0 &&
    crossHostRestoresVerified === opts.races &&
    identityMismatchAccepts === 0 &&
    tamperedBlobAccepts === 0 &&
    publisherFailoverFencedSaves === 0 &&
    (alt === "negative-control" ? true : uncontendedSummary.p50Ms <= 1000 && raceSaveSummary.p50Ms <= 1000);

  return {
    alternative: alt,
    label:
      alt === "alt-a"
        ? "Conditional revision + writer head (If-Match CAS)"
        : alt === "alt-b"
          ? "Fenced single publisher (epoch-fenced store)"
          : "Negative control (unfenced blind overwrite)",
    racesTotal: opts.races,
    exactOneWinnerRaces,
    zeroWinnerRaces,
    multiWinnerRaces,
    loserConflicts,
    fencedSavesApplied,
    delayedReleaseCorruptions,
    partitionCutsConfirmed,
    orphanBlobsReferenced,
    crossHostRestoresVerified,
    crossHostRestoresTotal,
    identityMismatchProbes,
    identityMismatchAccepts,
    rogueWorkerHeadMismatchAccepts,
    tamperedBlobAccepts,
    publisherFailoverCycles,
    publisherFailoverFencedSaves,
    uncontendedSave20Mb: uncontendedSummary,
    uncontendedEncryptMs: summarizeMs(uncontendedEncryptMs),
    uncontendedUploadMs: summarizeMs(uncontendedUploadMs),
    uncontendedCommitMs: summarizeMs(uncontendedCommitMs),
    raceWinnerSave20Mb: raceSaveSummary,
    crossHostRestore20Mb: summarizeMs(restoreMs),
    errors,
    pass,
  };
}

// ============================================================================
// CLI Entrypoint
// ============================================================================

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let races = 100;
  let uncontendedRuns = 20;
  let failoverCycles = 10;
  let negRaces = 10;
  let outPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--races" && args[i + 1]) races = Number(args[++i]);
    else if (a === "--uncontended" && args[i + 1]) uncontendedRuns = Number(args[++i]);
    else if (a === "--failover" && args[i + 1]) failoverCycles = Number(args[++i]);
    else if (a === "--neg-races" && args[i + 1]) negRaces = Number(args[++i]);
    else if (a === "--out" && args[i + 1]) outPath = args[++i];
  }

  const loadBefore = loadavg().map((v) => round2(v));
  const t0 = performance.now();

  const altA = await runAlternative("alt-a", { races, uncontendedRuns, failoverCycles: 0 });
  const altB = await runAlternative("alt-b", { races, uncontendedRuns, failoverCycles });
  const negControl = await runAlternative("negative-control", {
    races: negRaces,
    uncontendedRuns: 0,
    failoverCycles: 0,
  });

  const loadAfter = loadavg().map((v) => round2(v));
  const report = {
    probe: "P04",
    timestamp: new Date().toISOString(),
    durationSec: round2((performance.now() - t0) / 1000),
    payloadBytes: PROFILE_PAYLOAD_BYTES,
    loadAvgBefore: loadBefore,
    loadAvgAfter: loadAfter,
    results: [altA, altB, negControl],
  };

  if (outPath) {
    atomicWriteDurable(join(outPath, ".."), outPath, `${JSON.stringify(report, null, 2)}\n`, false);
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (import.meta.main) {
  await main();
}
