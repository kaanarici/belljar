// SPDX-License-Identifier: Apache-2.0
import { HTTP_V1_ROUTES, isLoopbackHost, matchCdpDiscoveryPath } from "@belljar/contracts";
import type { Server } from "bun";
import { extractBearerToken } from "./auth.ts";
import type { DaemonWsData } from "./daemon-sockets.ts";
import { makeErrorResponse, makeJsonResponse, type WsOrigin } from "./http-request.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

async function authenticateCdpRequest(
  req: Request,
  url: URL,
  leaseId: string,
  serverHostname: string,
  manager: DaemonLeaseManager,
) {
  const bearer = extractBearerToken(req);
  if (bearer) {
    const { gateway } = await manager.access.getOrCreateCdpGateway(leaseId, bearer);
    return { gateway, rawTicket: undefined as string | undefined };
  }
  const rawToken = url.searchParams.get("token")?.trim();
  if (rawToken) {
    const reason = rawToken.startsWith("belljar_sk_")
      ? "api_key_in_url_forbidden"
      : "raw_token_in_url_forbidden";
    throw new DaemonHttpError(401, "unauthorized", reason, undefined, { retryable: false });
  }
  const rawTicket = url.searchParams.get("ticket")?.trim();
  if (rawTicket) {
    if (!isLoopbackHost(serverHostname) || !isLoopbackHost(url.hostname)) {
      throw new DaemonHttpError(403, "forbidden", "loopback_ticket_requires_loopback", undefined, {
        retryable: false,
      });
    }
    const { gateway } = await manager.access.getOrCreateCdpGatewayByTicket(leaseId, rawTicket);
    return { gateway, rawTicket };
  }
  throw new DaemonHttpError(401, "unauthorized", "missing_bearer", undefined, { retryable: false });
}

/** Handles lease-scoped CDP discovery (`/cdp/json/*`) and WebSocket upgrades (`/cdp/ws`). */
export async function handleCdpRoute(
  req: Request,
  srv: Server<DaemonWsData>,
  url: URL,
  leaseId: string,
  subPath: string,
  serverHostname: string,
  manager: DaemonLeaseManager,
  requestId: string,
  toPublicWsOrigin: WsOrigin,
): Promise<Response | undefined | null> {
  if (req.method !== "GET") return null;
  const discovery = matchCdpDiscoveryPath(subPath, "/cdp");
  if (discovery) {
    const { gateway, rawTicket } = await authenticateCdpRequest(req, url, leaseId, serverHostname, manager);
    const baseWsUrl = `${toPublicWsOrigin(req)}${HTTP_V1_ROUTES.leaseCdpWs(leaseId)}`;
    const publicWsUrl = rawTicket ? `${baseWsUrl}?ticket=${encodeURIComponent(rawTicket)}` : baseWsUrl;
    const payload =
      discovery === "version"
        ? await gateway.getVersionPayload(publicWsUrl)
        : await gateway.getTargetListPayload(publicWsUrl);
    return makeJsonResponse(200, payload, requestId);
  }
  if (subPath === "/cdp/ws") {
    const { gateway } = await authenticateCdpRequest(req, url, leaseId, serverHostname, manager);
    const upgraded = srv.upgrade(req, { data: { gateway } });
    if (upgraded) return undefined;
    return makeErrorResponse(400, "bad_request", requestId, { reason: "websocket_upgrade_required" });
  }
  return null;
}
