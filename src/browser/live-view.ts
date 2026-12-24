// SPDX-License-Identifier: Apache-2.0
// The room's browser as a person sees it: a page to watch, and to take over for what only they can do.
import { randomBytes } from "node:crypto";
import page from "./live-view.html" with { type: "text" };

const MAX_FRAME = 512 * 1024 * 1024;
/** The page closes with this once they have handed the browser back. */
const DONE = 4000;

/** A line from outside to a room's browser. */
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
      // The address is the way in.
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:",
    },
  });

export const forwardWebSockets = (onDone?: () => void) => ({
  maxPayloadLength: MAX_FRAME,
  backpressureLimit: MAX_FRAME,
  // Seconds in which a peer does not even answer a ping: a person whose computer went to sleep holds the browser no more.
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

/** For a room of this computer: the page at an address nobody can guess, until the person is done with it. */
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
