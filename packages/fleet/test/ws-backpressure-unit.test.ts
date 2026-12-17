// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { WS_CLOSE_CODES } from "@belljar/contracts";
import type { ServerWebSocket } from "bun";
import { createBoundedProxySseBody, createWsProxy, type RouterWsData } from "../src/ws-proxy.ts";

describe("fleet WS & SSE backpressure shedding", () => {
  test("createWsProxy sheds a sub-cap stalled client after maxWsStallMs with 1013 and terminate()", async () => {
    const upstreamSrv = Bun.serve({
      port: 0,
      fetch(req, s) {
        if (s.upgrade(req)) return;
        return new Response("ok");
      },
      websocket: {
        open(ws) {
          ws.send("X".repeat(32 * 1024));
        },
        message() {},
      },
    });

    try {
      const { handlers, stats } = createWsProxy({
        maxPreOpenFrames: 8,
        maxPreOpenBytes: 64 * 1024,
        maxWsMessageBytes: 1024 * 1024,
        maxWsBufferedBytes: 512 * 1024,
        wsConnectTimeoutMs: 2_000,
        wsPingIntervalMs: 0,
        maxWsStallMs: 80,
      });

      let buffered = 0;
      let terminated = false;
      const data: RouterWsData = {
        upstreamUrl: `ws://127.0.0.1:${upstreamSrv.port}/`,
        closed: false,
        pendingBytes: 0,
        pendingFrames: [],
      };
      const fakeClient = {
        data,
        send(payload: string | Uint8Array) {
          buffered += Buffer.byteLength(payload);
          return -1; // simulate backpressured kernel socket below 512 KiB limit
        },
        getBufferedAmount: () => buffered,
        close() {},
        terminate() {
          terminated = true;
        },
        ping() {},
      } as unknown as ServerWebSocket<RouterWsData>;

      handlers.open?.(fakeClient);
      await Bun.sleep(180);

      expect(data.closed).toBe(true);
      expect(terminated).toBe(true);
      expect(stats.active).toBe(0);
      expect(stats.closesByCode.get(String(WS_CLOSE_CODES.BACKPRESSURE))).toBe(1);
    } finally {
      upstreamSrv.stop(true);
    }
  });

  test("createBoundedProxySseBody sheds a stalled reader and cancels upstream after maxStallMs", async () => {
    let upstreamCancelled = false;
    const encoder = new TextEncoder();
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Enqueue enough chunks to fill downstream highWaterMark + leave 1 waiting chunk.
        for (let i = 0; i < 8; i++) {
          controller.enqueue(encoder.encode(`event: frame\ndata: ${"F".repeat(64 * 1024)}\n\n`));
        }
      },
      cancel() {
        upstreamCancelled = true;
      },
    });

    const proxied = createBoundedProxySseBody(upstream, 90);
    // Attach reader but DO NOT pull -> simulates stalled HTTP client.
    const reader = proxied.getReader();
    await Bun.sleep(180);

    expect(upstreamCancelled).toBe(true);
    // Drain whatever fit in the bounded HWM and verify stream ends cleanly.
    let closed = false;
    for (let i = 0; i < 12; i++) {
      const { done } = await reader.read();
      if (done) {
        closed = true;
        break;
      }
    }
    expect(closed).toBe(true);
  });
});
