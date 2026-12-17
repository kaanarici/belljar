// SPDX-License-Identifier: Apache-2.0
// Agent/owner plumbing. Each control endpoint is a pair of unix sockets: `<base>.r` carries framed JSON plus
// SCM_RIGHTS fds and is only ever read through the helper (a plain read drops passed fds), and `<base>.b` is a
// Bun-managed bell carrying newline JSON. A ring on the bell tells the peer to drain its raw channel, so neither
// side polls. Relay pipes bytes between two Bun sockets with a bounded queue per direction.

import { existsSync, rmSync } from "node:fs";
import { type FdPass, loadFdPass } from "./fdpass.ts";

export type WireMsg = { t: string } & Record<string, unknown>;

/** Framed JSON over a raw unix fd; each message carries its own fds in order. */
export class FdChannel {
  private buf: Uint8Array = new Uint8Array(0);
  private readonly fds: number[] = [];
  closed = false;

  constructor(
    private readonly fp: FdPass,
    readonly fd: number,
  ) {}

  send(msg: WireMsg, fds: readonly number[] = []): void {
    const body = new TextEncoder().encode(JSON.stringify({ ...msg, nfds: fds.length }));
    let frame = new Uint8Array(4 + body.length);
    new DataView(frame.buffer).setUint32(0, body.length);
    frame.set(body, 4);
    let attach = fds;
    while (frame.length > 0) {
      const n = this.fp.send(this.fd, frame, attach);
      frame = frame.subarray(n);
      attach = [];
    }
  }

  /** Returns complete messages; waits up to timeoutMs for the first one (0 = only what is buffered). */
  read(timeoutMs = 0): Array<{ msg: WireMsg; fds: number[] }> {
    const out: Array<{ msg: WireMsg; fds: number[] }> = [];
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      const wait = out.length > 0 ? 0 : Math.max(0, deadline - Date.now());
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
    this.closed = true;
    for (const fd of this.fds.splice(0)) this.fp.close(fd);
    this.fp.close(this.fd);
  }
}

export interface Bell {
  send(msg: WireMsg): void;
  close(): void;
}

type BellData = { buf: string; bell?: Bell };

function bellHandlers(
  onMsg: (bell: Bell, msg: WireMsg) => void,
  onClose: (bell: Bell) => void,
): Bun.SocketHandler<BellData> {
  const wrap = (s: Bun.Socket<BellData>): Bell => {
    s.data.bell ??= {
      send: (msg) => void s.write(`${JSON.stringify(msg)}\n`),
      close: () => s.end(),
    };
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
  const bellSock = await Bun.connect<BellData>({
    unix: `${base}.b`,
    socket: bellHandlers(
      (_b, msg) => onMsg(msg),
      () => onClose(),
    ),
    data: { buf: "" },
  });
  let rawSock: Bun.Socket<undefined>;
  try {
    rawSock = await Bun.connect({ unix: `${base}.r`, socket: { data() {} } });
  } catch (error) {
    bellSock.end();
    throw error;
  }
  const fd = fp.dup((rawSock as unknown as { fd: number }).fd);
  rawSock.close();
  const ch = new FdChannel(fp, fd);
  const bell: Bell = {
    send: (msg) => void bellSock.write(`${JSON.stringify(msg)}\n`),
    close: () => {
      bellSock.end();
      ch.close();
    },
  };
  return {
    ch,
    bell,
    post(msg, fds = []) {
      ch.send(msg, fds);
      bell.send({ t: "ring" });
    },
  };
}

/** Default per-direction queue cap; a reader that falls this far behind is disconnected, never buffered. */
export const RELAY_CAP_BYTES = 8 * 1024 * 1024;

export type RelayData = { relay: Relay; side: 0 | 1 };

interface RelayEnd {
  sock?: Bun.Socket<RelayData>;
  queue: Uint8Array[];
  bytes: number;
  done: boolean;
}

/** Copies bytes between two sockets; ends both when either side closes or a queue passes the cap. */
export class Relay {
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
    if (end.done) {
      sock.end();
      return;
    }
    end.sock = sock;
    this.flush(side);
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
    if (to.bytes > this.cap) this.shut();
  }

  flush(side: 0 | 1): void {
    const end = this.ends[side];
    const { sock } = end;
    if (!sock) return;
    while (end.queue.length > 0) {
      const head = end.queue[0] as Uint8Array;
      const n = Math.max(0, sock.write(head));
      end.bytes -= n;
      if (n < head.length) {
        end.queue[0] = head.subarray(n);
        return;
      }
      end.queue.shift();
    }
    if (end.done) sock.end();
  }

  closed(side: 0 | 1): void {
    const self = this.ends[side];
    if (self.done && !self.sock) return;
    self.done = true;
    self.sock = undefined;
    self.queue = [];
    const other = this.ends[side === 0 ? 1 : 0];
    if (!other.done) {
      other.done = true;
      if (other.sock && other.queue.length === 0) other.sock.end();
      this.onDone();
    }
  }

  shut(): void {
    for (const end of this.ends) {
      end.done = true;
      end.queue = [];
      end.sock?.end();
    }
    this.onDone();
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

/** Opens the upstream leg of a relay to a local unix HTTP server. */
export function connectUpstream(relay: Relay, unixPath: string): void {
  Bun.connect<RelayData>({ unix: unixPath, socket: relayHandlers, data: { relay, side: 1 } }).catch(
    (error) => {
      console.error(JSON.stringify({ event: "relay_upstream_failed", path: unixPath, error: String(error) }));
      relay.shut();
    },
  );
}
