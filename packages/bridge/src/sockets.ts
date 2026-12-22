// SPDX-License-Identifier: Apache-2.0
// CDP WebSockets. Commands start as fast as the client reads their answers, never as fast as it sends them.
import { debuglog } from "node:util";
import { BoundedSocket, record, WIRE_LIMITS } from "@belljar/contracts";
import type { WebSocketHandler } from "bun";
import type { CdpGateway } from "./gateway.ts";

const log = (error: unknown) => debuglog("belljar")("cdp socket: %s", String(error));

export interface SocketData {
  readonly gateway: CdpGateway;
  socket?: Socket;
}
interface Socket {
  readonly adapter: BoundedSocket;
  readonly queue: string[];
  queuedBytes: number;
  running: number;
  lastProgressAtMs: number;
  retry?: ReturnType<typeof setTimeout>;
  shedCode?: number;
}

/** Commands started at once before the rest wait for an answer. */
const MAX_RUNNING = 8;
/** When all of those wait for something in the page, one more command starts each time this long passes. */
const STARVED_MS = 20;
const MAX_QUEUED = 4 * WIRE_LIMITS.MAX_CDP_IN_FLIGHT;

/** Whatever the client sent, and whether or not it still reads. */
function refuse(client: BoundedSocket, command: string): void {
  const error = { code: -32000, message: "Too many in-flight CDP commands" };
  try {
    const { id, sessionId } = record(JSON.parse(command)) ?? {};
    client.send(JSON.stringify({ id, sessionId, error }));
  } catch (reason) {
    log(reason);
  }
}

export function cdpSockets(onActivity: () => void = () => {}) {
  const stats = { active: 0, total: 0, closes: new Map<number, number>() };

  const pump = (gateway: CdpGateway, socket: Socket): void => {
    clearTimeout(socket.retry);
    const { adapter, queue } = socket;
    while (queue.length && !adapter.isShed && socket.running < WIRE_LIMITS.MAX_CDP_IN_FLIGHT) {
      const now = Date.now();
      const isBehind = adapter.bufferedBytes > WIRE_LIMITS.MAX_CDP_PACE_BUFFERED_BYTES;
      const starved = socket.running < MAX_RUNNING ? 0 : socket.lastProgressAtMs + STARVED_MS - now;
      const waitMs = isBehind ? STARVED_MS : starved;
      if (waitMs > 0) {
        socket.retry = setTimeout(() => pump(gateway, socket), waitMs);
        return;
      }
      if (socket.running >= MAX_RUNNING) socket.lastProgressAtMs = now;
      const command = queue.shift() as string;
      socket.queuedBytes -= Buffer.byteLength(command);
      socket.running += 1;
      void gateway.handle(adapter, command).finally(() => {
        socket.running -= 1;
        socket.lastProgressAtMs = Date.now();
        pump(gateway, socket);
      });
    }
  };
  const empty = (socket: Socket): void => {
    socket.queue.length = 0;
    socket.queuedBytes = 0;
    clearTimeout(socket.retry);
  };

  const websocket: WebSocketHandler<SocketData> = {
    // Room for the gateway to refuse a frame that is too large, instead of the connection just closing.
    maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
    backpressureLimit: 2 * WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES,
    closeOnBackpressureLimit: true,
    open(ws) {
      stats.active += 1;
      stats.total += 1;
      const { gateway } = ws.data;
      const adapter = new BoundedSocket(ws, {
        onShed(code) {
          socket.shedCode = code;
          empty(socket);
          gateway.detach(adapter);
        },
      });
      const socket: Socket = { adapter, queue: [], queuedBytes: 0, running: 0, lastProgressAtMs: Date.now() };
      ws.data.socket = socket;
      const refusal = gateway.attach(adapter);
      if (refusal) ws.close(refusal.code, refusal.reason);
    },
    message(ws, message) {
      onActivity();
      const { gateway, socket } = ws.data;
      if (!socket || socket.adapter.isShed) return;
      const command = message.toString();
      const bytes = Buffer.byteLength(command);
      if (
        socket.queue.length >= MAX_QUEUED ||
        socket.queuedBytes + bytes > WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES
      ) {
        refuse(socket.adapter, command);
        return;
      }
      socket.queue.push(command);
      socket.queuedBytes += bytes;
      pump(gateway, socket);
    },
    drain(ws) {
      const { gateway, socket } = ws.data;
      if (!socket) return;
      socket.adapter.watch();
      pump(gateway, socket);
    },
    close(ws, code) {
      const { gateway, socket } = ws.data;
      const closedWith = socket?.shedCode ?? code;
      stats.active -= 1;
      stats.closes.set(closedWith, (stats.closes.get(closedWith) ?? 0) + 1);
      if (!socket) return;
      empty(socket);
      socket.adapter.gone();
      gateway.detach(socket.adapter);
    },
  };
  return { websocket, stats };
}
