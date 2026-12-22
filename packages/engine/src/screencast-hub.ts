// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import { WIRE_LIMITS } from "@belljar/contracts";
import {
  attachViewerDrain,
  type BoundedSseSink,
  cleanupViewerDelivery,
  deliverSharedFrame,
  encodeSharedSseFrame,
  extractRequestToken,
  MAX_SCREENCAST_SUBSCRIBERS,
  type ScreencastBridge,
  type ScreencastFrame,
  type ScreencastFrameListener,
  type ScreencastSinkHandle,
  type ScreencastSinkOptions,
  ScreencastSubscriberLimitError,
  type ScreencastViewerMeta,
  type SharedSseFrame,
  type ViewerBackpressurePolicy,
  type ViewerDeliveryState,
  wrapSinkWithEnd,
} from "./sse-sink.ts";

export type { ScreencastBridge, ScreencastFrame, ScreencastFrameListener };
export { extractRequestToken, MAX_SCREENCAST_SUBSCRIBERS, ScreencastSubscriberLimitError };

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
  /** Per-viewer outbound byte ceiling before coalescing/shedding (default `WIRE_LIMITS.MAX_LIVE_VIEW_BUFFERED_BYTES`). */
  maxViewerBufferedBytes?: number;
  /** Per-viewer no-progress stall timeout before shedding (default `WIRE_LIMITS.MAX_LIVE_VIEW_STALL_MS`). */
  maxViewerStallMs?: number;
}

export type ScreencastSink = BoundedSseSink;
const debug = debuglog("belljar");
const onFailure = (op: string) => () => debug("screencast: %s failed", op);
type CdpReply = { data?: string; targetInfo?: { targetId?: string } };

interface ActiveViewer extends ViewerDeliveryState<ScreencastFrame> {
  readonly expiryTimer: ReturnType<typeof setTimeout>;
  readonly meta: ScreencastViewerMeta;
  readonly minFrameIntervalMs: number;
}

export class ScreencastHub {
  private readonly handle: ScreencastBridge;
  readonly quality: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly everyNthFrame: number;
  readonly settleDelayMs: number;
  readonly maxViewerBufferedBytes: number;
  readonly maxViewerStallMs: number;
  private readonly viewers = new Set<ActiveViewer>();
  private readonly frameListeners = new Set<ScreencastFrameListener>();
  private latest: ScreencastFrame | null = null;
  private latestShared: SharedSseFrame<ScreencastFrame> | null = null;
  private frameIndex = 0;
  private viewportWidth: number;
  private viewportHeight: number;
  private readonly unsubscribers: Array<() => void> = [];
  private streamingSessionId: string | null = null;
  private readonly tabIds = new Map<string, string>();
  private syncPromise: Promise<void> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;
  shedViewersCount = 0;
  coalescedFramesCount = 0;

  constructor(private readonly options: ScreencastHubOptions) {
    this.handle = options.handle;
    this.quality = Math.min(100, Math.max(10, options.quality ?? 65));
    this.maxWidth = options.maxWidth ?? 1280;
    this.maxHeight = options.maxHeight ?? 720;
    this.everyNthFrame = Math.max(1, options.everyNthFrame ?? 1);
    this.settleDelayMs = Math.max(0, options.settleDelayMs ?? 150);
    const bufferLimit = options.maxViewerBufferedBytes ?? WIRE_LIMITS.MAX_LIVE_VIEW_BUFFERED_BYTES;
    this.maxViewerBufferedBytes = Math.max(16 * 1024, bufferLimit);
    this.maxViewerStallMs = Math.max(50, options.maxViewerStallMs ?? WIRE_LIMITS.MAX_LIVE_VIEW_STALL_MS);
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
    return this.handle.dispatchGuardedCdp<CdpReply>(method, params, { scope: "session", sessionId });
  }

  private canBroadcast = (): boolean => this.options.canBroadcast?.() ?? true;

  private stopSession(sessionId: string): Promise<unknown> {
    if (this.streamingSessionId === sessionId) this.streamingSessionId = null;
    return this.send("Page.stopScreencast", undefined, sessionId).catch(onFailure("stop"));
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribers.push(
      this.handle.subscribeGuardedEvents(
        (_method, params, sid) => {
          const { sessionId, data } = params;
          if (typeof sessionId === "number")
            void this.send("Page.screencastFrameAck", { sessionId }).catch(onFailure("ack"));
          if (this.stopped || !this.canBroadcast() || typeof data !== "string" || !data) return;
          const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
          this.setViewportSize(meta?.deviceWidth ?? 0, meta?.deviceHeight ?? 0);
          this.options.onViewportResize?.(this.viewportWidth, this.viewportHeight);
          this.broadcastFrame(this.nextFrame(data, sid));
          this.scheduleSettleCapture();
        },
        { method: "Page.screencastFrame", sessionOnly: true, onInactive: this.options.onInactive },
      ),
      this.handle.onActiveTabChange(() => {
        if (this.stopped || this.syncPromise) return;
        void this.syncActiveTab()
          .then(() => this.captureOnDemand())
          .then((f) => f && this.broadcastFrame(f))
          .catch(onFailure("tab sync"));
      }),
    );
    try {
      await this.syncActiveTab();
    } catch (error) {
      for (const off of this.unsubscribers.splice(0)) off();
      this.started = false;
      throw error;
    }
  }

  private syncActiveTab(): Promise<void> {
    if (this.syncPromise) return this.syncPromise;
    const { quality, maxWidth, maxHeight, everyNthFrame } = this;
    const startParams = { format: "jpeg", quality, maxWidth, maxHeight, everyNthFrame };
    let finished = false;
    const run = (async () => {
      try {
        while (!this.stopped) {
          if (this.streamingSessionId && this.streamingSessionId !== this.handle.sessionId) {
            await this.stopSession(this.streamingSessionId);
            continue;
          }
          const target = this.handle.sessionId;
          if (this.streamingSessionId === target) return;
          await this.resolveTabId(target);
          await this.send("Page.startScreencast", startParams, target);
          if (this.stopped) {
            await this.stopSession(target);
            return;
          }
          this.streamingSessionId = target;
          if (this.handle.sessionId === target) return;
        }
      } finally {
        finished = true;
        this.syncPromise = null;
      }
    })();
    if (!finished) this.syncPromise = run;
    return run;
  }

  private async resolveTabId(sid: string): Promise<void> {
    if (this.tabIds.has(sid)) return;
    const { targetInfo } = await this.send("Target.getTargetInfo", {}, sid).catch((): CdpReply => ({}));
    if (targetInfo?.targetId) this.tabIds.set(sid, targetInfo.targetId);
  }

  private nextFrame(data: string, sid = ""): ScreencastFrame {
    this.frameIndex += 1;
    const { frameIndex: index, viewportWidth: width, viewportHeight: height } = this;
    const tabId = this.tabIds.get(sid);
    return { index, capturedAtMs: Date.now(), width, height, mimeType: "image/jpeg", data, tabId };
  }

  async captureOnDemand(): Promise<ScreencastFrame | null> {
    if (this.stopped) return null;
    const sid = this.handle.sessionId;
    const prior = this.latest;
    try {
      await this.resolveTabId(sid);
      const snap = await this.send("Page.captureScreenshot", { format: "jpeg", quality: this.quality }, sid);
      // A live frame or a tab change supersedes a screenshot still in flight.
      if (!snap.data || this.stopped || sid !== this.handle.sessionId || this.latest !== prior) return null;
      this.latest = this.nextFrame(snap.data, sid);
      this.latestShared = null;
      return this.latest;
    } catch {
      return null;
    }
  }

  private sharedFrameFor(frame: ScreencastFrame): SharedSseFrame<ScreencastFrame> {
    if (this.latest !== frame) return encodeSharedSseFrame(frame);
    this.latestShared ??= encodeSharedSseFrame(frame);
    return this.latestShared;
  }

  private deliveryPolicy(): ViewerBackpressurePolicy<ScreencastFrame, ActiveViewer> {
    return {
      maxBufferedBytes: this.maxViewerBufferedBytes,
      maxStallMs: this.maxViewerStallMs,
      isAlive: (v) => this.viewers.has(v),
      onCoalesced: () => void this.coalescedFramesCount++,
      onShed: (v) => {
        this.shedViewersCount += 1;
        this.removeViewer(v);
      },
      onError: (v) => this.removeViewer(v),
    };
  }

  broadcastFrame(frame: ScreencastFrame, options: { force?: boolean } = {}): void {
    if (this.stopped) return;
    if (!this.canBroadcast()) {
      this.closeAllViewers();
      return;
    }
    // A newer frame can also land between capture resolution and its broadcast callback.
    if (this.latest && frame.index < this.latest.index) return;
    this.latest = frame;
    this.latestShared = null;
    for (const listener of [...this.frameListeners]) {
      try {
        listener(frame);
      } catch {
        debug("screencast: frame listener failed");
      }
    }
    if (this.viewers.size === 0) return;
    const shared = this.sharedFrameFor(frame);
    const policy = this.deliveryPolicy();
    const now = Date.now();
    for (const viewer of [...this.viewers]) {
      if (!options.force && now - viewer.lastFrameAtMs < viewer.minFrameIntervalMs) continue;
      deliverSharedFrame(viewer, shared, now, policy);
    }
  }

  addSink(sink: ScreencastSink, ttlMs: number, options: ScreencastSinkOptions = {}): ScreencastSinkHandle {
    const viewer: ActiveViewer = {
      sink,
      meta: { tokenId: options.tokenId, tokenHash: options.tokenHash },
      minFrameIntervalMs: Math.max(0, options.minFrameIntervalMs ?? 0),
      lastFrameAtMs: 0,
      pendingFrame: null,
      stalledSinceMs: null,
      lastBufferedBytes: 0,
      stallTimer: undefined,
      offDrain: undefined,
      expiryTimer: setTimeout(() => this.removeViewer(viewer), Math.max(1, ttlMs)),
    };
    const policy = this.deliveryPolicy();
    attachViewerDrain(viewer, policy);
    this.viewers.add(viewer);
    if (this.latest) deliverSharedFrame(viewer, this.sharedFrameFor(this.latest), Date.now(), policy);
    return {
      isActive: () => !this.stopped && this.viewers.has(viewer),
      remove: () => this.removeViewer(viewer),
    };
  }

  addFrameListener(listener: ScreencastFrameListener): () => void {
    this.frameListeners.add(listener);
    return () => void this.frameListeners.delete(listener);
  }

  removeViewersMatching(predicate: (meta: ScreencastViewerMeta) => boolean): void {
    for (const viewer of [...this.viewers]) if (predicate({ ...viewer.meta })) this.removeViewer(viewer);
  }

  closeAllViewers(): void {
    for (const viewer of [...this.viewers]) this.removeViewer(viewer);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearSettleTimer();
    for (const off of this.unsubscribers.splice(0)) off();
    this.closeAllViewers();
    this.frameListeners.clear();
    if (this.syncPromise) await this.syncPromise.catch(onFailure("tab sync during stop"));
    if (this.streamingSessionId) await this.stopSession(this.streamingSessionId);
  }

  private clearSettleTimer(): void {
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
  }

  private scheduleSettleCapture(): void {
    if (this.stopped || this.settleDelayMs <= 0 || this.viewers.size === 0) return;
    this.clearSettleTimer();
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      if (this.stopped || this.viewers.size === 0 || !this.canBroadcast()) return;
      void this.captureOnDemand().then((frame) => {
        if (frame && !this.stopped && this.viewers.size > 0) this.broadcastFrame(frame, { force: true });
      });
    }, this.settleDelayMs);
    this.settleTimer.unref?.();
  }

  private removeViewer(viewer: ActiveViewer): void {
    if (!this.viewers.delete(viewer)) return;
    clearTimeout(viewer.expiryTimer);
    cleanupViewerDelivery(viewer);
    if (this.viewers.size === 0) this.clearSettleTimer();
    try {
      viewer.sink.end();
    } catch {
      debug("screencast: sink end failed");
    }
  }
}

export interface SharedScreencastOptions
  extends Omit<ScreencastHubOptions, "handle" | "onInactive" | "onViewportResize"> {
  /** Cap on SSE sinks plus frame listeners (default `MAX_SCREENCAST_SUBSCRIBERS`). */
  maxSubscribers?: number;
  /** Called when a person starts watching; what it returns, when they stop. A recording is not a viewer. */
  onViewer?: () => () => void;
}

type ViewerSlot = { pending?: ScreencastViewerMeta; cancelled: boolean };

/** Single CDP screencast per control: starts on first subscriber, stops on last, restarts wait for stop. */
export class SharedScreencast {
  readonly #handle: ScreencastBridge;
  readonly #options: SharedScreencastOptions;
  readonly #maxSubscribers: number;
  readonly #sinks = new Set<ViewerSlot>();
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

  async addSink(sink: ScreencastSink, ttlMs: number, opts?: ScreencastSinkOptions) {
    const { tokenId, tokenHash } = opts ?? {};
    const slot: ViewerSlot = { pending: { tokenId, tokenHash }, cancelled: false };
    const { hub, release } = await this.#subscribe(this.#sinks, slot);
    const left = this.#options.onViewer?.();
    const end = () => {
      left?.();
      release();
      sink.end();
    };
    if (slot.cancelled || this.#closed) {
      end();
      return { isActive: () => false, remove: () => {} };
    }
    delete slot.pending;
    const viewer = hub.addSink(wrapSinkWithEnd(sink, end), ttlMs, opts);
    if (!hub.latestFrame)
      void hub.captureOnDemand().then((f) => f && hub.activeViewers && hub.broadcastFrame(f));
    return viewer;
  }

  async addFrameListener(listener: ScreencastFrameListener): Promise<() => void> {
    const { hub, release } = await this.#subscribe(this.#listeners, {});
    const off = hub.addFrameListener(listener);
    return () => {
      off();
      release();
    };
  }

  async frame(): Promise<ScreencastFrame | null> {
    if (this.#closed) return null;
    const hub = (await this.#hub?.catch(onFailure("hub startup"))) ?? this.#createHub();
    const captured = hub.latestFrame ? null : await hub.captureOnDemand();
    // A viewer that joined meanwhile waits on its own capture, which now yields to this one: deliver it.
    if (captured && hub.activeViewers) hub.broadcastFrame(captured);
    return captured ?? hub.latestFrame;
  }

  removeViewersMatching(predicate: (meta: ScreencastViewerMeta) => boolean): void {
    // Fence joins still awaiting startup, and detach current viewers before another frame can arrive.
    for (const slot of this.#sinks) if (slot.pending && predicate({ ...slot.pending })) slot.cancelled = true;
    this.#last?.removeViewersMatching(predicate);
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
  async #subscribe<T>(bucket: Set<T>, token: T): Promise<{ hub: ScreencastHub; release: () => void }> {
    const max = this.#maxSubscribers;
    if (this.#closed) throw new Error("screencast_closed");
    if (this.activeSubscribers >= max) throw new ScreencastSubscriberLimitError(max);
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
    if (!this.#hub) {
      const pending = this.#stopping.then(async () => {
        const hub = this.#createHub();
        this.#last = hub;
        await hub.start();
        return hub;
      });
      pending.catch(() => {
        if (this.#hub === pending) this.#hub = undefined;
      });
      this.#hub = pending;
    }
    return this.#hub;
  }

  #stopHub(): void {
    const hub = this.#hub;
    this.#hub = undefined;
    if (hub) this.#stopping = hub.then((h) => h.stop()).catch(onFailure("hub shutdown"));
  }
}
