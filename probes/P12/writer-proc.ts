// SPDX-License-Identifier: Apache-2.0
// P12 standalone binary media writer process & BJM1 immutable segment format.
// Runs in either:
//   --mode per-session : dedicated writer process owned by one session (Alt A)
//   --mode shared      : single shared bounded host media writer for N sessions (Alt B)
// Optional:
//   --live-h264        : live ffmpeg H.264 re-encoding ablation (libx264 ultrafast or videotoolbox)
//
// Wire protocol over Unix Domain Socket (zero JSON, zero base64):
//   [u32BE totalLen][u8 type][payload...]
//   type 1 = FRAME : [u16 sidLen][sid utf8][u8 tabIdx][u32 frameSeq][f64 chromeTsMs][f64 hostWallMs][f64 hostMonoMs][raw JPEG bytes]
//   type 2 = EVENT : [u16 sidLen][sid utf8][u8 tabIdx][u32 eventSeq][f64 hostWallMs][f64 hostMonoMs][u16 kindLen][kind utf8]
//   type 3 = GAP   : [u16 sidLen][sid utf8][u8 tabIdx][f64 startWallMs][f64 endWallMs][u32 dropped][u16 reasonLen][reason utf8]
//   type 4 = FLUSH : [u16 sidLen][sid utf8][u8 closeFlag] -> replies with [u32BE len][u8 0x81][u32 segSeq][u32 framesCommitted]
//
// On-disk immutable segment format (BJM1):
//   <outDir>/<sessionId>/seg-<seq:06>.bjm1  (written to .tmp, fsynced, atomically renamed)
//   [4B "BJM1"][u32 segSeq][f64 startWallMs][f64 endWallMs][u32 recCount][u8 closedFlag][records...][32B sha256 over all preceding bytes]

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";

export const BJM1_MAGIC = Buffer.from("BJM1", "ascii");
export const MSG_FRAME = 1;
export const MSG_EVENT = 2;
export const MSG_GAP = 3;
export const MSG_FLUSH = 4;
export const MSG_FLUSH_ACK = 0x81;

export const REC_FRAME = 1;
export const REC_EVENT = 2;
export const REC_GAP = 3;

export interface SegmentFrameRecord {
  readonly type: "frame";
  readonly tabIdx: number;
  readonly frameSeq: number;
  readonly chromeTsMs: number;
  readonly hostWallMs: number;
  readonly hostMonoMs: number;
  readonly jpeg: Uint8Array;
}

export interface SegmentEventRecord {
  readonly type: "event";
  readonly tabIdx: number;
  readonly eventSeq: number;
  readonly hostWallMs: number;
  readonly hostMonoMs: number;
  readonly kind: string;
}

export interface SegmentGapRecord {
  readonly type: "gap";
  readonly tabIdx: number;
  readonly startWallMs: number;
  readonly endWallMs: number;
  readonly droppedFrames: number;
  readonly reason: string;
}

export type SegmentRecord = SegmentFrameRecord | SegmentEventRecord | SegmentGapRecord;

export interface ParsedSegment {
  readonly path: string;
  readonly segSeq: number;
  readonly startWallMs: number;
  readonly endWallMs: number;
  readonly closed: boolean;
  readonly sha256Hex: string;
  readonly records: SegmentRecord[];
}

export function encodeWireFrame(
  sessionId: string,
  tabIdx: number,
  frameSeq: number,
  chromeTsMs: number,
  hostWallMs: number,
  hostMonoMs: number,
  jpeg: Uint8Array,
): Buffer {
  const sidBuf = Buffer.from(sessionId, "utf8");
  const payloadLen = 1 + 2 + sidBuf.length + 1 + 4 + 8 + 8 + 8 + jpeg.byteLength;
  const out = Buffer.allocUnsafe(4 + payloadLen);
  let o = 0;
  out.writeUInt32BE(payloadLen, o);
  o += 4;
  out.writeUInt8(MSG_FRAME, o);
  o += 1;
  out.writeUInt16BE(sidBuf.length, o);
  o += 2;
  sidBuf.copy(out, o);
  o += sidBuf.length;
  out.writeUInt8(tabIdx, o);
  o += 1;
  out.writeUInt32BE(frameSeq, o);
  o += 4;
  out.writeDoubleBE(chromeTsMs, o);
  o += 8;
  out.writeDoubleBE(hostWallMs, o);
  o += 8;
  out.writeDoubleBE(hostMonoMs, o);
  o += 8;
  out.set(jpeg, o);
  return out;
}

export function encodeWireEvent(
  sessionId: string,
  tabIdx: number,
  eventSeq: number,
  hostWallMs: number,
  hostMonoMs: number,
  kind: string,
): Buffer {
  const sidBuf = Buffer.from(sessionId, "utf8");
  const kindBuf = Buffer.from(kind, "utf8");
  const payloadLen = 1 + 2 + sidBuf.length + 1 + 4 + 8 + 8 + 2 + kindBuf.length;
  const out = Buffer.allocUnsafe(4 + payloadLen);
  let o = 0;
  out.writeUInt32BE(payloadLen, o);
  o += 4;
  out.writeUInt8(MSG_EVENT, o);
  o += 1;
  out.writeUInt16BE(sidBuf.length, o);
  o += 2;
  sidBuf.copy(out, o);
  o += sidBuf.length;
  out.writeUInt8(tabIdx, o);
  o += 1;
  out.writeUInt32BE(eventSeq, o);
  o += 4;
  out.writeDoubleBE(hostWallMs, o);
  o += 8;
  out.writeDoubleBE(hostMonoMs, o);
  o += 8;
  out.writeUInt16BE(kindBuf.length, o);
  o += 2;
  kindBuf.copy(out, o);
  return out;
}

export function encodeWireGap(
  sessionId: string,
  tabIdx: number,
  startWallMs: number,
  endWallMs: number,
  droppedFrames: number,
  reason: string,
): Buffer {
  const sidBuf = Buffer.from(sessionId, "utf8");
  const reasonBuf = Buffer.from(reason, "utf8");
  const payloadLen = 1 + 2 + sidBuf.length + 1 + 8 + 8 + 4 + 2 + reasonBuf.length;
  const out = Buffer.allocUnsafe(4 + payloadLen);
  let o = 0;
  out.writeUInt32BE(payloadLen, o);
  o += 4;
  out.writeUInt8(MSG_GAP, o);
  o += 1;
  out.writeUInt16BE(sidBuf.length, o);
  o += 2;
  sidBuf.copy(out, o);
  o += sidBuf.length;
  out.writeUInt8(tabIdx, o);
  o += 1;
  out.writeDoubleBE(startWallMs, o);
  o += 8;
  out.writeDoubleBE(endWallMs, o);
  o += 8;
  out.writeUInt32BE(droppedFrames, o);
  o += 4;
  out.writeUInt16BE(reasonBuf.length, o);
  o += 2;
  reasonBuf.copy(out, o);
  return out;
}

export function encodeWireFlush(sessionId: string, closeFlag: boolean): Buffer {
  const sidBuf = Buffer.from(sessionId, "utf8");
  const payloadLen = 1 + 2 + sidBuf.length + 1;
  const out = Buffer.allocUnsafe(4 + payloadLen);
  let o = 0;
  out.writeUInt32BE(payloadLen, o);
  o += 4;
  out.writeUInt8(MSG_FLUSH, o);
  o += 1;
  out.writeUInt16BE(sidBuf.length, o);
  o += 2;
  sidBuf.copy(out, o);
  o += sidBuf.length;
  out.writeUInt8(closeFlag ? 1 : 0, o);
  return out;
}

export function serializeSegment(
  segSeq: number,
  records: readonly SegmentRecord[],
  closed: boolean,
): { bytes: Buffer; sha256Hex: string; startWallMs: number; endWallMs: number } {
  let startWallMs = Number.POSITIVE_INFINITY;
  let endWallMs = 0;
  const encodedRecs: Buffer[] = [];
  for (const r of records) {
    if (r.type === "frame") {
      if (r.hostWallMs < startWallMs) startWallMs = r.hostWallMs;
      if (r.hostWallMs > endWallMs) endWallMs = r.hostWallMs;
      const b = Buffer.allocUnsafe(1 + 1 + 4 + 8 + 8 + 8 + 4 + r.jpeg.byteLength);
      let o = 0;
      b.writeUInt8(REC_FRAME, o);
      o += 1;
      b.writeUInt8(r.tabIdx, o);
      o += 1;
      b.writeUInt32BE(r.frameSeq, o);
      o += 4;
      b.writeDoubleBE(r.chromeTsMs, o);
      o += 8;
      b.writeDoubleBE(r.hostWallMs, o);
      o += 8;
      b.writeDoubleBE(r.hostMonoMs, o);
      o += 8;
      b.writeUInt32BE(r.jpeg.byteLength, o);
      o += 4;
      b.set(r.jpeg, o);
      encodedRecs.push(b);
    } else if (r.type === "event") {
      if (r.hostWallMs < startWallMs) startWallMs = r.hostWallMs;
      if (r.hostWallMs > endWallMs) endWallMs = r.hostWallMs;
      const kb = Buffer.from(r.kind, "utf8");
      const b = Buffer.allocUnsafe(1 + 1 + 4 + 8 + 8 + 2 + kb.length);
      let o = 0;
      b.writeUInt8(REC_EVENT, o);
      o += 1;
      b.writeUInt8(r.tabIdx, o);
      o += 1;
      b.writeUInt32BE(r.eventSeq, o);
      o += 4;
      b.writeDoubleBE(r.hostWallMs, o);
      o += 8;
      b.writeDoubleBE(r.hostMonoMs, o);
      o += 8;
      b.writeUInt16BE(kb.length, o);
      o += 2;
      kb.copy(b, o);
      encodedRecs.push(b);
    } else {
      if (r.startWallMs < startWallMs) startWallMs = r.startWallMs;
      if (r.endWallMs > endWallMs) endWallMs = r.endWallMs;
      const rb = Buffer.from(r.reason, "utf8");
      const b = Buffer.allocUnsafe(1 + 1 + 8 + 8 + 4 + 2 + rb.length);
      let o = 0;
      b.writeUInt8(REC_GAP, o);
      o += 1;
      b.writeUInt8(r.tabIdx, o);
      o += 1;
      b.writeDoubleBE(r.startWallMs, o);
      o += 8;
      b.writeDoubleBE(r.endWallMs, o);
      o += 8;
      b.writeUInt32BE(r.droppedFrames, o);
      o += 4;
      b.writeUInt16BE(rb.length, o);
      o += 2;
      rb.copy(b, o);
      encodedRecs.push(b);
    }
  }
  if (!Number.isFinite(startWallMs)) startWallMs = Date.now();
  if (endWallMs === 0) endWallMs = startWallMs;

  const header = Buffer.allocUnsafe(4 + 4 + 8 + 8 + 4 + 1);
  let o = 0;
  BJM1_MAGIC.copy(header, o);
  o += 4;
  header.writeUInt32BE(segSeq, o);
  o += 4;
  header.writeDoubleBE(startWallMs, o);
  o += 8;
  header.writeDoubleBE(endWallMs, o);
  o += 8;
  header.writeUInt32BE(encodedRecs.length, o);
  o += 4;
  header.writeUInt8(closed ? 1 : 0, o);

  const body = Buffer.concat([header, ...encodedRecs]);
  const digest = createHash("sha256").update(body).digest();
  const bytes = Buffer.concat([body, digest]);
  return { bytes, sha256Hex: digest.toString("hex"), startWallMs, endWallMs };
}

export function parseSegmentFile(filePath: string): ParsedSegment {
  const buf = readFileSync(filePath);
  if (buf.length < 4 + 4 + 8 + 8 + 4 + 1 + 32) {
    throw new Error(`Segment truncated: ${filePath} (${buf.length} B)`);
  }
  const body = buf.subarray(0, buf.length - 32);
  const storedDigest = buf.subarray(buf.length - 32);
  const actualDigest = createHash("sha256").update(body).digest();
  if (!storedDigest.equals(actualDigest)) {
    throw new Error(`Segment SHA-256 mismatch: ${filePath}`);
  }
  if (!body.subarray(0, 4).equals(BJM1_MAGIC)) {
    throw new Error(`Segment bad magic: ${filePath}`);
  }
  let o = 4;
  const segSeq = body.readUInt32BE(o);
  o += 4;
  const startWallMs = body.readDoubleBE(o);
  o += 8;
  const endWallMs = body.readDoubleBE(o);
  o += 8;
  const recCount = body.readUInt32BE(o);
  o += 4;
  const closed = body.readUInt8(o) === 1;
  o += 1;

  const records: SegmentRecord[] = [];
  for (let i = 0; i < recCount; i++) {
    const type = body.readUInt8(o);
    o += 1;
    if (type === REC_FRAME) {
      const tabIdx = body.readUInt8(o);
      o += 1;
      const frameSeq = body.readUInt32BE(o);
      o += 4;
      const chromeTsMs = body.readDoubleBE(o);
      o += 8;
      const hostWallMs = body.readDoubleBE(o);
      o += 8;
      const hostMonoMs = body.readDoubleBE(o);
      o += 8;
      const jpegLen = body.readUInt32BE(o);
      o += 4;
      const jpeg = new Uint8Array(body.subarray(o, o + jpegLen));
      o += jpegLen;
      records.push({ type: "frame", tabIdx, frameSeq, chromeTsMs, hostWallMs, hostMonoMs, jpeg });
    } else if (type === REC_EVENT) {
      const tabIdx = body.readUInt8(o);
      o += 1;
      const eventSeq = body.readUInt32BE(o);
      o += 4;
      const hostWallMs = body.readDoubleBE(o);
      o += 8;
      const hostMonoMs = body.readDoubleBE(o);
      o += 8;
      const kindLen = body.readUInt16BE(o);
      o += 2;
      const kind = body.subarray(o, o + kindLen).toString("utf8");
      o += kindLen;
      records.push({ type: "event", tabIdx, eventSeq, hostWallMs, hostMonoMs, kind });
    } else if (type === REC_GAP) {
      const tabIdx = body.readUInt8(o);
      o += 1;
      const sMs = body.readDoubleBE(o);
      o += 8;
      const eMs = body.readDoubleBE(o);
      o += 8;
      const droppedFrames = body.readUInt32BE(o);
      o += 4;
      const reasonLen = body.readUInt16BE(o);
      o += 2;
      const reason = body.subarray(o, o + reasonLen).toString("utf8");
      o += reasonLen;
      records.push({ type: "gap", tabIdx, startWallMs: sMs, endWallMs: eMs, droppedFrames, reason });
    } else {
      throw new Error(`Unknown segment record type ${type} in ${filePath}`);
    }
  }
  return { path: filePath, segSeq, startWallMs, endWallMs, closed, sha256Hex: actualDigest.toString("hex"), records };
}

export function loadCommittedSegments(sessionDir: string): {
  segments: ParsedSegment[];
  orphanedTmpFiles: string[];
} {
  if (!existsSync(sessionDir)) return { segments: [], orphanedTmpFiles: [] };
  const entries = readdirSync(sessionDir).sort();
  const segments: ParsedSegment[] = [];
  const orphanedTmpFiles: string[] = [];
  for (const name of entries) {
    const full = join(sessionDir, name);
    if (name.endsWith(".tmp")) {
      orphanedTmpFiles.push(full);
      continue;
    }
    if (!name.endsWith(".bjm1")) continue;
    segments.push(parseSegmentFile(full));
  }
  segments.sort((a, b) => a.segSeq - b.segSeq);
  return { segments, orphanedTmpFiles };
}

function writeAtomicSync(targetPath: string, data: Buffer): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    let written = 0;
    while (written < data.length) {
      written += writeSync(fd, data, written, data.length - written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, targetPath);
}

interface SessionBuffer {
  readonly sessionId: string;
  segSeq: number;
  records: SegmentRecord[];
  bufferedBytes: number;
  bufferedFrames: number;
  droppedFramesTotal: number;
  lastFlushAt: number;
  ffmpeg?: ChildProcess;
}

/**
 * In-process bounded segment writer (used both by standalone writer-proc.ts and optional in-owner mode).
 */
export class BoundedMediaWriter {
  private readonly sessions = new Map<string, SessionBuffer>();
  private readonly flushTimer: ReturnType<typeof setInterval>;
  private readonly maxSessionBytes: number;
  private readonly maxSessionFrames: number;
  private readonly flushIntervalMs: number;
  private readonly liveH264Codec: "none" | "libx264" | "h264_videotoolbox";
  readonly outDir: string;

  constructor(opts: {
    outDir: string;
    flushIntervalMs?: number;
    maxSessionBytes?: number;
    maxSessionFrames?: number;
    liveH264Codec?: "none" | "libx264" | "h264_videotoolbox";
  }) {
    this.outDir = opts.outDir;
    this.flushIntervalMs = opts.flushIntervalMs ?? 2_000;
    this.maxSessionBytes = opts.maxSessionBytes ?? 4 * 1024 * 1024;
    this.maxSessionFrames = opts.maxSessionFrames ?? 48;
    this.liveH264Codec = opts.liveH264Codec ?? "none";
    mkdirSync(this.outDir, { recursive: true });
    this.flushTimer = setInterval(() => this.flushDue(), Math.min(500, Math.floor(this.flushIntervalMs / 2)));
  }

  private getSession(sessionId: string): SessionBuffer {
    let s = this.sessions.get(sessionId);
    if (!s) {
      const sDir = join(this.outDir, sessionId);
      mkdirSync(sDir, { recursive: true });
      // Resume seq from existing segments if writer restarted for an ongoing session
      let nextSeq = 1;
      for (const name of readdirSync(sDir)) {
        const m = /^seg-(\d+)\.bjm1$/.exec(name);
        if (m) nextSeq = Math.max(nextSeq, Number(m[1]) + 1);
      }
      s = {
        sessionId,
        segSeq: nextSeq,
        records: [],
        bufferedBytes: 0,
        bufferedFrames: 0,
        droppedFramesTotal: 0,
        lastFlushAt: performance.now(),
      };
      if (this.liveH264Codec !== "none") {
        const mp4Path = join(sDir, `live-${this.liveH264Codec}.mp4`);
        const codecArgs =
          this.liveH264Codec === "h264_videotoolbox"
            ? ["-c:v", "h264_videotoolbox", "-b:v", "1500k", "-realtime", "1"]
            : ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "28"];
        s.ffmpeg = spawn(
          "ffmpeg",
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "-framerate",
            "15",
            "-i",
            "pipe:0",
            "-vf",
            "pad=ceil(iw/2)*2:ceil(ih/2)*2",
            ...codecArgs,
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof",
            mp4Path,
          ],
          { stdio: ["pipe", "ignore", "ignore"] },
        );
        s.ffmpeg.stdin?.on("error", () => {});
      }
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  pushFrame(sessionId: string, rec: SegmentFrameRecord): void {
    const s = this.getSession(sessionId);
    // Bounded ring: evict oldest frame(s) and emit explicit GAP record when over cap
    let evicted = 0;
    let firstEvictedWall = 0;
    let lastEvictedWall = 0;
    let evictedTab = rec.tabIdx;
    while (
      (s.bufferedBytes + rec.jpeg.byteLength > this.maxSessionBytes || s.bufferedFrames >= this.maxSessionFrames) &&
      s.bufferedFrames > 0
    ) {
      const idx = s.records.findIndex((r) => r.type === "frame");
      if (idx === -1) break;
      const old = s.records[idx] as SegmentFrameRecord;
      s.records.splice(idx, 1);
      s.bufferedBytes -= old.jpeg.byteLength;
      s.bufferedFrames -= 1;
      evicted += 1;
      s.droppedFramesTotal += 1;
      if (firstEvictedWall === 0) firstEvictedWall = old.hostWallMs;
      lastEvictedWall = old.hostWallMs;
      evictedTab = old.tabIdx;
    }
    if (evicted > 0) {
      s.records.push({
        type: "gap",
        tabIdx: evictedTab,
        startWallMs: firstEvictedWall,
        endWallMs: lastEvictedWall,
        droppedFrames: evicted,
        reason: "bounded_ring_drop",
      });
    }
    s.records.push(rec);
    s.bufferedBytes += rec.jpeg.byteLength;
    s.bufferedFrames += 1;

    if (s.ffmpeg?.stdin && !s.ffmpeg.stdin.destroyed && s.ffmpeg.stdin.writable) {
      s.ffmpeg.stdin.write(rec.jpeg);
    }

    if (s.bufferedBytes >= 2 * 1024 * 1024 || performance.now() - s.lastFlushAt >= this.flushIntervalMs) {
      this.flushSession(sessionId, false);
    }
  }

  pushEvent(sessionId: string, rec: SegmentEventRecord): void {
    const s = this.getSession(sessionId);
    s.records.push(rec);
  }

  pushGap(sessionId: string, rec: SegmentGapRecord): void {
    const s = this.getSession(sessionId);
    s.records.push(rec);
  }

  flushDue(): void {
    const now = performance.now();
    for (const s of this.sessions.values()) {
      if (s.records.length > 0 && now - s.lastFlushAt >= this.flushIntervalMs) {
        this.flushSession(s.sessionId, false);
      }
    }
  }

  flushSession(sessionId: string, closed: boolean): { segSeq: number; framesCommitted: number } {
    const s = this.sessions.get(sessionId);
    if (!s) return { segSeq: 0, framesCommitted: 0 };
    if (s.records.length === 0 && !closed) {
      s.lastFlushAt = performance.now();
      return { segSeq: s.segSeq - 1, framesCommitted: 0 };
    }
    const segSeq = s.segSeq++;
    const records = s.records;
    const framesCommitted = s.bufferedFrames;
    s.records = [];
    s.bufferedBytes = 0;
    s.bufferedFrames = 0;
    s.lastFlushAt = performance.now();

    const { bytes } = serializeSegment(segSeq, records, closed);
    const segPath = join(this.outDir, sessionId, `seg-${String(segSeq).padStart(6, "0")}.bjm1`);
    writeAtomicSync(segPath, bytes);

    if (closed && s.ffmpeg) {
      try {
        s.ffmpeg.stdin?.end();
      } catch {}
    }
    return { segSeq, framesCommitted };
  }

  async close(): Promise<void> {
    clearInterval(this.flushTimer);
    const waits: Promise<void>[] = [];
    for (const s of this.sessions.values()) {
      if (s.records.length > 0) this.flushSession(s.sessionId, true);
      if (s.ffmpeg) {
        const ff = s.ffmpeg;
        waits.push(
          new Promise<void>((res) => {
            if (ff.exitCode !== null || ff.signalCode !== null) return res();
            const t = setTimeout(() => {
              try {
                ff.kill("SIGKILL");
              } catch {}
              res();
            }, 3_000);
            ff.once("exit", () => {
              clearTimeout(t);
              res();
            });
            try {
              ff.stdin?.end();
            } catch {}
          }),
        );
      }
    }
    await Promise.all(waits);
  }
}

// CLI entrypoint when spawned as standalone per-session or shared UDS media writer process
if (import.meta.main) {
  const args = process.argv.slice(2);
  const getArg = (flag: string, fallback = ""): string => {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] ? args[i + 1]! : fallback;
  };
  const sockPath = getArg("--socket");
  const outDir = getArg("--out-dir");
  const flushMs = Number(getArg("--flush-ms", "2000"));
  const maxSessionBytes = Number(getArg("--max-session-bytes", String(4 * 1024 * 1024)));
  const maxSessionFrames = Number(getArg("--max-session-frames", "48"));
  const liveH264Codec = getArg("--live-h264", "none") as "none" | "libx264" | "h264_videotoolbox";
  if (!sockPath || !outDir) {
    console.error("Usage: writer-proc.ts --socket <path> --out-dir <dir>");
    process.exit(2);
  }
  if (existsSync(sockPath)) unlinkSync(sockPath);

  const writer = new BoundedMediaWriter({
    outDir,
    flushIntervalMs: flushMs,
    maxSessionBytes,
    maxSessionFrames,
    liveH264Codec,
  });

  const server = net.createServer((socket) => {
    let accum = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      accum = accum.length === 0 ? Buffer.from(chunk) : Buffer.concat([accum, chunk]);
      let offset = 0;
      while (offset + 4 <= accum.length) {
        const len = accum.readUInt32BE(offset);
        if (offset + 4 + len > accum.length) break;
        const msg = accum.subarray(offset + 4, offset + 4 + len);
        offset += 4 + len;

        let o = 0;
        const type = msg.readUInt8(o);
        o += 1;
        const sidLen = msg.readUInt16BE(o);
        o += 2;
        const sessionId = msg.subarray(o, o + sidLen).toString("utf8");
        o += sidLen;

        if (type === MSG_FRAME) {
          const tabIdx = msg.readUInt8(o);
          o += 1;
          const frameSeq = msg.readUInt32BE(o);
          o += 4;
          const chromeTsMs = msg.readDoubleBE(o);
          o += 8;
          const hostWallMs = msg.readDoubleBE(o);
          o += 8;
          const hostMonoMs = msg.readDoubleBE(o);
          o += 8;
          const jpeg = new Uint8Array(Buffer.from(msg.subarray(o)));
          writer.pushFrame(sessionId, {
            type: "frame",
            tabIdx,
            frameSeq,
            chromeTsMs,
            hostWallMs,
            hostMonoMs,
            jpeg,
          });
        } else if (type === MSG_EVENT) {
          const tabIdx = msg.readUInt8(o);
          o += 1;
          const eventSeq = msg.readUInt32BE(o);
          o += 4;
          const hostWallMs = msg.readDoubleBE(o);
          o += 8;
          const hostMonoMs = msg.readDoubleBE(o);
          o += 8;
          const kindLen = msg.readUInt16BE(o);
          o += 2;
          const kind = msg.subarray(o, o + kindLen).toString("utf8");
          writer.pushEvent(sessionId, { type: "event", tabIdx, eventSeq, hostWallMs, hostMonoMs, kind });
        } else if (type === MSG_GAP) {
          const tabIdx = msg.readUInt8(o);
          o += 1;
          const startWallMs = msg.readDoubleBE(o);
          o += 8;
          const endWallMs = msg.readDoubleBE(o);
          o += 8;
          const droppedFrames = msg.readUInt32BE(o);
          o += 4;
          const reasonLen = msg.readUInt16BE(o);
          o += 2;
          const reason = msg.subarray(o, o + reasonLen).toString("utf8");
          writer.pushGap(sessionId, { type: "gap", tabIdx, startWallMs, endWallMs, droppedFrames, reason });
        } else if (type === MSG_FLUSH) {
          const closeFlag = msg.readUInt8(o) === 1;
          const res = writer.flushSession(sessionId, closeFlag);
          const ack = Buffer.allocUnsafe(4 + 1 + 4 + 4);
          ack.writeUInt32BE(9, 0);
          ack.writeUInt8(MSG_FLUSH_ACK, 4);
          ack.writeUInt32BE(res.segSeq, 5);
          ack.writeUInt32BE(res.framesCommitted, 9);
          socket.write(ack);
        }
      }
      if (offset > 0) {
        accum = offset === accum.length ? Buffer.alloc(0) : Buffer.from(accum.subarray(offset));
      }
    });
  });

  server.listen(sockPath, () => {
    process.stdout.write(`READY ${process.pid}\n`);
  });

  const shutdown = async () => {
    server.close();
    await writer.close();
    if (existsSync(sockPath)) {
      try {
        unlinkSync(sockPath);
      } catch {}
    }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
