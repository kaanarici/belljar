import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { debuglog } from "node:util";
import type {
  RecordingManifest,
  RecordingTabTimeline,
  RecordingVideoExport,
  RecordingVideoOptions,
  ScreencastFrameMetadata,
  ScreencastRecordingOptions,
} from "@belljar/contracts";
import {
  type ScreencastFrame,
  ScreencastSubscriberLimitError,
  type SharedScreencast,
} from "@belljar/engine/internal";
import {
  encodeRecordingVideo,
  jpegSize,
  type RecordedVideoFrame,
  RecordingExportError,
} from "./recording-export.ts";

/** `signal` cancels the encode (the daemon passes the HTTP request's). */
export interface RecordingVideoExportOptions extends RecordingVideoOptions {
  signal?: AbortSignal;
}

const DEFAULT_MAX_FRAMES = 120;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Lack of permission or an uncertain result is never evidence of death.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const UNOWNED_TTL_MS = 24 * 60 * 60 * 1000;

/** Best effort at boot. Only the creating user may reclaim a recording directory. */
export function sweepStaleRecordingDirs(baseDir = tmpdir(), isAlive = ownerAlive): number {
  let removed = 0;
  let names: string[];
  try {
    if (!lstatSync(baseDir).isDirectory()) return 0;
    names = readdirSync(baseDir);
  } catch {
    return 0;
  }
  const uid = process.getuid?.();
  for (const name of names) {
    if (!name.startsWith("belljar-rec-")) continue;
    try {
      const dir = join(baseDir, name);
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) continue;
      const path = join(dir, ".owner");
      const stamp = lstatSync(path, { throwIfNoEntry: false });
      if (stamp && (!stamp.isFile() || stamp.size > 1024)) continue;
      const pid = stamp && recordingPid(readFileSync(path, "utf8"));
      if (pid ? isAlive(pid) : Date.now() - stat.mtimeMs < UNOWNED_TTL_MS) continue;
      rmSync(dir, { recursive: true });
      removed++;
    } catch (error) {
      debuglog("belljar")("Recording sweep skipped %s: %s", name, String(error));
    }
  }
  return removed;
}

function recordingPid(json: string): number | undefined {
  try {
    const owner: unknown = JSON.parse(json);
    if (
      owner &&
      typeof owner === "object" &&
      "pid" in owner &&
      typeof owner.pid === "number" &&
      Number.isSafeInteger(owner.pid) &&
      owner.pid > 0
    )
      return owner.pid;
  } catch {
    // A partial write follows the same grace period as a missing stamp.
    return undefined;
  }
  return undefined;
}

function computeManifestSha256(
  recordingId: string,
  leaseId: string,
  generation: number,
  frames: readonly ScreencastFrameMetadata[],
  tabs: readonly RecordingTabTimeline[],
): string {
  const hash = createHash("sha256");
  hash.update(`${recordingId}:${leaseId}:${generation}`);
  for (const frame of frames) {
    hash.update(`|${frame.index}:${frame.offsetMs}:${frame.byteLength}:${frame.sha256}`);
    if (frame.tabId) hash.update(`@${frame.tabId}`);
  }
  for (const t of tabs) {
    hash.update(`#${t.tabId}:${t.frameCount}:${t.firstOffsetMs}:${t.endOffsetMs ?? ""}:${t.closed ? 1 : 0}`);
  }
  return hash.digest("hex");
}

function startError(error: unknown): unknown {
  if (error instanceof ScreencastSubscriberLimitError) {
    return new RecordingExportError("recording_subscriber_limit", error.message);
  }
  if (error instanceof Error && error.message === "screencast_closed") {
    return new RecordingExportError("recording_closed", "The session's screencast is closed");
  }
  return error;
}

/**
 * Records frames from the control's one shared screencast as a frame listener, so starting or stopping
 * a recording never starts or stops the CDP stream other viewers are watching.
 */
export class HeadlessScreencastRecorder {
  private readonly screencast: SharedScreencast | null;
  private readonly leaseId: string;
  private readonly generation: number;

  private recordingId = "";
  private tempDir: string | null = null;
  private exportedDir: string | undefined;
  private active = false;
  private startedAtMs = 0;
  private stoppedAtMs: number | undefined;
  private maxFrames = DEFAULT_MAX_FRAMES;
  private maxBytes = DEFAULT_MAX_BYTES;
  private totalBytes = 0;
  private cappedBy: "max_frames" | "max_bytes" | undefined;
  /** When a cap first refused a frame: video stops there instead of holding a stale frame. */
  private cappedAtMs: number | undefined;
  private readonly frames: ScreencastFrameMetadata[] = [];
  /** JPEG pixel size per frame index, taken while the bytes are in memory so export never re-reads files. */
  private readonly sizes = new Map<number, { width: number; height: number }>();
  /** Exports encoding right now; `start()` would delete the frames under them. */
  private exporting = 0;
  private readonly tabs = new Map<string, RecordingTabTimeline>();
  private unsubscribe: (() => void) | null = null;
  private closed = false;

  constructor(screencast: SharedScreencast | null, leaseId: string, generation: number) {
    this.screencast = screencast;
    this.leaseId = leaseId;
    this.generation = generation;
  }

  get isRecording(): boolean {
    return this.active;
  }

  get tempDirectory(): string | null {
    return this.tempDir;
  }

  async start(options: ScreencastRecordingOptions = {}): Promise<RecordingManifest> {
    if (this.closed) {
      throw new RecordingExportError("recording_closed", "Screencast recorder is closed");
    }
    if (!this.screencast) {
      throw new Error("Screencast recording requires an active CDP session bridge");
    }
    if (this.active) {
      return this.manifest();
    }
    if (this.exporting > 0) {
      throw new RecordingExportError(
        "recording_export_in_progress",
        "An export of the previous recording is still encoding",
      );
    }

    this.cleanupTempDir();
    this.recordingId = randomUUID();
    this.tempDir = mkdtempSync(join(tmpdir(), "belljar-rec-"));
    this.exportedDir = undefined;
    this.startedAtMs = Date.now();
    this.stoppedAtMs = undefined;
    this.maxFrames = Math.max(1, options.maxFrames ?? DEFAULT_MAX_FRAMES);
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.totalBytes = 0;
    this.cappedBy = undefined;
    this.cappedAtMs = undefined;
    this.frames.length = 0;
    this.sizes.clear();
    this.tabs.clear();

    this.active = true;
    let detach: () => void;
    try {
      writeFileSync(
        join(this.tempDir, ".owner"),
        JSON.stringify({ pid: process.pid, startedAtMs: this.startedAtMs }),
        { mode: 0o600, flag: "wx" },
      );
      detach = await this.screencast.addFrameListener((frame) => this.saveFrame(frame));
    } catch (error) {
      this.active = false;
      this.cleanupTempDir();
      throw startError(error);
    }
    // stop() or close() ran while the stream was starting.
    if (!this.active) detach();
    else this.unsubscribe = detach;
    return this.manifest();
  }

  private saveFrame(frame: ScreencastFrame): void {
    if (!this.active || !this.tempDir || this.cappedBy) return;
    if (frame.tabId && this.tabs.get(frame.tabId)?.closed) return;
    const bytes = Buffer.from(frame.data, "base64");
    if (this.frames.length >= this.maxFrames || this.totalBytes + bytes.byteLength > this.maxBytes) {
      this.cappedBy = this.frames.length >= this.maxFrames ? "max_frames" : "max_bytes";
      this.cappedAtMs = Date.now();
      return;
    }
    const index = this.frames.length + 1;
    const filePath = join(this.tempDir, `frame-${String(index).padStart(4, "0")}.jpg`);
    writeFileSync(filePath, bytes);
    this.sizes.set(index, jpegSize(bytes) ?? { width: 0, height: 0 });
    this.totalBytes += bytes.byteLength;
    const capturedAtMs = Math.max(frame.capturedAtMs, this.startedAtMs);
    const offsetMs = capturedAtMs - this.startedAtMs;
    if (frame.tabId) {
      const tab = this.tabs.get(frame.tabId) ?? {
        tabId: frame.tabId,
        frameCount: 0,
        firstOffsetMs: offsetMs,
      };
      tab.frameCount += 1;
      this.tabs.set(frame.tabId, tab);
    }
    this.frames.push({
      index,
      capturedAtMs,
      offsetMs,
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      deviceWidth: frame.width,
      deviceHeight: frame.height,
      filePath,
      tabId: frame.tabId,
    });
  }

  /** Ends `tabId`'s span: its video stops here instead of holding the last frame to recording stop. */
  noteTabClosed(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!this.active || !tab || tab.closed) return;
    tab.closed = true;
    tab.endOffsetMs = Date.now() - this.startedAtMs;
  }

  async stop(): Promise<RecordingManifest> {
    if (this.active) {
      this.active = false;
      this.stoppedAtMs = Date.now();
      this.unsubscribe?.();
      this.unsubscribe = null;
    }
    return this.manifest();
  }

  manifest(): RecordingManifest {
    const tabs = [...this.tabs.values()].map((t) => ({
      ...t,
      endOffsetMs: t.endOffsetMs ?? this.endOffsetMs(),
    }));
    const manifestSha256 = computeManifestSha256(
      this.recordingId,
      this.leaseId,
      this.generation,
      this.frames,
      tabs,
    );
    return {
      recordingId: this.recordingId,
      leaseId: this.leaseId,
      generation: this.generation,
      format: "jpeg",
      headless: true,
      startedAtMs: this.startedAtMs,
      ...(this.stoppedAtMs !== undefined ? { stoppedAtMs: this.stoppedAtMs } : {}),
      frameCount: this.frames.length,
      totalBytes: this.totalBytes,
      maxFrames: this.maxFrames,
      maxBytes: this.maxBytes,
      ...(this.cappedBy ? { cappedBy: this.cappedBy } : {}),
      tempDir: this.tempDir ?? "",
      ...(this.exportedDir ? { exportedDir: this.exportedDir } : {}),
      manifestSha256,
      frames: this.frames.map((f) => ({ ...f })),
      tabs,
    };
  }

  private endOffsetMs(): number | undefined {
    if (this.stoppedAtMs === undefined) return undefined;
    return Math.min(this.stoppedAtMs, this.cappedAtMs ?? Number.POSITIVE_INFINITY) - this.startedAtMs;
  }

  /**
   * Encodes one tab (or the whole session) to H.264 MP4 at `destPath`; only after `stop()`. Everything the
   * result reports is read before the encode, and `start()` is refused until it finishes.
   */
  async exportVideo(
    destPath: string,
    options: RecordingVideoExportOptions = {},
  ): Promise<RecordingVideoExport> {
    if (!this.recordingId || !this.tempDir) {
      throw new RecordingExportError("recording_not_enabled", "No recording was started on this session");
    }
    if (this.active) throw new RecordingExportError("recording_in_progress", "Stop the recording first");
    const { tabId, signal } = options;
    const tab = tabId === undefined ? undefined : this.tabs.get(tabId);
    if (tabId !== undefined && !tab) {
      throw new RecordingExportError("recording_tab_not_found", `No frames recorded for tab ${tabId}`);
    }
    const recordingId = this.recordingId;
    const startedAtMs = this.startedAtMs;
    const frames: RecordedVideoFrame[] = this.frames
      .filter((f) => tabId === undefined || f.tabId === tabId)
      .map((f) => ({
        filePath: f.filePath,
        capturedAtMs: f.capturedAtMs,
        ...(this.sizes.get(f.index) ?? { width: 0, height: 0 }),
      }));
    const endOffsetMs = tab?.endOffsetMs ?? this.endOffsetMs() ?? 0;
    this.exporting += 1;
    let video: { bytes: number; durationMs: number };
    try {
      video = await encodeRecordingVideo({
        frames,
        endAtMs: startedAtMs + endOffsetMs,
        outPath: destPath,
        ...(signal ? { signal } : {}),
      });
    } finally {
      this.exporting -= 1;
    }
    const startOffsetMs = (frames[0]?.capturedAtMs ?? startedAtMs) - startedAtMs;
    return {
      recordingId,
      ...(tabId !== undefined ? { tabId } : {}),
      path: destPath,
      bytes: video.bytes,
      codec: "h264",
      startOffsetMs,
      endOffsetMs: startOffsetMs + video.durationMs,
      durationMs: video.durationMs,
      frameCount: frames.length,
    };
  }

  exportTo(destDir: string): RecordingManifest {
    if (!this.tempDir || !existsSync(this.tempDir)) {
      throw new Error("No active recording files available to export");
    }
    mkdirSync(destDir, { recursive: true });
    const exportedFrames: ScreencastFrameMetadata[] = [];
    for (const frame of this.frames) {
      const destFile = join(destDir, basename(frame.filePath));
      if (existsSync(frame.filePath)) {
        copyFileSync(frame.filePath, destFile);
      }
      exportedFrames.push({ ...frame, filePath: destFile });
    }
    this.exportedDir = destDir;
    const base = this.manifest();
    const exportedManifest: RecordingManifest = {
      ...base,
      exportedDir: destDir,
      frames: exportedFrames,
    };
    writeFileSync(join(destDir, "recording.json"), `${JSON.stringify(exportedManifest, null, 2)}\n`);
    return exportedManifest;
  }

  private cleanupTempDir(): void {
    if (this.tempDir && existsSync(this.tempDir)) {
      try {
        rmSync(this.tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    this.tempDir = null;
  }

  cleanupSync(): void {
    if (this.closed) {
      this.cleanupTempDir();
      return;
    }
    this.closed = true;
    this.active = false;
    this.stoppedAtMs ??= Date.now();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.cleanupTempDir();
  }

  async close(): Promise<void> {
    if (this.closed) {
      this.cleanupTempDir();
      return;
    }
    this.closed = true;
    await this.stop();
    this.cleanupTempDir();
  }
}
