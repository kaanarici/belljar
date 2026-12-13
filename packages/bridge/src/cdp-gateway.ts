// SPDX-License-Identifier: Apache-2.0
import { type ControlRole, WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import { CdpProtocolError } from "@belljar/engine";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import type {
  CdpGateway,
  CdpGatewayOptions,
  CdpGatewaySocket,
  CdpGatewayVerifyResult,
  ConnectionState,
} from "./gateway-protocol.ts";
import { CDP_FORBIDDEN_ERROR_CODE, evaluateCdpPolicy, isObserverAllowedEvent } from "./policy.ts";

export type {
  CdpGateway,
  CdpGatewayOptions,
  CdpGatewaySocket,
  CdpGatewayVerifyResult,
} from "./gateway-protocol.ts";

import { commandParams, parseCommand } from "./gateway-protocol.ts";

function createChannel<S extends CdpGatewaySocket>(options: CdpGatewayOptions<S>) {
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

  const state: { closed: boolean; activeOwner: ConnectionState<S> | null } = {
    closed: false,
    activeOwner: null,
  };
  const connections = new Map<S, ConnectionState<S>>();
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
function socketChannel<S extends CdpGatewaySocket>(channel: ReturnType<typeof createChannel<S>>) {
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
    }
  };

  const closeConnection = (conn: ConnectionState<S>, code: number, reason: string): void => {
    if (conn.closed) return;
    conn.closed = true;
    channel.connections.delete(conn.socket);
    if (channel.state.activeOwner === conn) channel.state.activeOwner = null;
    try {
      conn.socket.close(code, reason);
    } catch {
      // ignore
    }
  };

  const closeAllSockets = (code: number, reason: string): void => {
    for (const conn of [...channel.connections.values()]) {
      closeConnection(conn, code, reason);
    }
  };

  const sendSafe = (conn: ConnectionState<S>, payload: string): boolean => {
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
    conn: ConnectionState<S>,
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
    conn: ConnectionState<S>,
    id: number | undefined,
    result: Record<string, unknown>,
    sessionId?: string,
  ): void => {
    if (id === undefined) return;
    const payload: Record<string, unknown> = { id, result };
    if (sessionId) payload.sessionId = sessionId;
    sendSafe(conn, JSON.stringify(payload));
  };

  const checkActive = (socket: S): CdpGatewayVerifyResult => {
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
type GatewayChannel<S extends CdpGatewaySocket> = ReturnType<typeof socketChannel<S>>;
function subscribe<S extends CdpGatewaySocket>(channel: GatewayChannel<S>) {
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
async function handleMessage<S extends CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  socket: S,
  rawMessage: string,
): Promise<void> {
  const conn = channel.connections.get(socket);
  if (!conn || conn.closed) return;

  const active = channel.checkActive(socket);
  if (!active.ok) {
    channel.closeConnection(conn, active.closeCode, active.reason);
    return;
  }

  if (Buffer.byteLength(rawMessage, "utf8") > channel.maxFrameBytes) {
    channel.closeConnection(conn, WS_CLOSE_CODES.BACKPRESSURE, "frame_too_large");
    return;
  }

  const message = parseCommand(rawMessage, (id, code, message, sessionId) =>
    channel.sendJsonRpcError(conn, id, code, message, sessionId),
  );
  if (!message) return;
  const { id, method, params, requestedSessionId } = message;
  if (conn.inFlight >= channel.maxInFlight) {
    channel.sendJsonRpcError(conn, id, -32000, "Too many in-flight CDP commands", requestedSessionId);
    return;
  }

  const effectiveParams = commandParams(conn.role, channel.options.allowedDownloadDir, method, params);
  const decision = evaluateCdpPolicy(method, effectiveParams, {
    role: conn.role,
    allowRawRuntimeEnable: channel.allowRawRuntimeEnable,
    ...(channel.options.allowedDownloadDir ? { allowedDownloadDir: channel.options.allowedDownloadDir } : {}),
  });

  if (!decision.allowed) {
    channel.emitAudit({ type: "cdp_denied", method, reason: decision.reason });
    channel.sendJsonRpcError(conn, id, decision.code, decision.reason, requestedSessionId);
    return;
  }

  conn.inFlight += 1;
  try {
    return await dispatchCommand(
      channel,
      { conn, id, method, params, requestedSessionId },
      effectiveParams,
      decision.targetScope,
    );
  } catch (error) {
    if (error instanceof CdpProtocolError) {
      channel.sendJsonRpcError(conn, id, error.cdpCode, "cdp_protocol_error", requestedSessionId);
      return;
    }
    channel.sendJsonRpcError(conn, id, -32000, "cdp_dispatch_failed", requestedSessionId);
  } finally {
    conn.inFlight = Math.max(0, conn.inFlight - 1);
  }
}
interface TargetCommand<S extends CdpGatewaySocket> {
  conn: ConnectionState<S>;
  id: number | undefined;
  method: string;
  params: Record<string, unknown> | undefined;
  requestedSessionId: string | undefined;
}

async function dispatchCommand<S extends CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  command: TargetCommand<S>,
  effectiveParams: Record<string, unknown> | undefined,
  targetScope: "browser" | "session",
) {
  const { conn, id, method, params, requestedSessionId } = command;
  switch (method) {
    case "Target.getTargets": {
      const infos: Record<string, unknown>[] = [];
      for (const sid of channel.ownedSessionIds) {
        try {
          const res = await channel.handle.dispatchGuardedCdp<{ targetInfo?: Record<string, unknown> }>(
            "Target.getTargetInfo",
            undefined,
            { scope: "session", sessionId: sid },
          );
          if (res.targetInfo) infos.push(res.targetInfo);
        } catch {
          // ignore closed target
        }
      }
      if (infos.length === 0) {
        infos.push(await channel.refreshPrimaryTargetInfo());
      }
      const post = channel.checkActive(conn.socket);
      if (!post.ok) {
        channel.closeConnection(conn, post.closeCode, post.reason);
        return;
      }
      channel.sendJsonRpcResult(conn, id, { targetInfos: infos }, requestedSessionId);
      return;
    }

    case "Target.getTargetInfo": {
      const requestedTargetId = typeof params?.targetId === "string" ? params.targetId : undefined;
      const targetSessionId = requestedTargetId
        ? channel.ownedTargetToSession.get(requestedTargetId)
        : (requestedSessionId ?? channel.primarySessionId);
      if (!targetSessionId || !channel.ownedSessionIds.has(targetSessionId)) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Target is not owned by this lease",
          requestedSessionId,
        );
        return;
      }
      const info = await channel.handle.dispatchGuardedCdp<Record<string, unknown>>(
        "Target.getTargetInfo",
        undefined,
        { scope: "session", sessionId: targetSessionId },
      );
      channel.sendJsonRpcResult(conn, id, info, requestedSessionId);
      return;
    }

    case "Target.getBrowserContexts": {
      channel.sendJsonRpcResult(conn, id, { browserContextIds: [] }, requestedSessionId);
      return;
    }

    case "Target.setAutoAttach": {
      if (requestedSessionId) {
        if (!channel.ownedSessionIds.has(requestedSessionId)) {
          channel.sendJsonRpcError(
            conn,
            id,
            CDP_FORBIDDEN_ERROR_CODE,
            "Session is not owned by this lease",
            requestedSessionId,
          );
          return;
        }
        // Session-scoped Target.setAutoAttach (e.g. Playwright page attach): acknowledge
        // without re-emitting Target.attachedToTarget for primarySessionId.
        channel.sendJsonRpcResult(conn, id, {}, requestedSessionId);
        return;
      }
      const autoAttach = Boolean(params?.autoAttach);
      const flatten = params?.flatten !== false;
      conn.flattenedAutoAttach = autoAttach && flatten;
      if (autoAttach) {
        const targetInfo = await channel.refreshPrimaryTargetInfo();
        channel.sendSafe(
          conn,
          JSON.stringify({
            method: "Target.attachedToTarget",
            params: {
              sessionId: channel.primarySessionId,
              targetInfo,
              waitingForDebugger: false,
            },
          }),
        );
      }
      channel.sendJsonRpcResult(conn, id, {}, requestedSessionId);
      return;
    }

    case "Target.attachToTarget": {
      const targetId = typeof params?.targetId === "string" ? params.targetId : "";
      const mappedSessionId = channel.ownedTargetToSession.get(targetId);
      if (!mappedSessionId) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Target is not owned by this lease",
          requestedSessionId,
        );
        return;
      }
      conn.flattenedAutoAttach = true;
      channel.sendJsonRpcResult(conn, id, { sessionId: mappedSessionId }, requestedSessionId);
      return;
    }

    case "Target.detachFromTarget": {
      channel.sendJsonRpcResult(conn, id, {}, requestedSessionId);
      return;
    }
    default:
      return dispatchToBrowser(channel, command, effectiveParams, targetScope);
  }
}
async function dispatchToBrowser<S extends CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  { conn, id, method, params, requestedSessionId }: TargetCommand<S>,
  effectiveParams: Record<string, unknown> | undefined,
  targetScope: "browser" | "session",
) {
  switch (method) {
    case "Target.createTarget": {
      const created = await channel.handle.dispatchGuardedCdp<{ targetId: string }>(
        "Target.createTarget",
        { url: typeof params?.url === "string" ? params.url : "about:blank" },
        { scope: "browser" },
      );
      const attached = await channel.handle.dispatchGuardedCdp<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId: created.targetId, flatten: true },
        { scope: "browser" },
      );
      channel.ownedSessionIds.add(attached.sessionId);
      channel.ownedTargetToSession.set(created.targetId, attached.sessionId);
      channel.sendJsonRpcResult(conn, id, { targetId: created.targetId }, requestedSessionId);
      return;
    }

    case "Target.closeTarget": {
      const targetId = typeof params?.targetId === "string" ? params.targetId : "";
      const mappedSessionId = channel.ownedTargetToSession.get(targetId);
      if (!mappedSessionId || mappedSessionId === channel.primarySessionId) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Cannot close foreign or primary lease target",
          requestedSessionId,
        );
        return;
      }
      const closedRes = await channel.handle.dispatchGuardedCdp<Record<string, unknown>>(
        "Target.closeTarget",
        { targetId },
        { scope: "browser" },
      );
      channel.ownedTargetToSession.delete(targetId);
      channel.ownedSessionIds.delete(mappedSessionId);
      channel.sendJsonRpcResult(conn, id, closedRes, requestedSessionId);
      return;
    }

    case "Target.activateTarget": {
      const targetId = typeof params?.targetId === "string" ? params.targetId : "";
      if (!channel.ownedTargetToSession.has(targetId)) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Target is not owned by this lease",
          requestedSessionId,
        );
        return;
      }
      const res = await channel.handle.dispatchGuardedCdp<Record<string, unknown>>(
        "Target.activateTarget",
        { targetId },
        { scope: "browser" },
      );
      channel.sendJsonRpcResult(conn, id, res, requestedSessionId);
      return;
    }
  }
  if (targetScope === "browser") {
    const res = await channel.handle.dispatchGuardedCdp<Record<string, unknown>>(method, effectiveParams, {
      scope: "browser",
    });
    const post = channel.checkActive(conn.socket);
    if (!post.ok) {
      channel.closeConnection(conn, post.closeCode, post.reason);
      return;
    }
    channel.sendJsonRpcResult(conn, id, res, requestedSessionId);
    return;
  }

  const resolvedSessionId = requestedSessionId ?? channel.primarySessionId;
  if (!channel.ownedSessionIds.has(resolvedSessionId)) {
    channel.sendJsonRpcError(
      conn,
      id,
      CDP_FORBIDDEN_ERROR_CODE,
      "Session is not owned by this lease",
      requestedSessionId,
    );
    return;
  }

  const res = await channel.handle.dispatchGuardedCdp<Record<string, unknown>>(method, effectiveParams, {
    scope: "session",
    sessionId: resolvedSessionId,
    ...(method === "Runtime.enable" && channel.allowRawRuntimeEnable ? { allowRawRuntimeEnable: true } : {}),
  });
  const post = channel.checkActive(conn.socket);
  if (!post.ok) {
    channel.closeConnection(conn, post.closeCode, post.reason);
    return;
  }
  channel.sendJsonRpcResult(conn, id, res, requestedSessionId);
}
export async function createCdpGateway<S extends CdpGatewaySocket = CdpGatewaySocket>(
  options: CdpGatewayOptions<S>,
): Promise<CdpGateway<S>> {
  const channel = socketChannel(createChannel(options));
  await channel.refreshPrimaryTargetInfo();
  const closeGateway = subscribe(channel);
  return {
    leaseId: channel.options.leaseId,
    generation: channel.options.generation,
    role: channel.options.role,
    get isClosed(): boolean {
      return channel.state.closed;
    },
    get activeConnections(): number {
      return channel.connections.size;
    },
    async getVersionPayload(publicWsUrl: string): Promise<Record<string, unknown>> {
      let product = `Chrome/${channel.handle.browserVersion}`;
      let userAgent = channel.handle.userAgent;
      let protocolVersion = "1.3";
      try {
        const ver = await channel.handle.dispatchGuardedCdp<{
          product?: string;
          userAgent?: string;
          protocolVersion?: string;
        }>("Browser.getVersion", undefined, { scope: "browser" });
        if (ver.product) product = ver.product;
        if (ver.userAgent) userAgent = ver.userAgent;
        if (ver.protocolVersion) protocolVersion = ver.protocolVersion;
      } catch {
        // use cached version metadata
      }
      return {
        Browser: product,
        "Protocol-Version": protocolVersion,
        "User-Agent": userAgent,
        webSocketDebuggerUrl: publicWsUrl,
      };
    },
    async getTargetListPayload(publicWsUrl: string): Promise<Array<Record<string, unknown>>> {
      const targetInfo = await channel.refreshPrimaryTargetInfo();
      return [
        {
          id: String(targetInfo.targetId ?? channel.primaryTargetId()),
          type: String(targetInfo.type ?? "page"),
          title: String(targetInfo.title ?? ""),
          url: String(targetInfo.url ?? "about:blank"),
          webSocketDebuggerUrl: publicWsUrl,
        },
      ];
    },
    attachSocket(socket: S, roleOverride?: ControlRole) {
      const active = channel.checkActive(socket);
      if (!active.ok) {
        return { ok: false as const, code: active.closeCode, reason: active.reason };
      }
      const role = roleOverride ?? channel.options.role;
      if (role === "owner" && channel.state.activeOwner !== null) {
        return {
          ok: false as const,
          code: WS_CLOSE_CODES.SCOPE_OR_REVOKED,
          reason: "owner_already_connected",
        };
      }
      const state: ConnectionState<S> = {
        socket,
        role,
        flattenedAutoAttach: false,
        inFlight: 0,
        closed: false,
      };
      if (role === "owner") {
        channel.state.activeOwner = state;
      }
      channel.connections.set(socket, state);
      channel.emitAudit({ type: "ws_connected" });
      return { ok: true as const };
    },
    handleMessage: (socket, rawMessage) => handleMessage(channel, socket, rawMessage),
    detachSocket(socket: S): void {
      const conn = channel.connections.get(socket);
      if (!conn) return;
      conn.closed = true;
      channel.connections.delete(socket);
      if (channel.state.activeOwner === conn) channel.state.activeOwner = null;
      channel.emitAudit({ type: "ws_closed" });
    },
    revokeAll(code: number = WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason = "grant_revoked"): void {
      channel.closeAllSockets(code, reason);
    },
    close: closeGateway,
  };
}
