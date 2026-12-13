import { parseIpv4Octets, parseIpv6Bytes } from "@belljar/engine/internal";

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

export const MAX_DNS_NAME_LENGTH = 253;
export const MAX_DNS_LABEL_LENGTH = 63;
const MAX_POINTER_HOPS = 16;
export const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/i;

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

export function encodeHeaderOnlyResponse(packet: Uint8Array, rcode: number): Uint8Array {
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
