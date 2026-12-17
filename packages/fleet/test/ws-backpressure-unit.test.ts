// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import type { ServerWebSocket } from "bun";
import { DEFAULT_WS_MAX_BUFFERED_BYTES } from "../src/router-server.ts";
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

// Real upstream, real router, real client reading at full speed; router uses its production defaults.
async function relay(upstreamReply: (ws: import("bun").ServerWebSocket<unknown>) => void) {
  const upstream = Bun.serve({
    port: 0,
    fetch(req, srv) {
      return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: { maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES, message: (ws) => upstreamReply(ws) },
  });
  const { handlers } = createWsProxy({
    maxPreOpenFrames: 16,
    maxPreOpenBytes: 256 * 1024,
    maxWsMessageBytes: WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
    maxWsBufferedBytes: DEFAULT_WS_MAX_BUFFERED_BYTES,
    wsConnectTimeoutMs: 2_000,
    wsPingIntervalMs: 0,
  });
  const router = Bun.serve<RouterWsData>({
    port: 0,
    fetch(req, srv) {
      const data: RouterWsData = {
        upstreamUrl: `ws://127.0.0.1:${upstream.port}/`,
        closed: false,
        pendingBytes: 0,
        pendingFrames: [],
      };
      return srv.upgrade(req, { data }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: handlers,
  });
  const client = new WebSocket(`ws://127.0.0.1:${router.port}`);
  const sizes: number[] = [];
  let close: { code: number; reason: string } | null = null;
  client.onmessage = (ev) => sizes.push(String(ev.data).length);
  client.onclose = (ev) => {
    close = { code: ev.code, reason: ev.reason };
  };
  await new Promise((resolve) => {
    client.onopen = resolve;
  });
  await Bun.sleep(50);
  client.send("go");
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && close === null) await Bun.sleep(25);
  if (close === null) client.close();
  router.stop(true);
  upstream.stop(true);
  return { sizes, close: close as { code: number; reason: string } | null };
}

describe("fleet WS relay with a healthy reader", () => {
  test("a 3 MiB reply followed by a small event both reach the client", async () => {
    const big = "s".repeat(3 * 1024 * 1024);
    const r = await relay((ws) => {
      ws.send(big);
      ws.send("e".repeat(200));
      ws.send("m".repeat(700 * 1024));
      ws.send("m".repeat(700 * 1024));
      ws.close(1000, "done");
    });
    expect(r.sizes).toEqual([big.length, 200, 700 * 1024, 700 * 1024]);
    expect(r.close?.code).toBe(1000);
  });

  test("an upstream stop/revoke close (4403) reaches the client after the in-flight 4 MiB reply", async () => {
    const reply = "r".repeat(4 * 1024 * 1024);
    const r = await relay((ws) => {
      ws.send(reply);
      ws.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "control_revoked");
    });
    expect(r.sizes).toEqual([reply.length]);
    expect(r.close).toEqual({ code: WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason: "control_revoked" });
  });
});
