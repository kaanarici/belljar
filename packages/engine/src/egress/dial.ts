// SPDX-License-Identifier: Apache-2.0
// Opening a connection: straight to a checked address, or through an HTTP(S) or SOCKS5 proxy.
import net from "node:net";
import tls from "node:tls";
import { formatAuthorityHost, ipBytes } from "@belljar/contracts";
import type { UpstreamProxy } from "./proxy.ts";

const MAX_HANDSHAKE_BYTES = 16_384;

/** Why something did not leave: refused here (4xx), or lost on the way (5xx). Never names a proxy or a password. */
export class EgressStop extends Error {
  constructor(
    readonly reason: string,
    readonly status = 403,
    options?: ErrorOptions,
  ) {
    super(reason, options);
    this.name = "EgressStop";
  }
}

export interface Destination {
  readonly hostname: string;
  readonly port: number;
  /** The address that was checked. */
  readonly ip: string;
  readonly family: 4 | 6;
}

export interface DialOptions {
  readonly destination: Destination;
  readonly proxy?: UpstreamProxy;
  /** Has an HTTP proxy connect through to the destination, instead of taking requests for it. */
  readonly isTunnel: boolean;
  readonly timeoutMs: number;
  readonly ca?: string[];
  onSocket(socket: net.Socket): void;
  onBytes(bytes: number, direction: "egress" | "ingress"): void;
}

/** Resolves on `event`, unless the socket fails or closes first. */
export function until(socket: net.Socket, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (error?: Error) => {
      socket.off(event, onEvent).off("error", settle).off("close", onClose);
      if (error) reject(error);
      else resolve();
    };
    const onEvent = () => settle();
    const onClose = () => settle(new Error("upstream_closed"));
    socket.on(event, onEvent).on("error", settle).on("close", onClose);
  });
}

/** Reads what `sizeOf` asks for once it knows how much; bytes after that stay in the socket. */
export async function take(
  socket: net.Socket,
  sizeOf: (seen: Buffer) => number,
  seen: Buffer = Buffer.alloc(0),
): Promise<Buffer> {
  for (;;) {
    const size = sizeOf(seen);
    if (size && seen.length >= size) {
      if (seen.length > size) socket.unshift(seen.subarray(size));
      return seen.subarray(0, size);
    }
    if (seen.length > MAX_HANDSHAKE_BYTES) throw new Error("the answer is too long");
    const chunk: Buffer | null = socket.read();
    if (chunk) seen = Buffer.concat([seen, chunk]);
    else await until(socket, "readable");
  }
}

export function endOfHead(seen: Buffer): number {
  const end = seen.indexOf("\r\n\r\n");
  return end < 0 ? 0 : end + 4;
}

/** TLS that has to prove it is `name`, whatever address the socket went to. */
export const provenBy = (name: string, ca?: string[]): tls.ConnectionOptions => ({
  ...(net.isIP(name) ? {} : { servername: name }),
  ca,
  checkServerIdentity: (_host, cert) => tls.checkServerIdentity(name, cert),
});

export const proxyAuthorization = ({ auth }: UpstreamProxy): string | undefined =>
  auth && `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;

export async function dial(options: DialOptions): Promise<net.Socket> {
  const { destination, proxy, isTunnel, timeoutMs, ca } = options;
  const { ip, family } = proxy ? (proxy.pinned ?? { ip: proxy.hostname, family: undefined }) : destination;
  const to = { host: ip, port: (proxy ?? destination).port, family };
  const socket = proxy?.isTls ? tls.connect({ ...to, ...provenBy(proxy.hostname, ca) }) : net.connect(to);
  options.onSocket(socket);
  const kind = proxy ? (proxy.isSocks ? "socks5_" : "proxy_") : "";
  const giveUp = () => socket.destroy(new EgressStop(`upstream_${kind}timeout`, 504));
  const timer = setTimeout(giveUp, timeoutMs);
  let isConnected = false;
  const wire: Wire = {
    send(bytes) {
      options.onBytes(bytes.length, "egress");
      socket.write(bytes);
    },
    async take(sizeOf) {
      const bytes = await take(socket, sizeOf);
      options.onBytes(bytes.length, "ingress");
      return bytes;
    },
  };
  try {
    await until(socket, proxy?.isTls ? "secureConnect" : "connect");
    isConnected = true;
    if (proxy?.isSocks) await connectBySocks(wire, proxy, destination);
    else if (proxy && isTunnel) await connectByHttp(wire, proxy, destination);
    return socket;
  } catch (error) {
    socket.destroy();
    if (error instanceof EgressStop) throw error;
    const reason = proxy?.isSocks
      ? `upstream_socks5_${isConnected ? "protocol_error" : "unreachable"}`
      : isConnected
        ? "upstream_proxy_connect_failed"
        : lossReason(error as Error, proxy);
    throw new EgressStop(reason, 502, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

/** What to say about a lost connection. The site's own error is shown; a proxy's is only named. */
export function lossReason({ message }: Error, proxy: UpstreamProxy | undefined): string {
  if (!proxy) return message;
  if (/tls|ssl|cert|self.signed|unable.to.verify|eproto/i.test(message)) return "upstream_proxy_tls_error";
  return "upstream_proxy_unreachable";
}

interface Wire {
  send(bytes: Buffer): void;
  take(sizeOf: (seen: Buffer) => number): Promise<Buffer>;
}

async function connectByHttp(
  wire: Wire,
  proxy: UpstreamProxy,
  { hostname, ip, port }: Destination,
): Promise<void> {
  const authority = `${formatAuthorityHost(proxy.resolvesNames ? hostname : ip)}:${port}`;
  const authorization = proxyAuthorization(proxy);
  const head = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    ...(authorization ? [`Proxy-Authorization: ${authorization}`] : []),
    "Proxy-Connection: Keep-Alive",
    "\r\n",
  ];
  wire.send(Buffer.from(head.join("\r\n"), "latin1"));
  const answer = (await wire.take(endOfHead)).toString("latin1");
  const status = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(answer)?.[1] ?? "failed";
  if (status !== "200") throw new EgressStop(`upstream_proxy_connect_${status}`, 502);
}

/** SOCKS5 (RFC 1928), with a username and password (RFC 1929) when the proxy asks. */
async function connectBySocks(
  wire: Wire,
  proxy: UpstreamProxy,
  { hostname, ip, port }: Destination,
): Promise<void> {
  const failed = (reason: string) => new EgressStop(`upstream_socks5_${reason}`, 502);
  const { auth } = proxy;
  wire.send(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]));
  const [version, method] = await wire.take(() => 2);
  if (version !== 5) throw failed("protocol_error");
  if (method === 2 && auth) {
    const [user, password] = [Buffer.from(auth.username), Buffer.from(auth.password)];
    wire.send(Buffer.from([1, user.length, ...user, password.length, ...password]));
    const [authVersion, status] = await wire.take(() => 2);
    if (authVersion !== 1) throw failed("protocol_error");
    if (status !== 0) throw failed("auth_failed");
  } else if (method !== 0) throw failed(method === 0xff ? "auth_failed" : "protocol_error");

  const name = Buffer.from(hostname);
  const bytes = ipBytes(proxy.resolvesNames ? hostname : ip);
  if (!bytes && name.length > 255) throw failed("protocol_error");
  const address = bytes ? [bytes.length === 4 ? 1 : 4, ...bytes] : [3, name.length, ...name];
  wire.send(Buffer.from([5, 1, 0, ...address, port >> 8, port & 0xff]));
  const reply = await wire.take((seen) => {
    // A refusal is complete before the address that follows a success.
    if (seen.length >= 2 && (seen[0] !== 5 || seen[1] !== 0)) return 2;
    if (seen.length < 5) return 0;
    const length = { 1: 4, 3: 1 + (seen[4] ?? 0), 4: 16 }[seen[3] ?? 0];
    if (length === undefined) throw failed("protocol_error");
    return 4 + length + 2;
  });
  if (reply[0] !== 5) throw failed("protocol_error");
  if (reply[1] === 2 || reply[1] === 5) throw failed("refused");
  if (reply[1]) throw failed(reply[1] <= 6 ? "unreachable" : "protocol_error");
}
