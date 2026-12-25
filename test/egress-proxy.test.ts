// SPDX-License-Identifier: Apache-2.0
// The egress proxy, with an upstream proxy behind it that records what reaches it.
import { afterAll, expect, test } from "bun:test";
import net from "node:net";
import { dialer, type EgressProxy, startEgressProxy } from "../src/network/egress-proxy.ts";
import type { AllowedAddress } from "../src/network/resolve.ts";
import { Allowlist } from "../src/policy/allowlist.ts";

const heads: string[] = [];
/** Accepts only ada's password, and answers for every site with the echo below. */
const upstream = net.createServer((client) => {
  client.on("error", () => {});
  client.once("data", (chunk) => {
    const head = chunk.toString().split("\r\n");
    heads.push(head[0] ?? "");
    const isAda = head.includes(`Proxy-Authorization: Basic ${btoa("ada:p@ss")}`);
    if (!isAda) return client.end("HTTP/1.1 407 Who are you\r\n\r\n");
    // The first bytes from the site arrive in the same packet and must not be lost.
    client.write("HTTP/1.1 200 OK\r\n\r\nwelcome ");
    client.on("data", (said) => client.write(said));
  });
});
await new Promise<void>((ready) => upstream.listen(0, "127.0.0.1", ready));
const { port } = upstream.address() as net.AddressInfo;
afterAll(() => upstream.close());

/** Sends a request to the proxy, as Chrome does, and returns the response. */
async function through({ endpoint }: EgressProxy, first: string, then = ""): Promise<string> {
  const socket = net.connect(Number(endpoint), "127.0.0.1");
  let got = "";
  socket.on("data", (chunk) => {
    if (!got && then) socket.write(then);
    got += chunk;
  });
  socket.write(`${first}\r\n\r\n`);
  // Wait until it is closed, or has sent something and then paused. Resolving the name comes first and takes time.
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

test("sites are reached through the upstream proxy by name, and their first bytes are not lost", async () => {
  const refused: string[] = [];
  const proxy = await startEgressProxy({
    allowlist: new Allowlist(["https://news.ycombinator.com"]),
    allowsPrivate: false,
    upstream: `http://ada:p%40ss@127.0.0.1:${port}`,
    onRefused: (host, why) => void refused.push(`${host}: ${why}`),
  });
  expect(await through(proxy, "CONNECT news.ycombinator.com:443 HTTP/1.1", "hello")).toBe(
    "HTTP/1.1 200 OK\r\n\r\nwelcome hello",
  );
  expect(heads.at(-1)).toBe("CONNECT news.ycombinator.com:443 HTTP/1.1");
  const before = heads.length;
  expect(await through(proxy, "CONNECT github.com:443 HTTP/1.1")).toStartWith("HTTP/1.1 403");
  expect(heads.length).toBe(before);
  expect(refused).toEqual(["github.com: not a site of this room"]);
  proxy.close();
}, 20_000);

test("the error for an upstream proxy that refuses contains its response", async () => {
  const dial = dialer(`http://bob:x@127.0.0.1:${port}`);
  await expect(dial("news.ycombinator.com", ["209.216.230.207" as AllowedAddress], 443)).rejects.toThrow(
    "the proxy answered: HTTP/1.1 407 Who are you",
  );
  expect(() => dialer("socks5://127.0.0.1:1")).toThrow("http://user:password@host:port");
});
