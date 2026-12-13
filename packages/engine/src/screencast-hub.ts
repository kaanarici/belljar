// SPDX-License-Identifier: Apache-2.0
import type http from "node:http";

/** The slice of `GuardedControlBridge` a screencast needs (kept local so control.ts can own one). */
export interface ScreencastBridge {
  readonly sessionId: string;
  onActiveTabChange(listener: (previousSessionId: string) => void): () => void;
  dispatchGuardedCdp<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: { scope?: "session" | "browser"; sessionId?: string },
  ): Promise<T>;
  subscribeGuardedEvents(
    handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
    options?: { method?: string; sessionOnly?: boolean; onInactive?: () => void },
  ): () => void;
}

export interface ScreencastFrame {
  index: number;
  capturedAtMs: number;
  width: number;
  height: number;
  mimeType: "image/jpeg";
  data: string;
}

/** Raw frame consumer (e.g. a recorder) that skips SSE formatting. */
export type ScreencastFrameListener = (frame: ScreencastFrame) => void;

export interface ScreencastHubOptions {
  handle: ScreencastBridge;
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

export interface ScreencastSinkHandle {
  isActive(): boolean;
  remove(): void;
}

interface ActiveViewer {
  readonly sink: ScreencastSink;
  readonly expiryTimer: ReturnType<typeof setTimeout>;
  readonly meta: ScreencastViewerMeta;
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

const sseFrame = (frame: ScreencastFrame): string => `event: frame\ndata: ${JSON.stringify(frame)}\n\n`;

export class ScreencastHub {
  private readonly handle: ScreencastBridge;
  private readonly options: ScreencastHubOptions;
  readonly quality: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly everyNthFrame: number;
  readonly settleDelayMs: number;
  private readonly viewers = new Set<ActiveViewer>();
  private readonly frameListeners = new Set<ScreencastFrameListener>();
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
    this.options = options;
    this.quality = Math.min(100, Math.max(10, options.quality ?? 65));
    this.maxWidth = options.maxWidth ?? 1280;
    this.maxHeight = options.maxHeight ?? 720;
    this.everyNthFrame = Math.max(1, options.everyNthFrame ?? 1);
    this.settleDelayMs = Math.max(0, options.settleDelayMs ?? 150);
    this.viewportWidth = options.initialWidth ?? this.maxWidth;
    this.viewportHeight = options.initialHeight ?? this.maxHeight;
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

  private send(method: string, params?: Record<string, unknown>, sessionId = this.handle.sessionId) {
    return this.handle.dispatchGuardedCdp<{ data?: string }>(method, params, { scope: "session", sessionId });
  }

  private canBroadcast(): boolean {
    return this.options.canBroadcast?.() ?? true;
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    const { onInactive } = this.options;
    this.unsubscribeFrame = this.handle.subscribeGuardedEvents(
      (_method, params) => {
        if (typeof params.sessionId === "number") {
          void this.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
        }
        if (this.stopped || !this.canBroadcast()) return;
        const data = typeof params.data === "string" ? params.data : "";
        if (!data) return;
        const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
        this.setViewportSize(meta?.deviceWidth ?? 0, meta?.deviceHeight ?? 0);
        this.options.onViewportResize?.(this.viewportWidth, this.viewportHeight);
        this.broadcastFrame(this.nextFrame(data));
        this.scheduleSettleCapture();
      },
      { method: "Page.screencastFrame", sessionOnly: true, ...(onInactive ? { onInactive } : {}) },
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
      void this.send("Page.stopScreencast", undefined, previousSessionId).catch(() => {});
      void this.startScreencastOnActiveTab()
        .then(() => this.captureOnDemand())
        .then((frame) => {
          if (frame) this.broadcastFrame(frame);
        })
        .catch(() => {});
    });
  }

  private async startScreencastOnActiveTab(): Promise<void> {
    const { quality, maxWidth, maxHeight, everyNthFrame } = this;
    await this.send("Page.startScreencast", { format: "jpeg", quality, maxWidth, maxHeight, everyNthFrame });
  }

  private nextFrame(data: string): ScreencastFrame {
    this.frameIndex += 1;
    const { frameIndex: index, viewportWidth: width, viewportHeight: height } = this;
    return { index, capturedAtMs: Date.now(), width, height, mimeType: "image/jpeg", data };
  }

  async captureOnDemand(): Promise<ScreencastFrame | null> {
    if (this.stopped) return null;
    try {
      const snap = await this.send("Page.captureScreenshot", { format: "jpeg", quality: this.quality });
      if (snap.data) {
        this.latest = this.nextFrame(snap.data);
        return this.latest;
      }
    } catch {
      // ignore screenshot failure when lease is closing
    }
    return null;
  }

  broadcastFrame(frame: ScreencastFrame, options: { force?: boolean } = {}): void {
    if (this.stopped) return;
    if (!this.canBroadcast()) {
      this.closeAllViewers();
      return;
    }
    this.latest = frame;
    for (const listener of [...this.frameListeners]) {
      try {
        listener(frame);
      } catch {
        // a failing listener must not starve the others
      }
    }
    if (this.viewers.size === 0) return;
    const payload = sseFrame(frame);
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
  ): ScreencastSinkHandle {
    const end = () => {
      if (!res.writableEnded) res.end();
      res.destroy();
    };
    const write = (chunk: string) => {
      if (res.writableEnded || res.destroyed) throw new Error("viewer_closed");
      res.write(chunk);
    };
    const handle = this.addSink({ write, end }, ttlMs, meta);
    req.on("close", handle.remove);
    return handle;
  }

  addSink(sink: ScreencastSink, ttlMs: number, options: ScreencastSinkOptions = {}): ScreencastSinkHandle {
    const { tokenId, tokenHash } = options;
    const viewer: ActiveViewer = {
      sink,
      meta: { tokenId, tokenHash },
      minFrameIntervalMs: Math.max(0, options.minFrameIntervalMs ?? 0),
      lastFrameAtMs: 0,
      expiryTimer: setTimeout(() => this.removeViewer(viewer), Math.max(1, ttlMs)),
    };
    this.viewers.add(viewer);
    if (this.latest) {
      try {
        sink.write(sseFrame(this.latest));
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

  addFrameListener(listener: ScreencastFrameListener): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  removeViewersMatching(predicate: (meta: ScreencastViewerMeta) => boolean): void {
    for (const viewer of [...this.viewers]) {
      if (predicate({ ...viewer.meta })) this.removeViewer(viewer);
    }
  }

  closeAllViewers(): void {
    for (const viewer of [...this.viewers]) this.removeViewer(viewer);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearSettleTimer();
    this.unsubscribeFrame();
    this.unsubscribeFrame = () => {};
    this.unsubscribeTabChange();
    this.closeAllViewers();
    this.frameListeners.clear();
    // ignore if control or CDP is already closed
    if (this.started) await this.send("Page.stopScreencast").catch(() => {});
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
      if (this.stopped || this.viewers.size === 0 || !this.canBroadcast()) return;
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

export const MAX_SCREENCAST_SUBSCRIBERS = 16;

export class ScreencastSubscriberLimitError extends Error {
  readonly code = "SCREENCAST_SUBSCRIBER_LIMIT" as const;
  constructor(readonly limit: number) {
    super(`screencast is limited to ${limit} concurrent subscribers`);
    this.name = "ScreencastSubscriberLimitError";
  }
}

export interface SharedScreencastOptions
  extends Omit<ScreencastHubOptions, "handle" | "onInactive" | "onViewportResize"> {
  /** Cap on SSE sinks plus frame listeners (default `MAX_SCREENCAST_SUBSCRIBERS`). */
  maxSubscribers?: number;
}

/**
 * The one CDP screencast for a control: the first subscriber (SSE sink or frame listener) starts
 * `Page.startScreencast`, only the last one leaving stops it, and a restart waits for that stop.
 */
export class SharedScreencast {
  readonly #handle: ScreencastBridge;
  readonly #options: SharedScreencastOptions;
  readonly #maxSubscribers: number;
  readonly #sinks = new Set<object>();
  readonly #listeners = new Set<object>();
  #hub: Promise<ScreencastHub> | undefined;
  #last: ScreencastHub | undefined;
  /** The previous stream's `Page.stopScreencast`; a restart waits for it ("Screencast is already active"). */
  #stopping: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(handle: ScreencastBridge, options: SharedScreencastOptions = {}) {
    this.#handle = handle;
    this.#options = options;
    this.#maxSubscribers = Math.max(1, options.maxSubscribers ?? MAX_SCREENCAST_SUBSCRIBERS);
  }

  get activeViewers(): number {
    return this.#sinks.size;
  }
  /** SSE sinks plus frame listeners; the stream runs while this is above zero. */
  get activeSubscribers(): number {
    return this.#sinks.size + this.#listeners.size;
  }
  get streaming(): boolean {
    return this.#hub !== undefined;
  }
  get width(): number {
    return this.#last?.width ?? this.#options.initialWidth ?? this.#options.maxWidth ?? 1280;
  }
  get height(): number {
    return this.#last?.height ?? this.#options.initialHeight ?? this.#options.maxHeight ?? 720;
  }

  async addSink(
    sink: ScreencastSink,
    ttlMs: number,
    options: ScreencastSinkOptions = {},
  ): Promise<ScreencastSinkHandle> {
    const { hub, release } = await this.#subscribe(this.#sinks);
    const end = () => {
      release();
      sink.end();
    };
    const viewer = hub.addSink({ write: (chunk) => sink.write(chunk), end }, ttlMs, options);
    if (!hub.latestFrame) {
      void hub.captureOnDemand().then((frame) => {
        if (frame && viewer.isActive()) hub.broadcastFrame(frame);
      });
    }
    return viewer;
  }

  /** Every frame, unformatted; counts as a subscriber until the returned (idempotent) detach runs. */
  async addFrameListener(listener: ScreencastFrameListener): Promise<() => void> {
    const { hub, release } = await this.#subscribe(this.#listeners);
    const off = hub.addFrameListener(listener);
    return () => {
      off();
      release();
    };
  }

  /** Latest streamed frame, or a one-off screenshot when nobody is watching. */
  async frame(): Promise<ScreencastFrame | null> {
    if (this.#closed) return null;
    const hub = await this.#hub?.catch(() => undefined);
    return hub?.latestFrame ?? (hub ?? this.#createHub()).captureOnDemand();
  }

  removeViewersMatching(predicate: (meta: ScreencastViewerMeta) => boolean): void {
    void this.#hub?.then((hub) => hub.removeViewersMatching(predicate)).catch(() => {});
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#sinks.clear();
    this.#listeners.clear();
    this.#stopHub();
    await this.#stopping;
  }

  /** Reserves a slot synchronously (so concurrent callers count), then joins or starts the stream. */
  async #subscribe(bucket: Set<object>): Promise<{ hub: ScreencastHub; release: () => void }> {
    const max = this.#maxSubscribers;
    if (this.#closed) throw new Error("screencast_closed");
    if (this.activeSubscribers >= max) throw new ScreencastSubscriberLimitError(max);
    const token = {};
    bucket.add(token);
    const release = () => {
      if (bucket.delete(token) && this.activeSubscribers === 0) this.#stopHub();
    };
    try {
      const hub = await this.#ensureHub();
      if (this.#closed) throw new Error("screencast_closed");
      return { hub, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  #createHub(): ScreencastHub {
    return new ScreencastHub({
      ...this.#options,
      handle: this.#handle,
      initialWidth: this.width,
      initialHeight: this.height,
      onInactive: () => void this.close(),
    });
  }

  #ensureHub(): Promise<ScreencastHub> {
    this.#hub ??= (async () => {
      await this.#stopping;
      const hub = this.#createHub();
      this.#last = hub;
      await hub.start();
      return hub;
    })();
    const pending = this.#hub;
    pending.catch(() => {
      if (this.#hub === pending) this.#hub = undefined;
    });
    return pending;
  }

  #stopHub(): void {
    const hub = this.#hub;
    this.#hub = undefined;
    if (hub) this.#stopping = hub.then((h) => h.stop()).catch(() => {});
  }
}
