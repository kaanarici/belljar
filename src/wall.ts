// SPDX-License-Identifier: Apache-2.0
// The wall: the only way from Chrome to a network. It knows hosts, not contents, and sees what the door cannot,
// such as WebSockets. One connection per plain-HTTP request keeps it from having to understand HTTP.
import net from "node:net";
import type { Sites } from "./sites.ts";

const MAX_HEAD = 64 * 1024;

export interface Wall {
  /** Its port, or its socket file. */
  readonly place: number | string;
  /** Ends every connection there is. */
  cut(): void;
  close(): void;
}

export async function buildWall(
  socketFile: string | undefined,
  sites: Sites,
  spent: () => string | undefined,
  onRefused: (what: string, why: string) => void,
): Promise<Wall> {
  const open = new Set<net.Socket>();
  const keep = (socket: net.Socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket)).on("error", () => socket.destroy());
    return socket;
  };
  const serve = async (client: net.Socket, head: string, rest: Buffer) => {
    const [line = "", ...headers] = head.split("\r\n");
    const [method = "", target = ""] = line.split(" ");
    const isTunnel = method === "CONNECT";
    const url = URL.parse(isTunnel ? `https://${target}` : target);
    if (!url) return client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    const port = Number(url.port) || (isTunnel ? 443 : 80);
    let address: string;
    try {
      const why = spent();
      if (why) throw new Error(why);
      address = await sites.addressOf(url.hostname, port);
    } catch (error) {
      onRefused(url.host, (error as Error).message);
      return client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
    const site = keep(net.connect({ host: address, port }));
    site.once("connect", () => {
      if (isTunnel) client.write("HTTP/1.1 200 OK\r\n\r\n");
      else {
        const kept = headers.filter((header) => !/^(?:proxy-)?connection:/i.test(header));
        site.write(
          [`${method} ${url.pathname}${url.search} HTTP/1.1`, ...kept, "Connection: close", "", ""].join(
            "\r\n",
          ),
          "latin1",
        );
      }
      if (rest.length) site.write(rest);
      client.pipe(site).pipe(client);
    });
    site.on("error", () => client.destroy());
    client.on("close", () => site.destroy());
  };
  const server = net.createServer((client) => {
    keep(client);
    let seen = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      const end = seen.indexOf("\r\n\r\n");
      if (end < 0) return void (seen.length > MAX_HEAD && client.destroy());
      client.off("data", read).pause();
      void serve(client, seen.subarray(0, end).toString("latin1"), seen.subarray(end + 4));
    };
    client.on("data", read);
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
