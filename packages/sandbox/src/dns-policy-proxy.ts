// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { resolve4, resolve6 } from "node:dns/promises";
import net from "node:net";
import type { EgressPolicy } from "@belljar/contracts";
import { isLoopbackIp, isPrivateOrReservedIp } from "@belljar/engine";
import { hostMatchesPattern, parseIpv4Octets, parseIpv6Bytes } from "@belljar/engine/internal";

export const DNS_RCODE = {
  NOERROR: 0,
  FORMERR: 1,
  SERVFAIL: 2,
  NXDOMAIN: 3,
  NOTIMP: 4,
  REFUSED: 5,
} as const;

export const DNS_QTYPE = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  SVCB: 64,
  HTTPS: 65,
  ANY: 255,
} as const;

export const DNS_CLASS_IN = 1;

export interface ParsedDnsQuestion {
  readonly name: string;
  readonly qtype: number;
  readonly qclass: number;
  readonly wireEndOffset: number;
  readonly rawWire?: Uint8Array;
}

export interface ParsedDnsPacket {
  readonly id: number;
  readonly flags: number;
  readonly isResponse: boolean;
  readonly opcode: number;
  readonly rd: boolean;
  readonly rcode: number;
  readonly qdcount: number;
  readonly ancount: number;
  readonly nscount: number;
  readonly arcount: number;
  readonly questions: readonly ParsedDnsQuestion[];
}

export interface DnsAnswerRecord {
  readonly name: string;
  readonly type: number;
  readonly classCode?: number;
  readonly ttl: number;
  readonly address: string;
}

export interface DnsCnameRecord {
  readonly name: string;
  readonly target: string;
  readonly classCode: number;
  readonly ttl: number;
}

export interface ParsedDnsResponse extends ParsedDnsPacket {
  readonly answers: readonly DnsAnswerRecord[];
  readonly cnames: readonly DnsCnameRecord[];
}

export interface DnsPolicyDecision {
  readonly allowed: boolean;
  readonly normalizedName: string;
  readonly reason?: string;
}

export interface DnsResolverResult {
  readonly ips: readonly string[];
  readonly ttlSeconds?: number;
}

export type DnsResolver = (hostname: string, qtype: "A" | "AAAA") => Promise<DnsResolverResult>;

export interface DnsPolicyProxyStats {
  queriesReceived: number;
  queriesAllowed: number;
  queriesRefusedPolicy: number;
  queriesRefusedSsrf: number;
  queriesRefusedSealed: number;
  queriesNxdomain: number;
  queriesServfail: number;
  blockedPrivateIps: number;
  allowedIpsInserted: number;
}

export interface DnsPolicyProxyOptions {
  /** Gateway IP to bind (e.g. `10.200.<slot>.1`, or `127.0.0.1` for tests). */
  bindHost: string;
  /** UDP port to bind (default: `53`; pass `0` for an ephemeral port in tests). */
  port?: number;
  /** Egress policy (empty `{}` fails closed; set `allowPublicInternet: true` or `allowedHosts` / `allowedOrigins`). */
  policy?: EgressPolicy;
  /** Start sealed (returns REFUSED for every query until `unseal()` is called). */
  startSealed?: boolean;
  /** Minimum TTL (seconds) clamped onto answers and nftables sets (default: 30). */
  minTtlSeconds?: number;
  /** Maximum TTL (seconds) clamped onto answers and nftables sets (default: 300). */
  maxTtlSeconds?: number;
  /** Default TTL (seconds) when resolver omits TTL (default: 60). */
  defaultTtlSeconds?: number;
  /** Pluggable DNS resolver (defaults to `node:dns/promises` `resolve4`/`resolve6` or `upstreamDns`). */
  resolver?: DnsResolver;
  /** Optional upstream UDP DNS forwarder (used when `resolver` is not supplied). */
  upstreamDns?: { host: string; port?: number; timeoutMs?: number };
  /**
   * Atomic hook awaited BEFORE the DNS response is sent to the guest.
   * Must add the resolved public IPs to the per-VM `nftables` `@allowed_v4` / `@allowed_v6` timed sets.
   * If this callback throws, the proxy fails closed with `SERVFAIL` and never sends the answer IPs.
   */
  onAllowIps?: (ips: readonly string[], ttlSeconds: number) => Promise<void> | void;
  /**
   * Optional re-flush hook invoked if `seal()` or `close()` occurred while `onAllowIps` was in flight,
   * ensuring any address inserted mid-race is immediately evicted before returning `REFUSED`.
   */
  onSealedPostInsert?: () => Promise<void> | void;
}

const MAX_DNS_NAME_LENGTH = 253;
const MAX_DNS_LABEL_LENGTH = 63;
const MAX_POINTER_HOPS = 16;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/i;

/**
 * Decodes an RFC 1035 domain name starting at `offset`, supporting compression pointers
 * (`0xC0`) with strict cycle and bounds guards.
 */
export function decodeDnsName(
  packet: Uint8Array,
  offset: number,
): { name: string; nextOffset: number } | null {
  if (offset < 0 || offset >= packet.length) return null;

  const labels: string[] = [];
  let cursor = offset;
  let nextOffset = -1;
  let hops = 0;
  const visitedOffsets = new Set<number>();

  for (;;) {
    const len = packet[cursor];
    if (len === undefined) return null;

    if (len === 0) {
      if (nextOffset === -1) nextOffset = cursor + 1;
      break;
    }

    if ((len & 0xc0) === 0xc0) {
      const lowByte = packet[cursor + 1];
      if (lowByte === undefined) return null;
      const ptr = ((len & 0x3f) << 8) | lowByte;
      if (ptr < 12 || ptr >= packet.length || visitedOffsets.has(ptr)) return null;
      visitedOffsets.add(ptr);
      hops += 1;
      if (hops > MAX_POINTER_HOPS) return null;
      if (nextOffset === -1) nextOffset = cursor + 2;
      cursor = ptr;
      continue;
    }

    if ((len & 0xc0) !== 0) {
      // Reserved label type bits (01 or 10)
      return null;
    }

    if (len > MAX_DNS_LABEL_LENGTH || cursor + 1 + len > packet.length) {
      return null;
    }

    let label = "";
    for (let i = 0; i < len; i++) {
      const code = packet[cursor + 1 + i];
      if (code === undefined) return null;
      // Reject control characters, non-ASCII bytes, and embedded dots so decoded names
      // always round-trip cleanly through encodeDnsName() and fail closed with FORMERR.
      if (code < 0x20 || code >= 0x7f || code === 0x2e) {
        return null;
      }
      label += String.fromCharCode(code);
    }
    labels.push(label);
    cursor += 1 + len;

    const joinedLen = labels.reduce((sum, l) => sum + l.length, 0) + Math.max(0, labels.length - 1);
    if (joinedLen > MAX_DNS_NAME_LENGTH) return null;
  }

  return {
    name: labels.join("."),
    nextOffset: nextOffset === -1 ? cursor + 1 : nextOffset,
  };
}

function encodeDnsNameOrNull(rawName: string): Uint8Array | null {
  const trimmed = rawName.trim().replace(/\.+$/, "");
  if (!trimmed) return new Uint8Array([0]);

  const labels = trimmed.split(".");
  const bytes: number[] = [];
  for (const label of labels) {
    if (label.length === 0 || label.length > MAX_DNS_LABEL_LENGTH) return null;
    bytes.push(label.length);
    for (let i = 0; i < label.length; i++) {
      const code = label.charCodeAt(i);
      if (code < 0x20 || code >= 0x7f) return null;
      bytes.push(code);
    }
  }
  bytes.push(0);
  return Uint8Array.from(bytes);
}

/** Encodes a domain name into RFC 1035 wire labels terminated by a zero byte. */
export function encodeDnsName(rawName: string): Uint8Array {
  const encoded = encodeDnsNameOrNull(rawName);
  if (!encoded) {
    throw new Error(`Invalid DNS name "${rawName}"`);
  }
  return encoded;
}

/** Parses an RFC 1035 DNS packet header and question section. */
export function parseDnsQuery(packet: Uint8Array): ParsedDnsPacket | null {
  if (packet.length < 12) return null;
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const id = view.getUint16(0, false);
  const flags = view.getUint16(2, false);
  const qdcount = view.getUint16(4, false);
  const ancount = view.getUint16(6, false);
  const nscount = view.getUint16(8, false);
  const arcount = view.getUint16(10, false);

  if (qdcount > 1) return null;

  const questions: ParsedDnsQuestion[] = [];
  let offset = 12;
  for (let i = 0; i < qdcount; i++) {
    const startOffset = offset;
    const decoded = decodeDnsName(packet, offset);
    if (!decoded) return null;
    if (decoded.nextOffset + 4 > packet.length) return null;
    const qtype = view.getUint16(decoded.nextOffset, false);
    const qclass = view.getUint16(decoded.nextOffset + 2, false);
    offset = decoded.nextOffset + 4;
    questions.push({
      name: decoded.name,
      qtype,
      qclass,
      wireEndOffset: offset,
      rawWire: packet.slice(startOffset, offset),
    });
  }

  return {
    id,
    flags,
    isResponse: (flags & 0x8000) !== 0,
    opcode: (flags >> 11) & 0x0f,
    rd: (flags & 0x0100) !== 0,
    rcode: flags & 0x0f,
    qdcount,
    ancount,
    nscount,
    arcount,
    questions,
  };
}

/** Encodes a single-question RFC 1035 DNS query packet. */
export function encodeDnsQuery(params: {
  id: number;
  name: string;
  qtype: number;
  qclass?: number;
  rd?: boolean;
}): Uint8Array {
  const nameWire = encodeDnsName(params.name);
  const out = new Uint8Array(12 + nameWire.length + 4);
  const view = new DataView(out.buffer);
  view.setUint16(0, params.id & 0xffff, false);
  const flags = params.rd === false ? 0x0000 : 0x0100;
  view.setUint16(2, flags, false);
  view.setUint16(4, 1, false); // QDCOUNT
  view.setUint16(6, 0, false);
  view.setUint16(8, 0, false);
  view.setUint16(10, 0, false);
  out.set(nameWire, 12);
  const qOff = 12 + nameWire.length;
  view.setUint16(qOff, params.qtype & 0xffff, false);
  view.setUint16(qOff + 2, (params.qclass ?? DNS_CLASS_IN) & 0xffff, false);
  return out;
}

/** Encodes an RFC 1035 DNS response preserving transaction ID, opcode, and RD bit. */
export function encodeDnsResponse(
  query: ParsedDnsPacket,
  options: { rcode: number; answers?: readonly DnsAnswerRecord[] },
): Uint8Array {
  let effectiveRcode = options.rcode;
  let question = query.questions[0];
  let questionSection: Uint8Array | null = null;

  if (question) {
    if (question.rawWire) {
      questionSection = question.rawWire;
    } else {
      const nameWire = encodeDnsNameOrNull(question.name);
      if (nameWire) {
        questionSection = new Uint8Array(nameWire.length + 4);
        questionSection.set(nameWire, 0);
        const qView = new DataView(questionSection.buffer);
        qView.setUint16(nameWire.length, question.qtype & 0xffff, false);
        qView.setUint16(nameWire.length + 2, question.qclass & 0xffff, false);
      } else {
        question = undefined;
        effectiveRcode = DNS_RCODE.FORMERR;
      }
    }
  }

  const encodedAnswers: Uint8Array[] = [];
  if (effectiveRcode === options.rcode) {
    for (const ans of options.answers ?? []) {
      let rdata: Uint8Array | null = null;
      if (ans.type === DNS_QTYPE.A) {
        const octets = parseIpv4Octets(ans.address);
        rdata = octets ? Uint8Array.from(octets) : null;
      } else if (ans.type === DNS_QTYPE.AAAA) {
        rdata = parseIpv6Bytes(ans.address);
      } else if (ans.type === DNS_QTYPE.CNAME) {
        rdata = encodeDnsNameOrNull(ans.address);
      }
      if (!rdata) continue;

      // Use compression pointer 0xC00C when answer name matches QNAME at offset 12.
      const usePointer = question !== undefined && ans.name.toLowerCase() === question.name.toLowerCase();
      const nameBytes = usePointer ? Uint8Array.from([0xc0, 0x0c]) : encodeDnsNameOrNull(ans.name);
      if (!nameBytes) continue;

      const rr = new Uint8Array(nameBytes.length + 10 + rdata.length);
      const rrView = new DataView(rr.buffer);
      rr.set(nameBytes, 0);
      const metaOff = nameBytes.length;
      rrView.setUint16(metaOff, ans.type & 0xffff, false);
      rrView.setUint16(metaOff + 2, (ans.classCode ?? DNS_CLASS_IN) & 0xffff, false);
      rrView.setUint32(metaOff + 4, Math.max(0, Math.floor(ans.ttl)) >>> 0, false);
      rrView.setUint16(metaOff + 8, rdata.length, false);
      rr.set(rdata, metaOff + 10);
      encodedAnswers.push(rr);
    }
  }

  const qSectionLen = questionSection?.length ?? 0;
  const totalAnswerLen = encodedAnswers.reduce((sum, rr) => sum + rr.length, 0);
  const out = new Uint8Array(12 + qSectionLen + totalAnswerLen);
  const view = new DataView(out.buffer);

  view.setUint16(0, query.id & 0xffff, false);
  // QR=1 (0x8000), preserve OPCODE (bits 14..11) and RD (bit 8), set RA=1 (0x0080), set RCODE
  const flags =
    0x8000 | ((query.opcode & 0x0f) << 11) | (query.rd ? 0x0100 : 0) | 0x0080 | (effectiveRcode & 0x0f);
  view.setUint16(2, flags, false);
  view.setUint16(4, questionSection ? 1 : 0, false);
  view.setUint16(6, encodedAnswers.length, false);
  view.setUint16(8, 0, false);
  view.setUint16(10, 0, false);

  let cursor = 12;
  if (questionSection) {
    out.set(questionSection, cursor);
    cursor += questionSection.length;
  }

  for (const rr of encodedAnswers) {
    out.set(rr, cursor);
    cursor += rr.length;
  }

  return out;
}

function encodeHeaderOnlyResponse(packet: Uint8Array, rcode: number): Uint8Array {
  const id = ((packet[0] ?? 0) << 8) | (packet[1] ?? 0);
  const flags = ((packet[2] ?? 0) << 8) | (packet[3] ?? 0);
  return encodeDnsResponse(
    {
      id,
      flags,
      isResponse: false,
      opcode: (flags >> 11) & 0x0f,
      rd: (flags & 0x0100) !== 0,
      rcode: 0,
      qdcount: 0,
      ancount: 0,
      nscount: 0,
      arcount: 0,
      questions: [],
    },
    { rcode },
  );
}

/** Parses an RFC 1035 DNS response including A, AAAA, and CNAME answer records. */
export function parseDnsResponse(packet: Uint8Array): ParsedDnsResponse | null {
  const base = parseDnsQuery(packet);
  if (!base) return null;
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  let offset = base.questions[base.questions.length - 1]?.wireEndOffset ?? 12;

  const answers: DnsAnswerRecord[] = [];
  const cnames: DnsCnameRecord[] = [];
  for (let i = 0; i < base.ancount; i++) {
    const decoded = decodeDnsName(packet, offset);
    if (!decoded) return null;
    if (decoded.nextOffset + 10 > packet.length) return null;
    const type = view.getUint16(decoded.nextOffset, false);
    const classCode = view.getUint16(decoded.nextOffset + 2, false);
    const ttl = view.getUint32(decoded.nextOffset + 4, false);
    const rdlength = view.getUint16(decoded.nextOffset + 8, false);
    const rdataOffset = decoded.nextOffset + 10;
    if (rdataOffset + rdlength > packet.length) return null;

    if (type === DNS_QTYPE.A) {
      if (rdlength !== 4) return null;
      answers.push({
        name: decoded.name,
        type,
        classCode,
        ttl,
        address: `${packet[rdataOffset]}.${packet[rdataOffset + 1]}.${packet[rdataOffset + 2]}.${packet[rdataOffset + 3]}`,
      });
    } else if (type === DNS_QTYPE.AAAA) {
      if (rdlength !== 16) return null;
      const groups: string[] = [];
      for (let j = 0; j < 8; j++) {
        groups.push(view.getUint16(rdataOffset + j * 2, false).toString(16));
      }
      answers.push({
        name: decoded.name,
        type,
        classCode,
        ttl,
        address: groups.join(":"),
      });
    } else if (type === DNS_QTYPE.CNAME) {
      const target = decodeDnsName(packet, rdataOffset);
      if (!target || target.nextOffset !== rdataOffset + rdlength) return null;
      cnames.push({
        name: decoded.name,
        target: target.name,
        classCode,
        ttl,
      });
    }
    offset = rdataOffset + rdlength;
  }

  return { ...base, answers, cnames };
}

function isValidDnsHostname(hostname: string): boolean {
  if (!hostname || hostname.length > MAX_DNS_NAME_LENGTH) return false;
  // Reject raw IPv4 / IPv6 literals
  if (net.isIP(hostname) !== 0 || hostname.includes(":")) return false;
  if (/^\d+(?:\.\d+){0,3}$/.test(hostname)) return false;

  const labels = hostname.split(".");
  if (labels.length === 0) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > MAX_DNS_LABEL_LENGTH) return false;
    if (!DNS_LABEL_RE.test(label)) return false;
  }
  return true;
}

function isReservedDomainName(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "local" ||
    hostname.endsWith(".local") ||
    hostname === "internal" ||
    hostname.endsWith(".internal") ||
    hostname === "localdomain" ||
    hostname.endsWith(".localdomain") ||
    hostname === "home.arpa" ||
    hostname.endsWith(".home.arpa")
  );
}

function normalizeDnsName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function originMatchesHostname(rawOrigin: string, hostname: string): boolean {
  const trimmed = rawOrigin.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const originHost = parsed.hostname
      .replace(/^\[|\]$/g, "")
      .replace(/\.+$/, "")
      .toLowerCase();
    return originHost.length > 0 && originHost === hostname;
  } catch {
    return false;
  }
}

/**
 * Evaluates a queried DNS domain name against Belljar's `EgressPolicy` (`allowedHosts` /
 * `allowedOrigins` / `allowPublicInternet`), matching `HostEgressBroker` fail-closed semantics:
 * - Always rejects invalid names, raw IP literals, `localhost`, `.local`, `.internal`, `.localdomain`, `home.arpa`.
 * - Empty policy `{}` denies all resolution.
 * - Only `allowPublicInternet: true` or a matching `allowedHosts` / `allowedOrigins` rule permits resolution.
 */
export function evaluateDnsPolicy(rawQname: string, policy: EgressPolicy = {}): DnsPolicyDecision {
  const normalizedName = normalizeDnsName(rawQname);
  if (!isValidDnsHostname(normalizedName)) {
    return { allowed: false, normalizedName, reason: "invalid_or_ip_literal_qname" };
  }
  if (isReservedDomainName(normalizedName)) {
    return { allowed: false, normalizedName, reason: "reserved_domain_blocked" };
  }
  if (policy.allowPublicInternet === true) {
    return { allowed: true, normalizedName };
  }

  const matchesOrigin = (policy.allowedOrigins ?? []).some((origin) =>
    originMatchesHostname(origin, normalizedName),
  );
  const matchesHost = (policy.allowedHosts ?? []).some((pattern) =>
    hostMatchesPattern(normalizedName, pattern),
  );
  if (matchesOrigin || matchesHost) {
    return { allowed: true, normalizedName };
  }

  return {
    allowed: false,
    normalizedName,
    reason: policy.allowPublicInternet === false ? "public_internet_disabled" : "domain_not_allowed",
  };
}

function canonicalIpKey(rawAddr: string): string {
  const trimmed = rawAddr
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const v4 = parseIpv4Octets(trimmed);
  if (v4) return v4.join(".");
  const v6 = parseIpv6Bytes(trimmed);
  if (v6) {
    if (v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff) {
      return `${v6[12]}.${v6[13]}.${v6[14]}.${v6[15]}`;
    }
    return Buffer.from(v6).toString("hex");
  }
  return trimmed;
}

export type ValidatedUpstreamDnsResponse =
  | { readonly kind: "nxdomain" }
  | { readonly kind: "error"; readonly rcode: number }
  | { readonly kind: "ok"; readonly ips: readonly string[]; readonly ttlSeconds?: number };

/**
 * Strictly validates an upstream DNS response against the original query:
 * - Matching TxID, `QR === 1`, standard `OPCODE === 0`, `QDCOUNT >= 1`
 * - Exact matching QNAME (case-insensitive), QTYPE, and QCLASS (`IN`)
 * - All Answer records (`CNAME`, `A`, `AAAA`) must have `CLASS === IN` and belong to
 *   the queried name or a valid CNAME chain rooted at the queried name.
 *
 * Returns `null` when the packet is unrelated or forged so the caller ignores it
 * rather than settling the pending query.
 */
export function validateUpstreamDnsResponse(
  parsed: ParsedDnsResponse,
  expected: { txId: number; qname: string; qtype: number },
): ValidatedUpstreamDnsResponse | null {
  if (parsed.id !== expected.txId) return null;
  if (!parsed.isResponse) return null;
  if (parsed.opcode !== 0) return null;
  if (parsed.qdcount < 1 || parsed.questions.length < 1) return null;

  const expectedName = normalizeDnsName(expected.qname);
  const question = parsed.questions[0];
  if (!question) return null;
  if (normalizeDnsName(question.name) !== expectedName) return null;
  if (question.qtype !== expected.qtype) return null;
  if (question.qclass !== DNS_CLASS_IN) return null;

  if (parsed.rcode === DNS_RCODE.NXDOMAIN) {
    return { kind: "nxdomain" };
  }
  if (parsed.rcode !== DNS_RCODE.NOERROR) {
    return { kind: "error", rcode: parsed.rcode };
  }

  const validOwners = new Set<string>([expectedName]);
  const usedCnameTtls: number[] = [];

  for (const cname of parsed.cnames) {
    if (cname.classCode !== DNS_CLASS_IN) return null;
  }

  for (let pass = 0; pass < 16; pass++) {
    let progressed = false;
    for (const cname of parsed.cnames) {
      const owner = normalizeDnsName(cname.name);
      const target = normalizeDnsName(cname.target);
      if (validOwners.has(owner) && target.length > 0 && !validOwners.has(target)) {
        validOwners.add(target);
        if (cname.ttl > 0) usedCnameTtls.push(cname.ttl);
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  for (const cname of parsed.cnames) {
    if (!validOwners.has(normalizeDnsName(cname.name))) {
      return null;
    }
  }

  const matching: DnsAnswerRecord[] = [];
  for (const ans of parsed.answers) {
    if (ans.classCode !== DNS_CLASS_IN) return null;
    if (!validOwners.has(normalizeDnsName(ans.name))) return null;
    if (ans.type === expected.qtype) {
      matching.push(ans);
    }
  }

  let minTtl = Number.POSITIVE_INFINITY;
  for (const ans of matching) {
    if (ans.ttl > 0) minTtl = Math.min(minTtl, ans.ttl);
  }
  for (const cnameTtl of usedCnameTtls) {
    if (cnameTtl > 0) minTtl = Math.min(minTtl, cnameTtl);
  }

  return {
    kind: "ok",
    ips: matching.map((a) => a.address),
    ...(Number.isFinite(minTtl) ? { ttlSeconds: minTtl } : {}),
  };
}

/** Creates a hardened upstream UDP DNS forwarder resolver for `A` / `AAAA` records. */
export function createUpstreamUdpDnsResolver(host: string, port = 53, timeoutMs = 3_000): DnsResolver {
  return async (hostname: string, qtype: "A" | "AAAA"): Promise<DnsResolverResult> => {
    const qtypeCode = qtype === "AAAA" ? DNS_QTYPE.AAAA : DNS_QTYPE.A;
    let resolvedHost = host.trim();
    if (net.isIP(resolvedHost) === 0) {
      const ips = await resolve4(resolvedHost);
      const first = ips[0];
      if (!first) {
        throw new Error(`Unable to resolve upstream DNS host "${host}"`);
      }
      resolvedHost = first;
    }
    const expectedIp = canonicalIpKey(resolvedHost);
    const txId = randomBytes(2).readUInt16BE(0);
    const wire = encodeDnsQuery({ id: txId, name: hostname, qtype: qtypeCode, rd: true });

    return new Promise<DnsResolverResult>((resolvePromise, rejectPromise) => {
      let settled = false;
      let socketClosed = false;
      let clientSocket: Bun.udp.ConnectedSocket<"buffer"> | undefined;
      const closeSocket = (sock?: { close(): void }) => {
        if (socketClosed) return;
        const target = sock ?? clientSocket;
        if (!target) return;
        socketClosed = true;
        try {
          target.close();
        } catch {
          // ignore close errors during cleanup
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        closeSocket();
        rejectPromise(new Error(`Upstream DNS timeout for ${hostname} (${qtype})`));
      }, timeoutMs);
      timer.unref?.();

      void Bun.udpSocket({
        connect: { hostname: resolvedHost, port },
        socket: {
          data(sock, buf, senderPort, senderAddr) {
            if (settled) return;
            if (senderPort !== port || canonicalIpKey(senderAddr) !== expectedIp) {
              return;
            }
            const parsed = parseDnsResponse(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
            if (!parsed) return;
            const validated = validateUpstreamDnsResponse(parsed, {
              txId,
              qname: hostname,
              qtype: qtypeCode,
            });
            if (!validated) return;

            settled = true;
            clearTimeout(timer);
            closeSocket(sock);
            if (validated.kind === "nxdomain") {
              const err = new Error(`NXDOMAIN: ${hostname}`) as Error & { code?: string };
              err.code = "ENOTFOUND";
              rejectPromise(err);
              return;
            }
            if (validated.kind === "error") {
              rejectPromise(new Error(`Upstream DNS returned RCODE=${validated.rcode} for ${hostname}`));
              return;
            }
            resolvePromise({
              ips: validated.ips,
              ...(validated.ttlSeconds !== undefined ? { ttlSeconds: validated.ttlSeconds } : {}),
            });
          },
          error(sock, err) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            closeSocket(sock);
            rejectPromise(err);
          },
        },
      })
        .then((sock) => {
          if (settled) {
            closeSocket(sock);
            return;
          }
          clientSocket = sock;
          sock.send(wire);
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          closeSocket();
          rejectPromise(err);
        });
    });
  };
}

async function defaultNodeDnsResolver(hostname: string, qtype: "A" | "AAAA"): Promise<DnsResolverResult> {
  const records =
    qtype === "AAAA" ? await resolve6(hostname, { ttl: true }) : await resolve4(hostname, { ttl: true });
  const minTtl = records.reduce(
    (acc, rec) => (rec.ttl > 0 ? Math.min(acc, rec.ttl) : acc),
    Number.POSITIVE_INFINITY,
  );
  return {
    ips: records.map((r) => r.address),
    ...(Number.isFinite(minTtl) ? { ttlSeconds: minTtl } : {}),
  };
}

function extractErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

/**
 * Host-side per-VM RFC 1035 UDP DNS policy proxy.
 *
 * Enforces Belljar's `EgressPolicy`, strips/blocks every private, reserved, or loopback IP
 * (`isPrivateOrReservedIp` / `isLoopbackIp` from `@belljar/engine`), and awaits
 * `onAllowIps(publicIps, ttlSeconds)` atomically BEFORE sending the DNS reply to guest Chrome.
 */
export class DnsPolicyProxy {
  readonly bindHost: string;
  readonly port: number;
  private readonly socket: Bun.udp.Socket<"buffer">;
  private policy: EgressPolicy;
  private readonly minTtlSeconds: number;
  private readonly maxTtlSeconds: number;
  private readonly defaultTtlSeconds: number;
  private readonly resolver: DnsResolver;
  private readonly onAllowIps?: (ips: readonly string[], ttlSeconds: number) => Promise<void> | void;
  private readonly onSealedPostInsert?: () => Promise<void> | void;
  private sealed: boolean;
  private sealGeneration = 0;
  private closed = false;
  private readonly _stats: DnsPolicyProxyStats = {
    queriesReceived: 0,
    queriesAllowed: 0,
    queriesRefusedPolicy: 0,
    queriesRefusedSsrf: 0,
    queriesRefusedSealed: 0,
    queriesNxdomain: 0,
    queriesServfail: 0,
    blockedPrivateIps: 0,
    allowedIpsInserted: 0,
  };

  private constructor(socket: Bun.udp.Socket<"buffer">, options: DnsPolicyProxyOptions) {
    this.socket = socket;
    this.bindHost = socket.hostname;
    this.port = socket.port;
    this.policy = options.policy ?? {};
    this.minTtlSeconds = Math.max(1, Math.floor(options.minTtlSeconds ?? 30));
    this.maxTtlSeconds = Math.max(this.minTtlSeconds, Math.floor(options.maxTtlSeconds ?? 300));
    this.defaultTtlSeconds = Math.max(
      this.minTtlSeconds,
      Math.min(this.maxTtlSeconds, Math.floor(options.defaultTtlSeconds ?? 60)),
    );
    this.resolver =
      options.resolver ??
      (options.upstreamDns
        ? createUpstreamUdpDnsResolver(
            options.upstreamDns.host,
            options.upstreamDns.port ?? 53,
            options.upstreamDns.timeoutMs ?? 3_000,
          )
        : defaultNodeDnsResolver);
    this.onAllowIps = options.onAllowIps;
    this.onSealedPostInsert = options.onSealedPostInsert;
    this.sealed = Boolean(options.startSealed);
  }

  static async start(options: DnsPolicyProxyOptions): Promise<DnsPolicyProxy> {
    let proxyRef: DnsPolicyProxy | undefined;
    const socket = await Bun.udpSocket({
      hostname: options.bindHost,
      port: options.port ?? 53,
      socket: {
        data(_sock, buf, clientPort, clientAddress) {
          if (!proxyRef) return;
          const packet = new Uint8Array(buf.byteLength);
          packet.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
          void proxyRef.handleDatagram(packet, clientPort, clientAddress);
        },
        error() {
          // Swallow transient socket errors during teardown.
        },
      },
    });
    proxyRef = new DnsPolicyProxy(socket, options);
    return proxyRef;
  }

  get stats(): DnsPolicyProxyStats {
    return { ...this._stats };
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get generation(): number {
    return this.sealGeneration;
  }

  setPolicy(policy: EgressPolicy): void {
    this.policy = policy;
  }

  seal(): void {
    this.sealed = true;
    this.sealGeneration += 1;
  }

  unseal(): void {
    if (!this.closed) {
      this.sealGeneration += 1;
      this.sealed = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sealed = true;
    this.sealGeneration += 1;
    this.socket.close();
  }

  /**
   * Processes a single RFC 1035 query packet and returns the encoded response bytes.
   * Exposed for direct unit testing without UDP I/O as well as invoked by the UDP socket handler.
   */
  async processQueryPacket(packet: Uint8Array): Promise<Uint8Array | null> {
    if (packet.length < 12) return null;
    this._stats.queriesReceived += 1;

    const query = parseDnsQuery(packet);
    if (!query || query.isResponse || query.questions.length === 0) {
      return encodeHeaderOnlyResponse(packet, DNS_RCODE.FORMERR);
    }

    if (query.opcode !== 0) {
      return encodeDnsResponse(query, { rcode: DNS_RCODE.NOTIMP });
    }

    if (this.sealed || this.closed) {
      this._stats.queriesRefusedSealed += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    const question = query.questions[0];
    if (!question) {
      return encodeHeaderOnlyResponse(packet, DNS_RCODE.FORMERR);
    }
    if (question.qclass !== DNS_CLASS_IN) {
      this._stats.queriesRefusedPolicy += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    const decision = evaluateDnsPolicy(question.name, this.policy);
    if (!decision.allowed) {
      this._stats.queriesRefusedPolicy += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    if (question.qtype !== DNS_QTYPE.A && question.qtype !== DNS_QTYPE.AAAA) {
      // Allowed domain, unsupported RR type (e.g. HTTPS/SVCB): return NODATA so Chrome proceeds with A/AAAA.
      return encodeDnsResponse(query, { rcode: DNS_RCODE.NOERROR, answers: [] });
    }

    const gen = this.sealGeneration;
    const rrKind = question.qtype === DNS_QTYPE.AAAA ? "AAAA" : "A";
    let resolved: DnsResolverResult;
    try {
      resolved = await this.resolver(decision.normalizedName, rrKind);
    } catch (err) {
      if (this.sealed || this.closed || this.sealGeneration !== gen) {
        this._stats.queriesRefusedSealed += 1;
        return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
      }
      const code = extractErrorCode(err);
      if (code === "ENOTFOUND" || code === "NXDOMAIN") {
        this._stats.queriesNxdomain += 1;
        return encodeDnsResponse(query, { rcode: DNS_RCODE.NXDOMAIN });
      }
      if (code === "ENODATA") {
        return encodeDnsResponse(query, { rcode: DNS_RCODE.NOERROR, answers: [] });
      }
      this._stats.queriesServfail += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.SERVFAIL });
    }

    if (this.sealed || this.closed || this.sealGeneration !== gen) {
      this._stats.queriesRefusedSealed += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    const candidates = resolved.ips;
    if (candidates.length === 0) {
      return encodeDnsResponse(query, { rcode: DNS_RCODE.NOERROR, answers: [] });
    }

    const publicIps: string[] = [];
    for (const rawIp of candidates) {
      const ip = rawIp.trim();
      const expectedFamily = rrKind === "AAAA" ? 6 : 4;
      if (net.isIP(ip) !== expectedFamily) {
        this._stats.blockedPrivateIps += 1;
        continue;
      }
      if (isPrivateOrReservedIp(ip) || isLoopbackIp(ip)) {
        this._stats.blockedPrivateIps += 1;
        continue;
      }
      publicIps.push(ip);
    }

    if (publicIps.length === 0) {
      // Every resolved IP was private, reserved, or loopback -> SSRF blocked!
      this._stats.queriesRefusedSsrf += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    const rawTtl =
      resolved.ttlSeconds !== undefined && Number.isFinite(resolved.ttlSeconds)
        ? Math.floor(resolved.ttlSeconds)
        : this.defaultTtlSeconds;
    const ttlSeconds = Math.max(this.minTtlSeconds, Math.min(this.maxTtlSeconds, rawTtl));

    // Fence check BEFORE inserting into nftables sets: if sealed/cycled during resolution, refuse without inserting.
    if (this.sealed || this.closed || this.sealGeneration !== gen) {
      this._stats.queriesRefusedSealed += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    // CRITICAL: atomically populate nftables @allowed_v4/@allowed_v6 BEFORE replying to guest Chrome!
    if (this.onAllowIps) {
      try {
        await this.onAllowIps(publicIps, ttlSeconds);
      } catch {
        if (this.sealed || this.closed || this.sealGeneration !== gen) {
          this._stats.queriesRefusedSealed += 1;
          return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
        }
        this._stats.queriesServfail += 1;
        return encodeDnsResponse(query, { rcode: DNS_RCODE.SERVFAIL });
      }
    }

    // Fence check RIGHT AFTER onAllowIps: if sealed mid-flight, trigger immediate re-flush and return REFUSED!
    if (this.sealed || this.closed || this.sealGeneration !== gen) {
      if (this.onSealedPostInsert) {
        try {
          await this.onSealedPostInsert();
        } catch {
          // best-effort re-flush; seal_gate drop remains enforced at priority -10
        }
      }
      this._stats.queriesRefusedSealed += 1;
      return encodeDnsResponse(query, { rcode: DNS_RCODE.REFUSED });
    }

    this._stats.queriesAllowed += 1;
    this._stats.allowedIpsInserted += publicIps.length;
    const answers: DnsAnswerRecord[] = publicIps.map((ip) => ({
      name: question.name,
      type: question.qtype,
      classCode: DNS_CLASS_IN,
      ttl: ttlSeconds,
      address: ip,
    }));
    return encodeDnsResponse(query, { rcode: DNS_RCODE.NOERROR, answers });
  }

  private async handleDatagram(packet: Uint8Array, clientPort: number, clientAddress: string): Promise<void> {
    let reply: Uint8Array | null = null;
    try {
      reply = await this.processQueryPacket(packet);
    } catch {
      if (packet.length >= 12) {
        reply = encodeHeaderOnlyResponse(packet, DNS_RCODE.FORMERR);
      }
    }
    if (!reply || this.closed) return;
    try {
      this.socket.send(reply, clientPort, clientAddress);
    } catch {
      // ignore send errors during teardown
    }
  }
}
