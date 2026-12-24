// SPDX-License-Identifier: Apache-2.0
// The wall and its proxy, against a proxy and a site that say what reached them.
import { afterAll, expect, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import { Sites } from "../src/sites.ts";
import { buildWall, dialer } from "../src/wall.ts";

const heads: string[] = [];
/** Takes ada's password only, and leads every site to the echo below. */
const proxy = net.createServer((client) => {
  client.on("error", () => {});
  client.once("data", (chunk) => {
    const head = chunk.toString().split("\r\n");
    heads.push(head[0] ?? "");
    const isAda = head.includes(`Proxy-Authorization: Basic ${btoa("ada:p@ss")}`);
    if (!isAda) return client.end("HTTP/1.1 407 Who are you\r\n\r\n");
    // The first words of the site come in the same packet: they must not be lost.
    client.write("HTTP/1.1 200 OK\r\n\r\nwelcome ");
    client.on("data", (said) => client.write(said));
  });
});
await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready));
const { port } = proxy.address() as net.AddressInfo;
afterAll(() => proxy.close());

/** Says a line to the wall as Chrome does and gives what comes back. */
async function through(wall: { place: number | string }, first: string, then = ""): Promise<string> {
  const socket = net.connect(Number(wall.place), "127.0.0.1");
  let got = "";
  socket.on("data", (chunk) => {
    if (!got && then) socket.write(then);
    got += chunk;
  });
  socket.write(`${first}\r\n\r\n`);
  // Until it is closed, or has said something and then nothing for a while. Its name has to be looked up first.
  let isClosed = false;
  socket.once("close", () => {
    isClosed = true;
  });
  let last = "";
  for (const end = Date.now() + 8_000; !isClosed && Date.now() < end; last = got) {
    await Bun.sleep(150);
    if (got && got === last) break;
  }
  socket.destroy();
  return got;
}

test("sites are reached through the proxy, by their names, and what they say first is not lost", async () => {
  const refused: string[] = [];
  const sockets: string[] = [];
  const wall = await buildWall({
    sites: new Sites(["https://news.ycombinator.com", "https://www.google.com"], false),
    isAsked: async (place) => place === "news.ycombinator.com:443",
    onSocket: ({ href }) => void sockets.push(href),
    proxy: `http://ada:p%40ss@127.0.0.1:${port}`,
    spent: () => undefined,
    isReadOnly: false,
    onRefused: (what, why) => void refused.push(`${what}: ${why}`),
  });
  expect(await through(wall, "CONNECT news.ycombinator.com:443 HTTP/1.1", "hello")).toBe(
    "HTTP/1.1 200 OK\r\n\r\nwelcome hello",
  );
  expect(heads.at(-1)).toBe("CONNECT news.ycombinator.com:443 HTTP/1.1");
  const before = heads.length;
  expect(await through(wall, "CONNECT github.com:443 HTTP/1.1")).toStartWith("HTTP/1.1 403");
  expect(heads.length).toBe(before);
  expect(refused).toEqual(["github.com: github.com:443 is not a site of this room"]);
  // Chrome has wishes of its own, also for sites of the room, and nobody hears of its WebSockets but by their greeting.
  sockets.length = 0;
  const greet = async (host: string, protocols: string[]) => {
    const socket = net.connect(Number(wall.place), "127.0.0.1");
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
    await new Promise((said) => socket.once("data", said));
    const secure = tls.connect({ socket, servername: host, ALPNProtocols: protocols });
    await new Promise((closed) => secure.once("error", closed).once("close", closed));
    socket.destroy();
  };
  await greet("www.google.com", ["h2", "http/1.1"]);
  expect([heads.length, sockets]).toEqual([before, []]);
  await greet("news.ycombinator.com", ["h2", "http/1.1"]);
  expect([heads.length, sockets]).toEqual([before + 1, []]);
  await greet("www.google.com", ["http/1.1"]);
  expect([heads.length, sockets]).toEqual([before + 2, ["wss://www.google.com/"]]);
  wall.close();
}, 20_000);

test("a proxy that refuses is named in the reason", async () => {
  const dial = dialer(`http://bob:x@127.0.0.1:${port}`);
  await expect(dial("news.ycombinator.com", ["209.216.230.207"], 443)).rejects.toThrow(
    "the proxy answered: HTTP/1.1 407 Who are you",
  );
  expect(() => dialer("socks5://127.0.0.1:1")).toThrow("http://user:password@host:port");
});
