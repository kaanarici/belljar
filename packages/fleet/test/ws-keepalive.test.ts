// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { createWsProxy, type RouterWsData } from "../src/proxy.ts";

describe("FleetRouter WebSocket keepalive pings", () => {
  test("sends frame-safe pings while idle and stops cleanly on close", async () => {
    const upstreamServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response("ok");
      },
      websocket: {
        message() {},
      },
    });

    const { handlers } = createWsProxy({
      maxPreOpenFrames: 8,
      maxPreOpenBytes: 64 * 1024,
      maxWsMessageBytes: 64 * 1024,
      maxWsBufferedBytes: 256 * 1024,
      wsConnectTimeoutMs: 2_000,
      wsPingIntervalMs: 25,
    });

    let pingCount = 0;
    let closed = false;
    const data: RouterWsData = {
      upstreamUrl: `ws://127.0.0.1:${upstreamServer.port}/cdp`,
      authorization: "Bearer test",
      closed: false,
      pendingBytes: 0,
      pendingFrames: [],
    };
    const fakeClientWs = {
      data,
      ping() {
        pingCount += 1;
        return 0;
      },
      send() {
        return 1;
      },
      getBufferedAmount() {
        return 0;
      },
      close() {
        closed = true;
      },
    } as unknown as ServerWebSocket<RouterWsData>;

    try {
      handlers.open?.(fakeClientWs);
      await new Promise((r) => setTimeout(r, 85));
      expect(pingCount).toBeGreaterThanOrEqual(2);
      expect(closed).toBe(false);

      handlers.close?.(fakeClientWs, 1000, "done");
      const countAtClose = pingCount;
      await new Promise((r) => setTimeout(r, 60));
      expect(pingCount).toBe(countAtClose);
      expect(data.pingTimer).toBeUndefined();
    } finally {
      upstreamServer.stop(true);
    }
  });
});
