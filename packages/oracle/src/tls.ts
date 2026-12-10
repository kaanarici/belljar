import { createHash } from "node:crypto";
import net from "node:net";

export interface TlsClientHelloInfo {
  protocol: string;
  ja4: string;
  sni: string | null;
  alpnOffered: string[];
  cipherCount: number;
  extensionCount: number;
  ciphers: string[];
  extensions: string[];
  supportedGroups: string[];
  signatureAlgorithms: string[];
}

const isGrease = (value: number) => (value & 0x0f0f) === 0x0a0a && value >> 8 === (value & 0xff);
const hex4 = (value: number) => value.toString(16).padStart(4, "0");
const sha12 = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);

const TLS_VERSION_CODES: Record<number, string> = {
  772: "13",
  771: "12",
  770: "11",
  769: "10",
  768: "s3",
};

export function parseTlsClientHello(buffer: Buffer): TlsClientHelloInfo | null {
  try {
    if (buffer.length < 44 || buffer[0] !== 0x16) return null;
    const recordLen = buffer.readUInt16BE(3);
    if (recordLen < 4 || buffer.length < 5 + recordLen) return null;
    const recordEnd = 5 + recordLen;

    if (buffer[5] !== 0x01) return null;
    const handshakeLen = buffer.readUIntBE(6, 3);
    const handshakeEnd = 9 + handshakeLen;
    if (handshakeLen < 38 || handshakeEnd > recordEnd) return null;

    let offset = 9;
    let maxVersion = buffer.readUInt16BE(offset);
    offset += 2 + 32; // version + random
    if (offset >= handshakeEnd) return null;
    const sessionLen = buffer.readUInt8(offset);
    offset += 1 + sessionLen;
    if (offset + 2 > handshakeEnd) return null;

    const cipherLen = buffer.readUInt16BE(offset);
    offset += 2;
    if (cipherLen === 0 || cipherLen % 2 !== 0 || offset + cipherLen > handshakeEnd) return null;
    const ciphers: number[] = [];
    for (const end = offset + cipherLen; offset < end; offset += 2) {
      const suite = buffer.readUInt16BE(offset);
      if (!isGrease(suite)) ciphers.push(suite);
    }

    if (offset >= handshakeEnd) return null;
    const compLen = buffer.readUInt8(offset);
    offset += 1 + compLen;
    if (compLen === 0 || offset + 2 > handshakeEnd) return null;

    const extTotalLen = buffer.readUInt16BE(offset);
    offset += 2;
    const extEnd = offset + extTotalLen;
    if (extEnd > handshakeEnd) return null;

    const extensions: number[] = [];
    const alpnOffered: string[] = [];
    const supportedGroups: number[] = [];
    const signatureAlgorithms: number[] = [];
    let sni: string | null = null;

    while (offset < extEnd) {
      if (offset + 4 > extEnd) return null;
      const extType = buffer.readUInt16BE(offset);
      const extLen = buffer.readUInt16BE(offset + 2);
      const dataStart = offset + 4;
      const dataEnd = dataStart + extLen;
      if (dataEnd > extEnd) return null;
      offset = dataEnd;
      if (isGrease(extType)) continue;
      extensions.push(extType);

      if (extType === 0x0000 && extLen > 0) {
        if (dataStart + 2 > dataEnd) return null;
        const listLen = buffer.readUInt16BE(dataStart);
        const listEnd = dataStart + 2 + listLen;
        if (listEnd > dataEnd) return null;
        for (let cursor = dataStart + 2; cursor < listEnd; ) {
          if (cursor + 3 > listEnd) return null;
          const nameType = buffer.readUInt8(cursor);
          const nameLen = buffer.readUInt16BE(cursor + 1);
          if (cursor + 3 + nameLen > listEnd) return null;
          if (nameType === 0) {
            sni = buffer.subarray(cursor + 3, cursor + 3 + nameLen).toString("latin1");
          }
          cursor += 3 + nameLen;
        }
      } else if (extType === 0x0010) {
        if (dataStart + 2 > dataEnd) return null;
        const listLen = buffer.readUInt16BE(dataStart);
        const listEnd = dataStart + 2 + listLen;
        if (listEnd !== dataEnd) return null;
        let cursor = dataStart + 2;
        while (cursor < listEnd) {
          const protoLen = buffer.readUInt8(cursor);
          if (protoLen === 0 || cursor + 1 + protoLen > listEnd) return null;
          alpnOffered.push(buffer.subarray(cursor + 1, cursor + 1 + protoLen).toString("latin1"));
          cursor += 1 + protoLen;
        }
      } else if (extType === 0x002b) {
        if (dataStart + 1 > dataEnd) return null;
        const listLen = buffer.readUInt8(dataStart);
        const listEnd = dataStart + 1 + listLen;
        if (listLen % 2 !== 0 || listEnd !== dataEnd) return null;
        for (let cursor = dataStart + 1; cursor < listEnd; cursor += 2) {
          const version = buffer.readUInt16BE(cursor);
          if (!isGrease(version) && version > maxVersion) maxVersion = version;
        }
      } else if (extType === 0x000a) {
        if (dataStart + 2 > dataEnd) return null;
        const listLen = buffer.readUInt16BE(dataStart);
        const listEnd = dataStart + 2 + listLen;
        if (listLen % 2 !== 0 || listEnd !== dataEnd) return null;
        for (let cursor = dataStart + 2; cursor < listEnd; cursor += 2) {
          const group = buffer.readUInt16BE(cursor);
          if (!isGrease(group)) supportedGroups.push(group);
        }
      } else if (extType === 0x000d) {
        if (dataStart + 2 > dataEnd) return null;
        const listLen = buffer.readUInt16BE(dataStart);
        const listEnd = dataStart + 2 + listLen;
        if (listLen % 2 !== 0 || listEnd !== dataEnd) return null;
        for (let cursor = dataStart + 2; cursor < listEnd; cursor += 2) {
          const sig = buffer.readUInt16BE(cursor);
          if (!isGrease(sig)) signatureAlgorithms.push(sig);
        }
      }
    }

    const verCode = TLS_VERSION_CODES[maxVersion] ?? "00";
    const sniFlag = sni && !net.isIP(sni) ? "d" : "i";
    const firstAlpn = alpnOffered[0] ?? "";
    const alpnCode = firstAlpn.length >= 2 ? `${firstAlpn[0]}${firstAlpn[firstAlpn.length - 1]}` : "00";
    const cipherCount = Math.min(99, ciphers.length).toString().padStart(2, "0");
    const extCount = Math.min(99, extensions.length).toString().padStart(2, "0");
    const ja4a = `t${verCode}${sniFlag}${cipherCount}${extCount}${alpnCode}`;
    const sortedCiphers = [...ciphers].sort((a, b) => a - b).map(hex4);
    const ja4b = sortedCiphers.length ? sha12(sortedCiphers.join(",")) : "000000000000";
    const filteredExts = extensions
      .filter((ext) => ext !== 0x0000 && ext !== 0x0010)
      .sort((a, b) => a - b)
      .map(hex4);
    const sigHex = signatureAlgorithms.map(hex4);
    const ja4cInput = sigHex.length
      ? `${filteredExts.join(",")}_${sigHex.join(",")}`
      : filteredExts.join(",");
    const ja4c = filteredExts.length ? sha12(ja4cInput) : "000000000000";

    return {
      protocol: verCode === "13" ? "TLSv1.3" : verCode === "12" ? "TLSv1.2" : `0x${hex4(maxVersion)}`,
      ja4: `${ja4a}_${ja4b}_${ja4c}`,
      sni,
      alpnOffered,
      cipherCount: ciphers.length,
      extensionCount: extensions.length,
      ciphers: ciphers.map(hex4),
      extensions: extensions.map(hex4),
      supportedGroups: supportedGroups.map(hex4),
      signatureAlgorithms: sigHex,
    };
  } catch {
    return null;
  }
}
