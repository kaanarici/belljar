// SPDX-License-Identifier: Apache-2.0
/**
 * Minimal competing CDP WebSocket relay prototype in Bun.
 * Terminates client WebSockets, opens one upstream WebSocket per session,
 * and relays text/binary WS messages bidirectionally.
 */

interface SessionData {
  upstream?: WebSocket;
  pending: Array<string | Uint8Array<ArrayBuffer>>;
  closed: boolean;
}

function parseArg(flag: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || !process.argv[idx + 1]) {
    throw new Error(`Missing required argument ${flag}`);
  }
  return process.argv[idx + 1] ?? "";
}

const listenArg = parseArg("--listen");
const upstreamUrl = parseArg("--upstream");
const colon = listenArg.lastIndexOf(":");
const hostname = colon > 0 ? listenArg.slice(0, colon) : "127.0.0.1";
const port = colon > 0 ? Number.parseInt(listenArg.slice(colon + 1), 10) : 0;

const server = Bun.serve<SessionData>({
  hostname,
  port,
  fetch(req, srv) {
    if (srv.upgrade(req, { data: { pending: [], closed: false } })) {
      return;
    }
    return new Response("ok", { status: 200 });
  },
  websocket: {
    maxPayloadLength: 64 * 1024 * 1024,
    open(ws) {
      const data = ws.data;
      const upstream = new WebSocket(upstreamUrl);
      upstream.binaryType = "arraybuffer";
      data.upstream = upstream;

      upstream.addEventListener("open", () => {
        if (data.closed) {
          upstream.close();
          return;
        }
        for (const msg of data.pending) {
          upstream.send(msg);
        }
        data.pending.length = 0;
      });

      upstream.addEventListener("message", (ev) => {
        if (data.closed) return;
        if (typeof ev.data === "string") {
          ws.sendText(ev.data);
        } else if (ev.data instanceof ArrayBuffer) {
          ws.sendBinary(new Uint8Array(ev.data));
        }
      });

      upstream.addEventListener("close", () => {
        if (!data.closed) {
          data.closed = true;
          ws.close();
        }
      });

      upstream.addEventListener("error", () => {
        if (!data.closed) {
          data.closed = true;
          ws.close(1011, "upstream error");
        }
      });
    },
    message(ws, message) {
      const data = ws.data;
      const up = data.upstream;
      const payload: string | Uint8Array<ArrayBuffer> =
        typeof message === "string" ? message : new Uint8Array(message);
      if (up && up.readyState === WebSocket.OPEN) {
        up.send(payload);
      } else if (!data.closed) {
        data.pending.push(payload);
      }
    },
    close(ws) {
      ws.data.closed = true;
      ws.data.pending.length = 0;
      try {
        ws.data.upstream?.close();
      } catch {
        // ignore
      }
    },
  },
});

console.log(`READY ${server.port}`);

const shutdown = (): void => {
  server.stop(true);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
