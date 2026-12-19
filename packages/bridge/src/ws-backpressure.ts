// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import type { CdpGatewaySocket } from "./gateway-protocol.ts";

const debug = debuglog("belljar");

const LARGE_FRAME_BYTES = WIRE_LIMITS.STREAM_CHUNK_BYTES;
const RECLAIM_CADENCE_BYTES = 1024 * 1024;

let largeFrameBytesSinceGc = 0;
let gcScheduled = false;

/** Triggers deferred incremental Bun/JSC reclaim on large-frame bursts and sheds without spiking control p99 (P21). */
export function maybeReclaimLargeBuffers(byteLength: number, force = false): void {
  const gc = (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun?.gc;
  if (!gc) return;
  if (!force) {
    if (byteLength < LARGE_FRAME_BYTES) return;
    largeFrameBytesSinceGc += byteLength;
    if (largeFrameBytesSinceGc < RECLAIM_CADENCE_BYTES) return;
  }
  largeFrameBytesSinceGc = 0;
  if (gcScheduled) return;
  gcScheduled = true;
  const t = setTimeout(() => {
    gcScheduled = false;
    gc(false);
  }, 0);
  t.unref?.();
}

export interface RawBunWsLike {
  send(data: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  getBufferedAmount(): number;
}

export interface BoundedWsOptions {
  readonly maxBufferedBytes?: number;
  readonly maxStallMs?: number;
  readonly onShed?: (code: number, reason: string) => void;
}

export interface BoundedWsAdapter extends CdpGatewaySocket {
  getBufferedAmount(): number;
  readonly isShed: () => boolean;
  readonly onDrain: () => void;
  readonly cleanup: () => void;
}

function hardCloseSocket(ws: RawBunWsLike, code: number, reason: string): void {
  try {
    if (typeof ws.terminate === "function") ws.terminate();
    else ws.close(code, reason);
  } catch (error) {
    debug("ws-backpressure: hard close failed (%s)", String(error));
  }
  maybeReclaimLargeBuffers(0, true);
}

/**
 * Wraps a Bun ServerWebSocket with progress-based stall-age shedding plus a byte ceiling above one max
 * frame (so one large reply never sheds a reader that keeps up), hard termination when shedding so C++
 * send buffers release right away, and P21 Bun/JSC reclaim cadence.
 */
export function createBoundedWsSocket(ws: RawBunWsLike, options: BoundedWsOptions = {}): BoundedWsAdapter {
  // Never below one max frame plus a chunk: a legal reply must not shed a reader that keeps up.
  const maxBufferedBytes = Math.max(
    WIRE_LIMITS.MAX_CDP_FRAME_BYTES + WIRE_LIMITS.STREAM_CHUNK_BYTES,
    options.maxBufferedBytes ?? WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES,
  );
  const maxStallMs = Math.max(50, options.maxStallMs ?? WIRE_LIMITS.MAX_WS_STALL_MS);
  let shed = false;
  let closed = false;
  let stalledSinceMs: number | null = null;
  let lastBufferedBytes = 0;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let closeDeadline: ReturnType<typeof setTimeout> | undefined;

  const clearStall = (): void => {
    stalledSinceMs = null;
    lastBufferedBytes = 0;
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };
  const hardClose = (code: number, reason: string): void => {
    clearStall();
    hardCloseSocket(ws, code, reason);
  };
  const shedSocket = (reason: string): void => {
    if (shed || closed) return;
    shed = true;
    closed = true;
    clearStall();
    try {
      options.onShed?.(WS_CLOSE_CODES.BACKPRESSURE, reason);
    } catch (error) {
      debug("ws-backpressure: onShed callback failed (%s)", String(error));
    }
    hardClose(WS_CLOSE_CODES.BACKPRESSURE, reason);
  };

  const armStall = (buffered: number): void => {
    if (shed || closed) return;
    const now = Date.now();
    if (stalledSinceMs === null) {
      stalledSinceMs = now;
      lastBufferedBytes = buffered;
    } else if (buffered < lastBufferedBytes) {
      stalledSinceMs = now;
      lastBufferedBytes = buffered;
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    } else if (now - stalledSinceMs >= maxStallMs) {
      shedSocket("stall_timeout");
      return;
    }
    if (stallTimer === undefined) {
      const remaining = Math.max(10, maxStallMs - (now - stalledSinceMs));
      stallTimer = setTimeout(() => {
        stallTimer = undefined;
        if (shed || closed) return;
        const cur = ws.getBufferedAmount();
        if (cur === 0) {
          clearStall();
          return;
        }
        if (cur < lastBufferedBytes) {
          armStall(cur);
          return;
        }
        shedSocket("stall_timeout");
      }, remaining);
      stallTimer.unref?.();
    }
  };

  return {
    send(data: string): void {
      if (shed || closed) throw new Error("backpressure");
      const byteLen = Buffer.byteLength(data, "utf8");
      const buffered = ws.getBufferedAmount();
      if (buffered > 0 && buffered + byteLen > maxBufferedBytes) {
        shedSocket("backpressure");
        throw new Error("backpressure");
      }
      const rc = ws.send(data);
      maybeReclaimLargeBuffers(byteLen);
      if (rc === 0) {
        shedSocket("backpressure");
        throw new Error("backpressure");
      }
      const afterBuffered = ws.getBufferedAmount();
      if (afterBuffered > maxBufferedBytes && byteLen <= maxBufferedBytes) {
        shedSocket("backpressure");
        throw new Error("backpressure");
      }
      if (rc === -1 || afterBuffered > 0) {
        armStall(Math.max(afterBuffered, 1));
      } else {
        clearStall();
      }
    },
    close(code?: number, reason?: string): void {
      if (closed) return;
      closed = true;
      clearStall();
      const closeCode = code ?? 1000;
      if (closeCode === WS_CLOSE_CODES.BACKPRESSURE && ws.getBufferedAmount() > 0) {
        shed = true;
        hardClose(closeCode, reason ?? "backpressure");
        return;
      }
      // Policy closes (stop, revoke, lease end) queue the close frame behind replies already sent,
      // so the client sees both; a reader that never takes them is cut off after one stall window.
      try {
        ws.close(closeCode, reason);
      } catch (error) {
        debug("ws-backpressure: ws.close failed (%s)", String(error));
      }
      if (ws.getBufferedAmount() > 0 && typeof ws.terminate === "function") {
        closeDeadline = setTimeout(() => {
          closeDeadline = undefined;
          hardCloseSocket(ws, closeCode, reason ?? "close_timeout");
        }, maxStallMs);
        closeDeadline.unref?.();
      }
    },
    getBufferedAmount(): number {
      return ws.getBufferedAmount();
    },
    isShed: () => shed,
    onDrain(): void {
      if (shed || closed) return;
      const cur = ws.getBufferedAmount();
      if (cur === 0) clearStall();
      else if (cur < lastBufferedBytes) armStall(cur);
    },
    cleanup(): void {
      closed = true;
      clearStall();
      clearTimeout(closeDeadline);
      closeDeadline = undefined;
    },
  };
}
