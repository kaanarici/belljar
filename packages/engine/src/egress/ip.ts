// SPDX-License-Identifier: Apache-2.0

export function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const val = Number.parseInt(part, 10);
    if (val < 0 || val > 255) return null;
    nums.push(val);
  }
  const [n0, n1, n2, n3] = nums;
  if (n0 === undefined || n1 === undefined || n2 === undefined || n3 === undefined) return null;
  return [n0, n1, n2, n3];
}

function parseIpv6HextetSide(side: string, allowEmbeddedIpv4: boolean): number[] | null {
  if (side === "") return [];
  const parts = side.split(":");
  const hextets: number[] = [];
  for (const [i, part] of parts.entries()) {
    if (part.includes(".")) {
      if (!allowEmbeddedIpv4 || i !== parts.length - 1) return null;
      const v4 = parseIpv4Octets(part);
      if (!v4) return null;
      hextets.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

export function parseIpv6Bytes(rawIp: string): Uint8Array | null {
  const stripped = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!stripped) return null;
  const zoneIdx = stripped.indexOf("%");
  const ip = zoneIdx === -1 ? stripped : stripped.slice(0, zoneIdx);
  if (!ip?.includes(":")) return null;

  const halves = ip.split("::");
  if (halves.length > 2) return null;

  let hextets: number[];
  if (halves.length === 2) {
    const left = parseIpv6HextetSide(halves[0] ?? "", false);
    const right = parseIpv6HextetSide(halves[1] ?? "", true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseIpv6HextetSide(halves[0] ?? "", true);
    if (parsed?.length !== 8) return null;
    hextets = parsed;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const h = hextets[i] ?? 0;
    bytes[i * 2] = (h >> 8) & 0xff;
    bytes[i * 2 + 1] = h & 0xff;
  }
  return bytes;
}

function bytesAllZero(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function isPrivateOrReservedIpv4Octets(v4: [number, number, number, number]): boolean {
  const [a, b, c] = v4;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isPrivateOrReservedIpv6Bytes(b: Uint8Array): boolean {
  const b0 = b[0] ?? 0;
  const b1 = b[1] ?? 0;
  const b2 = b[2] ?? 0;
  const b3 = b[3] ?? 0;
  const b4 = b[4] ?? 0;
  const b5 = b[5] ?? 0;
  const b6 = b[6] ?? 0;
  const b7 = b[7] ?? 0;
  const b8 = b[8] ?? 0;
  const b9 = b[9] ?? 0;
  const b10 = b[10] ?? 0;
  const b11 = b[11] ?? 0;
  const b12 = b[12] ?? 0;
  const b13 = b[13] ?? 0;
  const b14 = b[14] ?? 0;
  const b15 = b[15] ?? 0;

  // Unspecified ::/128
  if (bytesAllZero(b, 0, 16)) return true;
  // Loopback ::1/128
  if (bytesAllZero(b, 0, 15) && b15 === 1) return true;
  // ULA fc00::/7
  if ((b0 & 0xfe) === 0xfc) return true;
  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if (b0 === 0xfe && ((b1 & 0xc0) === 0x80 || (b1 & 0xc0) === 0xc0)) return true;
  // Multicast ff00::/8
  if (b0 === 0xff) return true;

  // IPv4-mapped ::ffff:0:0/96
  if (bytesAllZero(b, 0, 10) && b10 === 0xff && b11 === 0xff) {
    return isPrivateOrReservedIpv4Octets([b12, b13, b14, b15]);
  }
  // IPv4-compatible ::/96 (deprecated)
  if (bytesAllZero(b, 0, 12)) {
    return isPrivateOrReservedIpv4Octets([b12, b13, b14, b15]);
  }
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (bytesAllZero(b, 0, 8) && b8 === 0xff && b9 === 0xff && b10 === 0 && b11 === 0) {
    return isPrivateOrReservedIpv4Octets([b12, b13, b14, b15]);
  }
  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b && bytesAllZero(b, 4, 12)) {
    return isPrivateOrReservedIpv4Octets([b12, b13, b14, b15]);
  }
  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b && b4 === 0x00 && b5 === 0x01) {
    return true;
  }
  // 6to4 2002::/16 (embeds IPv4 in bytes 2..5)
  if (b0 === 0x20 && b1 === 0x02) {
    return isPrivateOrReservedIpv4Octets([b2, b3, b4, b5]);
  }
  // Teredo 2001:0000::/32 (server IPv4 in bytes 4..7, inverted client IPv4 in bytes 12..15)
  if (b0 === 0x20 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) {
    const serverV4: [number, number, number, number] = [b4, b5, b6, b7];
    const clientV4: [number, number, number, number] = [b12 ^ 0xff, b13 ^ 0xff, b14 ^ 0xff, b15 ^ 0xff];
    return isPrivateOrReservedIpv4Octets(serverV4) || isPrivateOrReservedIpv4Octets(clientV4);
  }

  return false;
}

export function formatAuthorityHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function isLoopbackIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const v4 = parseIpv4Octets(ip);
  if (v4) return v4[0] === 127;

  const v6 = parseIpv6Bytes(ip);
  if (!v6) return false;
  if (bytesAllZero(v6, 0, 15) && v6[15] === 1) return true; // ::1
  if (bytesAllZero(v6, 0, 10) && v6[10] === 0xff && v6[11] === 0xff) {
    return v6[12] === 127; // ::ffff:127.0.0.0/104
  }
  if (bytesAllZero(v6, 0, 12)) {
    return v6[12] === 127; // ::127.0.0.0/104
  }
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const v4 = parseIpv4Octets(ip);
  if (v4) {
    return isPrivateOrReservedIpv4Octets(v4);
  }

  const v6 = parseIpv6Bytes(ip);
  if (v6) {
    return isPrivateOrReservedIpv6Bytes(v6);
  }

  // Fail closed on unparseable address strings.
  return true;
}
