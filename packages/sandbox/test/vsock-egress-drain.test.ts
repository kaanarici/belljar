// SPDX-License-Identifier: Apache-2.0
// How the connections of a machine without a network card come through the host.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EgressBridge } from "../src/guest.ts";

let dir = "";
let bridge: EgressBridge;
let proxy: net.Server;
/** What the proxy does with a connection. */
let answer: (socket: net.Socket) => void;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "belljar-bridge-"));
  proxy = net.createServer((socket) => answer(socket));
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  bridge = await EgressBridge.start(join(dir, "v"), (proxy.address() as net.AddressInfo).port);
});
afterEach(async () => {
  await bridge.close();
  proxy.close();
  rmSync(dir, { recursive: true, force: true });
});
const connect = async () => {
  const guest = net.connect(join(dir, "v_5002"));
  guest.on("error", () => {});
  await once(guest, "connect");
  return guest;
};

test("a large answer arrives whole, also when the proxy is long done and the guest reads slowly", async () => {
  const payload = randomBytes(2 * 1024 * 1024);
  answer = (socket) => socket.once("data", () => socket.end(payload));
  bridge.open();
  const guest = await connect();
  guest.pause();
  guest.write("GET /bundle.js HTTP/1.1\r\nConnection: close\r\n\r\n");
  const chunks: Buffer[] = [];
  guest.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    guest.pause();
    setTimeout(() => guest.resume(), 1);
  });
  await Bun.sleep(80);
  guest.resume();
  await once(guest, "end");
  expect(Buffer.concat(chunks).equals(payload)).toBe(true);
});

test("nothing passes before it is opened, and once shut everything is cut for good", async () => {
  let connections = 0;
  const closed: Promise<unknown>[] = [];
  answer = (socket) => {
    connections += 1;
    closed.push(once(socket, "close"));
    socket.on("data", () => socket.write("answer"));
  };
  await once(await connect(), "close");
  expect(connections).toBe(0);
  bridge.open();
  const guest = await connect();
  guest.write("ask");
  expect(String((await once(guest, "data"))[0])).toBe("answer");
  const cut = once(guest, "close");
  bridge.shut();
  await Promise.all([cut, ...closed]);
  bridge.open();
  await once(await connect(), "close");
  expect(connections).toBe(1);
});
