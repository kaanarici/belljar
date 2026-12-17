// SPDX-License-Identifier: Apache-2.0

import { debuglog } from "node:util";
import { HTTP_V1_ROUTES, isLoopbackHost, WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import type { ServerWebSocket, WebSocketHandler } from "bun";

// Bun can stop reading the upstream TCP socket while a downstream reply drains.
type Upstream = WebSocket & Pick<Bun.WebSocket, "pause" | "resume" | "isPaused" | "terminate">;

export interface RouterWsData {
  readonly upstreamUrl: string;
  readonly authorization?: string;
  upstream?: Upstream;
  connectTimer?: ReturnType<typeof setTimeout>;
  pingTimer?: ReturnType<typeof setTimeout>;
  stallTimer?: ReturnType<typeof setTimeout>;
  closeDeadline?: ReturnType<typeof setTimeout>;
  socketGone?: boolean;
  stalledSinceMs?: number;
  lastBufferedBytes?: number;
  closed: boolean;
  batchCount?: number;
  batchTimer?: ReturnType<typeof setTimeout>;
  pendingBytes: number;
  readonly pendingFrames: Array<{ payload: string | Uint8Array<ArrayBuffer>; byteLength: number }>;
}

/** Resolves CDP WebSocket auth on ingress: Bearer grant (`belljar_g1_`) or loopback ticket (`belljar_t1_`). */
export function resolveCdpWsAuth(
  bearer: string | undefined,
  url: URL,
  hostname: string,
): { ok: true; auth: string | { ticket: string } } | { ok: false; reason: string } {
  if (bearer?.startsWith("belljar_g1_")) return { ok: true, auth: bearer };
  const rawTicket = !bearer ? url.searchParams.get("ticket")?.trim() : undefined;
  if (rawTicket?.startsWith("belljar_t1_") && isLoopbackHost(hostname) && isLoopbackHost(url.hostname)) {
    return { ok: true, auth: { ticket: rawTicket } };
  }
  return { ok: false, reason: rawTicket ? "invalid_ticket" : "invalid_or_missing_grant" };
}

/** Upgrade payload pinning a client CDP socket to the owning node's daemon-side lease socket. */
export function cdpUpgradeData(
  owner: { origin: URL; leaseId: string },
  auth: string | { ticket: string },
): RouterWsData {
  const proto = owner.origin.protocol === "https:" ? "wss:" : "ws:";
  const base = `${proto}//${owner.origin.host}${HTTP_V1_ROUTES.leaseCdpWs(owner.leaseId)}`;
  return {
    upstreamUrl: typeof auth === "string" ? base : `${base}?ticket=${encodeURIComponent(auth.ticket)}`,
    ...(typeof auth === "string" ? { authorization: `Bearer ${auth}` } : {}),
    closed: false,
    pendingBytes: 0,
    pendingFrames: [],
  };
}

export interface WsProxyLimits {
  readonly maxPreOpenFrames: number;
  readonly maxPreOpenBytes: number;
  readonly maxWsMessageBytes: number;
  readonly maxWsBufferedBytes: number;
  readonly wsConnectTimeoutMs: number;
  readonly wsPingIntervalMs?: number;
  readonly maxWsStallMs?: number;
}
export interface WsProxyStats {
  active: number;
  total: number;
  readonly closesByCode: Map<string, number>;
}
function wsMessageByteLength(data: unknown): number {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8");
  if (data instanceof Uint8Array || data instanceof ArrayBuffer) return data.byteLength;
  return 0;
}
const isAppCloseCode = (code: number): boolean => code >= 1000 && code <= 4999;
const RECLAIM_CADENCE_BYTES = 1024 * 1024;
let proxyLargeBytesSinceGc = 0;
let proxyGcScheduled = false;

function maybeReclaimProxyBuffers(byteLength: number, force = false): void {
  const gc = (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun?.gc;
  if (!gc) return;
  if (!force) {
    if (byteLength < WIRE_LIMITS.STREAM_CHUNK_BYTES) return;
    proxyLargeBytesSinceGc += byteLength;
    if (proxyLargeBytesSinceGc < RECLAIM_CADENCE_BYTES) return;
  }
  proxyLargeBytesSinceGc = 0;
  if (proxyGcScheduled) return;
  proxyGcScheduled = true;
  const t = setTimeout(() => {
    proxyGcScheduled = false;
    gc(false);
  }, 0);
  t.unref?.();
}

const COMMANDS_PER_TURN = 8;
type Teardown = ReturnType<typeof createSocketLifecycle>["teardownWsPair"];

function forward(
  client: ServerWebSocket<RouterWsData>,
  upstream: Upstream,
  frame: RouterWsData["pendingFrames"][number],
  limit: number,
  teardown: Teardown,
): void {
  if (upstream.bufferedAmount + frame.byteLength > limit) {
    teardown(client, WS_CLOSE_CODES.BACKPRESSURE, "upstream_backpressure");
    return;
  }
  try {
    upstream.send(frame.payload);
  } catch {
    teardown(client, WS_CLOSE_CODES.SHUTDOWN, "upstream_send_failed");
  }
}

function forwardPending(
  client: ServerWebSocket<RouterWsData>,
  upstream: Upstream,
  count: number,
  limit: number,
  teardown: Teardown,
): void {
  const data = client.data;
  for (const frame of data.pendingFrames.splice(0, count)) {
    data.pendingBytes -= frame.byteLength;
    forward(client, upstream, frame, limit, teardown);
    if (data.closed) return;
  }
}

function attachUpstreamHandlers(
  clientWs: ServerWebSocket<RouterWsData>,
  upstream: Upstream,
  limits: { maxWsMessageBytes: number; maxWsBufferedBytes: number },
  lifecycle: ReturnType<typeof createSocketLifecycle>,
): void {
  const { maxWsMessageBytes, maxWsBufferedBytes } = limits;
  const { teardownWsPair, resetPingTimer, armClientStall, clearClientStall } = lifecycle;
  const data = clientWs.data;

  upstream.addEventListener("open", () => {
    if (data.connectTimer) {
      clearTimeout(data.connectTimer);
      data.connectTimer = undefined;
    }
    if (data.closed) {
      closeSocket(upstream, 1000, "client_closed");
      return;
    }
    forwardPending(clientWs, upstream, data.pendingFrames.length, maxWsBufferedBytes, teardownWsPair);
  });
  upstream.addEventListener("message", (ev) => {
    if (data.closed) return;
    resetPingTimer(clientWs);
    const byteLength = wsMessageByteLength(ev.data);
    if (byteLength > maxWsMessageBytes) {
      teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "message_too_large");
      return;
    }
    const bufferedBefore = clientWs.getBufferedAmount();
    if (bufferedBefore > 0 && bufferedBefore + byteLength > maxWsBufferedBytes) {
      teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "client_backpressure");
      return;
    }
    try {
      let sent: number;
      if (typeof ev.data === "string") sent = clientWs.send(ev.data);
      else if (ev.data instanceof ArrayBuffer) sent = clientWs.send(new Uint8Array(ev.data));
      else if (ev.data instanceof Uint8Array) sent = clientWs.send(ev.data);
      else return;
      maybeReclaimProxyBuffers(byteLength);
      const bufferedAfter = clientWs.getBufferedAmount();
      if (sent === 0 || (bufferedAfter > maxWsBufferedBytes && byteLength <= maxWsBufferedBytes)) {
        teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "client_backpressure");
        return;
      }
      // Reserve room for the next legal frame by applying TCP backpressure to the producer.
      if (bufferedAfter > maxWsBufferedBytes - maxWsMessageBytes) upstream.pause();
      if (sent === -1 || bufferedAfter > 0) armClientStall(clientWs, Math.max(bufferedAfter, 1));
      else clearClientStall(data);
    } catch {
      teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "client_send_failed");
    }
  });
  upstream.addEventListener("close", (ev) => {
    teardownWsPair(
      clientWs,
      isAppCloseCode(ev.code) ? ev.code : WS_CLOSE_CODES.LEASE_ENDED,
      ev.reason || "upstream_closed",
    );
  });
  upstream.addEventListener("error", () => {
    teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "upstream_error");
  });
}

/**
 * Bidirectional CDP WebSocket relay with a bounded pre-open queue, per-message caps, and backpressure
 * teardown on both legs. Every close path funnels through one idempotent pair teardown.
 */
export function createWsProxy(limits: WsProxyLimits): {
  readonly handlers: WebSocketHandler<RouterWsData>;
  readonly stats: WsProxyStats;
} {
  const { maxPreOpenFrames, maxPreOpenBytes, maxWsMessageBytes } = limits;
  // Never below one max message plus a chunk: a legal reply must not shed a reader that keeps up.
  const maxWsBufferedBytes = Math.max(
    limits.maxWsBufferedBytes,
    maxWsMessageBytes + WIRE_LIMITS.STREAM_CHUNK_BYTES,
  );
  const wsPingIntervalMs = limits.wsPingIntervalMs ?? 30_000;
  const maxWsStallMs = Math.max(50, limits.maxWsStallMs ?? WIRE_LIMITS.MAX_WS_STALL_MS);
  const stats: WsProxyStats = { active: 0, total: 0, closesByCode: new Map() };

  const lifecycle = createSocketLifecycle(wsPingIntervalMs, maxWsStallMs, stats);
  const { teardownWsPair, resetPingTimer } = lifecycle;

  const flushBatch = (client: ServerWebSocket<RouterWsData>): void => {
    const data = client.data;
    data.batchTimer = undefined;
    data.batchCount = 0;
    if (data.closed || !data.upstream) return;
    if (!data.pendingFrames.length && !client.isPaused) return;
    forwardPending(client, data.upstream, COMMANDS_PER_TURN, maxWsBufferedBytes, teardownWsPair);
    if (data.closed) return;
    if (data.pendingFrames.length) data.batchTimer = setTimeout(flushBatch, 1, client);
    else if (client.isPaused) client.resume();
  };

  const handlers: WebSocketHandler<RouterWsData> = {
    maxPayloadLength: 2 * maxWsMessageBytes,
    backpressureLimit: 2 * maxWsBufferedBytes,
    closeOnBackpressureLimit: true,
    open(clientWs) {
      stats.active += 1;
      stats.total += 1;
      const data = clientWs.data;
      const upstream = (
        data.authorization
          ? new WebSocket(data.upstreamUrl, {
              headers: { authorization: data.authorization },
            } as unknown as string[])
          : new WebSocket(data.upstreamUrl)
      ) as Upstream;
      data.upstream = upstream;

      data.connectTimer = setTimeout(() => {
        if (!data.closed && upstream.readyState !== WebSocket.OPEN) {
          teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "upstream_connect_timeout");
        }
      }, limits.wsConnectTimeoutMs);
      data.connectTimer.unref?.();
      resetPingTimer(clientWs);
      attachUpstreamHandlers(clientWs, upstream, { maxWsMessageBytes, maxWsBufferedBytes }, lifecycle);
    },
    message(clientWs, message) {
      const data = clientWs.data;
      if (data.closed) return;
      resetPingTimer(clientWs);
      const byteLength = wsMessageByteLength(message);
      if (byteLength > maxWsMessageBytes) {
        teardownWsPair(clientWs, 1009, "message_too_large");
        return;
      }
      const upstream = data.upstream;
      const payload = typeof message === "string" ? message : new Uint8Array(message);
      const frame = { payload, byteLength };
      if (upstream?.readyState === WebSocket.OPEN) {
        data.batchCount = (data.batchCount ?? 0) + 1;
        if (!data.batchTimer) data.batchTimer = setTimeout(flushBatch, 1, clientWs);
        if (data.batchCount <= COMMANDS_PER_TURN && !data.pendingFrames.length) {
          forward(clientWs, upstream, frame, maxWsBufferedBytes, teardownWsPair);
          return;
        }
        // pause stops future reads, but Bun can still dispatch the rest of this TCP read.
        // Flush early at either limit so a writable upstream is never shed for pacing.
        if (
          data.pendingFrames.length >= 4 * WIRE_LIMITS.MAX_CDP_IN_FLIGHT ||
          upstream.bufferedAmount + data.pendingBytes + byteLength > maxWsBufferedBytes
        ) {
          forwardPending(clientWs, upstream, data.pendingFrames.length, maxWsBufferedBytes, teardownWsPair);
          if (!data.closed) forward(clientWs, upstream, frame, maxWsBufferedBytes, teardownWsPair);
          return;
        }
        if (!clientWs.isPaused) clientWs.pause();
      } else if (
        data.pendingFrames.length >= maxPreOpenFrames ||
        data.pendingBytes + byteLength > maxPreOpenBytes
      ) {
        teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "preopen_queue_overflow");
        return;
      }
      data.pendingFrames.push(frame);
      data.pendingBytes += byteLength;
    },
    drain: lifecycle.checkClientDrain,
    pong(clientWs) {
      if (!clientWs.data.closed) resetPingTimer(clientWs);
    },
    close(clientWs, code, reason) {
      clientWs.data.socketGone = true;
      if (clientWs.data.closeDeadline) clearTimeout(clientWs.data.closeDeadline);
      teardownWsPair(clientWs, isAppCloseCode(code) ? code : 1000, reason || "client_closed");
    },
  };
  return { handlers, stats };
}

function createSocketLifecycle(wsPingIntervalMs: number, maxWsStallMs: number, stats: WsProxyStats) {
  const clearPingTimer = (data: RouterWsData): void => {
    if (data.pingTimer) {
      clearTimeout(data.pingTimer);
      data.pingTimer = undefined;
    }
  };

  const clearClientStall = (data: RouterWsData): void => {
    data.stalledSinceMs = undefined;
    data.lastBufferedBytes = undefined;
    if (data.stallTimer) {
      clearTimeout(data.stallTimer);
      data.stallTimer = undefined;
    }
  };

  const checkClientDrain = (clientWs: ServerWebSocket<RouterWsData>): void => {
    const data = clientWs.data;
    if (data.closed) return;
    const buffered = clientWs.getBufferedAmount();
    if (buffered > 0) {
      armClientStall(clientWs, buffered);
      return;
    }
    clearClientStall(data);
    if (data.upstream?.isPaused) data.upstream.resume();
  };

  const armClientStall = (clientWs: ServerWebSocket<RouterWsData>, buffered: number): void => {
    const data = clientWs.data;
    if (data.closed) return;
    const now = Date.now();
    if (data.stalledSinceMs === undefined || buffered < (data.lastBufferedBytes ?? 0)) {
      data.stalledSinceMs = now;
      data.lastBufferedBytes = buffered;
    } else if (now - data.stalledSinceMs >= maxWsStallMs) {
      teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "client_stall_timeout");
      return;
    }
    if (!data.stallTimer) {
      const remaining = Math.max(10, maxWsStallMs - (now - data.stalledSinceMs));
      // Bun may only signal drain when empty. Sample partial progress before the deadline.
      data.stallTimer = setTimeout(
        () => {
          data.stallTimer = undefined;
          checkClientDrain(clientWs);
        },
        Math.min(50, remaining),
      );
      data.stallTimer.unref?.();
    }
  };

  const resetPingTimer = (clientWs: ServerWebSocket<RouterWsData>): void => {
    const data = clientWs.data;
    clearPingTimer(data);
    if (data.closed || wsPingIntervalMs <= 0) return;
    data.pingTimer = setTimeout(() => {
      data.pingTimer = undefined;
      if (data.closed) return;
      try {
        clientWs.ping();
      } catch {
        teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "client_ping_failed");
        return;
      }
      resetPingTimer(clientWs);
    }, wsPingIntervalMs);
    data.pingTimer.unref?.();
  };

  const teardownWsPair = (clientWs: ServerWebSocket<RouterWsData>, code: number, reason: string): void => {
    const data = clientWs.data;
    if (data.closed) return;
    data.closed = true;
    clearPingTimer(data);
    clearClientStall(data);
    stats.active = Math.max(0, stats.active - 1);
    const validCode = isAppCloseCode(code) ? code : WS_CLOSE_CODES.BACKPRESSURE;
    const codeKey = String(validCode);
    stats.closesByCode.set(codeKey, (stats.closesByCode.get(codeKey) ?? 0) + 1);
    if (data.connectTimer) {
      clearTimeout(data.connectTimer);
      data.connectTimer = undefined;
    }
    if (data.batchTimer) clearTimeout(data.batchTimer);
    data.pendingFrames.length = 0;
    data.pendingBytes = 0;
    const upstream = data.upstream;
    if (
      upstream &&
      (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING)
    ) {
      // The client WebSocket API rejects reserved codes (including 1005 on a no-status disconnect).
      if (upstream.isPaused || (validCode !== 1000 && validCode < 3000)) upstream.terminate();
      else closeSocket(upstream, validCode, reason);
    }
    // Only a shed reader is cut off at once; policy and upstream closes (4403, 4410, 1000) queue the
    // close frame behind data already sent, with one stall window before falling back to terminate.
    const shedding =
      reason === "client_backpressure" ||
      reason === "client_stall_timeout" ||
      (validCode === WS_CLOSE_CODES.BACKPRESSURE && clientWs.getBufferedAmount() > 0);
    if (shedding && typeof clientWs.terminate === "function") {
      try {
        clientWs.terminate();
      } catch {
        closeSocket(clientWs, validCode, reason);
      }
      maybeReclaimProxyBuffers(0, true);
      return;
    }
    closeSocket(clientWs, validCode, reason);
    if (!data.socketGone && clientWs.getBufferedAmount() > 0 && typeof clientWs.terminate === "function") {
      data.closeDeadline = setTimeout(() => {
        data.closeDeadline = undefined;
        if (data.socketGone) return;
        try {
          clientWs.terminate();
        } catch {
          debug("WebSocket terminate failed after close deadline");
        }
      }, maxWsStallMs);
      data.closeDeadline.unref?.();
    }
  };
  return { teardownWsPair, resetPingTimer, armClientStall, clearClientStall, checkClientDrain };
}

export { createBoundedProxySseBody, wrapProxyLiveStreamResponse } from "./sse-proxy.ts";

const debug = debuglog("belljar-fleet");
function closeSocket(socket: WebSocket | ServerWebSocket<RouterWsData>, code: number, reason: string) {
  try {
    socket.close(code, reason);
  } catch {
    debug("WebSocket close failed during teardown (code %d)", code);
  }
}
