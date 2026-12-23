// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import { ActionRefusalError, type ControlRole, WS_CLOSE_CODES } from "@belljar/contracts";
import { CdpProtocolError } from "@belljar/engine";
import { leaseUse, type WriterTicket } from "@belljar/engine/internal";
import { createChannel, type GatewayChannel, socketChannel, subscribe } from "./gateway-channel.ts";
import type { CdpGateway, CdpGatewayOptions, CdpGatewaySocket, ConnectionState } from "./gateway-protocol.ts";
import { effectiveCommand, parseCommand } from "./gateway-protocol.ts";
import { CDP_FORBIDDEN_ERROR_CODE, DRIVER_READS, evaluateCdpPolicy } from "./policy.ts";
import {
  dispatchTargetReadCommand,
  dispatchTargetWriteCommand,
  type TargetCommand,
} from "./target-commands.ts";

export type {
  CdpGateway,
  CdpGatewayOptions,
  CdpGatewaySocket,
  CdpGatewayVerifyResult,
} from "./gateway-protocol.ts";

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
  const { id, params, requestedSessionId } = message;
  if (conn.inFlight >= channel.maxInFlight) {
    channel.sendJsonRpcError(conn, id, -32000, "Too many in-flight CDP commands", requestedSessionId);
    return;
  }

  const { method, params: effectiveParams } = effectiveCommand(
    conn.role,
    channel.options.allowedDownloadDir,
    message.method,
    params,
  );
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

  // Raw owner commands other than reads are writes: one writer gate decides, before the pipe sees them.
  let ticket: WriterTicket | undefined;
  if (conn.role === "owner" && !DRIVER_READS.has(method)) {
    try {
      ticket = channel.handle.writers.enter(channel.writer, conn.turn);
    } catch (error) {
      if (!(error instanceof ActionRefusalError)) throw error;
      channel.emitAudit({ type: "cdp_denied", method, reason: error.reason });
      channel.sendJsonRpcError(
        conn,
        id,
        CDP_FORBIDDEN_ERROR_CODE,
        `${error.reason}: ${error.message}`,
        requestedSessionId,
      );
      return;
    }
    ticket.wrote();
  }
  conn.inFlight += 1;
  try {
    // Every frame of the command, however many round trips it takes, rechecks the ticket at the pipe.
    const run = () =>
      dispatchCommand(
        channel,
        { conn, id, method, params, requestedSessionId },
        effectiveParams,
        decision.targetScope,
      );
    return await (ticket ? ticket.run(run) : run());
  } catch (error) {
    if (error instanceof CdpProtocolError) {
      channel.sendJsonRpcError(conn, id, error.cdpCode, "cdp_protocol_error", requestedSessionId);
      return;
    }
    channel.sendJsonRpcError(conn, id, -32000, "cdp_dispatch_failed", requestedSessionId);
  } finally {
    conn.inFlight = Math.max(0, conn.inFlight - 1);
    ticket?.[Symbol.dispose]();
  }
}

async function dispatchCommand<S extends CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  command: TargetCommand<S>,
  effectiveParams: Record<string, unknown> | undefined,
  targetScope: "browser" | "session",
) {
  if (await dispatchTargetReadCommand(channel, command)) return;
  if (await dispatchTargetWriteCommand(channel, command)) return;

  const { conn, id, method, requestedSessionId } = command;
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

  const resolvedSessionId = requestedSessionId ?? channel.primary.sessionId;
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
  if (method === "Page.bringToFront" && resolvedSessionId !== channel.primary.sessionId) {
    for (const [tid, sid] of channel.ownedTargetToSession) {
      if (sid === resolvedSessionId) {
        await channel.handle.switchTab(tid).catch(() => {
          debuglog("belljar")(`cdp-gateway: switchTab failed after Page.bringToFront (${tid})`);
        });
        break;
      }
    }
  }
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
        debuglog("belljar")("cdp-gateway: Browser.getVersion unavailable");
      }
      return {
        Browser: product,
        "Protocol-Version": protocolVersion,
        "User-Agent": userAgent,
        webSocketDebuggerUrl: publicWsUrl,
      };
    },
    async getTargetListPayload(publicWsUrl: string): Promise<Array<Record<string, unknown>>> {
      const infos = await channel.syncOwnedTargets();
      return infos.map((targetInfo) => ({
        id: String(targetInfo.targetId ?? channel.primary.targetId),
        type: String(targetInfo.type ?? "page"),
        title: String(targetInfo.title ?? ""),
        url: String(targetInfo.url ?? "about:blank"),
        webSocketDebuggerUrl: publicWsUrl,
      }));
    },
    attachSocket(socket: S, roleOverride?: ControlRole) {
      const active = channel.checkActive(socket);
      if (!active.ok) {
        return { ok: false as const, code: active.closeCode, reason: active.reason };
      }
      const role = roleOverride ?? channel.options.role;
      const state: ConnectionState<S> = {
        socket,
        role,
        flattenedAutoAttach: false,
        discoverTargets: false,
        notifiedDiscovered: new Set<string>(),
        notifiedAttached: new Set<string>(),
        inFlight: 0,
        closed: false,
        turn: channel.handle.writers.turn,
        dropUse: leaseUse(channel.options.control).hold(),
      };
      if (role === "owner") {
        state.dropChannel = channel.handle.writers.addChannel(channel.writer.id, () =>
          channel.closeConnection(state, WS_CLOSE_CODES.SCOPE_OR_REVOKED, "control_revoked"),
        );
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
      conn.dropUse();
      channel.releaseWriter(conn);
      channel.emitAudit({ type: "ws_closed" });
    },
    revokeAll(code: number = WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason = "grant_revoked"): void {
      channel.closeAllSockets(code, reason);
    },
    close: closeGateway,
  };
}
