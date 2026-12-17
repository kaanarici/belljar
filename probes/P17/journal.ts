// P17 canonical run journal built directly on the Q04 / ADR 03 record format (`belljar.record/1`).
// Storage layout (no second authoritative history):
//   <root>/<stream>/<seq:012>               - canonical immutable Q04 records (inline <= 4096 B, O_EXCL)
//   <root>/blobs/<sha256>                   - content-addressed AES-256-GCM blobs for payloads > 4 KiB
//   <root>/<stream>/segments/<s0>-<s1>.seg  - Alt A derivative immutable packed Q04 delta segments
//   <root>/<stream>/snapshots/<seq:012>.snap- Alt B derivative immutable materialized snapshots anchored to Q04 digest

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const SCHEMA = "belljar.record/1";
export const MAX_INLINE_RECORD_BYTES = 4096;
export const SEGMENT_SIZE = 500;
export const SNAPSHOT_INTERVAL = 1000;

const KEY = createHash("sha256").update("q04-probe-key").digest(); // matches probes/Q04/record.ts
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
  | "receipt"
  | "event";

export interface Q04BlobRef {
  key: string;
  sha256: string;
  size: number;
  contentType: string;
  kind: "dom_snapshot" | "network_body" | "artifact" | "event_payload";
}

// Exact Q04 record envelope (`probes/Q04/record.ts`) with optional blob metadata on `ref`.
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
  ref?: { key: string; sha256?: string; size?: number; contentType?: string; blobKind?: Q04BlobRef["kind"] };
  payload: string;
}

export interface ElementFingerprint {
  selector: string;
  id: string;
  tag: string;
  role: string;
  label: string;
  pagePath: string;
  href?: string;
}

export interface RecordedStepAction {
  stepNo: number;
  stepKey: string;
  action: "fill_select_click";
  pageNum: number;
  pagePath: string;
  noteValue: string;
  modeValue: string;
  nonce: string;
  navigateAfter: boolean;
  target: ElementFingerprint;
  expectedStatusPrefix: string;
  profileRev: string;
  browserBuild: string;
  policyHash: string;
  promptHint?: string;
  closeAlternative?: { ref: string; label: string; score: number; chosenScore: number };
}

export interface JournalEventPayload {
  eventType:
    | "run.started"
    | "session.opened"
    | "page.goto"
    | "step.prepared"
    | "step.confirmed"
    | "step.confirm_prepare"
    | "step.aborted"
    | "network.request"
    | "console.entry"
    | "dom.snapshot"
    | "artifact.committed"
    | "run.needs_human"
    | "run.completed"
    | "run.failed";
  runId: string;
  tsMs: number;
  traceId: string;
  webhookEligible?: boolean;
  message?: string;
  url?: string;
  httpStatus?: number;
  domDelta?: number;
  level?: "info" | "warn" | "error";
  step?: RecordedStepAction;
  confirmedStep?: RecordedStepAction;
  preparedStep?: RecordedStepAction;
  cacheKey?: string;
  meta?: Record<string, unknown>;
}

export interface DecodedRecord {
  seq: number;
  digest: string;
  rawBytes: Uint8Array;
  envelope: Q04Record;
  payload: JournalEventPayload;
}

export interface DeltaSegmentFile {
  schema: "belljar.delta-seg/1";
  stream: string;
  startSeq: number;
  endSeq: number;
  startPred: string;
  endDigest: string;
  // Exact canonical Q04 record JSON strings verbatim (no second schema).
  records: string[];
}

export interface RunShowView {
  runId: string;
  stream: string;
  status: "running" | "completed" | "failed" | "needs_human";
  tipSeq: number;
  tipDigest: string;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
  eventCount: number;
  stepCount: number;
  pendingStepKeys: string[];
  confirmedStepKeys: string[];
  networkCount: number;
  consoleErrors: number;
  snapshotCount: number;
  artifactCount: number;
  blobRefs: Q04BlobRef[];
  ambiguities: Array<{ seq: number; stepNo: number; note: string }>;
  timeline: Array<{ seq: number; offsetMs: number; summary: string }>;
  confirmedSteps: RecordedStepAction[];
}

interface SnapshotEnvelope {
  schema: "belljar.snapshot/1";
  stream: string;
  atSeq: number;
  atDigest: string;
  epoch: number;
  payload: string; // AES-256-GCM encrypted RunShowView
}

export interface ReadMetrics {
  fileReads: number;
  bytesRead: number;
  recordsDecoded: number;
  segmentsRead: number;
  snapshotsRead: number;
  tailRecordsRead: number;
}

export class JournalGapError extends Error {
  readonly code = "journal_gap";
  constructor(
    readonly expectedSeq: number,
    readonly detail: string,
  ) {
    super(`journal_gap at seq ${expectedSeq}: ${detail}`);
  }
}

export function encodeQ04Record(r: Omit<Q04Record, "schema" | "payload">, secretPayload: object): Uint8Array {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  cipher.setAAD(Buffer.from(`${r.seq}|${r.pred}|${r.epoch}`));
  const ct = Buffer.concat([cipher.update(JSON.stringify(secretPayload), "utf8"), cipher.final(), cipher.getAuthTag()]);
  const full: Q04Record = {
    schema: SCHEMA,
    ...r,
    payload: Buffer.concat([iv, ct]).toString("base64"),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(full));
  if (bytes.length > MAX_INLINE_RECORD_BYTES) {
    throw new Error(`record ${bytes.length} B exceeds ${MAX_INLINE_RECORD_BYTES} B inline limit`);
  }
  return bytes;
}

export function decodeQ04Record(rawBytes: Uint8Array): { envelope: Q04Record; payload: JournalEventPayload; digest: string } {
  const digest = sha256Hex(rawBytes);
  const envelope = JSON.parse(new TextDecoder().decode(rawBytes)) as Q04Record;
  if (envelope.schema !== SCHEMA) {
    throw new Error(`unexpected schema ${envelope.schema}`);
  }
  const packed = Buffer.from(envelope.payload, "base64");
  if (packed.length < 28) throw new Error("truncated encrypted payload");
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(packed.length - 16);
  const ct = packed.subarray(12, packed.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", KEY, iv);
  decipher.setAAD(Buffer.from(`${envelope.seq}|${envelope.pred}|${envelope.epoch}`));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  return { envelope, payload: JSON.parse(plain) as JournalEventPayload, digest };
}

export function encryptBlob(plain: Uint8Array, sha: string): Uint8Array {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", BLOB_KEY, iv);
  cipher.setAAD(Buffer.from(`blob|${sha}`));
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([iv, ct]);
}

export function decryptBlob(enc: Uint8Array, expectedSha: string): Uint8Array {
  const iv = enc.subarray(0, 12);
  const tag = enc.subarray(enc.length - 16);
  const ct = enc.subarray(12, enc.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", BLOB_KEY, iv);
  decipher.setAAD(Buffer.from(`blob|${expectedSha}`));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  const actualSha = sha256Hex(plain);
  if (actualSha !== expectedSha) {
    throw new Error(`blob digest mismatch: expected ${expectedSha}, got ${actualSha}`);
  }
  return plain;
}

// Secret redaction across strings and nested objects before writing to journal, cache, or export.
export function redactSecrets<T>(value: T, secrets: Record<string, string>): T {
  const entries = Object.entries(secrets).filter(([, v]) => v.length > 0);
  if (entries.length === 0) return value;
  const redactStr = (s: string): string => {
    let out = s;
    for (const [name, raw] of entries) {
      const placeholder = `{{${name}}}`;
      if (out.includes(raw)) out = out.split(raw).join(placeholder);
      const b64 = Buffer.from(raw, "utf8").toString("base64");
      if (out.includes(b64)) out = out.split(b64).join(placeholder);
      const urlEnc = encodeURIComponent(raw);
      if (urlEnc !== raw && out.includes(urlEnc)) out = out.split(urlEnc).join(placeholder);
    }
    return out;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactStr(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

export function scanBytesForSecret(buf: Uint8Array, secret: string): { found: boolean; encodings: string[] } {
  const variants: Array<[string, Buffer]> = [
    ["raw", Buffer.from(secret, "utf8")],
    ["base64", Buffer.from(Buffer.from(secret, "utf8").toString("base64"), "utf8")],
    ["hex", Buffer.from(Buffer.from(secret, "utf8").toString("hex"), "utf8")],
    ["urlencoded", Buffer.from(encodeURIComponent(secret), "utf8")],
  ];
  const hay = Buffer.from(buf);
  const encodings: string[] = [];
  for (const [name, needle] of variants) {
    if (needle.length > 0 && hay.includes(needle)) encodings.push(name);
  }
  return { found: encodings.length > 0, encodings };
}

function writeExclusiveAtomic(filePath: string, bytes: Uint8Array, durable = false): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const fd = openSync(filePath, "wx");
  try {
    writeSync(fd, bytes);
    if (durable) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeFileAtomic(filePath: string, bytes: Uint8Array): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, filePath);
}

export function createEmptyShowView(runId: string, stream: string): RunShowView {
  return {
    runId,
    stream,
    status: "running",
    tipSeq: 0,
    tipDigest: "genesis",
    startedAtMs: 0,
    endedAtMs: 0,
    durationMs: 0,
    eventCount: 0,
    stepCount: 0,
    pendingStepKeys: [],
    confirmedStepKeys: [],
    networkCount: 0,
    consoleErrors: 0,
    snapshotCount: 0,
    artifactCount: 0,
    blobRefs: [],
    ambiguities: [],
    timeline: [],
    confirmedSteps: [],
  };
}

export function foldRecordIntoView(view: RunShowView, rec: DecodedRecord): void {
  const { envelope, payload } = rec;
  if (view.startedAtMs === 0 || payload.tsMs < view.startedAtMs) view.startedAtMs = payload.tsMs;
  if (payload.tsMs > view.endedAtMs) view.endedAtMs = payload.tsMs;
  view.durationMs = Math.max(0, view.endedAtMs - view.startedAtMs);
  view.tipSeq = rec.seq;
  view.tipDigest = rec.digest;
  view.eventCount += 1;

  if (envelope.ref?.sha256 && envelope.ref.size !== undefined) {
    view.blobRefs.push({
      key: envelope.ref.key,
      sha256: envelope.ref.sha256,
      size: envelope.ref.size,
      contentType: envelope.ref.contentType ?? "application/octet-stream",
      kind: envelope.ref.blobKind ?? "artifact",
    });
  }

  if (envelope.prepare) {
    if (!view.pendingStepKeys.includes(envelope.prepare.key)) {
      view.pendingStepKeys.push(envelope.prepare.key);
    }
  }
  if (envelope.confirm) {
    const idx = view.pendingStepKeys.indexOf(envelope.confirm.key);
    if (idx >= 0) view.pendingStepKeys.splice(idx, 1);
    if (!view.confirmedStepKeys.includes(envelope.confirm.key)) {
      view.confirmedStepKeys.push(envelope.confirm.key);
    }
  }

  const offsetMs = Math.max(0, payload.tsMs - view.startedAtMs);

  switch (payload.eventType) {
    case "run.started":
      view.status = "running";
      view.timeline.push({ seq: rec.seq, offsetMs, summary: `run ${payload.runId} started` });
      break;
    case "session.opened":
      view.timeline.push({ seq: rec.seq, offsetMs, summary: payload.message ?? "session opened" });
      break;
    case "page.goto":
      view.timeline.push({ seq: rec.seq, offsetMs, summary: `goto ${payload.url ?? ""} ${payload.httpStatus ?? 200}` });
      break;
    case "step.confirmed":
    case "step.confirm_prepare": {
      const step = payload.confirmedStep ?? payload.step;
      if (step) {
        view.stepCount += 1;
        view.confirmedSteps.push(step);
        view.timeline.push({
          seq: rec.seq,
          offsetMs,
          summary: `step ${step.stepNo} click ${step.target.selector} [${step.target.role} "${step.target.label}"] confirmed`,
        });
        if (step.closeAlternative) {
          view.ambiguities.push({
            seq: rec.seq,
            stepNo: step.stepNo,
            note: `close alternative: ${step.closeAlternative.ref} ["${step.closeAlternative.label}"] scored ${step.closeAlternative.score} vs ${step.closeAlternative.chosenScore}`,
          });
        }
      }
      break;
    }
    case "network.request":
      view.networkCount += 1;
      break;
    case "console.entry":
      if (payload.level === "error") view.consoleErrors += 1;
      break;
    case "dom.snapshot":
      view.snapshotCount += 1;
      break;
    case "artifact.committed":
      view.artifactCount += 1;
      break;
    case "run.needs_human":
      view.status = "needs_human";
      view.timeline.push({ seq: rec.seq, offsetMs, summary: `needs_human: ${payload.message ?? ""}` });
      break;
    case "run.completed":
      view.status = "completed";
      view.timeline.push({ seq: rec.seq, offsetMs, summary: `run completed (${view.stepCount} steps)` });
      break;
    case "run.failed":
      view.status = "failed";
      view.timeline.push({ seq: rec.seq, offsetMs, summary: `run failed: ${payload.message ?? ""}` });
      break;
    default:
      break;
  }
}

export function formatShowOutput(view: RunShowView): string {
  const fmtOff = (ms: number) => {
    const s = ms / 1000;
    const mins = Math.floor(s / 60);
    const rem = (s - mins * 60).toFixed(1).padStart(4, "0");
    return `${String(mins).padStart(2, "0")}:${rem}`;
  };
  const lines: string[] = [];
  lines.push(
    `run ${view.runId} · ${view.status} · seq ${view.tipSeq} · ${view.stepCount} steps · pending ${view.pendingStepKeys.length}`,
  );
  const preview = view.timeline.slice(0, 12);
  for (const item of preview) {
    lines.push(`  ${fmtOff(item.offsetMs)}  [seq ${item.seq}] ${item.summary}`);
  }
  if (view.timeline.length > preview.length) {
    lines.push(`  ... (${view.timeline.length - preview.length} more timeline entries)`);
  }
  for (const amb of view.ambiguities.slice(0, 5)) {
    lines.push(`           ! step ${amb.stepNo}: ${amb.note}`);
  }
  lines.push(
    `evidence  ${view.eventCount} events · ${view.networkCount} requests · ${view.consoleErrors} console errors · ${view.snapshotCount} snapshots · ${view.artifactCount} artifacts`,
  );
  lines.push(`open      http://127.0.0.1:7317/r/${view.runId}`);
  return lines.join("\n");
}

// Local action cache entry derived strictly from canonical Q04 confirmed step records (zero second history).
export interface ActionCacheEntry {
  cacheKey: string;
  policyHash: string;
  browserBuild: string;
  profileRev: string;
  pagePath: string;
  stepNo: number;
  action: RecordedStepAction;
  sourceSeq: number;
  sourceDigest: string;
}

export function computeStepCacheKey(
  policyHash: string,
  browserBuild: string,
  profileRev: string,
  pagePath: string,
  stepNo: number,
): string {
  return sha256Hex(`${policyHash}|${browserBuild}|${profileRev}|${pagePath}|step:${stepNo}`);
}

export class CanonicalJournal {
  readonly rootDir: string;
  readonly stream: string;
  readonly streamDir: string;
  readonly blobDir: string;
  readonly segDir: string;
  readonly snapDir: string;
  readonly epoch: number;
  readonly inc: number;
  readonly writer: string;
  private tipSeq = 0;
  private tipDigest = "genesis";
  private runId: string;
  private secrets: Record<string, string>;
  // Buffered raw Q04 records for Alt A delta segment flush
  private segBufStartSeq = 1;
  private segBufStartPred = "genesis";
  private segBuf: string[] = [];
  // Live folded view for Alt B periodic snapshot emission
  private liveView: RunShowView;

  constructor(opts: {
    rootDir: string;
    stream: string;
    runId: string;
    epoch?: number;
    inc?: number;
    writer?: string;
    secrets?: Record<string, string>;
  }) {
    this.rootDir = opts.rootDir;
    this.stream = opts.stream;
    this.runId = opts.runId;
    this.streamDir = join(opts.rootDir, opts.stream);
    this.blobDir = join(opts.rootDir, "blobs");
    this.segDir = join(this.streamDir, "segments");
    this.snapDir = join(this.streamDir, "snapshots");
    this.epoch = opts.epoch ?? 1;
    this.inc = opts.inc ?? 1;
    this.writer = opts.writer ?? `w-${process.pid}`;
    this.secrets = opts.secrets ?? {};
    this.liveView = createEmptyShowView(this.runId, this.stream);
    mkdirSync(this.streamDir, { recursive: true });
    mkdirSync(this.blobDir, { recursive: true });
  }

  getTip(): { seq: number; digest: string } {
    return { seq: this.tipSeq, digest: this.tipDigest };
  }

  putBlob(plain: Uint8Array, contentType: string, blobKind: Q04BlobRef["kind"]): Q04BlobRef {
    // Redact text blobs before encrypting so secrets never persist even inside blobs.
    let bytes = plain;
    if (contentType.startsWith("text/") || contentType.includes("json") || contentType.includes("html")) {
      const redacted = redactSecrets(new TextDecoder().decode(plain), this.secrets);
      bytes = new TextEncoder().encode(redacted);
    }
    const sha = sha256Hex(bytes);
    const key = `blobs/${sha}`;
    const fullPath = join(this.rootDir, key);
    if (!existsSync(fullPath)) {
      const enc = encryptBlob(bytes, sha);
      try {
        writeExclusiveAtomic(fullPath, enc, false);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    return { key, sha256: sha, size: bytes.length, contentType, kind: blobKind };
  }

  readBlob(ref: { key: string; sha256: string }): Uint8Array {
    const enc = readFileSync(join(this.rootDir, ref.key));
    return decryptBlob(enc, ref.sha256);
  }

  append(
    kind: Q04Kind,
    payload: JournalEventPayload,
    opts?: {
      prepare?: Q04Record["prepare"];
      confirm?: Q04Record["confirm"];
      ref?: Q04Record["ref"];
      durable?: boolean;
      emitDeltaSegments?: boolean;
      emitSnapshots?: boolean;
      segmentSize?: number;
      snapshotInterval?: number;
    },
  ): DecodedRecord {
    const seq = this.tipSeq + 1;
    const pred = this.tipDigest;
    const redactedPayload = redactSecrets(payload, this.secrets);
    const bytes = encodeQ04Record(
      {
        seq,
        pred,
        epoch: this.epoch,
        inc: this.inc,
        writer: this.writer,
        kind,
        ...(opts?.prepare ? { prepare: opts.prepare } : {}),
        ...(opts?.confirm ? { confirm: opts.confirm } : {}),
        ...(opts?.ref ? { ref: opts.ref } : {}),
      },
      redactedPayload,
    );
    const filePath = join(this.streamDir, slotName(seq));
    writeExclusiveAtomic(filePath, bytes, opts?.durable ?? false);

    const decoded = decodeQ04Record(bytes);
    const rec: DecodedRecord = {
      seq,
      digest: decoded.digest,
      rawBytes: bytes,
      envelope: decoded.envelope,
      payload: decoded.payload,
    };
    this.tipSeq = seq;
    this.tipDigest = decoded.digest;
    foldRecordIntoView(this.liveView, rec);

    if (opts?.emitDeltaSegments) {
      if (this.segBuf.length === 0) {
        this.segBufStartSeq = seq;
        this.segBufStartPred = pred;
      }
      this.segBuf.push(new TextDecoder().decode(bytes));
      const segSize = opts.segmentSize ?? SEGMENT_SIZE;
      if (this.segBuf.length >= segSize) {
        this.flushDeltaSegment();
      }
    }

    if (opts?.emitSnapshots) {
      const snapInterval = opts.snapshotInterval ?? SNAPSHOT_INTERVAL;
      if (seq % snapInterval === 0) {
        this.writeSnapshot();
      }
    }

    return rec;
  }

  flushDeltaSegment(): string | null {
    if (this.segBuf.length === 0) return null;
    mkdirSync(this.segDir, { recursive: true });
    const startSeq = this.segBufStartSeq;
    const endSeq = startSeq + this.segBuf.length - 1;
    const seg: DeltaSegmentFile = {
      schema: "belljar.delta-seg/1",
      stream: this.stream,
      startSeq,
      endSeq,
      startPred: this.segBufStartPred,
      endDigest: this.tipDigest,
      records: this.segBuf,
    };
    const fileName = `${slotName(startSeq)}-${slotName(endSeq)}.seg`;
    const filePath = join(this.segDir, fileName);
    writeExclusiveAtomic(filePath, new TextEncoder().encode(JSON.stringify(seg)));
    this.segBuf = [];
    this.segBufStartSeq = endSeq + 1;
    this.segBufStartPred = this.tipDigest;
    return filePath;
  }

  writeSnapshot(): string {
    mkdirSync(this.snapDir, { recursive: true });
    const atSeq = this.tipSeq;
    const atDigest = this.tipDigest;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", KEY, iv);
    cipher.setAAD(Buffer.from(`snap|${atSeq}|${atDigest}|${this.epoch}`));
    const ct = Buffer.concat([cipher.update(JSON.stringify(this.liveView), "utf8"), cipher.final(), cipher.getAuthTag()]);
    const env: SnapshotEnvelope = {
      schema: "belljar.snapshot/1",
      stream: this.stream,
      atSeq,
      atDigest,
      epoch: this.epoch,
      payload: Buffer.concat([iv, ct]).toString("base64"),
    };
    const filePath = join(this.snapDir, `${slotName(atSeq)}.snap`);
    writeFileAtomic(filePath, new TextEncoder().encode(JSON.stringify(env)));
    return filePath;
  }
}

export type ReadMode = "raw-q04" | "cursor-delta" | "snapshot-cursor";

function listNumericRecordFiles(streamDir: string): number[] {
  if (!existsSync(streamDir)) return [];
  return readdirSync(streamDir)
    .filter((f) => /^\d{12}$/.test(f))
    .map((f) => Number(f))
    .sort((a, b) => a - b);
}

interface SegmentIndexEntry {
  file: string;
  startSeq: number;
  endSeq: number;
}

function listDeltaSegments(streamDir: string): SegmentIndexEntry[] {
  const segDir = join(streamDir, "segments");
  if (!existsSync(segDir)) return [];
  const entries: SegmentIndexEntry[] = [];
  for (const file of readdirSync(segDir)) {
    const m = /^(\d{12})-(\d{12})\.seg$/.exec(file);
    if (m) entries.push({ file: join(segDir, file), startSeq: Number(m[1]), endSeq: Number(m[2]) });
  }
  return entries.sort((a, b) => a.startSeq - b.startSeq);
}

function listSnapshots(streamDir: string): Array<{ file: string; atSeq: number }> {
  const snapDir = join(streamDir, "snapshots");
  if (!existsSync(snapDir)) return [];
  const entries: Array<{ file: string; atSeq: number }> = [];
  for (const file of readdirSync(snapDir)) {
    const m = /^(\d{12})\.snap$/.exec(file);
    if (m) entries.push({ file: join(snapDir, file), atSeq: Number(m[1]) });
  }
  return entries.sort((a, b) => a.atSeq - b.atSeq);
}

function decodeSnapshotFile(file: string, streamDir: string, metrics: ReadMetrics): RunShowView {
  const raw = readFileSync(file);
  metrics.fileReads += 1;
  metrics.bytesRead += raw.length;
  metrics.snapshotsRead += 1;
  const env = JSON.parse(new TextDecoder().decode(raw)) as SnapshotEnvelope;
  if (env.schema !== "belljar.snapshot/1") throw new Error(`bad snapshot schema ${env.schema}`);
  // Anchor check against canonical Q04 record at `atSeq` so snapshot can NEVER diverge into a second truth.
  if (env.atSeq > 0) {
    const anchorPath = join(streamDir, slotName(env.atSeq));
    if (!existsSync(anchorPath)) {
      throw new JournalGapError(env.atSeq, "snapshot anchor record missing from canonical Q04 stream");
    }
    const anchorBytes = readFileSync(anchorPath);
    metrics.fileReads += 1;
    metrics.bytesRead += anchorBytes.length;
    const anchorDigest = sha256Hex(anchorBytes);
    if (anchorDigest !== env.atDigest) {
      throw new Error(`snapshot anchor digest mismatch at seq ${env.atSeq}`);
    }
  }
  const packed = Buffer.from(env.payload, "base64");
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(packed.length - 16);
  const ct = packed.subarray(12, packed.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", KEY, iv);
  decipher.setAAD(Buffer.from(`snap|${env.atSeq}|${env.atDigest}|${env.epoch}`));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  return JSON.parse(plain) as RunShowView;
}

// Read contiguous verified records starting after `afterSeq` using the selected mode.
// Strictly enforces Q04 predecessor hash chain and throws JournalGapError on any gap.
export function readJournalCursor(
  rootDir: string,
  stream: string,
  mode: ReadMode,
  afterSeq = 0,
  expectedPred?: string,
  limit?: number,
): { records: DecodedRecord[]; nextCursor: number; lastDigest: string; metrics: ReadMetrics } {
  const streamDir = join(rootDir, stream);
  const metrics: ReadMetrics = {
    fileReads: 0,
    bytesRead: 0,
    recordsDecoded: 0,
    segmentsRead: 0,
    snapshotsRead: 0,
    tailRecordsRead: 0,
  };
  const records: DecodedRecord[] = [];
  let expectedSeq = afterSeq + 1;
  let pred = afterSeq === 0 ? "genesis" : (expectedPred ?? "");
  const maxSeqNeeded = limit !== undefined ? afterSeq + limit : Number.POSITIVE_INFINITY;

  // If resuming mid-stream without caller-supplied expectedPred, fetch record at `afterSeq` once to anchor chain.
  if (afterSeq > 0 && !pred) {
    const prevPath = join(streamDir, slotName(afterSeq));
    if (!existsSync(prevPath)) throw new JournalGapError(afterSeq, "cursor anchor record absent");
    const prevRaw = readFileSync(prevPath);
    metrics.fileReads += 1;
    metrics.bytesRead += prevRaw.length;
    pred = sha256Hex(prevRaw);
  }

  const pushVerified = (rawBytes: Uint8Array, isTail: boolean) => {
    const dec = decodeQ04Record(rawBytes);
    metrics.recordsDecoded += 1;
    if (isTail) metrics.tailRecordsRead += 1;
    if (dec.envelope.seq !== expectedSeq) {
      throw new JournalGapError(expectedSeq, `got seq ${dec.envelope.seq}`);
    }
    if (dec.envelope.pred !== pred) {
      throw new JournalGapError(expectedSeq, `pred mismatch: expected ${pred.slice(0, 12)}, got ${dec.envelope.pred.slice(0, 12)}`);
    }
    pred = dec.digest;
    expectedSeq += 1;
    records.push({
      seq: dec.envelope.seq,
      digest: dec.digest,
      rawBytes,
      envelope: dec.envelope,
      payload: dec.payload,
    });
  };

  let coveredThrough = afterSeq;

  if (mode === "cursor-delta") {
    const segs = listDeltaSegments(streamDir);
    for (const s of segs) {
      if (s.endSeq < expectedSeq) continue;
      if (expectedSeq > maxSeqNeeded) break;
      if (s.startSeq > expectedSeq) {
        // Fill gap before segment from individual Q04 files (or detect actual gap).
        for (let q = expectedSeq; q < s.startSeq && q <= maxSeqNeeded; q++) {
          const p = join(streamDir, slotName(q));
          if (!existsSync(p)) throw new JournalGapError(q, "missing Q04 record before delta segment");
          const raw = readFileSync(p);
          metrics.fileReads += 1;
          metrics.bytesRead += raw.length;
          pushVerified(raw, true);
        }
      }
      if (expectedSeq > maxSeqNeeded) break;
      const segRaw = readFileSync(s.file);
      metrics.fileReads += 1;
      metrics.bytesRead += segRaw.length;
      metrics.segmentsRead += 1;
      const parsed = JSON.parse(new TextDecoder().decode(segRaw)) as DeltaSegmentFile;
      if (parsed.startSeq !== s.startSeq || parsed.endSeq !== s.endSeq) {
        throw new JournalGapError(expectedSeq, "delta segment range header mismatch");
      }
      const enc = new TextEncoder();
      for (let i = 0; i < parsed.records.length; i++) {
        const recSeq = parsed.startSeq + i;
        if (recSeq < expectedSeq) continue;
        if (recSeq > maxSeqNeeded) break;
        pushVerified(enc.encode(parsed.records[i]), false);
      }
      coveredThrough = expectedSeq - 1;
    }
  }

  // Read remaining individual Q04 records after coveredThrough (all records for raw-q04 & snapshot-cursor).
  const allSeqs = listNumericRecordFiles(streamDir);
  const maxPresent = allSeqs.length > 0 ? allSeqs[allSeqs.length - 1] : 0;
  const endTarget = Math.min(maxPresent, maxSeqNeeded);
  for (let seq = Math.max(expectedSeq, coveredThrough + 1); seq <= endTarget; seq++) {
    const p = join(streamDir, slotName(seq));
    if (!existsSync(p)) throw new JournalGapError(seq, "missing canonical Q04 record");
    const raw = readFileSync(p);
    metrics.fileReads += 1;
    metrics.bytesRead += raw.length;
    pushVerified(raw, true);
  }

  return {
    records,
    nextCursor: expectedSeq - 1,
    lastDigest: pred,
    metrics,
  };
}

// Materialize the `runs show` view using the selected mode.
export function loadShowView(
  rootDir: string,
  stream: string,
  runId: string,
  mode: ReadMode,
): { view: RunShowView; metrics: ReadMetrics } {
  const streamDir = join(rootDir, stream);
  if (mode === "snapshot-cursor") {
    const snaps = listSnapshots(streamDir);
    if (snaps.length > 0) {
      const latest = snaps[snaps.length - 1];
      const snapMetrics: ReadMetrics = {
        fileReads: 0,
        bytesRead: 0,
        recordsDecoded: 0,
        segmentsRead: 0,
        snapshotsRead: 0,
        tailRecordsRead: 0,
      };
      const view = decodeSnapshotFile(latest.file, streamDir, snapMetrics);
      const tail = readJournalCursor(rootDir, stream, "raw-q04", view.tipSeq, view.tipDigest);
      for (const r of tail.records) foldRecordIntoView(view, r);
      return {
        view,
        metrics: {
          fileReads: snapMetrics.fileReads + tail.metrics.fileReads,
          bytesRead: snapMetrics.bytesRead + tail.metrics.bytesRead,
          recordsDecoded: tail.metrics.recordsDecoded,
          segmentsRead: 0,
          snapshotsRead: snapMetrics.snapshotsRead,
          tailRecordsRead: tail.metrics.tailRecordsRead,
        },
      };
    }
  }
  const { records, metrics } = readJournalCursor(rootDir, stream, mode, 0);
  const view = createEmptyShowView(runId, stream);
  for (const r of records) foldRecordIntoView(view, r);
  return { view, metrics };
}

// Build local action cache purely from canonical Q04 journal (no second history).
export function buildActionCacheFromJournal(
  rootDir: string,
  stream: string,
  runId: string,
  mode: ReadMode,
): { cache: Map<string, ActionCacheEntry>; metrics: ReadMetrics } {
  if (mode === "snapshot-cursor") {
    const { view, metrics } = loadShowView(rootDir, stream, runId, "snapshot-cursor");
    const cache = new Map<string, ActionCacheEntry>();
    for (const step of view.confirmedSteps) {
      const key = computeStepCacheKey(step.policyHash, step.browserBuild, step.profileRev, step.pagePath, step.stepNo);
      cache.set(key, {
        cacheKey: key,
        policyHash: step.policyHash,
        browserBuild: step.browserBuild,
        profileRev: step.profileRev,
        pagePath: step.pagePath,
        stepNo: step.stepNo,
        action: step,
        sourceSeq: view.tipSeq,
        sourceDigest: view.tipDigest,
      });
    }
    return { cache, metrics };
  }
  const { records, metrics } = readJournalCursor(rootDir, stream, mode, 0);
  const cache = new Map<string, ActionCacheEntry>();
  for (const rec of records) {
    if (rec.payload.eventType === "step.confirmed" || rec.payload.eventType === "step.confirm_prepare") {
      const step = rec.payload.confirmedStep ?? rec.payload.step;
      if (!step) continue;
      const key = computeStepCacheKey(step.policyHash, step.browserBuild, step.profileRev, step.pagePath, step.stepNo);
      cache.set(key, {
        cacheKey: key,
        policyHash: step.policyHash,
        browserBuild: step.browserBuild,
        profileRev: step.profileRev,
        pagePath: step.pagePath,
        stepNo: step.stepNo,
        action: step,
        sourceSeq: rec.seq,
        sourceDigest: rec.digest,
      });
    }
  }
  return { cache, metrics };
}

// Sign exact raw UTF-8 webhook body bytes with HMAC-SHA256 over `${timestamp}.${rawBodyBytes}`.
export function signWebhookRawBytes(rawBody: Uint8Array, timestampSec: number, secret: string): string {
  const prefix = Buffer.from(`${timestampSec}.`, "utf8");
  const signed = Buffer.concat([prefix, Buffer.from(rawBody)]);
  const hex = createHmac("sha256", Buffer.from(secret, "utf8")).update(signed).digest("hex");
  return `v1=${hex}`;
}

export function deterministicWebhookEventId(runId: string, seq: number): string {
  return `ev_${runId}_${String(seq).padStart(8, "0")}`;
}

export function deleteDerivativeViews(rootDir: string, stream: string): void {
  rmSync(join(rootDir, stream, "segments"), { recursive: true, force: true });
  rmSync(join(rootDir, stream, "snapshots"), { recursive: true, force: true });
}
