import { debuglog } from "node:util";
// SPDX-License-Identifier: Apache-2.0
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import type * as GatewayProtocol from "./gateway-protocol.ts";
import { isObserverAllowedEvent } from "./policy.ts";

export function createChannel<S extends GatewayProtocol.CdpGatewaySocket>(
  options: GatewayProtocol.CdpGatewayOptions<S>,
) {
  const handle = getGuardedControlBridge(options.control);
  if (!handle) {
    throw new Error("BrowserControl does not provide a guarded CDP bridge handle");
  }
  if (options.control.leaseId !== options.leaseId) {
    throw new Error(
      `Gateway leaseId "${options.leaseId}" does not match control leaseId "${options.control.leaseId}"`,
    );
  }
  if (options.control.generation !== options.generation) {
    throw new Error(
      `Gateway generation ${options.generation} does not match control generation ${options.control.generation}`,
    );
  }

  handle.assertControlActive();

  const allowRawRuntimeEnable = Boolean(options.allowRawRuntimeEnable);
  const maxFrameBytes = options.maxFrameBytes ?? WIRE_LIMITS.MAX_CDP_FRAME_BYTES;
  const maxInFlight = options.maxInFlightCommands ?? WIRE_LIMITS.MAX_CDP_IN_FLIGHT;
  const maxBufferedBytes = options.maxBufferedBytes ?? WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES;
  const endedCloseCode = options.endedCloseCode ?? WS_CLOSE_CODES.LEASE_ENDED;

  const primarySessionId = handle.sessionId;
  const ownedSessionIds = new Set<string>([primarySessionId]);
  const ownedTargetToSession = new Map<string, string>();
  let primaryTargetId = "";

  const refreshPrimaryTargetInfo = async (): Promise<Record<string, unknown>> => {
    try {
      const info = await handle.dispatchGuardedCdp<{ targetInfo?: Record<string, unknown> }>(
        "Target.getTargetInfo",
        undefined,
        { scope: "session", sessionId: primarySessionId },
      );
      if (info.targetInfo && typeof info.targetInfo.targetId === "string") {
        primaryTargetId = info.targetInfo.targetId;
        ownedTargetToSession.set(primaryTargetId, primarySessionId);
        return info.targetInfo;
      }
    } catch {
      // fall through

      debuglog("belljar")("gateway-channel: Target metadata unavailable");
    }
    let url = "about:blank";
    try {
      const tree = await handle.dispatchGuardedCdp<{ frameTree?: { frame?: { url?: string } } }>(
        "Page.getFrameTree",
        undefined,
        { scope: "session", sessionId: primarySessionId },
      );
      if (tree.frameTree?.frame?.url) url = tree.frameTree.frame.url;
    } catch {
      // ignore

      debuglog("belljar")("gateway-channel: Target URL unavailable");
    }
    const fallbackTargetId = primaryTargetId || `target-${options.leaseId}`;
    primaryTargetId = fallbackTargetId;
    ownedTargetToSession.set(fallbackTargetId, primarySessionId);
    return {
      targetId: fallbackTargetId,
      type: "page",
      title: "",
      url,
      attached: true,
      canAccessOpener: false,
    };
  };

  const state: { closed: boolean; activeOwner: GatewayProtocol.ConnectionState<S> | null } = {
    closed: false,
    activeOwner: null,
  };
  const connections = new Map<S, GatewayProtocol.ConnectionState<S>>();
  return {
    state,
    primaryTargetId: () => primaryTargetId,
    options,
    handle,
    allowRawRuntimeEnable,
    maxFrameBytes,
    maxInFlight,
    maxBufferedBytes,
    endedCloseCode,
    primarySessionId,
    ownedSessionIds,
    ownedTargetToSession,
    refreshPrimaryTargetInfo,
    connections,
  };
}
export function socketChannel<S extends GatewayProtocol.CdpGatewaySocket>(
  channel: ReturnType<typeof createChannel<S>>,
) {
  const emitAudit = (event: {
    type: "ws_connected" | "ws_closed" | "cdp_denied";
    method?: string;
    reason?: string;
  }): void => {
    if (!channel.options.onAudit) return;
    try {
      channel.options.onAudit({ ...event, atMs: Date.now() });
    } catch {
      // ignore

      debuglog("belljar")("gateway-channel: Audit callback failed");
    }
  };

  const closeConnection = (conn: GatewayProtocol.ConnectionState<S>, code: number, reason: string): void => {
    if (conn.closed) return;
    conn.closed = true;
    channel.connections.delete(conn.socket);
    if (channel.state.activeOwner === conn) channel.state.activeOwner = null;
    try {
      conn.socket.close(code, reason);
    } catch {
      // ignore

      debuglog("belljar")("gateway-channel: Socket close failed");
    }
  };

  const closeAllSockets = (code: number, reason: string): void => {
    for (const conn of [...channel.connections.values()]) {
      closeConnection(conn, code, reason);
    }
  };

  const sendSafe = (conn: GatewayProtocol.ConnectionState<S>, payload: string): boolean => {
    if (conn.closed) return false;
    if (Buffer.byteLength(payload, "utf8") > channel.maxFrameBytes) {
      closeConnection(conn, WS_CLOSE_CODES.BACKPRESSURE, "frame_too_large");
      return false;
    }
    if (conn.socket.getBufferedAmount && conn.socket.getBufferedAmount() > channel.maxBufferedBytes) {
      closeConnection(conn, WS_CLOSE_CODES.BACKPRESSURE, "backpressure");
      return false;
    }
    try {
      conn.socket.send(payload);
      return true;
    } catch {
      closeConnection(conn, WS_CLOSE_CODES.BACKPRESSURE, "send_failed");
      return false;
    }
  };

  const sendJsonRpcError = (
    conn: GatewayProtocol.ConnectionState<S>,
    id: number | null | undefined,
    code: number,
    message: string,
    sessionId?: string,
  ): void => {
    if (id === undefined) return;
    const payload: Record<string, unknown> = { id, error: { code, message } };
    if (sessionId) payload.sessionId = sessionId;
    sendSafe(conn, JSON.stringify(payload));
  };

  const sendJsonRpcResult = (
    conn: GatewayProtocol.ConnectionState<S>,
    id: number | undefined,
    result: Record<string, unknown>,
    sessionId?: string,
  ): void => {
    if (id === undefined) return;
    const payload: Record<string, unknown> = { id, result };
    if (sessionId) payload.sessionId = sessionId;
    sendSafe(conn, JSON.stringify(payload));
  };

  const checkActive = (socket: S): GatewayProtocol.CdpGatewayVerifyResult => {
    if (channel.state.closed) {
      return { ok: false, closeCode: channel.endedCloseCode, reason: "gateway_closed" };
    }
    try {
      channel.handle.assertControlActive();
    } catch {
      return { ok: false, closeCode: channel.endedCloseCode, reason: "lease_inactive" };
    }
    return channel.options.verifyActive(socket);
  };
  return {
    ...channel,

    emitAudit,
    closeConnection,
    closeAllSockets,
    sendSafe,
    sendJsonRpcError,
    sendJsonRpcResult,
    checkActive,
  };
}
export type GatewayChannel<S extends GatewayProtocol.CdpGatewaySocket> = ReturnType<typeof socketChannel<S>>;
export function subscribe<S extends GatewayProtocol.CdpGatewaySocket>(channel: GatewayChannel<S>) {
  const unsubscribeEvents = channel.handle.subscribeGuardedEvents(
    (method, params, sid) => {
      if (channel.state.closed || channel.connections.size === 0) return;
      if (!sid || !channel.ownedSessionIds.has(sid)) return;
      if (method.startsWith("Fetch.")) return;

      for (const conn of [...channel.connections.values()]) {
        const active = channel.checkActive(conn.socket);
        if (!active.ok) {
          channel.closeConnection(conn, active.closeCode, active.reason);
          continue;
        }
        if (conn.role === "observer" && !isObserverAllowedEvent(method)) {
          continue;
        }
        const eventPayload: Record<string, unknown> = { method, params };
        if (conn.flattenedAutoAttach || sid !== channel.primarySessionId) {
          eventPayload.sessionId = sid;
        }
        channel.sendSafe(conn, JSON.stringify(eventPayload));
      }
    },
    {
      onInactive: () => {
        closeGateway(channel.endedCloseCode, "lease_inactive");
      },
    },
  );

  const unsubscribeControlClose = channel.handle.onClose(() => {
    closeGateway(channel.endedCloseCode, "lease_closed");
  });

  const closeGateway = (code: number = channel.endedCloseCode, reason = "gateway_closed"): void => {
    if (channel.state.closed) return;
    channel.state.closed = true;
    unsubscribeEvents();
    unsubscribeControlClose();
    channel.closeAllSockets(code, reason);
  };
  return closeGateway;
}
