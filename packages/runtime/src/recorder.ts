import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type {
  RecordingManifest,
  ScreencastFrameMetadata,
  ScreencastRecordingOptions,
} from "@belljar/contracts";
import type { CdpSessionBridge } from "./cdp-bridge.ts";

const DEFAULT_MAX_FRAMES = 120;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_QUALITY = 70;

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
  }
  return hash.digest("hex");
}

export class HeadlessScreencastRecorder {
  private readonly bridge: CdpSessionBridge | null;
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
  private readonly frames: ScreencastFrameMetadata[] = [];
  private unsubscribe: (() => void) | null = null;
  private closed = false;

  constructor(bridge: CdpSessionBridge | null, leaseId: string, generation: number) {
    this.bridge = bridge;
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
    if (!this.bridge) {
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
    this.frames.length = 0;

    const quality = Math.min(100, Math.max(10, options.quality ?? DEFAULT_QUALITY));
    const maxWidth = options.maxWidth ?? 1280;
    const maxHeight = options.maxHeight ?? 720;
    const everyNthFrame = Math.max(1, options.everyNthFrame ?? 1);

    this.unsubscribe = this.bridge.on("Page.screencastFrame", (params) => {
      const frameSessionId = typeof params.sessionId === "number" ? params.sessionId : undefined;
      if (frameSessionId !== undefined) {
        void this.bridge?.send("Page.screencastFrameAck", { sessionId: frameSessionId }).catch(() => {});
      }

      if (!this.active || !this.tempDir || this.cappedBy) return;

      const b64 = typeof params.data === "string" ? params.data : "";
      if (!b64) return;
      const bytes = Buffer.from(b64, "base64");

      if (this.frames.length >= this.maxFrames) {
        this.cappedBy = "max_frames";
        return;
      }
      if (this.totalBytes + bytes.byteLength > this.maxBytes) {
        this.cappedBy = "max_bytes";
        return;
      }

      const index = this.frames.length + 1;
      const capturedAtMs = Date.now();
      const fileName = `frame-${String(index).padStart(4, "0")}.jpg`;
      const filePath = join(this.tempDir, fileName);
      writeFileSync(filePath, bytes);

      const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      this.totalBytes += bytes.byteLength;
      this.frames.push({
        index,
        capturedAtMs,
        offsetMs: Math.max(0, capturedAtMs - this.startedAtMs),
        byteLength: bytes.byteLength,
        sha256,
        deviceWidth: typeof meta?.deviceWidth === "number" ? meta.deviceWidth : maxWidth,
        deviceHeight: typeof meta?.deviceHeight === "number" ? meta.deviceHeight : maxHeight,
        filePath,
      });
    });

    this.active = true;
    await this.bridge.send("Page.startScreencast", {
      format: "jpeg",
      quality,
      maxWidth,
      maxHeight,
      everyNthFrame,
    });

    return this.manifest();
  }

  async stop(): Promise<RecordingManifest> {
    if (this.active) {
      this.active = false;
      this.stoppedAtMs = Date.now();
      if (this.unsubscribe) {
        this.unsubscribe();
        this.unsubscribe = null;
      }
      await this.bridge?.send("Page.stopScreencast").catch(() => {});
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
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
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
