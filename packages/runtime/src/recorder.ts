// SPDX-License-Identifier: Apache-2.0
// Screen recordings: the pictures of a session's screencast, kept in a private folder until the session ends.
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  defined,
  ignored,
  type RecordingManifest,
  type RecordingTabTimeline,
  type RecordingVideoExport,
  type RecordingVideoOptions,
  type ScreencastFrameMetadata,
  type ScreencastRecordingOptions,
} from "@belljar/contracts";
import {
  createSessionDir,
  type Screencast,
  type ScreencastFrame,
  TooManyWatchersError,
} from "@belljar/engine/internal";
import { encodeRecordingVideo, jpegSize, RecordingExportError } from "./recording-export.ts";

/** `signal` stops the encoding, such as when whoever asked for it is gone. */
export interface RecordingVideoExportOptions extends RecordingVideoOptions {
  signal?: AbortSignal;
}

interface Recording {
  readonly recordingId: string;
  readonly dir: string;
  readonly startedAtMs: number;
  readonly maxFrames: number;
  readonly maxBytes: number;
  readonly frames: ScreencastFrameMetadata[];
  /** Of each picture, in pixels. */
  readonly sizes: { readonly width: number; readonly height: number }[];
  readonly tabs: Map<string, RecordingTabTimeline>;
  totalBytes: number;
  stoppedAtMs?: number;
  cappedBy?: RecordingManifest["cappedBy"];
  /** When it had no room for a frame. The video ends there instead of holding an old picture. */
  cappedAtMs?: number;
  /** Videos being made of it: its frames have to stay. */
  exports: number;
  stopWatching?: () => void;
  /** The newest picture nobody has checked yet, and the checking of it. */
  unchecked?: ScreencastFrame;
  checking?: Promise<void>;
  /** No secret could be read when the last check ended. */
  wasClean?: boolean;
}

/** What a recording asks about the pages of a session with secrets. Without one it keeps every picture. */
export interface SecretWatch {
  readonly hasSecrets: boolean;
  /** Whether somebody who sees the tab in front could read a secret now. */
  showsSecret(): Promise<boolean>;
  /** A picture of the tab in front, or undefined while a secret can be read there. */
  cleanFrame(): Promise<ScreencastFrame | undefined>;
}

export class Recorder {
  #recording?: Recording;
  #exportedDir?: string;
  #isClosed = false;

  constructor(
    private readonly screencast: () => Screencast,
    private readonly lease: { readonly leaseId: string; readonly generation: number },
    private readonly secrets?: SecretWatch,
  ) {}

  get dir(): string | null {
    return this.#recording?.dir ?? null;
  }

  #discard(): void {
    const { stopWatching, dir } = this.#recording ?? {};
    stopWatching?.();
    if (dir) rmSync(dir, { recursive: true, force: true });
    this.#recording = undefined;
    this.#exportedDir = undefined;
  }

  async start({
    maxFrames = 120,
    maxBytes = 8 * 1024 * 1024,
  }: ScreencastRecordingOptions = {}): Promise<RecordingManifest> {
    if (this.#isClosed) throw new RecordingExportError("recording_closed", "The session is closed");
    if (this.#recording && !this.#recording.stoppedAtMs) return this.manifest();
    if (this.#recording?.exports)
      throw new RecordingExportError(
        "recording_export_in_progress",
        "A video of the last recording is being made",
      );
    this.#discard();
    const recording: Recording = {
      recordingId: randomUUID(),
      dir: createSessionDir("recording"),
      startedAtMs: Date.now(),
      maxFrames,
      maxBytes,
      frames: [],
      sizes: [],
      tabs: new Map(),
      totalBytes: 0,
      exports: 0,
    };
    this.#recording = recording;
    try {
      const stopWatching = await this.screencast().watch({
        onFrame: (frame) => this.#onFrame(recording, frame),
      });
      // It may have been stopped while the screencast was starting.
      if (recording.stoppedAtMs || this.#recording !== recording) stopWatching();
      else recording.stopWatching = stopWatching;
    } catch (error) {
      if (this.#recording === recording) this.#discard();
      if (error instanceof TooManyWatchersError)
        throw new RecordingExportError("recording_subscriber_limit", error.message);
      throw error;
    }
    return this.manifest();
  }

  #onFrame(recording: Recording, frame: ScreencastFrame): void {
    if (!this.secrets?.hasSecrets) {
      this.#save(recording, frame);
      return;
    }
    recording.unchecked = frame;
    recording.checking ??= this.#check(recording, this.secrets).finally(() => {
      recording.checking = undefined;
    });
  }

  /**
   * Leaves out pictures a secret can be read in: a JPEG cannot be painted over. A picture is good if no secret
   * was there before it and none is now. After one was, only a new picture is sure to be without it.
   */
  async #check(recording: Recording, secrets: SecretWatch): Promise<void> {
    for (let frame = recording.unchecked; frame; frame = recording.unchecked) {
      recording.unchecked = undefined;
      const { wasClean } = recording;
      recording.wasClean = !(await secrets.showsSecret().catch(() => true));
      if (!recording.wasClean) continue;
      const clean = wasClean ? frame : await secrets.cleanFrame().catch(ignored("recorder: picture"));
      if (clean) this.#save(recording, clean);
      else recording.wasClean = false;
    }
  }

  #save(recording: Recording, { data, tabId, width, height, ...frame }: ScreencastFrame): void {
    const { frames, tabs, startedAtMs, maxFrames, maxBytes } = recording;
    if (recording.stoppedAtMs || recording.cappedBy || tabs.get(tabId ?? "")?.closed) return;
    const picture = Buffer.from(data, "base64");
    if (frames.length >= maxFrames || recording.totalBytes + picture.byteLength > maxBytes) {
      recording.cappedBy = frames.length >= maxFrames ? "max_frames" : "max_bytes";
      recording.cappedAtMs = Date.now();
      return;
    }
    const index = frames.length + 1;
    const filePath = join(recording.dir, `frame-${String(index).padStart(4, "0")}.jpg`);
    writeFileSync(filePath, picture, { mode: 0o600 });
    const capturedAtMs = Math.max(frame.capturedAtMs, startedAtMs);
    const offsetMs = capturedAtMs - startedAtMs;
    if (tabId) {
      const tab = tabs.get(tabId) ?? { tabId, frameCount: 0, firstOffsetMs: offsetMs };
      tab.frameCount += 1;
      tabs.set(tabId, tab);
    }
    recording.totalBytes += picture.byteLength;
    recording.sizes.push(jpegSize(picture) ?? { width: 0, height: 0 });
    frames.push({
      index,
      capturedAtMs,
      offsetMs,
      byteLength: picture.byteLength,
      sha256: createHash("sha256").update(picture).digest("hex"),
      deviceWidth: width,
      deviceHeight: height,
      filePath,
      tabId,
    });
  }

  /** The tab's video ends here instead of holding its last picture until the recording stops. */
  noteTabClosed(tabId: string): void {
    const { tabs, startedAtMs, stoppedAtMs } = this.#recording ?? {};
    const tab = tabs?.get(tabId);
    if (!tab || tab.closed || stoppedAtMs || startedAtMs === undefined) return;
    tab.closed = true;
    tab.endOffsetMs = Date.now() - startedAtMs;
  }

  /** Stops once the last pictures are checked. */
  async finish(): Promise<RecordingManifest> {
    this.#recording?.stopWatching?.();
    await this.#recording?.checking;
    return this.stop();
  }

  stop(): RecordingManifest {
    const recording = this.#recording;
    if (recording && !recording.stoppedAtMs) {
      recording.stoppedAtMs = Date.now();
      recording.stopWatching?.();
    }
    return this.manifest();
  }

  #endOffsetMs({ stoppedAtMs, cappedAtMs, startedAtMs }: Recording): number | undefined {
    return stoppedAtMs && Math.min(stoppedAtMs, cappedAtMs ?? stoppedAtMs) - startedAtMs;
  }

  manifest(): RecordingManifest {
    const recording = this.#recording;
    const { frames = [], recordingId = "" } = recording ?? {};
    const endOffsetMs = recording && this.#endOffsetMs(recording);
    const tabs = [...(recording?.tabs.values() ?? [])].map((tab) => ({ endOffsetMs, ...tab }));
    const { leaseId, generation } = this.lease;
    const seen = {
      recordingId,
      leaseId,
      generation,
      frames: frames.map(({ index, offsetMs, byteLength, sha256, tabId }) => [
        index,
        offsetMs,
        byteLength,
        sha256,
        tabId,
      ]),
      tabs,
    };
    return defined({
      recordingId,
      leaseId,
      generation,
      format: "jpeg",
      headless: true,
      startedAtMs: recording?.startedAtMs ?? 0,
      stoppedAtMs: recording?.stoppedAtMs,
      frameCount: frames.length,
      totalBytes: recording?.totalBytes ?? 0,
      maxFrames: recording?.maxFrames ?? 0,
      maxBytes: recording?.maxBytes ?? 0,
      cappedBy: recording?.cappedBy,
      tempDir: recording?.dir ?? "",
      exportedDir: this.#exportedDir,
      manifestSha256: createHash("sha256").update(JSON.stringify(seen)).digest("hex"),
      frames: frames.map((frame) => ({ ...frame })),
      tabs,
    });
  }

  /** An H.264 MP4 of one tab, or of the whole session, once the recording has stopped. */
  async exportVideo(
    path: string,
    { tabId, signal }: RecordingVideoExportOptions = {},
  ): Promise<RecordingVideoExport> {
    const recording = this.#recording;
    if (!recording)
      throw new RecordingExportError("recording_not_enabled", "No recording was started on this session");
    if (!recording.stoppedAtMs)
      throw new RecordingExportError("recording_in_progress", "Stop the recording first");
    const { recordingId, startedAtMs, sizes, tabs } = recording;
    const tab = tabId === undefined ? undefined : tabs.get(tabId);
    if (tabId !== undefined && !tab)
      throw new RecordingExportError("recording_tab_not_found", `No frames recorded for tab ${tabId}`);
    const frames = recording.frames.flatMap(({ filePath, capturedAtMs, ...frame }, index) =>
      tab && frame.tabId !== tabId ? [] : [{ filePath, capturedAtMs, width: 0, height: 0, ...sizes[index] }],
    );
    const endOffsetMs = tab?.endOffsetMs ?? this.#endOffsetMs(recording) ?? 0;
    recording.exports += 1;
    try {
      const { bytes, durationMs } = await encodeRecordingVideo({
        frames,
        endAtMs: startedAtMs + endOffsetMs,
        outPath: path,
        signal,
      });
      const startOffsetMs = (frames[0]?.capturedAtMs ?? startedAtMs) - startedAtMs;
      return defined({
        recordingId,
        tabId,
        path,
        bytes,
        codec: "h264",
        startOffsetMs,
        endOffsetMs: startOffsetMs + durationMs,
        durationMs,
        frameCount: frames.length,
      });
    } finally {
      recording.exports -= 1;
    }
  }

  /** Copies the frames, with a `recording.json` about them. */
  exportTo(destDir: string): RecordingManifest {
    if (!this.#recording) throw new Error("No recording was started on this session");
    mkdirSync(destDir, { recursive: true });
    this.#exportedDir = destDir;
    const manifest = this.manifest();
    for (const frame of manifest.frames) {
      const copy = join(destDir, basename(frame.filePath));
      copyFileSync(frame.filePath, copy);
      frame.filePath = copy;
    }
    writeFileSync(join(destDir, "recording.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  }

  close(): void {
    this.#isClosed = true;
    this.stop();
    this.#discard();
  }
}
