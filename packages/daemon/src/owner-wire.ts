// SPDX-License-Identifier: Apache-2.0
// Agent/owner plumbing. Each control endpoint is a pair of unix sockets: `<base>.r` carries framed JSON plus
// SCM_RIGHTS fds and is only ever read through the helper (a plain read drops passed fds), and `<base>.b` is a
// Bun-managed bell carrying newline JSON. A ring on the bell tells the peer to drain its raw channel, so neither
// side polls. Relay pipes bytes between two Bun sockets with a bounded queue per direction.

import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { debuglog } from "node:util";
import { type FdPass, loadFdPass } from "./fdpass.ts";

export type WireMsg = { t: string } & Record<string, unknown>;

/** Framed JSON over a raw unix fd; each message carries its own fds in order. */
export class FdChannel {
  private buf: Uint8Array = new Uint8Array(0);
  private readonly fds: number[] = [];
  closed = false;
  private disposed = false;

  constructor(
    private readonly fp: FdPass,
    readonly fd: number,
  ) {}

  send(msg: WireMsg, fds: readonly number[] = [], ring?: () => void): void {
    if (this.closed) throw new Error("control_channel_closed");
    const body = new TextEncoder().encode(JSON.stringify({ ...msg, nfds: fds.length }));
    let frame = new Uint8Array(4 + body.length);
    new DataView(frame.buffer).setUint32(0, body.length);
    frame.set(body, 4);
    let attach = fds;
    ring?.();
    while (frame.length > 0) {
      const n = this.fp.send(this.fd, frame, attach);
      ring?.();
      frame = frame.subarray(n);
      attach = [];
    }
  }

  /** Returns complete messages; waits up to timeoutMs for the first one (0 = only what is buffered). */
  read(timeoutMs = 0): Array<{ msg: WireMsg; fds: number[] }> {
    const out: Array<{ msg: WireMsg; fds: number[] }> = [];
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      const wait = this.buf.length ? 20 : out.length ? 0 : Math.max(0, deadline - Date.now());
      const got = this.fp.recv(this.fd, 65_536, wait);
      if (!got) break;
      if (got.payload.byteLength === 0) {
        this.closed = true;
        break;
      }
      this.fds.push(...got.fds);
      const merged = new Uint8Array(this.buf.length + got.payload.length);
      merged.set(this.buf);
      merged.set(got.payload, this.buf.length);
      this.buf = merged;
      while (this.buf.length >= 4) {
        const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(0);
        if (this.buf.length < 4 + len) break;
        const msg = JSON.parse(new TextDecoder().decode(this.buf.subarray(4, 4 + len))) as WireMsg & {
          nfds: number;
        };
        this.buf = this.buf.slice(4 + len);
        out.push({ msg, fds: this.fds.splice(0, msg.nfds) });
      }
    }
    return out;
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closed = true;
    for (const fd of this.fds.splice(0)) this.fp.close(fd);
    this.fp.close(this.fd);
  }
}

export interface Bell {
  send(msg: WireMsg): void;
  close(): void;
}

type BellData = { buf: string; bell?: Bell; flush?: () => void };

// A burst of acknowledgments or adoption hints can exceed the Unix socket send buffer.
function makeBell(s: Bun.Socket<BellData>): Bell {
  const queue: Uint8Array[] = [];
  let queued = 0;
  const flush = () => {
    while (queue.length) {
      const head = queue[0] as Uint8Array;
      const sent = Math.max(0, s.write(head));
      queued -= sent;
      if (sent < head.length) {
        queue[0] = head.subarray(sent);
        return;
      }
      queue.shift();
    }
  };
  s.data.flush = flush;
  return {
    send(msg) {
      const frame = Buffer.from(`${JSON.stringify(msg)}\n`);
      queued += frame.length;
      if (queued > 1024 * 1024) {
        s.end();
        return;
      }
      if (queue.push(frame) === 1) flush();
    },
    close: () => s.end(),
  };
}

function bellHandlers(
  onMsg: (bell: Bell, msg: WireMsg) => void,
  onClose: (bell: Bell) => void,
): Bun.SocketHandler<BellData> {
  const wrap = (s: Bun.Socket<BellData>): Bell => {
    s.data.bell ??= makeBell(s);
    return s.data.bell;
  };
  return {
    // Listener `data` is one object shared by every connection; give each bell its own.
    open(s) {
      s.data = { buf: "" };
      wrap(s);
    },
    data(s, chunk) {
      s.data.buf += chunk.toString();
      let nl = s.data.buf.indexOf("\n");
      while (nl >= 0) {
        const line = s.data.buf.slice(0, nl);
        s.data.buf = s.data.buf.slice(nl + 1);
        if (line) onMsg(wrap(s), JSON.parse(line) as WireMsg);
        nl = s.data.buf.indexOf("\n");
      }
    },
    drain: (s) => s.data.flush?.(),
    close: (s) => onClose(wrap(s)),
    error: (s) => onClose(wrap(s)),
  };
}

function clearPath(path: string): void {
  if (existsSync(path)) rmSync(path, { force: true });
}

export interface ControlServer {
  stop(): void;
}

/** Listens on `<base>.r` (raw fd channels) and `<base>.b` (bells), replacing stale socket files. */
export async function serveControl(
  base: string,
  handlers: {
    onRaw(ch: FdChannel): void;
    onBell(bell: Bell, msg: WireMsg): void;
    onBellClose?(bell: Bell): void;
  },
): Promise<ControlServer> {
  const fp = await loadFdPass();
  clearPath(`${base}.r`);
  clearPath(`${base}.b`);
  const raw = Bun.listen({
    unix: `${base}.r`,
    socket: {
      open(s) {
        // Take the fd before Bun reads anything, so ancillary fds are never consumed by a plain read.
        const fd = fp.dup((s as unknown as { fd: number }).fd);
        s.close();
        handlers.onRaw(new FdChannel(fp, fd));
      },
      data() {},
    },
  });
  const bell = Bun.listen<BellData>({
    unix: `${base}.b`,
    socket: bellHandlers(handlers.onBell, (b) => handlers.onBellClose?.(b)),
    data: { buf: "" },
  });
  return {
    stop() {
      raw.stop(true);
      bell.stop(true);
    },
  };
}

export interface ControlClient {
  ch: FdChannel;
  bell: Bell;
  canHandoff(prefixBytes: number): boolean;
  /** Owns the fd until receipt, channel loss or timeout. */
  handoff(prefix: string, fd: number, permit?: number): void;
  readonly pending: number;
  /** Sends on the raw channel and rings the bell so the peer drains it. */
  post(msg: WireMsg, fds?: readonly number[]): void;
}

/** Connects to a control endpoint; rejects when nobody is listening (a dead owner or agent). */
export async function connectControl(
  base: string,
  onMsg: (msg: WireMsg) => void,
  onClose: () => void,
): Promise<ControlClient> {
  const fp = await loadFdPass();
  const pending = new Map<string, () => void>();
  // sendmsg can block the accept loop if the peer is busy. Keep a small window on the raw
  // socket. The remaining fds wait in order, bounded by count, prefix bytes and deadline.
  const waiting = new Map<string, { prefix: string; fd: number; permit?: number }>();
  let waitingBytes = 0;
  let channel: FdChannel | undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    waiting.clear();
    waitingBytes = 0;
    for (const release of pending.values()) release();
    channel?.close();
    onClose();
  };
  const bellSock = await Bun.connect<BellData>({
    unix: `${base}.b`,
    socket: bellHandlers((_b, msg) => {
      if (msg.t === "received" && typeof msg.id === "string") pending.get(msg.id)?.();
      else onMsg(msg);
    }, dispose),
    data: { buf: "" },
  });
  let rawSock: Bun.Socket<undefined>;
  try {
    rawSock = await Bun.connect({ unix: `${base}.r`, socket: { data() {} } });
  } catch (error) {
    bellSock.end();
    throw error;
  }
  if (disposed) {
    rawSock.close();
    throw new Error("control_bell_closed");
  }
  const fd = fp.dup((rawSock as unknown as { fd: number }).fd);
  rawSock.close();
  const ch = new FdChannel(fp, fd);
  channel = ch;
  const writer = bellSock.data.bell ?? makeBell(bellSock);
  const bell: Bell = {
    send: (msg) => writer.send(msg),
    close: () => {
      bellSock.end();
      dispose();
    },
  };
  const post = (msg: WireMsg, fds: readonly number[] = []) => {
    // Wake before sendmsg and after each write. The first ring can race ahead of the frame.
    try {
      ch.send(msg, fds, () => bell.send({ t: "ring" }));
    } catch (error) {
      bell.close();
      throw error;
    }
  };
  const pump = () => {
    for (const [id, { prefix, fd, permit }] of waiting) {
      if (pending.size - waiting.size >= 8) break;
      waiting.delete(id);
      waitingBytes -= prefix.length;
      try {
        post(
          { t: "conn", prefix, id, recording: permit !== undefined },
          permit === undefined ? [fd] : [fd, permit],
        );
      } catch (error) {
        // A partial frame cannot be resumed on a new channel or followed by more frames.
        console.error(JSON.stringify({ event: "owner_transfer_failed", error: String(error) }));
        break;
      }
    }
  };
  return {
    ch,
    bell,
    post,
    canHandoff(prefixBytes) {
      return !ch.closed && pending.size < 4096 && waitingBytes + prefixBytes <= 16 * 1024 * 1024;
    },
    get pending() {
      return pending.size;
    },
    handoff(prefix, clientFd, permit) {
      // On Darwin, the kernel can flush a socket whose only reference is in a queued SCM_RIGHTS
      // message. Retain a real fd until recvmsg, never resend the request, and bound stalled transfers.
      const id = randomUUID();
      const release = (acknowledged = true) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        const queued = waiting.get(id);
        if (queued && waiting.delete(id)) waitingBytes -= queued.prefix.length;
        fp.close(clientFd);
        if (permit !== undefined) fp.close(permit);
        if (acknowledged) pump();
      };
      const timer = setTimeout(() => {
        // Once posted, the owner may already be answering on this socket, so drop only our copy.
        if (!waiting.has(id)) return release(false);
        const body = JSON.stringify({
          error: {
            code: "service_unavailable",
            reason: "owner_handoff_timeout",
            requestId: id,
            retryable: true,
          },
        });
        try {
          fp.send(
            clientFd,
            Buffer.from(
              `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
            ),
          );
        } catch (error) {
          debuglog("belljar")("handoff timeout response failed: %s", String(error));
        } finally {
          release(false);
        }
      }, 5_000);
      timer.unref();
      pending.set(id, release);
      waiting.set(id, { prefix, fd: clientFd, permit });
      waitingBytes += prefix.length;
      pump();
    },
  };
}

/** Per-direction high-water mark. Stop reading until the queued writes drain. */
export const RELAY_CAP_BYTES = 8 * 1024 * 1024;

export type RelayData = { relay: Relay; side: 0 | 1 };

interface RelayEnd {
  sock?: Bun.Socket<RelayData>;
  queue: Uint8Array[];
  bytes: number;
  done: boolean;
  stalled?: ReturnType<typeof setTimeout>;
}

/** Copies bytes between two sockets; disconnects permanently stalled readers. */
export class Relay {
  private finished = false;

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    for (const end of this.ends) clearTimeout(end.stalled);
    this.onDone();
  }

  private readonly ends: [RelayEnd, RelayEnd] = [
    { queue: [], bytes: 0, done: false },
    { queue: [], bytes: 0, done: false },
  ];

  constructor(
    private readonly onDone: () => void = () => {},
    private readonly cap = RELAY_CAP_BYTES,
  ) {}

  attach(side: 0 | 1, sock: Bun.Socket<RelayData>): void {
    const end = this.ends[side];
    // A fast upstream can send its complete reply and EOF before Bun opens the passed client fd.
    // Flush those bytes, but never dispatch queued work after a client has already disconnected.
    if (end.done && (side === 1 || !end.bytes)) {
      sock.end();
      return;
    }
    end.sock = sock;
    this.flush(side);
  }

  get closedByClient(): boolean {
    return this.ends[0].done;
  }

  /** Bytes read on `from` go to the other side. */
  push(from: 0 | 1, chunk: Uint8Array): void {
    const to = this.ends[from === 0 ? 1 : 0];
    if (to.done) return;
    let rest = chunk;
    if (to.sock && to.queue.length === 0) {
      rest = rest.subarray(Math.max(0, to.sock.write(rest)));
      if (rest.length === 0) return;
    }
    to.queue.push(rest.slice());
    to.bytes += rest.length;
    if (to.bytes >= this.cap && !to.stalled) {
      this.ends[from].sock?.pause();
      to.stalled = setTimeout(() => this.shut(), 4_000);
      to.stalled.unref();
    }
  }

  flush(side: 0 | 1): void {
    const end = this.ends[side];
    const { sock } = end;
    if (!sock) return;
    while (end.queue.length > 0) {
      const head = end.queue[0] as Uint8Array;
      const n = Math.max(0, sock.write(head));
      end.bytes -= n;
      if (n && end.stalled) end.stalled.refresh();
      if (n < head.length) {
        end.queue[0] = head.subarray(n);
        return;
      }
      end.queue.shift();
    }
    if (end.stalled) {
      clearTimeout(end.stalled);
      end.stalled = undefined;
      if (!end.done) this.ends[side === 0 ? 1 : 0].sock?.resume();
    }
    if (end.done) {
      sock.end();
      this.finish();
    }
  }

  closed(side: 0 | 1): void {
    const self = this.ends[side];
    if (self.done && !self.sock) return;
    self.done = true;
    self.sock = undefined;
    self.queue = [];
    self.bytes = 0;
    const other = this.ends[side === 0 ? 1 : 0];
    if (!other.done) {
      other.done = true;
      if (other.queue.length > 0 && (side === 1 || other.sock)) return;
      other.sock?.end();
    }
    this.finish();
  }

  shut(): void {
    for (const end of this.ends) {
      end.done = true;
      end.queue = [];
      end.bytes = 0;
      end.sock?.end();
    }
    this.finish();
  }
}

export const relayHandlers: Bun.SocketHandler<RelayData> = {
  open: (s) => s.data.relay.attach(s.data.side, s),
  data: (s, chunk) => s.data.relay.push(s.data.side, chunk),
  drain: (s) => s.data.relay.flush(s.data.side),
  close: (s) => s.data.relay.closed(s.data.side),
  error: (s) => s.data.relay.closed(s.data.side),
  end: (s) => s.data.relay.closed(s.data.side),
};

const UPSTREAM_RETRY_MS = 10_000;

/**
 * Opens the upstream leg of a relay to a local unix HTTP server in this process. A burst of handed-off clients
 * outruns the server's unix listen backlog (128 on macOS), and the kernel refuses the overflow at once
 * (ECONNREFUSED on macOS, EAGAIN on Linux). The server is alive and will accept, so a refusal is retried
 * until the client leaves or the deadline passes.
 */
export function connectUpstream(
  relay: Relay,
  unixPath: string,
  deadline = Date.now() + UPSTREAM_RETRY_MS,
): void {
  if (relay.closedByClient) return;
  Bun.connect<RelayData>({ unix: unixPath, socket: relayHandlers, data: { relay, side: 1 } }).catch(
    (error) => {
      const code = (error as { code?: string }).code;
      if ((code === "ECONNREFUSED" || code === "EAGAIN") && !relay.closedByClient && Date.now() < deadline) {
        setTimeout(() => connectUpstream(relay, unixPath, deadline), 5);
        return;
      }
      console.error(JSON.stringify({ event: "relay_upstream_failed", path: unixPath, error: String(error) }));
      relay.shut();
    },
  );
}
