// SPDX-License-Identifier: Apache-2.0
// A client, a relaying server and the server behind it, over real sockets.
import { describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import type { ServerWebSocket } from "bun";
import { type RelayData, relayRequest, socketRelay, WIRE_LIMITS, WS_CLOSE_CODES } from "../src/index.ts";

type Answer = (ws: ServerWebSocket<unknown>, message: string | Buffer) => void;
type ClientSocket = WebSocket & Pick<Bun.WebSocket, "pause" | "terminate">;

function start(answer: Answer) {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) =>
      server.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 }),
    websocket: {
      backpressureLimit: 5 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
      maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
      message: answer,
    },
  });
  const { websocket, stats } = socketRelay();
  const server = Bun.serve<RelayData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) => {
      const data = { url: `ws://127.0.0.1:${upstream.port}/` };
      return server.upgrade(req, { data }) ? undefined : new Response("no", { status: 400 });
    },
    websocket,
  });
  return {
    upstream,
    stats,
    connect: () => new WebSocket(`ws://127.0.0.1:${server.port}`) as ClientSocket,
    [Symbol.dispose]() {
      server.stop(true);
      upstream.stop(true);
    },
  };
}
const until = async (what: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!what() && Date.now() < end) await Bun.sleep(5);
};

/** Everything a client that reads at full speed gets for one message, up to the close. */
async function exchange(answer: Answer) {
  using relay = start(answer);
  const client = relay.connect();
  const got: string[] = [];
  let close: { code: number; reason: string } | undefined;
  client.onopen = () => client.send("go");
  client.onmessage = ({ data }) => got.push(`${data.length}${data.at(-1)}`);
  client.onclose = ({ code, reason }) => {
    close = { code, reason };
  };
  await until(() => close !== undefined);
  client.close();
  return { got, close };
}

describe("relayed sockets", () => {
  test("commands sent before the other server is there, and in a burst, arrive in order", async () => {
    const received: string[] = [];
    using relay = start((ws, message) => {
      received.push(message.toString());
      if (message.toString() === "last") ws.send("done");
    });
    const client = relay.connect();
    const commands = [...Array.from({ length: 400 }, (_, i) => `${i}`), "last"];
    const done = new Promise((resolve) => {
      client.onmessage = resolve;
    });
    client.onopen = () => {
      for (const command of commands) client.send(command);
    };
    await done;
    expect(received).toEqual(commands);
    client.close();
  });

  test.each([1, 2, 3, 4])("%d answers of the largest size arrive, then the close", async (count) => {
    const answers = Array.from({ length: count }, (_, i) => `${i}`.repeat(WIRE_LIMITS.MAX_CDP_FRAME_BYTES));
    const { got, close } = await exchange((ws) => {
      for (const answer of answers) ws.send(answer);
      ws.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "grant_revoked");
    });
    expect(got).toEqual(answers.map((answer) => `${answer.length}${answer.at(-1)}`));
    expect(close).toEqual({ code: WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason: "grant_revoked" });
  });

  test("a client that goes away without a word frees the socket behind it", async () => {
    using relay = start((ws) => ws.send("ready"));
    const client = relay.connect();
    await new Promise((resolve) => {
      client.onopen = () => client.send("go");
      client.onmessage = resolve;
    });
    expect(relay.upstream.pendingWebSockets).toBe(1);
    client.terminate();
    await until(() => relay.upstream.pendingWebSockets === 0);
    expect(relay.upstream.pendingWebSockets).toBe(0);
    expect(relay.stats.active).toBe(0);
  });

  test("a client that stops reading is cut off, and the server behind it is freed", async () => {
    using relay = start((ws) => ws.send("a".repeat(WIRE_LIMITS.MAX_CDP_FRAME_BYTES)));
    const client = relay.connect();
    await new Promise<void>((resolve) => {
      client.onopen = () => {
        client.pause();
        client.send("go");
        resolve();
      };
    });
    await until(() => relay.stats.closes.size > 0, WIRE_LIMITS.MAX_WS_STALL_MS + 1_000);
    expect(relay.stats.closes.get(WS_CLOSE_CODES.BACKPRESSURE)).toBe(1);
    client.terminate();
  });

  test("a server that is not there closes the client", async () => {
    using relay = start(() => {});
    relay.upstream.stop(true);
    const client = relay.connect();
    const code = await new Promise((resolve) => {
      client.onclose = (event) => resolve(event.code);
    });
    expect(code).toBe(WS_CLOSE_CODES.SHUTDOWN);
  });
});

describe("relayed requests", () => {
  test("bodies stream both ways, headers between servers stay there, JSON can be rewritten", async () => {
    await using upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === "/json") return Response.json({ url: "http://inside/x" });
        const seen = [req.headers.get("cookie"), req.headers.get("if-match"), req.headers.get("x-set")];
        const headers = { "x-belljar-principal": "secret", "x-kept": JSON.stringify(seen) };
        return new Response(`${req.method} ${await req.text()}`, { status: 418, headers });
      },
    });
    const ask = (path: string, init?: RequestInit) =>
      relayRequest(new Request("http://outside/", init), `${upstream.url.origin}${path}`, {
        headers: { "x-set": "by us" },
        rewrite: (json) => json.replaceAll("http://inside", "http://outside"),
      });
    const answer = await ask("/", {
      method: "POST",
      body: "hello",
      headers: { cookie: "c", "if-match": "g1" },
    });
    expect(answer.status).toBe(418);
    expect(await answer.text()).toBe("POST hello");
    expect(answer.headers.get("x-belljar-principal")).toBeNull();
    expect(JSON.parse(answer.headers.get("x-kept") ?? "")).toEqual([null, "g1", "by us"]);
    expect(await (await ask("/json")).json()).toEqual({ url: "http://outside/x" });
    expect(ask("/", { signal: AbortSignal.abort() })).rejects.toThrow();
  });

  test("a live stream is passed on as it comes, and a viewer that stops reading is let go", async () => {
    let isCancelled = false;
    await using upstream = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024).fill(46)),
            cancel() {
              isCancelled = true;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    await using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      development: false,
      fetch: (req) => relayRequest(req, upstream.url.href),
    });
    const viewer = createConnection({ host: "127.0.0.1", port: server.port as number });
    viewer.on("error", () => {});
    viewer.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
    await new Promise((resolve) => viewer.once("data", resolve));
    viewer.pause();
    await until(() => isCancelled, WIRE_LIMITS.MAX_LIVE_VIEW_STALL_MS + 2_000);
    expect(isCancelled).toBe(true);
    viewer.destroy();
  });
});
