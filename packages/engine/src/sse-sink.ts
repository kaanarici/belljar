// SPDX-License-Identifier: Apache-2.0
import type http from "node:http";
import { debuglog } from "node:util";
import { WIRE_LIMITS } from "@belljar/contracts";

const debug = debuglog("belljar");
const TEXT_ENCODER = new TextEncoder();

export interface SharedSseFrame<F = unknown> {
  readonly frame: F;
  readonly text: string;
  readonly bytes: Uint8Array;
}

/** Encodes one SSE frame payload once so every viewer shares the same UTF-8 byte buffer by reference. */
export function encodeSharedSseFrame<F>(frame: F): SharedSseFrame<F> {
  const text = `event: frame\ndata: ${JSON.stringify(frame)}\n\n`;
  return { frame, text, bytes: TEXT_ENCODER.encode(text) };
}

export interface BoundedSseSink {
  write(chunk: string): void;
  /**
   * Zero-copy binary write using the shared frame buffer. Returns true once the sink owns the bytes
   * (it flushes any remainder on drain) and false only when it refused them because it is still busy.
   */
  writeBytes?(bytes: Uint8Array): boolean | undefined;
  /** Current outbound queued bytes on this viewer's socket/stream. */
  bufferedBytes?(): number;
  /** Subscribes to socket/stream drain progress so coalesced frames flush and stall timers reset. */
  onDrain?(listener: () => void): () => void;
  end(): void;
}

export interface BoundedSseOptions {
  readonly chunkBytes?: number;
  readonly maxBufferedBytes?: number;
  readonly onEnd?: () => void;
}

/**
 * Bounded 64 KiB chunked SSE sink for Node/Bun `http.ServerResponse`.
 * Shares the caller's `Uint8Array` by reference (zero prefix recopy, zero per-viewer frame history),
 * signals backpressure when `writableLength` hits `maxBufferedBytes`, and resets/destroys stalled sockets.
 */
export function createBoundedHttpSseSink(
  res: http.ServerResponse,
  options: BoundedSseOptions = {},
): BoundedSseSink {
  const chunkBytes = Math.max(4 * 1024, options.chunkBytes ?? WIRE_LIMITS.STREAM_CHUNK_BYTES);
  const maxBufferedBytes = Math.max(
    chunkBytes,
    options.maxBufferedBytes ?? WIRE_LIMITS.MAX_LIVE_VIEW_BUFFERED_BYTES,
  );
  let active: Uint8Array | null = null;
  let offset = 0;
  let waitingDrain = false;
  let ended = false;
  const drainListeners = new Set<() => void>();

  const notifyDrain = (): void => {
    for (const fn of [...drainListeners]) {
      try {
        fn();
      } catch (error) {
        debug("sse-sink: drain listener failed (%s)", String(error));
      }
    }
  };

  const pump = (): boolean => {
    if (ended || res.writableEnded || res.destroyed) return false;
    while (active && offset < active.byteLength) {
      if ((res.writableLength ?? 0) >= maxBufferedBytes) {
        armDrain();
        return false;
      }
      const nextEnd = Math.min(active.byteLength, offset + chunkBytes);
      const slice = active.subarray(offset, nextEnd);
      offset = nextEnd;
      const ok = res.write(slice);
      if (!ok || (res.writableLength ?? 0) >= maxBufferedBytes) {
        armDrain();
        return false;
      }
    }
    active = null;
    offset = 0;
    return true;
  };

  const onDrain = (): void => {
    waitingDrain = false;
    if (ended || res.writableEnded || res.destroyed) return;
    if (pump()) notifyDrain();
  };

  const armDrain = (): void => {
    if (waitingDrain || ended) return;
    waitingDrain = true;
    res.once("drain", onDrain);
  };

  return {
    write(chunk: string): void {
      if (ended || res.writableEnded || res.destroyed) throw new Error("viewer_closed");
      this.writeBytes?.(TEXT_ENCODER.encode(chunk));
    },
    writeBytes(bytes: Uint8Array): boolean {
      if (ended || res.writableEnded || res.destroyed) throw new Error("viewer_closed");
      if (active || waitingDrain || (res.writableLength ?? 0) >= maxBufferedBytes) {
        armDrain();
        return false;
      }
      active = bytes;
      offset = 0;
      pump();
      return true;
    },
    bufferedBytes(): number {
      const rem = active ? active.byteLength - offset : 0;
      return (res.writableLength ?? 0) + rem;
    },
    onDrain(listener: () => void): () => void {
      drainListeners.add(listener);
      return () => void drainListeners.delete(listener);
    },
    end(): void {
      if (ended) return;
      ended = true;
      const hadBackpressure = waitingDrain || active !== null || (res.writableLength ?? 0) > 0;
      active = null;
      offset = 0;
      if (waitingDrain) {
        waitingDrain = false;
        res.off("drain", onDrain);
      }
      drainListeners.clear();
      try {
        options.onEnd?.();
      } catch (error) {
        debug("sse-sink: onEnd callback failed (%s)", String(error));
      }
      try {
        const sock = res.socket as { resetAndDestroy?: () => void } | null | undefined;
        if (hadBackpressure && typeof sock?.resetAndDestroy === "function") {
          sock.resetAndDestroy();
        } else {
          if (!res.writableEnded) res.end();
          res.destroy();
        }
      } catch (error) {
        debug("sse-sink: http socket teardown failed (%s)", String(error));
      }
    },
  };
}

/**
 * Bounded 64 KiB chunked SSE sink backed by a Web `ReadableStream<Uint8Array>`.
 * Holds at most one shared frame reference and pumps chunks strictly on downstream `pull()`.
 */
export function createBoundedWebSseStream(
  options: BoundedSseOptions & { readonly initialComment?: string } = {},
): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly sink: BoundedSseSink;
  readonly isClosed: () => boolean;
} {
  const chunkBytes = Math.max(4 * 1024, options.chunkBytes ?? WIRE_LIMITS.STREAM_CHUNK_BYTES);
  const maxBufferedBytes = Math.max(
    chunkBytes,
    options.maxBufferedBytes ?? WIRE_LIMITS.MAX_LIVE_VIEW_BUFFERED_BYTES,
  );
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let active: Uint8Array | null = null;
  let offset = 0;
  let closed = false;
  const drainListeners = new Set<() => void>();

  const notifyDrain = (): void => {
    for (const fn of [...drainListeners]) {
      try {
        fn();
      } catch (error) {
        debug("sse-sink: web drain listener failed (%s)", String(error));
      }
    }
  };

  const pump = (): boolean => {
    if (closed || !controller) return false;
    while (active && offset < active.byteLength) {
      if ((controller.desiredSize ?? 0) <= 0) return false;
      const nextEnd = Math.min(active.byteLength, offset + chunkBytes);
      const slice = active.subarray(offset, nextEnd);
      offset = nextEnd;
      try {
        controller.enqueue(slice);
      } catch {
        closeStream();
        return false;
      }
      if ((controller.desiredSize ?? 0) <= 0) return false;
    }
    active = null;
    offset = 0;
    return true;
  };

  const closeStream = (): void => {
    if (closed) return;
    closed = true;
    active = null;
    offset = 0;
    drainListeners.clear();
    try {
      options.onEnd?.();
    } catch (error) {
      debug("sse-sink: web onEnd failed (%s)", String(error));
    }
    if (controller) {
      try {
        controller.close();
      } catch (error) {
        debug("sse-sink: stream controller close failed (%s)", String(error));
      }
      controller = undefined;
    }
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(ctrl) {
        controller = ctrl;
        if (closed) {
          try {
            ctrl.close();
          } catch (error) {
            debug("sse-sink: early stream close failed (%s)", String(error));
          }
          controller = undefined;
          return;
        }
        if (options.initialComment) {
          ctrl.enqueue(TEXT_ENCODER.encode(options.initialComment));
        }
        if (active && pump()) notifyDrain();
      },
      pull() {
        if (closed) return;
        if (active) {
          if (pump()) notifyDrain();
        } else {
          notifyDrain();
        }
      },
      cancel() {
        closeStream();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: maxBufferedBytes }),
  );

  const sink: BoundedSseSink = {
    write(chunk: string): void {
      if (closed) throw new Error("live_stream_closed");
      this.writeBytes?.(TEXT_ENCODER.encode(chunk));
    },
    writeBytes(bytes: Uint8Array): boolean {
      if (closed) throw new Error("live_stream_closed");
      if (active) return false;
      if (controller && (controller.desiredSize ?? 0) <= 0) return false;
      active = bytes;
      offset = 0;
      pump();
      return true;
    },
    bufferedBytes(): number {
      const rem = active ? active.byteLength - offset : 0;
      const desired = controller?.desiredSize ?? maxBufferedBytes;
      const queued = Math.max(0, maxBufferedBytes - desired);
      return queued + rem;
    },
    onDrain(listener: () => void): () => void {
      drainListeners.add(listener);
      return () => void drainListeners.delete(listener);
    },
    end(): void {
      closeStream();
    },
  };

  return { stream, sink, isClosed: () => closed };
}

export function wrapSinkWithEnd(sink: BoundedSseSink, end: () => void): BoundedSseSink {
  return {
    write: (chunk) => sink.write(chunk),
    ...(sink.writeBytes ? { writeBytes: (bytes) => sink.writeBytes?.(bytes) } : {}),
    ...(sink.bufferedBytes ? { bufferedBytes: () => sink.bufferedBytes?.() ?? 0 } : {}),
    ...(sink.onDrain ? { onDrain: (listener) => sink.onDrain?.(listener) ?? (() => {}) } : {}),
    end,
  };
}

export interface ViewerDeliveryState<F> {
  readonly sink: BoundedSseSink;
  lastFrameAtMs: number;
  pendingFrame: SharedSseFrame<F> | null;
  stalledSinceMs: number | null;
  lastBufferedBytes: number;
  stallTimer: ReturnType<typeof setTimeout> | undefined;
  offDrain: (() => void) | undefined;
}

export interface ViewerBackpressurePolicy<F, V extends ViewerDeliveryState<F>> {
  readonly maxBufferedBytes: number;
  readonly maxStallMs: number;
  readonly isAlive: (viewer: V) => boolean;
  readonly onCoalesced: () => void;
  readonly onShed: (viewer: V) => void;
  readonly onError: (viewer: V) => void;
}

export function clearViewerStall<F>(viewer: ViewerDeliveryState<F>): void {
  viewer.stalledSinceMs = null;
  viewer.lastBufferedBytes = 0;
  if (viewer.stallTimer !== undefined) {
    clearTimeout(viewer.stallTimer);
    viewer.stallTimer = undefined;
  }
}

export function cleanupViewerDelivery<F>(viewer: ViewerDeliveryState<F>): void {
  clearViewerStall(viewer);
  viewer.pendingFrame = null;
  viewer.offDrain?.();
  viewer.offDrain = undefined;
}

function armViewerStall<F, V extends ViewerDeliveryState<F>>(
  viewer: V,
  now: number,
  buffered: number,
  policy: ViewerBackpressurePolicy<F, V>,
): void {
  if (viewer.stalledSinceMs === null) {
    viewer.stalledSinceMs = now;
    viewer.lastBufferedBytes = buffered;
  } else if (buffered < viewer.lastBufferedBytes) {
    // Progress resets the stall clock; total duration is never penalized while draining.
    viewer.stalledSinceMs = now;
    viewer.lastBufferedBytes = buffered;
    if (viewer.stallTimer !== undefined) {
      clearTimeout(viewer.stallTimer);
      viewer.stallTimer = undefined;
    }
  } else if (now - viewer.stalledSinceMs >= policy.maxStallMs) {
    policy.onShed(viewer);
    return;
  }
  if (viewer.stallTimer === undefined) {
    const remaining = Math.max(10, policy.maxStallMs - (now - viewer.stalledSinceMs));
    viewer.stallTimer = setTimeout(() => {
      viewer.stallTimer = undefined;
      if (!policy.isAlive(viewer)) return;
      const cur = viewer.sink.bufferedBytes?.() ?? 0;
      if (cur === 0 && !viewer.pendingFrame) {
        clearViewerStall(viewer);
        return;
      }
      if (cur < viewer.lastBufferedBytes) {
        armViewerStall(viewer, Date.now(), cur, policy);
        return;
      }
      policy.onShed(viewer);
    }, remaining);
    viewer.stallTimer.unref?.();
  }
}

/** Delivers one shared frame or coalesces it into the viewer's single slot while bounding bytes and stall age. */
export function deliverSharedFrame<F, V extends ViewerDeliveryState<F>>(
  viewer: V,
  shared: SharedSseFrame<F>,
  now: number,
  policy: ViewerBackpressurePolicy<F, V>,
): void {
  const buffered = viewer.sink.bufferedBytes?.() ?? 0;
  if (buffered >= policy.maxBufferedBytes) {
    viewer.pendingFrame = shared;
    policy.onCoalesced();
    armViewerStall(viewer, now, buffered, policy);
    return;
  }
  try {
    let accepted = true;
    if (viewer.sink.writeBytes) {
      accepted = viewer.sink.writeBytes(shared.bytes) !== false;
    } else {
      viewer.sink.write(shared.text);
    }
    if (!accepted) {
      viewer.pendingFrame = shared;
      policy.onCoalesced();
      armViewerStall(viewer, now, viewer.sink.bufferedBytes?.() ?? buffered, policy);
      return;
    }
    viewer.pendingFrame = null;
    viewer.lastFrameAtMs = now;
    const afterBuffered = viewer.sink.bufferedBytes?.() ?? 0;
    if (afterBuffered > 0) armViewerStall(viewer, now, afterBuffered, policy);
    else clearViewerStall(viewer);
  } catch {
    policy.onError(viewer);
  }
}

export function attachViewerDrain<F, V extends ViewerDeliveryState<F>>(
  viewer: V,
  policy: ViewerBackpressurePolicy<F, V>,
): void {
  viewer.offDrain = viewer.sink.onDrain?.(() => {
    if (!policy.isAlive(viewer)) return;
    clearViewerStall(viewer);
    const pending = viewer.pendingFrame;
    if (pending) {
      viewer.pendingFrame = null;
      deliverSharedFrame(viewer, pending, Date.now(), policy);
    }
  });
}

export function extractRequestToken(req: http.IncomingMessage, parsedUrl: URL, allowQueryFallback: boolean) {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return (
    bearer || (allowQueryFallback ? parsedUrl.searchParams.get("token")?.trim() : undefined) || undefined
  );
}

export const MAX_SCREENCAST_SUBSCRIBERS = 16;

export class ScreencastSubscriberLimitError extends Error {
  readonly code = "SCREENCAST_SUBSCRIBER_LIMIT" as const;
  constructor(readonly limit: number) {
    super(`screencast is limited to ${limit} concurrent subscribers`);
    this.name = "ScreencastSubscriberLimitError";
  }
}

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
  /** Tab (CDP targetId) the frame shows, once resolved. */
  tabId?: string;
}

export type ScreencastFrameListener = (frame: ScreencastFrame) => void;

export interface ScreencastViewerMeta {
  tokenId?: string;
  tokenHash?: string;
}

export interface ScreencastSinkOptions extends ScreencastViewerMeta {
  minFrameIntervalMs?: number;
}

export interface ScreencastSinkHandle {
  isActive(): boolean;
  remove(): void;
}
