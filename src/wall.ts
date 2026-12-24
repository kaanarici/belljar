// SPDX-License-Identifier: Apache-2.0
// The wall: the only way from Chrome to a network. It knows hosts, not contents, and sees what the door cannot,
// such as WebSockets. One connection per plain-HTTP request keeps it from having to understand HTTP.
import net from "node:net";
import { isTls, offersHttp2, readHello } from "./hello.ts";
import { isLoopbackIp, isPrivateOrReservedIp } from "./ip.ts";
import { READ_ONLY } from "./record.ts";
import { placeOf, type Sites } from "./sites.ts";

const MAX_HEAD = 64 * 1024;
const CONNECT_MS = 8_000;

interface Wall {
  /** Its port, or its socket file. */
  readonly place: number | string;
  /** Ends every connection there is. */
  cut(): void;
  close(): void;
}
interface WallOptions {
  readonly socketFile?: string;
  readonly sites: Sites;
  /** A proxy between the wall and the sites. */
  readonly proxy?: string;
  /** Why nothing may leave any more, if so. */
  readonly spent: () => string | undefined;
  /** Whether something in the room asked for this place, which the door knows first. Chrome has wishes of its own. */
  readonly isAsked: (place: string) => Promise<boolean>;
  /** Whether no WebSocket gets through: what is said over one cannot be told from a write. */
  readonly isReadOnly: boolean;
  readonly onRefused: (what: string, why: string) => void;
  /** A WebSocket gets through. It shows by its first bytes, whatever page or worker it is of. */
  readonly onSocket: (url: URL) => void;
  /** Where the room's own browser can be driven, if something in it may. */
  readonly browser?: () => { readonly port: number; readonly socketFile?: string } | undefined;
}

const FORBIDDEN = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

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

/** At the first address that answers: a server of this computer often has only one of its two. */
async function connectToOne(addresses: readonly string[], port: number): Promise<net.Socket> {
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

/** Connects to a site: directly, or through http://user:password@host:port. The proxy looks the name up itself. */
export function dialer(proxy?: string): Dial {
  if (proxy === undefined) return (_, addresses, port) => connectToOne(addresses, port);
  const url = URL.parse(proxy);
  if (url?.protocol !== "http:") throw new Error("A proxy is written http://user:password@host:port");
  const [user, password] = [url.username, url.password].map(decodeURIComponent);
  const login = Buffer.from(`${user}:${password}`).toString("base64");
  return async (host, addresses, port) => {
    // What is in here, the proxy cannot reach.
    if (addresses.some((one) => isLoopbackIp(one) || isPrivateOrReservedIp(one)))
      return connectToOne(addresses, port);
    const socket = await connect(url.hostname, Number(url.port) || 80);
    const site = `${host}:${port}`;
    socket.write(
      [
        `CONNECT ${site} HTTP/1.1`,
        `Host: ${site}`,
        ...(user ? [`Proxy-Authorization: Basic ${login}`] : []),
        "",
        "",
      ].join("\r\n"),
    );
    const [said = ""] = (await readHead(socket)).split("\r\n");
    if (/^HTTP\/1\.\d 200\b/.test(said)) return socket;
    socket.destroy();
    throw new Error(`the proxy answered: ${said}`);
  };
}

export async function buildWall({
  socketFile,
  sites,
  proxy,
  spent,
  isAsked,
  isReadOnly,
  onRefused,
  onSocket,
  browser,
}: WallOptions): Promise<Wall> {
  const dial = dialer(proxy);
  const open = new Set<net.Socket>();
  const keep = (socket: net.Socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket)).on("error", () => socket.destroy());
    return socket;
  };
  const join = (client: net.Socket, site: net.Socket) => {
    // When the site is done, what it sent may still be on its way to Chrome: only a failure ends that at once.
    client.pipe(site).pipe(client);
    site.on("error", () => client.destroy());
    client.on("close", () => site.destroy());
  };
  const serve = async (client: net.Socket) => {
    const [line = "", ...headers] = (await readHead(client)).split("\r\n");
    const [method = "", target = ""] = line.split(" ");
    const isTunnel = method === "CONNECT";
    const url = URL.parse(isTunnel ? `https://${target}` : target);
    if (!url) return client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    const port = Number(url.port) || (isTunnel ? 443 : 80);
    const own = browser?.();
    if (isTunnel && own?.port === port && url.hostname === "127.0.0.1") {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      return join(
        client,
        keep(net.connect(own.socketFile ? { path: own.socketFile } : { host: url.hostname, port })),
      );
    }
    let site: net.Socket;
    let refuse = () => void client.end(FORBIDDEN);
    try {
      const why = spent();
      if (why) throw new Error(why);
      const addresses = await sites.addressesOf(url.hostname, port);
      let hello: Buffer | undefined;
      if (isTunnel) {
        client.write("HTTP/1.1 200 OK\r\n\r\n");
        refuse = () => void client.destroy();
        hello = await readHello(client);
      }
      if (hello && !offersHttp2(hello)) {
        if (isReadOnly) throw new Error(`${READ_ONLY}, and this is a WebSocket`);
        onSocket(new URL(`${isTls(hello) ? "wss" : "ws"}://${target}`));
      } else if (!(await isAsked(placeOf(url)))) return refuse();
      site = keep(await dial(url.hostname, addresses, port));
    } catch (error) {
      if (!client.destroyed) onRefused(url.host, (error as Error).message);
      return refuse();
    }
    if (client.destroyed) return site.destroy();
    if (!isTunnel) {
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
  const at = socketFile ? { path: socketFile } : { port: 0, host: "127.0.0.1" };
  await new Promise<void>((ready, fail) => server.once("error", fail).listen(at, ready));
  const cut = () => {
    for (const socket of open) socket.destroy();
  };
  return {
    cut,
    place: socketFile ?? (server.address() as net.AddressInfo).port,
    close() {
      server.close();
      cut();
    },
  };
}
