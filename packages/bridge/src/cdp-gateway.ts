// SPDX-License-Identifier: Apache-2.0
import { type BrowserControl, type ControlRole, WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import { CdpProtocolError } from "@belljar/engine";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import { CDP_FORBIDDEN_ERROR_CODE, evaluateCdpPolicy, isObserverAllowedEvent } from "./policy.ts";

export interface CdpGatewaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
}

export type CdpGatewayVerifyResult = { ok: true } | { ok: false; closeCode: number; reason: string };

export interface CdpGatewayOptions<S extends CdpGatewaySocket = CdpGatewaySocket> {
  control: BrowserControl;
  leaseId: string;
  generation: number;
  role: ControlRole;
  /** Transport auth recheck, run per socket before every command, event and post-await reply. */
  verifyActive: (socket: S) => CdpGatewayVerifyResult;
  /** Close code when the lease or gateway ends (default `WS_CLOSE_CODES.LEASE_ENDED`). */
  endedCloseCode?: number;
  allowRawRuntimeEnable?: boolean;
  allowedDownloadDir?: string;
  maxFrameBytes?: number;
  maxInFlightCommands?: number;
  maxBufferedBytes?: number;
  onAudit?: (event: {
    type: "ws_connected" | "ws_closed" | "cdp_denied";
    method?: string;
    reason?: string;
    atMs: number;
  }) => void;
}

interface ConnectionState<S extends CdpGatewaySocket> {
  readonly socket: S;
  readonly role: ControlRole;
  flattenedAutoAttach: boolean;
  inFlight: number;
  closed: boolean;
}

interface IncomingCdpRequest {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

export interface CdpGateway<S extends CdpGatewaySocket = CdpGatewaySocket> {
  readonly leaseId: string;
  readonly generation: number;
  readonly role: ControlRole;
  readonly isClosed: boolean;
  readonly activeConnections: number;
  getVersionPayload(publicWsUrl: string): Promise<Record<string, unknown>>;
  getTargetListPayload(publicWsUrl: string): Promise<Array<Record<string, unknown>>>;
  attachSocket(
    socket: S,
    roleOverride?: ControlRole,
  ): { ok: true } | { ok: false; code: number; reason: string };
  handleMessage(socket: S, rawMessage: string): Promise<void>;
  detachSocket(socket: S): void;
  revokeAll(code?: number, reason?: string): void;
  close(code?: number, reason?: string): void;
}

export async function createCdpGateway<S extends CdpGatewaySocket = CdpGatewaySocket>(
  options: CdpGatewayOptions<S>,
): Promise<CdpGateway<S>> {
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

  await refreshPrimaryTargetInfo();

  let closed = false;
  let activeOwner: ConnectionState<S> | null = null;
  const connections = new Map<S, ConnectionState<S>>();

  const emitAudit = (event: {
    type: "ws_connected" | "ws_closed" | "cdp_denied";
    method?: string;
    reason?: string;
  }): void => {
    if (!options.onAudit) return;
    try {
      options.onAudit({ ...event, atMs: Date.now() });
    } catch {
      // ignore
    }
  };

  const closeConnection = (conn: ConnectionState<S>, code: number, reason: string): void => {
    if (conn.closed) return;
    conn.closed = true;
    connections.delete(conn.socket);
    if (activeOwner === conn) activeOwner = null;
    try {
      conn.socket.close(code, reason);
    } catch {
      // ignore
    }
  };

  const closeAllSockets = (code: number, reason: string): void => {
    for (const conn of [...connections.values()]) {
      closeConnection(conn, code, reason);
    }
  };

  const sendSafe = (conn: ConnectionState<S>, payload: string): boolean => {
    if (conn.closed) return false;
    if (Buffer.byteLength(payload, "utf8") > maxFrameBytes) {
      closeConnection(conn, WS_CLOSE_CODES.BACKPRESSURE, "frame_too_large");
      return false;
    }
    if (conn.socket.getBufferedAmount && conn.socket.getBufferedAmount() > maxBufferedBytes) {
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
    if (closed) {
      return { ok: false, closeCode: endedCloseCode, reason: "gateway_closed" };
    }
    try {
      handle.assertControlActive();
    } catch {
      return { ok: false, closeCode: endedCloseCode, reason: "lease_inactive" };
    }
    return options.verifyActive(socket);
  };

  const unsubscribeEvents = handle.subscribeGuardedEvents(
    (method, params, sid) => {
      if (closed || connections.size === 0) return;
      if (!sid || !ownedSessionIds.has(sid)) return;
      if (method.startsWith("Fetch.")) return;

      for (const conn of [...connections.values()]) {
        const active = checkActive(conn.socket);
        if (!active.ok) {
          closeConnection(conn, active.closeCode, active.reason);
          continue;
        }
        if (conn.role === "observer" && !isObserverAllowedEvent(method)) {
          continue;
        }
        const eventPayload: Record<string, unknown> = { method, params };
        if (conn.flattenedAutoAttach || sid !== primarySessionId) {
          eventPayload.sessionId = sid;
        }
        sendSafe(conn, JSON.stringify(eventPayload));
      }
    },
    {
      onInactive: () => {
        closeGateway(endedCloseCode, "lease_inactive");
      },
    },
  );

  const unsubscribeControlClose = handle.onClose(() => {
    closeGateway(endedCloseCode, "lease_closed");
  });

  const closeGateway = (code: number = endedCloseCode, reason = "gateway_closed"): void => {
    if (closed) return;
    closed = true;
    unsubscribeEvents();
    unsubscribeControlClose();
    closeAllSockets(code, reason);
  };

  const handleMessage = async (socket: S, rawMessage: string): Promise<void> => {
    const conn = connections.get(socket);
    if (!conn || conn.closed) return;

    const active = checkActive(socket);
    if (!active.ok) {
      closeConnection(conn, active.closeCode, active.reason);
      return;
    }

    if (Buffer.byteLength(rawMessage, "utf8") > maxFrameBytes) {
      closeConnection(conn, WS_CLOSE_CODES.BACKPRESSURE, "frame_too_large");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      sendJsonRpcError(conn, null, -32700, "Parse error");
      return;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJsonRpcError(conn, null, -32600, "Invalid Request: expected JSON object");
      return;
    }

    const msg = parsed as IncomingCdpRequest;
    const id = typeof msg.id === "number" ? msg.id : undefined;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : undefined;
    const requestedSessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;

    if (!method) {
      sendJsonRpcError(conn, id ?? null, -32600, "Invalid Request: missing method", requestedSessionId);
      return;
    }

    if (conn.inFlight >= maxInFlight) {
      sendJsonRpcError(conn, id, -32000, "Too many in-flight CDP commands", requestedSessionId);
      return;
    }

    // Safely clamp client-provided downloadPath (e.g. Playwright's /tmp/playwright-artifacts-*)
    // into the lease's isolated download directory while preserving strict host filesystem custody.
    let effectiveParams = params;
    if (
      conn.role === "owner" &&
      options.allowedDownloadDir &&
      (method === "Browser.setDownloadBehavior" || method === "Page.setDownloadBehavior") &&
      params
    ) {
      const behavior = typeof params.behavior === "string" ? params.behavior : "";
      if (behavior === "allow" || behavior === "allowAndName" || typeof params.downloadPath === "string") {
        effectiveParams = {
          ...params,
          downloadPath: options.allowedDownloadDir,
        };
      }
    }

    const decision = evaluateCdpPolicy(method, effectiveParams, {
      role: conn.role,
      allowRawRuntimeEnable,
      ...(options.allowedDownloadDir ? { allowedDownloadDir: options.allowedDownloadDir } : {}),
    });

    if (!decision.allowed) {
      emitAudit({ type: "cdp_denied", method, reason: decision.reason });
      sendJsonRpcError(conn, id, decision.code, decision.reason, requestedSessionId);
      return;
    }

    conn.inFlight += 1;
    try {
      if (method === "Target.getTargets") {
        const infos: Record<string, unknown>[] = [];
        for (const sid of ownedSessionIds) {
          try {
            const res = await handle.dispatchGuardedCdp<{ targetInfo?: Record<string, unknown> }>(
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
          infos.push(await refreshPrimaryTargetInfo());
        }
        const post = checkActive(socket);
        if (!post.ok) {
          closeConnection(conn, post.closeCode, post.reason);
          return;
        }
        sendJsonRpcResult(conn, id, { targetInfos: infos }, requestedSessionId);
        return;
      }

      if (method === "Target.getTargetInfo") {
        const requestedTargetId = typeof params?.targetId === "string" ? params.targetId : undefined;
        const targetSessionId = requestedTargetId
          ? ownedTargetToSession.get(requestedTargetId)
          : (requestedSessionId ?? primarySessionId);
        if (!targetSessionId || !ownedSessionIds.has(targetSessionId)) {
          sendJsonRpcError(
            conn,
            id,
            CDP_FORBIDDEN_ERROR_CODE,
            "Target is not owned by this lease",
            requestedSessionId,
          );
          return;
        }
        const info = await handle.dispatchGuardedCdp<Record<string, unknown>>(
          "Target.getTargetInfo",
          undefined,
          { scope: "session", sessionId: targetSessionId },
        );
        sendJsonRpcResult(conn, id, info, requestedSessionId);
        return;
      }

      if (method === "Target.getBrowserContexts") {
        sendJsonRpcResult(conn, id, { browserContextIds: [] }, requestedSessionId);
        return;
      }

      if (method === "Target.setAutoAttach") {
        if (requestedSessionId) {
          if (!ownedSessionIds.has(requestedSessionId)) {
            sendJsonRpcError(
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
          sendJsonRpcResult(conn, id, {}, requestedSessionId);
          return;
        }
        const autoAttach = Boolean(params?.autoAttach);
        const flatten = params?.flatten !== false;
        conn.flattenedAutoAttach = autoAttach && flatten;
        if (autoAttach) {
          const targetInfo = await refreshPrimaryTargetInfo();
          sendSafe(
            conn,
            JSON.stringify({
              method: "Target.attachedToTarget",
              params: {
                sessionId: primarySessionId,
                targetInfo,
                waitingForDebugger: false,
              },
            }),
          );
        }
        sendJsonRpcResult(conn, id, {}, requestedSessionId);
        return;
      }

      if (method === "Target.attachToTarget") {
        const targetId = typeof params?.targetId === "string" ? params.targetId : "";
        const mappedSessionId = ownedTargetToSession.get(targetId);
        if (!mappedSessionId) {
          sendJsonRpcError(
            conn,
            id,
            CDP_FORBIDDEN_ERROR_CODE,
            "Target is not owned by this lease",
            requestedSessionId,
          );
          return;
        }
        conn.flattenedAutoAttach = true;
        sendJsonRpcResult(conn, id, { sessionId: mappedSessionId }, requestedSessionId);
        return;
      }

      if (method === "Target.detachFromTarget") {
        sendJsonRpcResult(conn, id, {}, requestedSessionId);
        return;
      }

      if (method === "Target.createTarget") {
        const created = await handle.dispatchGuardedCdp<{ targetId: string }>(
          "Target.createTarget",
          { url: typeof params?.url === "string" ? params.url : "about:blank" },
          { scope: "browser" },
        );
        const attached = await handle.dispatchGuardedCdp<{ sessionId: string }>(
          "Target.attachToTarget",
          { targetId: created.targetId, flatten: true },
          { scope: "browser" },
        );
        ownedSessionIds.add(attached.sessionId);
        ownedTargetToSession.set(created.targetId, attached.sessionId);
        sendJsonRpcResult(conn, id, { targetId: created.targetId }, requestedSessionId);
        return;
      }

      if (method === "Target.closeTarget") {
        const targetId = typeof params?.targetId === "string" ? params.targetId : "";
        const mappedSessionId = ownedTargetToSession.get(targetId);
        if (!mappedSessionId || mappedSessionId === primarySessionId) {
          sendJsonRpcError(
            conn,
            id,
            CDP_FORBIDDEN_ERROR_CODE,
            "Cannot close foreign or primary lease target",
            requestedSessionId,
          );
          return;
        }
        const closedRes = await handle.dispatchGuardedCdp<Record<string, unknown>>(
          "Target.closeTarget",
          { targetId },
          { scope: "browser" },
        );
        ownedTargetToSession.delete(targetId);
        ownedSessionIds.delete(mappedSessionId);
        sendJsonRpcResult(conn, id, closedRes, requestedSessionId);
        return;
      }

      if (method === "Target.activateTarget") {
        const targetId = typeof params?.targetId === "string" ? params.targetId : "";
        if (!ownedTargetToSession.has(targetId)) {
          sendJsonRpcError(
            conn,
            id,
            CDP_FORBIDDEN_ERROR_CODE,
            "Target is not owned by this lease",
            requestedSessionId,
          );
          return;
        }
        const res = await handle.dispatchGuardedCdp<Record<string, unknown>>(
          "Target.activateTarget",
          { targetId },
          { scope: "browser" },
        );
        sendJsonRpcResult(conn, id, res, requestedSessionId);
        return;
      }

      if (decision.targetScope === "browser") {
        const res = await handle.dispatchGuardedCdp<Record<string, unknown>>(method, effectiveParams, {
          scope: "browser",
        });
        const post = checkActive(socket);
        if (!post.ok) {
          closeConnection(conn, post.closeCode, post.reason);
          return;
        }
        sendJsonRpcResult(conn, id, res, requestedSessionId);
        return;
      }

      const resolvedSessionId = requestedSessionId ?? primarySessionId;
      if (!ownedSessionIds.has(resolvedSessionId)) {
        sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Session is not owned by this lease",
          requestedSessionId,
        );
        return;
      }

      const res = await handle.dispatchGuardedCdp<Record<string, unknown>>(method, effectiveParams, {
        scope: "session",
        sessionId: resolvedSessionId,
        ...(method === "Runtime.enable" && allowRawRuntimeEnable ? { allowRawRuntimeEnable: true } : {}),
      });
      const post = checkActive(socket);
      if (!post.ok) {
        closeConnection(conn, post.closeCode, post.reason);
        return;
      }
      sendJsonRpcResult(conn, id, res, requestedSessionId);
    } catch (error) {
      if (error instanceof CdpProtocolError) {
        sendJsonRpcError(conn, id, error.cdpCode, "cdp_protocol_error", requestedSessionId);
        return;
      }
      sendJsonRpcError(conn, id, -32000, "cdp_dispatch_failed", requestedSessionId);
    } finally {
      conn.inFlight = Math.max(0, conn.inFlight - 1);
    }
  };

  return {
    leaseId: options.leaseId,
    generation: options.generation,
    role: options.role,
    get isClosed(): boolean {
      return closed;
    },
    get activeConnections(): number {
      return connections.size;
    },
    async getVersionPayload(publicWsUrl: string): Promise<Record<string, unknown>> {
      let product = `Chrome/${handle.browserVersion}`;
      let userAgent = handle.userAgent;
      let protocolVersion = "1.3";
      try {
        const ver = await handle.dispatchGuardedCdp<{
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
      const targetInfo = await refreshPrimaryTargetInfo();
      return [
        {
          id: String(targetInfo.targetId ?? primaryTargetId),
          type: String(targetInfo.type ?? "page"),
          title: String(targetInfo.title ?? ""),
          url: String(targetInfo.url ?? "about:blank"),
          webSocketDebuggerUrl: publicWsUrl,
        },
      ];
    },
    attachSocket(socket: S, roleOverride?: ControlRole) {
      const active = checkActive(socket);
      if (!active.ok) {
        return { ok: false as const, code: active.closeCode, reason: active.reason };
      }
      const role = roleOverride ?? options.role;
      if (role === "owner" && activeOwner !== null) {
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
        activeOwner = state;
      }
      connections.set(socket, state);
      emitAudit({ type: "ws_connected" });
      return { ok: true as const };
    },
    handleMessage,
    detachSocket(socket: S): void {
      const conn = connections.get(socket);
      if (!conn) return;
      conn.closed = true;
      connections.delete(socket);
      if (activeOwner === conn) activeOwner = null;
      emitAudit({ type: "ws_closed" });
    },
    revokeAll(code: number = WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason = "grant_revoked"): void {
      closeAllSockets(code, reason);
    },
    close: closeGateway,
  };
}
