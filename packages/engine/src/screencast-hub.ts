// SPDX-License-Identifier: Apache-2.0
import type http from "node:http";
import type { GuardedControlBridge } from "./control.ts";

export interface ScreencastFrame {
  index: number;
  capturedAtMs: number;
  width: number;
  height: number;
  mimeType: "image/jpeg";
  data: string;
}

export interface ScreencastHubOptions {
  handle: GuardedControlBridge;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
  /** Debounced crisp screenshot delay after screencast frames settle (ms; default 150, 0 disables). */
  settleDelayMs?: number;
  initialWidth?: number;
  initialHeight?: number;
  canBroadcast?: () => boolean;
  onViewportResize?: (width: number, height: number) => void;
  onInactive?: () => void;
}

export interface ScreencastViewerMeta {
  tokenId?: string;
  tokenHash?: string;
}

/** Transport-neutral SSE sink: `write` throws (or the sink reports closed) once the client is gone. */
export interface ScreencastSink {
  write(chunk: string): void;
  end(): void;
}

export interface ScreencastSinkOptions extends ScreencastViewerMeta {
  /** Per-viewer frame floor; frames arriving sooner are skipped for this viewer only. */
  minFrameIntervalMs?: number;
}

interface ActiveViewer {
  readonly sink: ScreencastSink;
  readonly expiryTimer: ReturnType<typeof setTimeout>;
  readonly tokenId?: string;
  readonly tokenHash?: string;
  readonly minFrameIntervalMs: number;
  lastFrameAtMs: number;
}

export function extractRequestToken(
  req: http.IncomingMessage,
  parsedUrl: URL,
  allowQueryFallback: boolean,
): string | undefined {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (bearer) return bearer;
  const queryToken = allowQueryFallback ? parsedUrl.searchParams.get("token")?.trim() : undefined;
  return queryToken || undefined;
}

export class ScreencastHub {
  private readonly handle: GuardedControlBridge;
  readonly quality: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly everyNthFrame: number;
  readonly settleDelayMs: number;
  private readonly canBroadcast?: () => boolean;
  private readonly onViewportResize?: (width: number, height: number) => void;
  private readonly onInactive?: () => void;

  private readonly viewers = new Set<ActiveViewer>();
  private latest: ScreencastFrame | null = null;
  private frameIndex = 0;
  private viewportWidth: number;
  private viewportHeight: number;
  private unsubscribeFrame: () => void = () => {};
  private unsubscribeTabChange: () => void = () => {};
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;

  constructor(options: ScreencastHubOptions) {
    this.handle = options.handle;
    this.quality = Math.min(100, Math.max(10, options.quality ?? 65));
    this.maxWidth = options.maxWidth ?? 1280;
    this.maxHeight = options.maxHeight ?? 720;
    this.everyNthFrame = Math.max(1, options.everyNthFrame ?? 1);
    this.settleDelayMs = Math.max(0, options.settleDelayMs ?? 150);
    this.viewportWidth = options.initialWidth ?? this.maxWidth;
    this.viewportHeight = options.initialHeight ?? this.maxHeight;
    this.canBroadcast = options.canBroadcast;
    this.onViewportResize = options.onViewportResize;
    this.onInactive = options.onInactive;
  }

  get latestFrame(): ScreencastFrame | null {
    return this.latest;
  }

  get activeViewers(): number {
    return this.viewers.size;
  }

  get width(): number {
    return this.viewportWidth;
  }

  get height(): number {
    return this.viewportHeight;
  }

  setViewportSize(width: number, height: number): void {
    if (width > 0) this.viewportWidth = Math.round(width);
    if (height > 0) this.viewportHeight = Math.round(height);
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;

    this.unsubscribeFrame = this.handle.subscribeGuardedEvents(
      (_method, params) => {
        const ackId = typeof params.sessionId === "number" ? params.sessionId : undefined;
        if (ackId !== undefined) {
          void this.handle
            .dispatchGuardedCdp(
              "Page.screencastFrameAck",
              { sessionId: ackId },
              { scope: "session", sessionId: this.handle.sessionId },
            )
            .catch(() => {});
        }
        if (this.stopped) return;
        if (this.canBroadcast && !this.canBroadcast()) return;
        const data = typeof params.data === "string" ? params.data : "";
        if (!data) return;
        const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
        if (typeof meta?.deviceWidth === "number" && meta.deviceWidth > 0) {
          this.viewportWidth = Math.round(meta.deviceWidth);
        }
        if (typeof meta?.deviceHeight === "number" && meta.deviceHeight > 0) {
          this.viewportHeight = Math.round(meta.deviceHeight);
        }
        this.onViewportResize?.(this.viewportWidth, this.viewportHeight);
        this.frameIndex += 1;
        this.broadcastFrame({
          index: this.frameIndex,
          capturedAtMs: Date.now(),
          width: this.viewportWidth,
          height: this.viewportHeight,
          mimeType: "image/jpeg",
          data,
        });
        this.scheduleSettleCapture();
      },
      {
        method: "Page.screencastFrame",
        sessionOnly: true,
        ...(this.onInactive ? { onInactive: this.onInactive } : {}),
      },
    );

    try {
      await this.startScreencastOnActiveTab();
    } catch (error) {
      this.unsubscribeFrame();
      this.unsubscribeFrame = () => {};
      this.started = false;
      throw error;
    }
    this.unsubscribeTabChange = this.handle.onActiveTabChange((previousSessionId) => {
      if (this.stopped) return;
      void this.handle
        .dispatchGuardedCdp("Page.stopScreencast", undefined, {
          scope: "session",
          sessionId: previousSessionId,
        })
        .catch(() => {});
      void this.startScreencastOnActiveTab()
        .then(() => this.captureOnDemand())
        .then((frame) => {
          if (frame) this.broadcastFrame(frame);
        })
        .catch(() => {});
    });
  }

  private async startScreencastOnActiveTab(): Promise<void> {
    await this.handle.dispatchGuardedCdp(
      "Page.startScreencast",
      {
        format: "jpeg",
        quality: this.quality,
        maxWidth: this.maxWidth,
        maxHeight: this.maxHeight,
        everyNthFrame: this.everyNthFrame,
      },
      { scope: "session", sessionId: this.handle.sessionId },
    );
  }

  async captureOnDemand(): Promise<ScreencastFrame | null> {
    if (this.stopped) return null;
    try {
      const snap = await this.handle.dispatchGuardedCdp<{ data?: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: this.quality },
        { scope: "session", sessionId: this.handle.sessionId },
      );
      if (snap.data) {
        this.frameIndex += 1;
        const frame: ScreencastFrame = {
          index: this.frameIndex,
          capturedAtMs: Date.now(),
          width: this.viewportWidth,
          height: this.viewportHeight,
          mimeType: "image/jpeg",
          data: snap.data,
        };
        this.latest = frame;
        return frame;
      }
    } catch {
      // ignore screenshot failure when lease is closing
    }
    return this.latest;
  }

  broadcastFrame(frame: ScreencastFrame, options: { force?: boolean } = {}): void {
    if (this.stopped) return;
    if (this.canBroadcast && !this.canBroadcast()) {
      this.closeAllViewers();
      return;
    }
    this.latest = frame;
    const payload = `event: frame\ndata: ${JSON.stringify(frame)}\n\n`;
    const now = Date.now();
    for (const viewer of [...this.viewers]) {
      if (!options.force && now - viewer.lastFrameAtMs < viewer.minFrameIntervalMs) continue;
      try {
        viewer.sink.write(payload);
        viewer.lastFrameAtMs = now;
      } catch {
        this.removeViewer(viewer);
      }
    }
  }

  addViewer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    ttlMs: number,
    meta: ScreencastSinkOptions = {},
  ): { isActive: () => boolean; remove: () => void } {
    const handle = this.addSink(
      {
        write: (chunk) => {
          if (res.writableEnded || res.destroyed) throw new Error("viewer_closed");
          res.write(chunk);
        },
        end: () => {
          if (!res.writableEnded) res.end();
          res.destroy();
        },
      },
      ttlMs,
      meta,
    );
    req.on("close", handle.remove);
    return handle;
  }

  addSink(
    sink: ScreencastSink,
    ttlMs: number,
    options: ScreencastSinkOptions = {},
  ): { isActive: () => boolean; remove: () => void } {
    const viewer: ActiveViewer = {
      sink,
      ...(options.tokenId !== undefined ? { tokenId: options.tokenId } : {}),
      ...(options.tokenHash !== undefined ? { tokenHash: options.tokenHash } : {}),
      minFrameIntervalMs: Math.max(0, options.minFrameIntervalMs ?? 0),
      lastFrameAtMs: 0,
      expiryTimer: setTimeout(
        () => {
          this.removeViewer(viewer);
        },
        Math.max(1, ttlMs),
      ),
    };
    this.viewers.add(viewer);

    if (this.latest) {
      try {
        sink.write(`event: frame\ndata: ${JSON.stringify(this.latest)}\n\n`);
        viewer.lastFrameAtMs = Date.now();
      } catch {
        this.removeViewer(viewer);
      }
    }

    return {
      isActive: () => !this.stopped && this.viewers.has(viewer),
      remove: () => this.removeViewer(viewer),
    };
  }

  removeViewersMatching(predicate: (meta: ScreencastViewerMeta) => boolean): void {
    for (const viewer of [...this.viewers]) {
      if (
        predicate({
          ...(viewer.tokenId !== undefined ? { tokenId: viewer.tokenId } : {}),
          ...(viewer.tokenHash !== undefined ? { tokenHash: viewer.tokenHash } : {}),
        })
      ) {
        this.removeViewer(viewer);
      }
    }
  }

  closeAllViewers(): void {
    for (const viewer of [...this.viewers]) {
      this.removeViewer(viewer);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearSettleTimer();
    this.unsubscribeFrame();
    this.unsubscribeFrame = () => {};
    this.unsubscribeTabChange();
    this.closeAllViewers();
    if (this.started) {
      try {
        await this.handle.dispatchGuardedCdp("Page.stopScreencast", undefined, {
          scope: "session",
          sessionId: this.handle.sessionId,
        });
      } catch {
        // ignore if control or CDP is already closed
      }
    }
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== undefined) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
  }

  private scheduleSettleCapture(): void {
    if (this.stopped || this.settleDelayMs <= 0 || this.viewers.size === 0) return;
    this.clearSettleTimer();
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      if (this.stopped || this.viewers.size === 0) return;
      if (this.canBroadcast && !this.canBroadcast()) return;
      void this.captureOnDemand().then((frame) => {
        if (frame && !this.stopped && this.viewers.size > 0) {
          this.broadcastFrame(frame, { force: true });
        }
      });
    }, this.settleDelayMs);
    this.settleTimer.unref?.();
  }

  private removeViewer(viewer: ActiveViewer): void {
    if (!this.viewers.delete(viewer)) return;
    clearTimeout(viewer.expiryTimer);
    if (this.viewers.size === 0) this.clearSettleTimer();
    try {
      viewer.sink.end();
    } catch {
      // ignore
    }
  }
}
