// SPDX-License-Identifier: Apache-2.0
// Zero-dependency RFC 1928 (SOCKS5) client with RFC 1929 username/password auth.
import net from "node:net";
import { parseIpv6Bytes } from "./ip.ts";

export type Socks5ErrorCode =
  | "upstream_socks5_auth_failed"
  | "upstream_socks5_refused"
  | "upstream_socks5_unreachable"
  | "upstream_socks5_timeout"
  | "upstream_socks5_protocol_error";

/** Redacted SOCKS5 failure: `message` and `code` never carry the proxy address, target or credentials. */
export class Socks5Error extends Error {
  readonly code: Socks5ErrorCode;
  constructor(code: Socks5ErrorCode) {
    super(code);
    this.name = "Socks5Error";
    this.code = code;
  }
}

export interface DialSocks5Options {
  readonly proxyHost: string;
  readonly proxyPort: number;
  readonly proxyFamily?: 4 | 6;
  readonly auth?: { readonly username: string; readonly password: string };
  /** Host-validated IP literal (ATYP 0x01/0x04), or a hostname when `resolveRemotely` (ATYP 0x03). */
  readonly destinationHost: string;
  readonly destinationPort: number;
  readonly resolveRemotely: boolean;
  readonly timeoutMs: number;
  /** Called synchronously after socket creation so callers can track/abort in-flight handshakes. */
  readonly onSocket?: (socket: net.Socket) => void;
}

export interface Socks5Connection {
  readonly socket: net.Socket;
  /** Bytes the proxy sent after the CONNECT reply; they belong to the tunnelled stream. */
  readonly initialBytes: Buffer;
  readonly bytesSent: number;
  readonly bytesReceived: number;
}

const MAX_HANDSHAKE_BYTES = 1_024;
const SOCKS_VERSION = 0x05;
const AUTH_VERSION = 0x01;
const METHOD_NONE = 0x00;
const METHOD_USERPASS = 0x02;
const METHOD_REJECTED = 0xff;

export function isSocksProtocol(protocol: string): protocol is "socks5:" | "socks5h:" {
  return protocol === "socks5:" || protocol === "socks5h:";
}

/** Proxy-side failures that make a fallback proxy worth trying before giving up. */
export function isSocks5FailoverCode(code: string): boolean {
  return code === "upstream_socks5_refused" || code === "upstream_socks5_unreachable";
}

function encodeAddress(host: string, resolveRemotely: boolean): Buffer {
  const bare = host.replace(/^\[|\]$/g, "");
  if (net.isIPv4(bare)) {
    return Buffer.from([0x01, ...bare.split(".").map((octet) => Number.parseInt(octet, 10))]);
  }
  const v6 = parseIpv6Bytes(bare);
  if (v6) return Buffer.from([0x04, ...v6]);
  const name = Buffer.from(bare, "utf8");
  if (!resolveRemotely || name.length === 0 || name.length > 255) {
    throw new Socks5Error("upstream_socks5_protocol_error");
  }
  return Buffer.concat([Buffer.from([0x03, name.length]), name]);
}

export function buildSocks5ConnectRequest(host: string, port: number, resolveRemotely: boolean): Buffer {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Socks5Error("upstream_socks5_protocol_error");
  }
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port);
  return Buffer.concat([
    Buffer.from([SOCKS_VERSION, 0x01, 0x00]),
    encodeAddress(host, resolveRemotely),
    portBytes,
  ]);
}

export function buildSocks5AuthRequest(username: string, password: string): Buffer {
  const user = Buffer.from(username, "utf8");
  const pass = Buffer.from(password, "utf8");
  if (user.length === 0 || user.length > 255 || pass.length > 255) {
    throw new Socks5Error("upstream_socks5_auth_failed");
  }
  return Buffer.concat([Buffer.from([AUTH_VERSION, user.length]), user, Buffer.from([pass.length]), pass]);
}

/** Byte length of a complete CONNECT reply in `buf`, or 0 when more bytes are needed. */
function connectReplyLength(buf: Buffer): number {
  if (buf.length < 5) return 0;
  const atyp = buf[3];
  const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? 1 + (buf[4] ?? 0) : -1;
  if (addrLen < 0) throw new Socks5Error("upstream_socks5_protocol_error");
  const total = 4 + addrLen + 2;
  return buf.length >= total ? total : 0;
}

function replyCodeError(rep: number): Socks5Error {
  // 0x02 ruleset denial and 0x05 connection refused; 0x01/0x03/0x04/0x06 are routing failures.
  if (rep === 0x02 || rep === 0x05) return new Socks5Error("upstream_socks5_refused");
  if (rep === 0x01 || rep === 0x03 || rep === 0x04 || rep === 0x06) {
    return new Socks5Error("upstream_socks5_unreachable");
  }
  return new Socks5Error("upstream_socks5_protocol_error");
}

type Phase = "greeting" | "auth" | "connect";

/** Opens a TCP connection through a SOCKS5 proxy and resolves once `CONNECT` succeeds; the socket is paused. */
export function dialSocks5(options: DialSocks5Options): Promise<Socks5Connection> {
  let connectRequest: Buffer;
  let authRequest: Buffer | null;
  try {
    connectRequest = buildSocks5ConnectRequest(
      options.destinationHost,
      options.destinationPort,
      options.resolveRemotely,
    );
    authRequest = options.auth ? buildSocks5AuthRequest(options.auth.username, options.auth.password) : null;
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise((resolve, reject) => {
    const socket = net.connect({
      host: options.proxyHost,
      port: options.proxyPort,
      ...(options.proxyFamily ? { family: options.proxyFamily } : {}),
    });
    options.onSocket?.(socket);
    let buf: Buffer = Buffer.alloc(0);
    let phase: Phase = "greeting";
    let connected = false;
    let settled = false;
    let bytesSent = 0;
    let bytesReceived = 0;

    const send = (frame: Buffer) => {
      bytesSent += frame.length;
      socket.write(frame);
    };
    const consume = (n: number) => {
      bytesReceived += n;
      buf = buf.subarray(n);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error instanceof Socks5Error ? error : new Socks5Error("upstream_socks5_protocol_error"));
    };

    const advance = (): boolean => {
      if (phase === "greeting") {
        if (buf.length < 2) return false;
        const method = buf[1];
        if (buf[0] !== SOCKS_VERSION) throw new Socks5Error("upstream_socks5_protocol_error");
        consume(2);
        if (method === METHOD_REJECTED) throw new Socks5Error("upstream_socks5_auth_failed");
        if (method === METHOD_USERPASS && authRequest) {
          phase = "auth";
          send(authRequest);
          return true;
        }
        if (method !== METHOD_NONE) throw new Socks5Error("upstream_socks5_protocol_error");
        phase = "connect";
        send(connectRequest);
        return true;
      }
      if (phase === "auth") {
        if (buf.length < 2) return false;
        if (buf[0] !== AUTH_VERSION) throw new Socks5Error("upstream_socks5_protocol_error");
        if (buf[1] !== 0x00) throw new Socks5Error("upstream_socks5_auth_failed");
        consume(2);
        phase = "connect";
        send(connectRequest);
        return true;
      }
      if (buf.length >= 2 && buf[0] !== SOCKS_VERSION)
        throw new Socks5Error("upstream_socks5_protocol_error");
      if (buf.length >= 2 && buf[1] !== 0x00) throw replyCodeError(buf[1] ?? 0xff);
      const replyLength = connectReplyLength(buf);
      if (replyLength === 0) return false;
      consume(replyLength);
      settled = true;
      cleanup();
      socket.pause();
      resolve({ socket, initialBytes: Buffer.from(buf), bytesSent, bytesReceived });
      return false;
    };

    function onData(chunk: Buffer) {
      if (phase !== "connect" && buf.length + chunk.length > MAX_HANDSHAKE_BYTES) {
        fail(new Socks5Error("upstream_socks5_protocol_error"));
        return;
      }
      if (phase === "connect" && buf.length >= MAX_HANDSHAKE_BYTES) {
        fail(new Socks5Error("upstream_socks5_protocol_error"));
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      try {
        // Each step consumes one complete frame; keep going for pipelined reply bytes.
        let progressed = true;
        while (!settled && progressed) progressed = advance();
      } catch (error) {
        fail(error);
        return;
      }
      // Cap only an unfinished handshake; bytes coalesced after a complete reply belong to the stream.
      if (!settled && buf.length > MAX_HANDSHAKE_BYTES)
        fail(new Socks5Error("upstream_socks5_protocol_error"));
    }
    function onError() {
      fail(new Socks5Error(connected ? "upstream_socks5_protocol_error" : "upstream_socks5_unreachable"));
    }
    function onClose() {
      fail(new Socks5Error(connected ? "upstream_socks5_protocol_error" : "upstream_socks5_unreachable"));
    }
    const timer = setTimeout(() => fail(new Socks5Error("upstream_socks5_timeout")), options.timeoutMs);

    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.once("connect", () => {
      connected = true;
      send(
        authRequest
          ? Buffer.from([SOCKS_VERSION, 2, METHOD_NONE, METHOD_USERPASS])
          : Buffer.from([SOCKS_VERSION, 1, METHOD_NONE]),
      );
    });
  });
}
