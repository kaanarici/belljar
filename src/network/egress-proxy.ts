// SPDX-License-Identifier: Apache-2.0
// The only way from Chrome to a network: an HTTP proxy that connects to the sites of the room and to nothing else. It
// knows hosts, not contents. A connection for each plain-HTTP request keeps it from having to understand more of HTTP.
import net from "node:net";
import { isLoopbackIp, isPrivateOrReservedIp } from "../policy/ip.ts";
import { type Reach, resolve } from "./resolve.ts";

const MAX_HEAD = 64 * 1024;
const CONNECT_MS = 8_000;
const FORBIDDEN = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

/** A place to listen or to connect to: a port of this computer, or a socket file. */
export type Endpoint = number | string;
const toSocket = (place: Endpoint) =>
  typeof place === "number" ? { host: "127.0.0.1", port: place } : { path: place };

interface EgressProxyOptions extends Reach {
  /** Where to listen; at any free port if left out. */
  readonly socketFile?: string;
  /** A proxy between this one and the sites: http://user:password@host:port. */
  readonly upstream?: string;
  readonly onRefused: (host: string, why: string) => void;
  /** For an extension that drives the browser it is in: the port that it asks for, and where that leads. */
  readonly ownBrowser?: () => { readonly port: number; readonly endpoint: Endpoint };
}
export interface EgressProxy {
  readonly endpoint: Endpoint;
  close(): void;
}

/** What comes before the first empty line. What came with it after is read next. */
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
/** To the first address that answers: a server of this computer often listens at one of its two only. */
async function connectToAny(addresses: readonly string[], port: number): Promise<net.Socket> {
  let trouble: unknown;
  for (const address of addresses)
    try {
      return await connect(address, port);
    } catch (error) {
      trouble ??= error;
    }
  throw trouble ?? new Error("it has no address");
}

type Dial = (host: string, addresses: readonly string[], port: number) => Promise<net.Socket>;

/** Connects to a site: directly, or through another proxy, which looks the name up itself. */
export function dialer(upstream?: string): Dial {
  if (upstream === undefined) return (_, addresses, port) => connectToAny(addresses, port);
  const url = URL.parse(upstream);
  if (url?.protocol !== "http:") throw new Error("A proxy is written http://user:password@host:port");
  const [user, password] = [url.username, url.password].map(decodeURIComponent);
  const login = Buffer.from(`${user}:${password}`).toString("base64");
  return async (host, addresses, port) => {
    // The other proxy cannot reach what is in here.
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

/** When the site is done, what it sent may still be on its way to Chrome: only a failure ends both at once. */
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
    close() {
      server.close();
      for (const socket of open) socket.destroy();
    },
  };
}
