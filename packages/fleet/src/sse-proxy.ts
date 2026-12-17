// SPDX-License-Identifier: Apache-2.0

import { debuglog } from "node:util";
import { liveStreamBody, WIRE_LIMITS } from "@belljar/contracts";

const debug = debuglog("belljar-fleet");

/**
 * Proxies an SSE body one chunk at a time without buffering, and sheds stalled readers if
 * downstream stops pulling for `maxStallMs` while an upstream chunk is waiting.
 */
export function createBoundedProxySseBody(
  upstream: ReadableStream<Uint8Array>,
  maxStallMs: number = WIRE_LIMITS.MAX_LIVE_VIEW_STALL_MS,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  let closed = false;
  let pending: Uint8Array | null = null;
  let reading = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;

  const clearStall = (): void => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };
  const teardown = (): void => {
    if (closed) return;
    closed = true;
    clearStall();
    pending = null;
    void reader.cancel("slow_viewer_shed").catch((err) => debug("SSE cancel failed (%s)", String(err)));
    if (ctrl) {
      try {
        ctrl.close();
      } catch (err) {
        debug("SSE close failed (%s)", String(err));
      }
      ctrl = undefined;
    }
  };
  const armStall = (): void => {
    if (closed || stallTimer !== undefined) return;
    stallTimer = setTimeout(
      () => {
        stallTimer = undefined;
        if (!closed && pending) teardown();
      },
      Math.max(50, maxStallMs),
    );
    stallTimer.unref?.();
  };
  const enqueueOrTeardown = (c: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array): boolean => {
    try {
      c.enqueue(chunk);
      return true;
    } catch {
      teardown();
      return false;
    }
  };
  const pumpNext = (): void => {
    if (closed || reading || pending) return;
    reading = true;
    void reader.read().then(
      ({ done, value }) => {
        reading = false;
        if (closed) return;
        if (done) return teardown();
        if (!value || value.byteLength === 0) return pumpNext();
        if (ctrl && (ctrl.desiredSize ?? 0) > 0) {
          clearStall();
          if (enqueueOrTeardown(ctrl, value)) pumpNext();
          return;
        }
        pending = value;
        armStall();
      },
      () => {
        reading = false;
        teardown();
      },
    );
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        ctrl = controller;
        pumpNext();
      },
      pull(controller) {
        if (closed) return;
        clearStall();
        if (pending) {
          const chunk = pending;
          pending = null;
          if (!enqueueOrTeardown(controller, chunk)) return;
        }
        pumpNext();
      },
      cancel: teardown,
    },
    new ByteLengthQueuingStrategy({ highWaterMark: WIRE_LIMITS.MAX_LIVE_VIEW_BUFFERED_BYTES }),
  );
}

export function wrapProxyLiveStreamResponse(upstreamRes: Response, headers: Headers): Response {
  headers.set("x-accel-buffering", "no");
  headers.set("connection", "close");
  return new Response(upstreamRes.body ? liveStreamBody(createBoundedProxySseBody(upstreamRes.body)) : null, {
    status: upstreamRes.status,
    headers,
  });
}
