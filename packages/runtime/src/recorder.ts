import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type {
  RecordingManifest,
  RecordingTabTimeline,
  RecordingVideoExport,
  RecordingVideoOptions,
  ScreencastFrameMetadata,
  ScreencastRecordingOptions,
} from "@belljar/contracts";
import type { ScreencastFrame, SharedScreencast } from "@belljar/engine/internal";
import { encodeRecordingVideo, RecordingExportError } from "./recording-export.ts";

const DEFAULT_MAX_FRAMES = 120;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

function computeManifestSha256(
  recordingId: string,
  leaseId: string,
  generation: number,
  frames: readonly ScreencastFrameMetadata[],
): string {
  const hash = createHash("sha256");
  hash.update(`${recordingId}:${leaseId}:${generation}`);
  for (const frame of frames) {
    hash.update(`|${frame.index}:${frame.offsetMs}:${frame.byteLength}:${frame.sha256}`);
    if (frame.tabId) hash.update(`@${frame.tabId}`);
  }
  return hash.digest("hex");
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
      throw new Error("Screencast recorder is closed");
    }
    if (!this.screencast) {
      throw new Error("Screencast recording requires an active CDP session bridge");
    }
    if (this.active) {
      return this.manifest();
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
    this.tabs.clear();

    this.active = true;
    let detach: () => void;
    try {
      detach = await this.screencast.addFrameListener((frame) => this.saveFrame(frame));
    } catch (error) {
      this.active = false;
      throw error;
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
    const manifestSha256 = computeManifestSha256(
      this.recordingId,
      this.leaseId,
      this.generation,
      this.frames,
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
      tabs: [...this.tabs.values()].map((t) => ({ ...t, endOffsetMs: t.endOffsetMs ?? this.endOffsetMs() })),
    };
  }

  private endOffsetMs(): number | undefined {
    if (this.stoppedAtMs === undefined) return undefined;
    return Math.min(this.stoppedAtMs, this.cappedAtMs ?? Number.POSITIVE_INFINITY) - this.startedAtMs;
  }

  /** Encodes one tab (or the whole session) to H.264 MP4 at `destPath`; only after `stop()`. */
  async exportVideo(destPath: string, options: RecordingVideoOptions = {}): Promise<RecordingVideoExport> {
    if (!this.recordingId || !this.tempDir) {
      throw new RecordingExportError("recording_not_enabled", "No recording was started on this session");
    }
    if (this.active) throw new RecordingExportError("recording_in_progress", "Stop the recording first");
    const { tabId } = options;
    const tab = tabId === undefined ? undefined : this.tabs.get(tabId);
    if (tabId !== undefined && !tab) {
      throw new RecordingExportError("recording_tab_not_found", `No frames recorded for tab ${tabId}`);
    }
    const frames = tabId === undefined ? this.frames : this.frames.filter((f) => f.tabId === tabId);
    const endOffsetMs = tab?.endOffsetMs ?? this.endOffsetMs() ?? 0;
    const video = await encodeRecordingVideo({
      frames,
      endAtMs: this.startedAtMs + endOffsetMs,
      outPath: destPath,
    });
    const startOffsetMs = (frames[0]?.capturedAtMs ?? this.startedAtMs) - this.startedAtMs;
    return {
      recordingId: this.recordingId,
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
