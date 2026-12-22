// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import { getGuardedControlBridge, type Writer } from "@belljar/engine/internal";
import type * as GatewayProtocol from "./gateway-protocol.ts";
import { isObserverAllowedEvent } from "./policy.ts";

type BridgeHandle = NonNullable<ReturnType<typeof getGuardedControlBridge>>;

function createTargetTracker(handle: BridgeHandle, leaseId: string, role: string) {
  const primary = { sessionId: handle.sessionId, targetId: "", contextId: "" };
  const ownedSessionIds = new Set<string>([primary.sessionId]);
  const ownedTargetToSession = new Map<string, string>();
  const ownedTargets = new Map<string, Record<string, unknown>>();
  const attachingTargets = new Map<string, Promise<string | undefined>>();

  const unfollowActiveTab = handle.onActiveTabChange(() => {
    primary.sessionId = handle.sessionId;
    ownedSessionIds.add(primary.sessionId);
    let matched = "";
    for (const [tid, sid] of ownedTargetToSession) {
      if (sid === primary.sessionId) {
        matched = tid;
        break;
      }
    }
    primary.targetId = matched;
  });

  const isOwnedTargetInfo = (info: Record<string, unknown> | undefined): info is Record<string, unknown> => {
    if (!info || typeof info.targetId !== "string" || info.targetId.length === 0) return false;
    if (info.type !== "page") return false;
    if (!primary.contextId) return true;
    return info.browserContextId === primary.contextId || ownedTargetToSession.has(info.targetId);
  };

  const refreshPrimaryTargetInfo = async (): Promise<Record<string, unknown>> => {
    try {
      const info = await handle.dispatchGuardedCdp<{ targetInfo?: Record<string, unknown> }>(
        "Target.getTargetInfo",
        undefined,
        { scope: "session", sessionId: primary.sessionId },
      );
      if (info.targetInfo && typeof info.targetInfo.targetId === "string") {
        primary.targetId = info.targetInfo.targetId;
        if (typeof info.targetInfo.browserContextId === "string" && info.targetInfo.browserContextId) {
          primary.contextId = info.targetInfo.browserContextId;
        }
        ownedTargetToSession.set(primary.targetId, primary.sessionId);
        ownedTargets.set(primary.targetId, info.targetInfo);
        return info.targetInfo;
      }
    } catch {
      debuglog("belljar")("gateway-channel: Target metadata unavailable");
    }
    let url = "about:blank";
    try {
      const tree = await handle.dispatchGuardedCdp<{ frameTree?: { frame?: { url?: string } } }>(
        "Page.getFrameTree",
        undefined,
        { scope: "session", sessionId: primary.sessionId },
      );
      if (tree.frameTree?.frame?.url) url = tree.frameTree.frame.url;
    } catch {
      debuglog("belljar")("gateway-channel: Target URL unavailable");
    }
    const fallbackTargetId = primary.targetId || `target-${leaseId}`;
    primary.targetId = fallbackTargetId;
    ownedTargetToSession.set(fallbackTargetId, primary.sessionId);
    const fallback: Record<string, unknown> = {
      targetId: fallbackTargetId,
      type: "page",
      title: "",
      url,
      attached: true,
      canAccessOpener: false,
      ...(primary.contextId ? { browserContextId: primary.contextId } : {}),
    };
    ownedTargets.set(fallbackTargetId, fallback);
    return fallback;
  };

  const syncOwnedTargets = async (): Promise<Record<string, unknown>[]> => {
    if (!primary.targetId || !primary.contextId) await refreshPrimaryTargetInfo();
    try {
      const res = await handle.dispatchGuardedCdp<{ targetInfos?: Record<string, unknown>[] }>(
        "Target.getTargets",
        undefined,
        { scope: "browser" },
      );
      const liveIds = new Set<string>();
      const infos: Record<string, unknown>[] = [];
      for (const info of res.targetInfos ?? []) {
        if (!isOwnedTargetInfo(info)) continue;
        const tid = String(info.targetId);
        liveIds.add(tid);
        ownedTargets.set(tid, info);
        infos.push(info);
      }
      for (const tid of [...ownedTargets.keys()]) {
        if (!liveIds.has(tid) && tid !== primary.targetId) {
          ownedTargets.delete(tid);
          const sid = ownedTargetToSession.get(tid);
          if (sid && sid !== primary.sessionId) {
            ownedTargetToSession.delete(tid);
            ownedSessionIds.delete(sid);
          }
        }
      }
      if (infos.length > 0) return infos;
    } catch {
      debuglog("belljar")("gateway-channel: Target.getTargets failed");
    }
    return [await refreshPrimaryTargetInfo()];
  };

  const ensureTargetAttached = async (targetId: string): Promise<string | undefined> => {
    const existing = ownedTargetToSession.get(targetId);
    if (existing && ownedSessionIds.has(existing)) return existing;
    if (role !== "owner") return undefined;
    const inflight = attachingTargets.get(targetId);
    if (inflight) return inflight;
    const promise = handle
      .dispatchGuardedCdp<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId, flatten: true },
        { scope: "browser" },
      )
      .then((res) => {
        ownedSessionIds.add(res.sessionId);
        ownedTargetToSession.set(targetId, res.sessionId);
        return res.sessionId;
      })
      .catch(() => {
        debuglog("belljar")(`gateway-channel: Failed to attach target ${targetId}`);
        return undefined;
      })
      .finally(() => {
        if (attachingTargets.get(targetId) === promise) attachingTargets.delete(targetId);
      });
    attachingTargets.set(targetId, promise);
    return promise;
  };

  return {
    primary,
    unfollowActiveTab,
    ownedSessionIds,
    ownedTargetToSession,
    ownedTargets,
    isOwnedTargetInfo,
    refreshPrimaryTargetInfo,
    syncOwnedTargets,
    ensureTargetAttached,
  };
}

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
  const tracker = createTargetTracker(handle, options.leaseId, options.role);
  return {
    state: { closed: false, creatingTargetCount: 0 },
    writer: {
      kind: "driver",
      id: options.writerId ?? `driver:${options.leaseId}`,
      ...(options.writerIssuer ? { issuer: options.writerIssuer } : {}),
    } satisfies Writer,
    ...tracker,
    options,
    handle,
    allowRawRuntimeEnable: Boolean(options.allowRawRuntimeEnable),
    maxFrameBytes: options.maxFrameBytes ?? WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
    maxInFlight: options.maxInFlightCommands ?? WIRE_LIMITS.MAX_CDP_IN_FLIGHT,
    maxBufferedBytes: options.maxBufferedBytes ?? WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES,
    endedCloseCode: options.endedCloseCode ?? WS_CLOSE_CODES.LEASE_ENDED,
    connections: new Map<S, GatewayProtocol.ConnectionState<S>>(),
  };
}

function createTargetNotifier<S extends GatewayProtocol.CdpGatewaySocket>(
  connections: Map<S, GatewayProtocol.ConnectionState<S>>,
  checkActive: (socket: S) => GatewayProtocol.CdpGatewayVerifyResult,
  closeConnection: (conn: GatewayProtocol.ConnectionState<S>, code: number, reason: string) => void,
  sendSafe: (conn: GatewayProtocol.ConnectionState<S>, payload: string) => boolean,
) {
  const activeConns = (onlyConn?: GatewayProtocol.ConnectionState<S>) =>
    onlyConn ? [onlyConn] : [...connections.values()];

  const notifyTargetCreated = (
    info: Record<string, unknown>,
    onlyConn?: GatewayProtocol.ConnectionState<S>,
  ): void => {
    const tid = String(info.targetId ?? "");
    if (!tid) return;
    const payload = JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: info } });
    for (const conn of activeConns(onlyConn)) {
      if (!conn.discoverTargets || conn.notifiedDiscovered.has(tid)) continue;
      const active = checkActive(conn.socket);
      if (!active.ok) {
        closeConnection(conn, active.closeCode, active.reason);
        continue;
      }
      conn.notifiedDiscovered.add(tid);
      sendSafe(conn, payload);
    }
  };

  const notifyTargetInfoChanged = (info: Record<string, unknown>): void => {
    const payload = JSON.stringify({ method: "Target.targetInfoChanged", params: { targetInfo: info } });
    for (const conn of [...connections.values()]) {
      if (!conn.discoverTargets && !conn.flattenedAutoAttach) continue;
      const active = checkActive(conn.socket);
      if (!active.ok) {
        closeConnection(conn, active.closeCode, active.reason);
        continue;
      }
      sendSafe(conn, payload);
    }
  };

  const notifyAttached = (
    sessionId: string,
    info: Record<string, unknown>,
    onlyConn?: GatewayProtocol.ConnectionState<S>,
  ): void => {
    const payload = JSON.stringify({
      method: "Target.attachedToTarget",
      params: { sessionId, targetInfo: info, waitingForDebugger: false },
    });
    for (const conn of activeConns(onlyConn)) {
      if ((!onlyConn && !conn.flattenedAutoAttach) || conn.notifiedAttached.has(sessionId)) continue;
      const active = checkActive(conn.socket);
      if (!active.ok) {
        closeConnection(conn, active.closeCode, active.reason);
        continue;
      }
      conn.notifiedAttached.add(sessionId);
      sendSafe(conn, payload);
    }
  };

  const notifyTargetDestroyed = (targetId: string, sessionId?: string): void => {
    const detachPayload = sessionId
      ? JSON.stringify({ method: "Target.detachedFromTarget", params: { sessionId, targetId } })
      : "";
    const destroyPayload = JSON.stringify({ method: "Target.targetDestroyed", params: { targetId } });
    for (const conn of [...connections.values()]) {
      const hadSession = Boolean(sessionId && conn.notifiedAttached.delete(sessionId));
      const hadDiscovered = conn.notifiedDiscovered.delete(targetId);
      if (!hadSession && !hadDiscovered && !conn.discoverTargets) continue;
      const active = checkActive(conn.socket);
      if (!active.ok) {
        closeConnection(conn, active.closeCode, active.reason);
        continue;
      }
      if (hadSession && detachPayload) sendSafe(conn, detachPayload);
      if (conn.discoverTargets) sendSafe(conn, destroyPayload);
    }
  };

  return { notifyTargetCreated, notifyTargetInfoChanged, notifyAttached, notifyTargetDestroyed };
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
      debuglog("belljar")("gateway-channel: Audit callback failed");
    }
  };

  const releaseWriter = (conn: GatewayProtocol.ConnectionState<S>): void => {
    if (!conn.dropChannel) return;
    conn.dropChannel();
    conn.dropChannel = undefined;
    channel.handle.writers.release(channel.writer.id);
  };

  const closeConnection = (conn: GatewayProtocol.ConnectionState<S>, code: number, reason: string): void => {
    if (conn.closed) return;
    conn.closed = true;
    channel.connections.delete(conn.socket);
    conn.dropUse();
    releaseWriter(conn);
    try {
      conn.socket.close(code, reason);
    } catch {
      debuglog("belljar")("gateway-channel: Socket close failed");
    }
  };

  const closeAllSockets = (code: number, reason: string): void => {
    for (const conn of [...channel.connections.values()]) closeConnection(conn, code, reason);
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

  const notifier = createTargetNotifier(channel.connections, checkActive, closeConnection, sendSafe);
  return {
    ...channel,
    emitAudit,
    releaseWriter,
    closeConnection,
    closeAllSockets,
    sendSafe,
    sendJsonRpcError,
    sendJsonRpcResult,
    checkActive,
    ...notifier,
  };
}

export type GatewayChannel<S extends GatewayProtocol.CdpGatewaySocket> = ReturnType<typeof socketChannel<S>>;

function handleBrowserTargetEvent<S extends GatewayProtocol.CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  method: string,
  params: Record<string, unknown>,
): void {
  if (method === "Target.targetCreated") {
    const info = params.targetInfo as Record<string, unknown> | undefined;
    if (!channel.isOwnedTargetInfo(info)) return;
    const tid = String(info.targetId);
    channel.ownedTargets.set(tid, info);
    channel.notifyTargetCreated(info);
    const hasAutoAttach = [...channel.connections.values()].some((c) => c.flattenedAutoAttach);
    if (hasAutoAttach && channel.state.creatingTargetCount === 0 && !channel.ownedTargetToSession.has(tid)) {
      void channel.ensureTargetAttached(tid).then((sid) => {
        if (sid && !channel.state.closed) channel.notifyAttached(sid, channel.ownedTargets.get(tid) ?? info);
      });
    }
    return;
  }
  if (method === "Target.targetInfoChanged") {
    const info = params.targetInfo as Record<string, unknown> | undefined;
    const tid = typeof info?.targetId === "string" ? info.targetId : "";
    if (!tid || (!channel.isOwnedTargetInfo(info) && !channel.ownedTargets.has(tid))) return;
    channel.ownedTargets.set(tid, info as Record<string, unknown>);
    channel.notifyTargetInfoChanged(info as Record<string, unknown>);
    return;
  }
  if (method === "Target.targetDestroyed") {
    const tid = typeof params.targetId === "string" ? params.targetId : "";
    if (!tid || (!channel.ownedTargets.has(tid) && !channel.ownedTargetToSession.has(tid))) return;
    const sid = channel.ownedTargetToSession.get(tid);
    channel.ownedTargets.delete(tid);
    channel.ownedTargetToSession.delete(tid);
    if (sid && sid !== channel.primary.sessionId) channel.ownedSessionIds.delete(sid);
    channel.notifyTargetDestroyed(tid, sid);
    return;
  }
  if (method === "Target.detachedFromTarget") {
    const sid = typeof params.sessionId === "string" ? params.sessionId : "";
    if (!sid || !channel.ownedSessionIds.has(sid) || sid === channel.primary.sessionId) return;
    const tid = typeof params.targetId === "string" ? params.targetId : "";
    if (tid && channel.ownedTargetToSession.get(tid) === sid) channel.ownedTargetToSession.delete(tid);
    channel.ownedSessionIds.delete(sid);
    const payload = JSON.stringify({
      method: "Target.detachedFromTarget",
      params: { sessionId: sid, ...(tid ? { targetId: tid } : {}) },
    });
    for (const conn of [...channel.connections.values()]) {
      if (!conn.notifiedAttached.delete(sid)) continue;
      const active = channel.checkActive(conn.socket);
      if (!active.ok) channel.closeConnection(conn, active.closeCode, active.reason);
      else channel.sendSafe(conn, payload);
    }
  }
}

export function subscribe<S extends GatewayProtocol.CdpGatewaySocket>(channel: GatewayChannel<S>) {
  void channel.handle
    .dispatchGuardedCdp("Target.setDiscoverTargets", { discover: true }, { scope: "browser" })
    .catch(() => debuglog("belljar")("gateway-channel: Target.setDiscoverTargets unavailable"));

  const unsubscribeEvents = channel.handle.subscribeGuardedEvents(
    (method, params, sid) => {
      if (channel.state.closed) return;
      if (!sid) {
        if (method.startsWith("Target.")) handleBrowserTargetEvent(channel, method, params);
        return;
      }
      if (channel.connections.size === 0 || !channel.ownedSessionIds.has(sid)) return;
      if (method.startsWith("Fetch.")) return;

      for (const conn of [...channel.connections.values()]) {
        const active = channel.checkActive(conn.socket);
        if (!active.ok) {
          channel.closeConnection(conn, active.closeCode, active.reason);
          continue;
        }
        if (conn.role === "observer" && !isObserverAllowedEvent(method)) continue;
        const eventPayload: Record<string, unknown> = { method, params };
        if (conn.flattenedAutoAttach || sid !== channel.primary.sessionId) {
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
    channel.unfollowActiveTab();
    channel.closeAllSockets(code, reason);
  };
  return closeGateway;
}
