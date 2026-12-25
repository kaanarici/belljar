// SPDX-License-Identifier: Apache-2.0
// Which sites a room reaches, and that no spelling of a local or private address is allowed by accident.
import { expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import os from "node:os";
import { resolve } from "../src/network/resolve.ts";
import { Allowlist, portOf } from "../src/policy/allowlist.ts";

const lan = Object.values(os.networkInterfaces())
  .flat()
  .find((one) => one?.family === "IPv4" && !one.internal)?.address;
const HERE = [
  "127.0.0.1",
  "localhost",
  "[::1]",
  "[::ffff:127.0.0.1]",
  "2130706433",
  "0x7f.1",
  "0.0.0.0",
  "app.localhost",
];
const NETWORK = [
  "10.0.0.1",
  "192.168.1.1",
  "172.16.0.1",
  "169.254.169.254",
  "[fe80::1]",
  "[fd00::1]",
  "100.64.0.1",
  // The cloud's metadata service and this computer, as a network with NAT64 would reach them.
  "[64:ff9b::a9fe:a9fe]",
  "[64:ff9b::7f00:1]",
  ...(lan ? [lan] : []),
];

const isReached = (sites: string[], address: string, allowsPrivate: boolean) => {
  const url = new URL(address);
  return resolve(url.hostname, portOf(url), { allowlist: new Allowlist(sites), allowsPrivate }).then(
    () => true,
    () => false,
  );
};

test.each([...HERE, ...NETWORK])('"*" allows every public site, but not %s', async (host) => {
  for (const allowsPrivate of [true, false])
    expect(await isReached(["*"], `http://${host}/`, allowsPrivate)).toBe(false);
});

test("this computer and its network can be reached by an address that is listed explicitly, where that is permitted", async () => {
  for (const host of ["127.0.0.1", "10.0.0.1", "localhost", "app.localhost"]) {
    expect(await isReached([`http://${host}:8080`], `http://${host}:8080/x`, true)).toBe(true);
    expect(await isReached([`http://${host}:8080`], `http://${host}:8081/x`, true)).toBe(false);
    expect(await isReached([`http://${host}:8080`], `http://${host}:8080/x`, false)).toBe(false);
  }
});

test("a public address of this computer is reached only by a name or an address that is listed", async () => {
  const own = { address: "8.8.4.4", family: "IPv4" };
  const interfaces = spyOn(os, "networkInterfaces").mockReturnValue({ eth0: [own] } as never);
  for (const host of ["8.8.4.4", "[::ffff:8.8.4.4]"])
    expect(await isReached(["*"], `http://${host}/`, true)).toBe(false);
  expect(await isReached(["*"], "http://8.8.8.8/", true)).toBe(true);
  const lookup = spyOn(dns, "lookup").mockResolvedValue([{ address: "8.8.4.4", family: 4 }] as never);
  expect(await isReached(["*"], "http://mine.example/", true)).toBe(false);
  expect(await isReached(["mine.example"], "http://mine.example/", false)).toBe(true);
  lookup.mockRestore();
  interfaces.mockRestore();
});

test("a name leads into the network only if it cannot be public, or if the address is listed too", async () => {
  const lookup = spyOn(dns, "lookup").mockResolvedValue([{ address: "10.0.0.5", family: 4 }] as never);
  const reaches = (site: string, ...more: string[]) => isReached([site, ...more], `http://${site}/`, true);
  for (const name of ["shop", "wiki.internal", "printer.local", "app.test", "nas.home.arpa"]) {
    expect(await reaches(name)).toBe(true);
    expect(await isReached([name], `http://${name}/`, false)).toBe(false);
    // Not listed by its name, so perhaps not known to whoever opened the room.
    expect(await isReached(["*"], `http://${name}/`, true)).toBe(false);
  }
  expect(await isReached(["*.internal"], "http://wiki.internal/", true)).toBe(false);
  for (const name of ["wiki.acme.example", "internal.example", "evil-internal.example"]) {
    expect(await reaches(name)).toBe(false);
    expect(await reaches(name, "10.0.0.5")).toBe(true);
  }
  lookup.mockRestore();
});

test.each([
  ["https://shop.example", "https://shop.example/a", true],
  ["https://shop.example", "http://shop.example/a", false],
  ["https://shop.example", "https://shop.example:444/a", false],
  ["https://shop.example", "https://cdn.shop.example/a", false],
  ["https://shop.example", "https://shop.example.evil.example/", false],
  ["shop.example", "http://shop.example/", true],
  ["shop.example", "https://SHOP.example./", true],
  ["*.shop.example", "https://a.b.shop.example/", true],
  ["*.shop.example", "https://shop.example/", true],
  ["*.shop.example", "https://evilshop.example/", false],
  ["*", "https://anything.example:8443/", true],
  ["*", "ftp://anything.example/", false],
  ["*", "file:///etc/passwd", false],
])("the entry %s allows %s: %p", (site, address, isAllowed) => {
  expect(new Allowlist([site]).allowsUrl(new URL(address))).toBe(isAllowed);
});

test.each(["%p is not a valid site", "", "http://", "https://*", "*:8443", "*.*", "https://*.shop.example"])(
  "%p is not a site",
  (entry) => {
    expect(() => new Allowlist([entry])).toThrow("Not a site");
  },
);
