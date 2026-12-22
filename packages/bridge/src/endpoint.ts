// SPDX-License-Identifier: Apache-2.0
// One gateway on this machine's loopback, for a driver and a session in the same process.
import { randomUUID } from "node:crypto";
import {
  constantTimeEqualUtf8,
  generateScopedTokenSecret,
  HttpError,
  jsonReply,
  matchCdpDiscoveryPath,
  replyToError,
} from "@belljar/contracts";
import type { CdpGateway } from "./gateway.ts";
import { cdpSockets, type SocketData } from "./sockets.ts";

export interface CdpEndpoint {
  readonly port: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
  readonly token: string;
  stop(): void;
}

export function serveCdp(gateway: CdpGateway, leaseId: string): CdpEndpoint {
  if (typeof Bun === "undefined")
    throw new Error(
      "openCdpEndpoint() needs the Bun runtime, whose server can speak WebSocket. From Node.js, start `belljar daemon` " +
        "and connect Playwright or Puppeteer to the session's remote /cdp endpoint with connectOverCDP.",
    );
  const { token } = generateScopedTokenSecret("control");
  const path = `/cdp/${leaseId}`;
  const answer = async (req: Request, url: URL, upgrade: () => boolean, requestId: string) => {
    const bearer = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!constantTimeEqualUtf8(bearer ?? url.searchParams.get("token") ?? "", token))
      throw new HttpError(401, "unauthorized", "invalid_token");
    const wsUrl = `ws://${url.host}${path}`;
    const what = matchCdpDiscoveryPath(url.pathname);
    if (what) return jsonReply(200, await gateway[what](wsUrl), requestId);
    if (url.pathname !== path) throw new HttpError(404, "not_found", "route_not_found");
    if (upgrade()) return undefined;
    throw new HttpError(426, "bad_request", "websocket_upgrade_required");
  };
  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port: 0,
    websocket: cdpSockets().websocket,
    async fetch(req, server) {
      const requestId = randomUUID();
      const upgrade = () => server.upgrade(req, { data: { gateway } });
      try {
        return await answer(req, new URL(req.url), upgrade, requestId);
      } catch (error) {
        return replyToError(error, req, requestId);
      }
    },
  });
  const { port = 0 } = server;
  const host = `127.0.0.1:${port}`;
  return {
    port,
    httpUrl: `http://${host}`,
    wsUrl: `ws://${host}${path}`,
    token,
    stop: () => void server.stop(true),
  };
}
