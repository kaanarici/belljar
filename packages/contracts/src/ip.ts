// SPDX-License-Identifier: Apache-2.0
// Which addresses are public. Whatever dials out asks here about every resolved address.
import { BlockList, isIP, isIPv4 } from "node:net";

function addresses(...ranges: readonly string[]): (ip: string) => boolean {
  const list = new BlockList();
  for (const range of ranges) {
    const [start = "", bits] = range.split("/");
    list.addSubnet(start, Number(bits), isIPv4(start) ? "ipv4" : "ipv6");
  }
  // An IPv4-mapped IPv6 address is held against the IPv4 ranges.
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

/** Drops the brackets and zone of a URL host. */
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
  // A URL host is the canonical form: hex groups only, at most one `::`.
  const sides = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const [head = [], tail = []] = sides.map((side) => (side ? side.split(":") : []));
  const zeros = Array<string>(8 - head.length - tail.length).fill("0");
  const groups = [...head, ...zeros, ...tail].map((group) => Number.parseInt(group, 16));
  return Uint8Array.from(groups.flatMap((group) => [group >> 8, group & 0xff]));
}

export const isIpLiteral = (host: string): boolean => isIP(bare(host)) !== 0;
export const isLoopbackIp = (raw: string): boolean => isIpLiteral(raw) && loopback(bare(raw));
/** `localhost`, or a loopback address literal. */
export const isLoopbackHost = (host: string): boolean =>
  /^localhost\.?$/i.test(host.trim()) || isLoopbackIp(host.replace(/\.$/, ""));

/** True for everything that is not a public address, and for text that is no address at all. */
export function isPrivateOrReservedIp(raw: string): boolean {
  const bytes = ipBytes(raw);
  if (!bytes) return true;
  // NAT64 (64:ff9b::/96) carries the real IPv4 target in its last four bytes.
  const isNat64 = Buffer.from(bytes.subarray(0, 12)).toString("hex") === "0064ff9b0000000000000000";
  return reserved(isNat64 ? bytes.subarray(12).join(".") : bare(raw));
}

export const formatAuthorityHost = (host: string): string =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
