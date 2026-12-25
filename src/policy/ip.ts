// SPDX-License-Identifier: Apache-2.0
// Which addresses are public. Everything that opens a connection checks each resolved address here.
import { BlockList, isIP, isIPv4 } from "node:net";

/** Returns a function that says whether an address is in one of these ranges, or is one of these addresses. */
export function addresses(...ranges: readonly string[]): (ip: string) => boolean {
  const list = new BlockList();
  for (const range of ranges) {
    const [start = "", bits = isIPv4(range) ? 32 : 128] = range.split("/");
    list.addSubnet(start, Number(bits), isIPv4(start) ? "ipv4" : "ipv6");
  }
  // BlockList checks an IPv4-mapped IPv6 address against the IPv4 ranges.
  return (ip) => list.check(ip, isIPv4(ip) ? "ipv4" : "ipv6");
}

const loopback = addresses("127.0.0.0/8", "::1/128");
const reserved = addresses(
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "168.63.129.16/32", // Azure's host agent, on a public address
  "169.254.0.0/16", // link-local, cloud metadata
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/3", // multicast and above
  "::/96", // unspecified, loopback, IPv4-compatible
  "::ffff:0:0:0/96",
  "64:ff9b:1::/48",
  "2001::/32", // Teredo
  "2002::/16", // 6to4
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
);

/** Strips the brackets and the zone from a URL host. */
const bare = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "");

/** The 4 or 16 bytes of an address literal; undefined for a name. */
export function ipBytes(raw: string): Uint8Array | undefined {
  const ip = bare(raw);
  if (isIPv4(ip)) return Uint8Array.from(ip.split("."), Number);
  if (!isIP(ip)) return undefined;
  // URL normalizes the address: hex groups only, at most one `::`.
  const sides = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const [head = [], tail = []] = sides.map((side) => (side ? side.split(":") : []));
  const zeros = Array<string>(8 - head.length - tail.length).fill("0");
  const groups = [...head, ...zeros, ...tail].map((group) => Number.parseInt(group, 16));
  return Uint8Array.from(groups.flatMap((group) => [group >> 8, group & 0xff]));
}

const isIpLiteral = (host: string): boolean => isIP(bare(host)) !== 0;
export const isLoopbackIp = (raw: string): boolean => isIpLiteral(raw) && loopback(bare(raw));
/** `localhost`, any name under it, or a loopback address. */
export const isLoopbackHost = (host: string): boolean =>
  /^(?:.+\.)?localhost\.?$/i.test(host.trim()) || isLoopbackIp(host.replace(/\.$/, ""));

/** Whether only a network's own DNS can answer for this name: a public one of this kind is never registered. */
export const isInternalName = (host: string): boolean =>
  /^[^.:]+$|\.(?:internal|local|test|home\.arpa)$/.test(host);

/** True for every address that is not public, and for text that is not an address at all. */
export function isPrivateOrReservedIp(raw: string): boolean {
  const bytes = ipBytes(raw);
  if (!bytes) return true;
  // NAT64 (64:ff9b::/96) carries the real IPv4 target in its last four bytes.
  const isNat64 = Buffer.from(bytes.subarray(0, 12)).toString("hex") === "0064ff9b0000000000000000";
  return reserved(isNat64 ? bytes.subarray(12).join(".") : bare(raw));
}
