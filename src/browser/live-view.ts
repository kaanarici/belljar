// SPDX-License-Identifier: Apache-2.0
// The live view of the room's browser: a person can watch it, and take over for what only a person can do.
import { randomBytes } from "node:crypto";
import page from "./live-view.html" with { type: "text" };

const MAX_FRAME = 512 * 1024 * 1024;
/** The WebSocket close code that the page sends once the person has handed the browser back. */
const DONE = 4000;

/** A WebSocket from outside that is forwarded to a room's browser. */
export interface ForwardedConnection {
  readonly address: string;
  readonly early: string[];
  room?: WebSocket;
}

export const liveViewPage = () =>
  new Response(String(page), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Whoever has the URL has access, so it must not be sent as a referrer.
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:",
    },
  });

export const forwardWebSockets = (onDone?: () => void) => ({
  maxPayloadLength: MAX_FRAME,
  backpressureLimit: MAX_FRAME,
  // Seconds without even a ping response. A person whose computer went to sleep must not keep the browser.
  idleTimeout: 300,
  open(socket: Bun.ServerWebSocket<ForwardedConnection>) {
    const { data } = socket;
    const room = new WebSocket(data.address);
    data.room = room;
    room.onopen = () => {
      for (const message of data.early.splice(0)) room.send(message);
    };
    room.onmessage = (event) => void socket.send(event.data);
    room.onclose = () => socket.close(1001, "the room is closed");
  },
  message({ data }: Bun.ServerWebSocket<ForwardedConnection>, message: string | Buffer) {
    if (data.room?.readyState === WebSocket.OPEN) data.room.send(String(message));
    else data.early.push(String(message));
  },
  close({ data }: Bun.ServerWebSocket<ForwardedConnection>, code: number) {
    data.room?.close();
    if (code === DONE) onDone?.();
  },
});

/** For a room on this computer: serves the page at an unguessable address until the person hands the browser back. */
export function serveLiveView(person: string): { url: string; done: Promise<void> } {
  const base = `/${randomBytes(16).toString("base64url")}`;
  const { promise: done, resolve } = Promise.withResolvers<void>();
  const server = Bun.serve<ForwardedConnection>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === `${base}/show`) return liveViewPage();
      const data: ForwardedConnection = { address: person, early: [] };
      if (pathname === `${base}/person` && server.upgrade(request, { data })) return undefined;
      return new Response("Not found", { status: 404 });
    },
    websocket: forwardWebSockets(resolve),
  });
  return { url: `http://127.0.0.1:${server.port}${base}/show`, done };
}
