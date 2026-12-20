// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import type { ServerWebSocket } from "bun";
import { DEFAULT_WS_MAX_BUFFERED_BYTES } from "../src/router-server.ts";
import {
  createBoundedProxySseBody,
  createWsProxy,
  type RouterWsData,
  wrapProxyLiveStreamResponse,
} from "../src/ws-proxy.ts";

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

  test("client disconnect without a code releases the upstream socket", async () => {
    const { upstream, router } = startRelay((ws) => ws.send("ready"));
    const client = new WebSocket(`ws://127.0.0.1:${router.port}`);
    try {
      await new Promise<void>((resolve, reject) => {
        client.onopen = () => client.send("go");
        client.onmessage = () => resolve();
        client.onclose = (ev) => reject(new Error(`closed before ready: ${ev.code} ${ev.reason}`));
      });
      expect(upstream.pendingWebSockets).toBe(1);
      client.close();
      const deadline = Date.now() + 500;
      while (upstream.pendingWebSockets && Date.now() < deadline) await Bun.sleep(5);
      expect(upstream.pendingWebSockets).toBe(0);
    } finally {
      router.stop(true);
      upstream.stop(true);
    }
  });

  test("early TCP progress does not buy a stalled reader a second full window", async () => {
    const { upstream, router, stats } = startRelay(
      (ws) => ws.send("a".repeat(WIRE_LIMITS.MAX_CDP_FRAME_BYTES)),
      250,
    );
    const client = new WebSocket(`ws://127.0.0.1:${router.port}`) as WebSocket &
      Pick<Bun.WebSocket, "pause" | "terminate">;
    try {
      await new Promise<void>((resolve) => {
        client.onopen = () => {
          client.pause();
          client.send("go");
          resolve();
        };
      });
      const deadline = Date.now() + 450;
      while (stats.active && Date.now() < deadline) await Bun.sleep(5);
      expect(stats.closesByCode.get("1013")).toBe(1);
    } finally {
      client.terminate();
      router.stop(true);
      upstream.stop(true);
    }
  });

  test("a paused viewer releases its HTTP request without the peer resuming", async () => {
    let ended = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      development: false,
      port: 0,
      fetch() {
        const source = new ReadableStream<Uint8Array>({
          pull(c) {
            c.enqueue(new Uint8Array(64 * 1024));
          },
          cancel() {
            ended = true;
          },
        });
        return wrapProxyLiveStreamResponse(new Response(source), new Headers());
      },
    });
    const socket = createConnection({ host: "127.0.0.1", port: Number(server.port) });
    socket.on("error", () => {});
    socket.pause();
    socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
    try {
      const until = Date.now() + WIRE_LIMITS.MAX_LIVE_VIEW_STALL_MS + 1000;
      while (!ended && Date.now() < until) await Bun.sleep(10);
      expect(ended).toBe(true);
      while (server.pendingRequests && Date.now() < until) await Bun.sleep(10);
      expect(server.pendingRequests).toBe(0);
    } finally {
      socket.destroy();
      server.stop(true);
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
function startRelay(
  upstreamReply: (ws: ServerWebSocket<unknown>, message: string | Buffer) => void,
  maxWsStallMs?: number,
) {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      backpressureLimit: 5 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
      maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
      message: (ws, message) => upstreamReply(ws, message),
    },
  });
  const { handlers, stats } = createWsProxy({
    maxWsStallMs,
    maxPreOpenFrames: 16,
    maxPreOpenBytes: 256 * 1024,
    maxWsMessageBytes: WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
    maxWsBufferedBytes: DEFAULT_WS_MAX_BUFFERED_BYTES,
    wsConnectTimeoutMs: 2_000,
    wsPingIntervalMs: 0,
  });
  const router = Bun.serve<RouterWsData>({
    hostname: "127.0.0.1",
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
  return { router, upstream, stats };
}

async function relay(upstreamReply: (ws: ServerWebSocket<unknown>) => void) {
  const { router, upstream } = startRelay(upstreamReply);
  const client = new WebSocket(`ws://127.0.0.1:${router.port}`);
  const sizes: number[] = [];
  const markers: string[] = [];
  let close: { code: number; reason: string } | null = null;
  client.onmessage = (ev) => {
    sizes.push(String(ev.data).length);
    markers.push(String(ev.data).slice(-1));
  };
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
  return { sizes, markers, close: close as { code: number; reason: string } | null };
}

describe("fleet WS relay with a healthy reader", () => {
  test("a command burst yields to a sibling without dropping or reordering commands", async () => {
    const received: string[] = [];
    const { router, upstream } = startRelay((ws, message) => {
      const command = message.toString();
      if (command !== "ready") received.push(command);
      if (command === "0") sibling.send("sibling");
      if (command === "ready" || command === "159" || command === "after") ws.send(command);
    });
    const burst = new WebSocket(`ws://127.0.0.1:${router.port}`);
    const sibling = new WebSocket(burst.url);
    const next = (client: WebSocket) =>
      new Promise<string>((resolve, reject) => {
        client.onmessage = (ev) => resolve(ev.data);
        client.onclose = (ev) => reject(new Error(`closed during burst: ${ev.code} ${ev.reason}`));
      });
    try {
      await Promise.all(
        [burst, sibling].map((client) => {
          client.onopen = () => client.send("ready");
          return next(client);
        }),
      );
      const commands = Array.from({ length: 160 }, (_, i) => String(i));
      const last = next(burst);
      for (const command of commands) burst.send(command);
      expect(await last).toBe("159");
      const resumed = next(burst);
      burst.send("after");
      expect(await resumed).toBe("after");
      expect(received.filter((value) => value !== "sibling")).toEqual([...commands, "after"]);
      expect(received.indexOf("sibling")).toBeGreaterThan(0);
      expect(received.indexOf("sibling")).toBeLessThan(received.indexOf("159"));
    } finally {
      burst.close();
      sibling.close();
      router.stop(true);
      upstream.stop(true);
    }
  });

  for (const count of [2, 3, 4]) {
    test(`${count} concurrent maximum replies arrive in order before the upstream close`, async () => {
      const replies = Array.from({ length: count }, (_, i) =>
        String(i).repeat(WIRE_LIMITS.MAX_CDP_FRAME_BYTES),
      );
      const r = await relay((ws) => {
        for (const reply of replies) ws.send(reply);
        ws.close(1000, "done");
      });
      expect(r.close).toEqual({ code: 1000, reason: "done" });
      expect(r.sizes).toEqual(replies.map((reply) => reply.length));
      expect(r.markers).toEqual(replies.map((reply) => reply.slice(-1)));
    });
  }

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
