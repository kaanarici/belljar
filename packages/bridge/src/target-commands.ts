// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import { TabError } from "@belljar/contracts";
import type { GatewayChannel } from "./gateway-channel.ts";
import type { CdpGatewaySocket, ConnectionState } from "./gateway-protocol.ts";
import { CDP_FORBIDDEN_ERROR_CODE } from "./policy.ts";

export interface TargetCommand<S extends CdpGatewaySocket> {
  conn: ConnectionState<S>;
  id: number | undefined;
  method: string;
  params: Record<string, unknown> | undefined;
  requestedSessionId: string | undefined;
}

async function resolveOwnedTarget<S extends CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  targetId: string,
): Promise<boolean> {
  if (!targetId) return false;
  if (channel.ownedTargets.has(targetId) || channel.ownedTargetToSession.has(targetId)) return true;
  await channel.syncOwnedTargets();
  return channel.ownedTargets.has(targetId) || channel.ownedTargetToSession.has(targetId);
}

/** Handles `Target.*` read/subscription methods locally against the lease's tracked target set. */
export async function dispatchTargetReadCommand<S extends CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  command: TargetCommand<S>,
): Promise<boolean> {
  const { conn, id, method, params, requestedSessionId } = command;
  switch (method) {
    case "Target.getTargets": {
      const infos = await channel.syncOwnedTargets();
      const post = channel.checkActive(conn.socket);
      if (!post.ok) {
        channel.closeConnection(conn, post.closeCode, post.reason);
        return true;
      }
      channel.sendJsonRpcResult(conn, id, { targetInfos: infos }, requestedSessionId);
      return true;
    }
    case "Target.getTargetInfo": {
      const requestedTargetId = typeof params?.targetId === "string" ? params.targetId : undefined;
      if (requestedTargetId && !(await resolveOwnedTarget(channel, requestedTargetId))) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Target is not owned by this lease",
          requestedSessionId,
        );
        return true;
      }
      const targetSessionId = requestedTargetId
        ? channel.ownedTargetToSession.get(requestedTargetId)
        : (requestedSessionId ?? channel.primary.sessionId);
      if (targetSessionId && channel.ownedSessionIds.has(targetSessionId)) {
        const info = await channel.handle.dispatchGuardedCdp<Record<string, unknown>>(
          "Target.getTargetInfo",
          undefined,
          { scope: "session", sessionId: targetSessionId },
        );
        channel.sendJsonRpcResult(conn, id, info, requestedSessionId);
        return true;
      }
      const cached = requestedTargetId ? channel.ownedTargets.get(requestedTargetId) : undefined;
      if (!cached) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Target is not owned by this lease",
          requestedSessionId,
        );
        return true;
      }
      channel.sendJsonRpcResult(conn, id, { targetInfo: cached }, requestedSessionId);
      return true;
    }
    case "Target.getBrowserContexts": {
      channel.sendJsonRpcResult(conn, id, { browserContextIds: [] }, requestedSessionId);
      return true;
    }
    case "Target.setDiscoverTargets": {
      const discover = Boolean(params?.discover);
      conn.discoverTargets = discover;
      if (discover) {
        const infos = await channel.syncOwnedTargets();
        for (const info of infos) channel.notifyTargetCreated(info, conn);
      }
      channel.sendJsonRpcResult(conn, id, {}, requestedSessionId);
      return true;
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
          return true;
        }
        channel.sendJsonRpcResult(conn, id, {}, requestedSessionId);
        return true;
      }
      const autoAttach = Boolean(params?.autoAttach);
      const flatten = params?.flatten !== false;
      conn.flattenedAutoAttach = autoAttach && flatten;
      if (autoAttach) {
        const infos = await channel.syncOwnedTargets();
        for (const info of infos) {
          const tid = String(info.targetId ?? "");
          if (!tid) continue;
          const sid =
            channel.ownedTargetToSession.get(tid) ??
            (tid === channel.primary.targetId
              ? channel.primary.sessionId
              : await channel.ensureTargetAttached(tid));
          if (sid) channel.notifyAttached(sid, info, conn);
        }
      }
      channel.sendJsonRpcResult(conn, id, {}, requestedSessionId);
      return true;
    }
    case "Target.attachToTarget": {
      const targetId = typeof params?.targetId === "string" ? params.targetId : "";
      if (!(await resolveOwnedTarget(channel, targetId))) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Target is not owned by this lease",
          requestedSessionId,
        );
        return true;
      }
      const mappedSessionId =
        channel.ownedTargetToSession.get(targetId) ?? (await channel.ensureTargetAttached(targetId));
      if (!mappedSessionId) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Target is not owned by this lease",
          requestedSessionId,
        );
        return true;
      }
      conn.flattenedAutoAttach = true;
      const info = channel.ownedTargets.get(targetId);
      if (info) channel.notifyAttached(mappedSessionId, info, conn);
      channel.sendJsonRpcResult(conn, id, { sessionId: mappedSessionId }, requestedSessionId);
      return true;
    }
    case "Target.detachFromTarget": {
      const detachSid = typeof params?.sessionId === "string" ? params.sessionId : requestedSessionId;
      if (detachSid) conn.notifiedAttached.delete(detachSid);
      channel.sendJsonRpcResult(conn, id, {}, requestedSessionId);
      return true;
    }
    default:
      return false;
  }
}

async function handleCreateTarget<S extends CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  { conn, id, params, requestedSessionId }: TargetCommand<S>,
): Promise<void> {
  const requestedUrl = typeof params?.url === "string" && params.url.length > 0 ? params.url : "about:blank";
  const background = params?.background === true;
  if (!channel.primary.contextId) await channel.refreshPrimaryTargetInfo();
  channel.state.creatingTargetCount += 1;
  try {
    const created = await channel.handle.dispatchGuardedCdp<{ targetId: string }>(
      "Target.createTarget",
      {
        url: "about:blank",
        ...(channel.primary.contextId ? { browserContextId: channel.primary.contextId } : {}),
      },
      { scope: "browser" },
    );
    let sessionId: string;
    if (!background) {
      await channel.handle.switchTab(created.targetId);
      sessionId = channel.handle.sessionId;
    } else {
      const attached = await channel.handle.dispatchGuardedCdp<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId: created.targetId, flatten: true },
        { scope: "browser" },
      );
      sessionId = attached.sessionId;
    }
    channel.ownedSessionIds.add(sessionId);
    channel.ownedTargetToSession.set(created.targetId, sessionId);
    if (!background) {
      channel.primary.sessionId = sessionId;
      channel.primary.targetId = created.targetId;
    }
    let targetInfo: Record<string, unknown> = {
      targetId: created.targetId,
      type: "page",
      title: "",
      url: "about:blank",
      attached: true,
      canAccessOpener: false,
      ...(channel.primary.contextId ? { browserContextId: channel.primary.contextId } : {}),
    };
    try {
      const infoRes = await channel.handle.dispatchGuardedCdp<{ targetInfo?: Record<string, unknown> }>(
        "Target.getTargetInfo",
        undefined,
        { scope: "session", sessionId },
      );
      if (infoRes.targetInfo) targetInfo = infoRes.targetInfo;
    } catch {
      debuglog("belljar")("target-commands: Target.getTargetInfo failed after createTarget");
    }
    channel.ownedTargets.set(created.targetId, targetInfo);
    channel.notifyTargetCreated(targetInfo);
    channel.notifyAttached(sessionId, targetInfo);
    if (requestedUrl !== "about:blank") {
      await channel.handle.dispatchGuardedCdp(
        "Page.navigate",
        { url: requestedUrl },
        { scope: "session", sessionId },
      );
    }
    channel.sendJsonRpcResult(conn, id, { targetId: created.targetId }, requestedSessionId);
  } finally {
    channel.state.creatingTargetCount = Math.max(0, channel.state.creatingTargetCount - 1);
  }
}

/** Handles mutating `Target.*` commands (`createTarget`, `closeTarget`, `activateTarget`) with ControlState custody. */
export async function dispatchTargetWriteCommand<S extends CdpGatewaySocket>(
  channel: GatewayChannel<S>,
  command: TargetCommand<S>,
): Promise<boolean> {
  const { conn, id, method, params, requestedSessionId } = command;
  if (method === "Target.createTarget") {
    await handleCreateTarget(channel, command);
    return true;
  }
  if (method === "Target.closeTarget") {
    const targetId = typeof params?.targetId === "string" ? params.targetId : "";
    if (!(await resolveOwnedTarget(channel, targetId)) || channel.ownedTargets.size <= 1) {
      channel.sendJsonRpcError(
        conn,
        id,
        CDP_FORBIDDEN_ERROR_CODE,
        "Cannot close foreign or last lease target",
        requestedSessionId,
      );
      return true;
    }
    const mappedSessionId = channel.ownedTargetToSession.get(targetId);
    try {
      await channel.handle.closeTab(targetId);
    } catch (error) {
      if (error instanceof TabError) {
        channel.sendJsonRpcError(
          conn,
          id,
          CDP_FORBIDDEN_ERROR_CODE,
          "Cannot close foreign or last lease target",
          requestedSessionId,
        );
        return true;
      }
      throw error;
    }
    channel.ownedTargets.delete(targetId);
    channel.ownedTargetToSession.delete(targetId);
    if (mappedSessionId && mappedSessionId !== channel.primary.sessionId) {
      channel.ownedSessionIds.delete(mappedSessionId);
    }
    channel.notifyTargetDestroyed(targetId, mappedSessionId);
    channel.sendJsonRpcResult(conn, id, { success: true }, requestedSessionId);
    return true;
  }
  if (method === "Target.activateTarget") {
    const targetId = typeof params?.targetId === "string" ? params.targetId : "";
    if (!(await resolveOwnedTarget(channel, targetId))) {
      channel.sendJsonRpcError(
        conn,
        id,
        CDP_FORBIDDEN_ERROR_CODE,
        "Target is not owned by this lease",
        requestedSessionId,
      );
      return true;
    }
    await channel.handle.switchTab(targetId);
    const activeSid = channel.handle.sessionId;
    channel.ownedSessionIds.add(activeSid);
    channel.ownedTargetToSession.set(targetId, activeSid);
    channel.primary.sessionId = activeSid;
    channel.primary.targetId = targetId;
    channel.sendJsonRpcResult(conn, id, {}, requestedSessionId);
    return true;
  }
  return false;
}
