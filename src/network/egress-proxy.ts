// SPDX-License-Identifier: Apache-2.0
// The only way from Chrome to a network: an HTTP proxy that connects to the room's sites and to nothing else. It sees
// hosts, not contents. It takes one plain-HTTP request per connection, so that it does not have to parse more of HTTP.
import net from "node:net";
import { isLoopbackIp, isPrivateOrReservedIp } from "../policy/ip.ts";
import { type AllowedAddress, type Reach, resolve } from "./resolve.ts";

const MAX_HEAD = 64 * 1024;
const CONNECT_MS = 8_000;
const FORBIDDEN = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

/** An address to listen on or to connect to: a port of this computer, or a socket file. */
export type Endpoint = number | string;
const toSocket = (place: Endpoint) =>
  typeof place === "number" ? { host: "127.0.0.1", port: place } : { path: place };

interface EgressProxyOptions extends Reach {
  /** The socket file to listen on; any free port if left out. */
  readonly socketFile?: string;
  /** An upstream proxy between this one and the sites: http://user:password@host:port. */
  readonly upstream?: string;
  readonly onRefused: (host: string, why: string) => void;
  /** For an extension that controls the browser it runs in: the port it connects to, and the endpoint behind that. */
  readonly ownBrowser?: () => { readonly port: number; readonly endpoint: Endpoint };
}
export interface EgressProxy {
  readonly endpoint: Endpoint;
  /** Accepts no more connections. Those that are open go on. */
  closeToNew(): void;
  /** Ends all connections too. */
  close(): void;
}

/** Reads up to the first empty line. Any bytes after it go back into the socket for the next reader. */
function readHead(socket: net.Socket): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let seen = Buffer.alloc(0);
  const read = (chunk: Buffer) => {
    seen = Buffer.concat([seen, chunk]);
    const end = seen.indexOf("\r\n\r\n");
    if (end < 0) return void (seen.length > MAX_HEAD && socket.destroy(new Error("too long a head")));
    socket.off("data", read).pause();
    if (seen.length > end + 4) socket.unshift(seen.subarray(end + 4));
    resolve(seen.subarray(0, end).toString("latin1"));
  };
  socket.on("data", read).once("error", reject);
  socket.once("close", () => reject(new Error("closed too early")));
  return promise;
}

function connect(host: string, port: number): Promise<net.Socket> {
  const { promise, resolve, reject } = Promise.withResolvers<net.Socket>();
  const socket = net.connect({ host, port, timeout: CONNECT_MS }, () => resolve(socket.setTimeout(0)));
  socket.once("error", reject).once("timeout", () => {
    socket.destroy(new Error(`${host}:${port} did not answer within ${CONNECT_MS / 1000} s`));
  });
  return promise;
}
/** Connects to the first address that answers: a local server often listens on only one of 127.0.0.1 and ::1. */
async function connectToAny(addresses: readonly AllowedAddress[], port: number): Promise<net.Socket> {
  let trouble: unknown;
  for (const address of addresses)
    try {
      return await connect(address, port);
    } catch (error) {
      trouble ??= error;
    }
  throw trouble ?? new Error("it has no address");
}

type Dial = (host: string, addresses: readonly AllowedAddress[], port: number) => Promise<net.Socket>;

/** Connects to a site directly, or through an upstream proxy, which resolves the name itself. */
export function dialer(upstream?: string): Dial {
  if (upstream === undefined) return (_, addresses, port) => connectToAny(addresses, port);
  const url = URL.parse(upstream);
  if (url?.protocol !== "http:") throw new Error("A proxy is written http://user:password@host:port");
  const [user, password] = [url.username, url.password].map(decodeURIComponent);
  const login = Buffer.from(`${user}:${password}`).toString("base64");
  return async (host, addresses, port) => {
    // An upstream proxy cannot reach this computer or its network.
    if (addresses.some((one) => isLoopbackIp(one) || isPrivateOrReservedIp(one)))
      return connectToAny(addresses, port);
    const socket = await connect(url.hostname, Number(url.port) || 80);
    const site = `${host}:${port}`;
    const head = [`CONNECT ${site} HTTP/1.1`, `Host: ${site}`];
    if (user) head.push(`Proxy-Authorization: Basic ${login}`);
    socket.write(`${head.join("\r\n")}\r\n\r\n`);
    const [answer = ""] = (await readHead(socket)).split("\r\n");
    if (/^HTTP\/1\.\d 200\b/.test(answer)) return socket;
    socket.destroy();
    throw new Error(`the proxy answered: ${answer}`);
  };
}

/** When the site has finished, its last bytes may still be on the way to Chrome. Only an error closes both at once. */
function join(client: net.Socket, site: net.Socket): void {
  client.pipe(site).pipe(client);
  site.on("error", () => client.destroy());
  client.on("close", () => site.destroy());
}

export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const { upstream, onRefused, ownBrowser, socketFile } = options;
  const dial = dialer(upstream);
  const open = new Set<net.Socket>();
  const keep = (socket: net.Socket) => {
    open.add(socket);
    return socket.on("close", () => open.delete(socket)).on("error", () => socket.destroy());
  };

  const serve = async (client: net.Socket) => {
    const [line = "", ...headers] = (await readHead(client)).split("\r\n");
    const [method = "", target = ""] = line.split(" ");
    const isTunnel = method === "CONNECT";
    const url = URL.parse(isTunnel ? `https://${target}` : target);
    if (!url) return void client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    const port = Number(url.port) || (isTunnel ? 443 : 80);
    const own = ownBrowser?.();
    const isOwn = isTunnel && own?.port === port && url.hostname === "127.0.0.1";
    let site: net.Socket;
    try {
      site = keep(
        isOwn
          ? net.connect(toSocket(own.endpoint))
          : await dial(url.hostname, await resolve(url.hostname, port, options), port),
      );
    } catch (error) {
      if (!client.destroyed) onRefused(url.host, (error as Error).message);
      return void client.end(FORBIDDEN);
    }
    if (client.destroyed) return void site.destroy();
    if (isTunnel) client.write("HTTP/1.1 200 OK\r\n\r\n");
    else {
      const kept = headers.filter((header) => !/^(?:proxy-)?connection:/i.test(header));
      const first = `${method} ${url.pathname}${url.search} HTTP/1.1`;
      site.write([first, ...kept, "Connection: close", "", ""].join("\r\n"), "latin1");
    }
    join(client, site);
  };

  const server = net.createServer((client) => {
    keep(client);
    serve(client).catch(() => client.destroy());
  });
  await new Promise<void>((ready, fail) =>
    server.once("error", fail).listen(toSocket(socketFile ?? 0), ready),
  );
  return {
    endpoint: socketFile ?? (server.address() as net.AddressInfo).port,
    closeToNew: () => void server.close(),
    close() {
      server.close();
      for (const socket of open) socket.destroy();
    },
  };
}
