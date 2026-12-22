// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import net from "node:net";

export interface TlsClientHelloInfo {
  ja4: string;
  sni: string | null;
  alpnOffered: string[];
  extensions: string[];
  supportedGroups: string[];
  signatureAlgorithms: string[];
}

/** Reads length-prefixed TLS structures; anything truncated throws. */
class Reader {
  constructor(
    private readonly bytes: Buffer,
    private at = 0,
    private readonly end = bytes.length,
  ) {}

  get done(): boolean {
    return this.at >= this.end;
  }

  take(length: number): Buffer {
    if (this.at + length > this.end) throw new RangeError("truncated ClientHello");
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }

  uint(size: number): number {
    return this.take(size).readUIntBE(0, size);
  }

  block(lengthSize: number): Reader {
    const length = this.uint(lengthSize);
    const start = this.at;
    this.take(length);
    return new Reader(this.bytes, start, this.at);
  }

  text(lengthSize: number): string {
    return this.take(this.uint(lengthSize)).toString("latin1");
  }

  /** The remaining 16-bit values, without the random GREASE ones Chrome mixes in. */
  codes(): number[] {
    const out: number[] = [];
    while (!this.done) out.push(this.uint(2));
    return out.filter((code) => !isGrease(code));
  }
}

const isGrease = (value: number) => (value & 0x0f0f) === 0x0a0a && value >> 8 === (value & 0xff);
const hex4 = (value: number) => value.toString(16).padStart(4, "0");
const sha12 = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);
const count2 = (values: readonly unknown[]) => String(Math.min(99, values.length)).padStart(2, "0");
const sortedHex = (values: readonly number[]) => [...values].sort((a, b) => a - b).map(hex4);

const TLS_VERSION_CODES: Record<number, string> = { 772: "13", 771: "12", 770: "11", 769: "10" };

/** Parses a ClientHello record and computes its JA4 fingerprint; null for anything else. */
export function parseTlsClientHello(buffer: Buffer): TlsClientHelloInfo | null {
  try {
    const record = new Reader(buffer);
    if (record.uint(1) !== 0x16) return null;
    record.take(2);
    const handshake = record.block(2);
    if (handshake.uint(1) !== 1) return null;
    const hello = handshake.block(3);
    let version = hello.uint(2);
    hello.take(32);
    hello.block(1);
    const ciphers = hello.block(2).codes();
    hello.block(1);

    const types: number[] = [];
    const alpnOffered: string[] = [];
    let sni: string | null = null;
    let groups: number[] = [];
    let signatures: number[] = [];
    const extensions = hello.block(2);
    while (!extensions.done) {
      const type = extensions.uint(2);
      const body = extensions.block(2);
      if (isGrease(type)) continue;
      types.push(type);
      if (type === 0x00 && !body.done) {
        const names = body.block(2);
        while (!names.done) {
          const isHostName = names.uint(1) === 0;
          const name = names.text(2);
          if (isHostName) sni = name;
        }
      } else if (type === 0x10) {
        const protocols = body.block(2);
        while (!protocols.done) alpnOffered.push(protocols.text(1));
      } else if (type === 0x2b) version = Math.max(version, ...body.block(1).codes());
      else if (type === 0x0a) groups = body.block(2).codes();
      else if (type === 0x0d) signatures = body.block(2).codes();
    }

    const alpn = alpnOffered[0] ?? "";
    const signatureAlgorithms = signatures.map(hex4);
    const hashed = sortedHex(types.filter((type) => type !== 0x00 && type !== 0x10)).join(",");
    const ja4 = [
      `t${TLS_VERSION_CODES[version] ?? "00"}${sni && !net.isIP(sni) ? "d" : "i"}${count2(ciphers)}${count2(types)}${alpn ? `${alpn.at(0)}${alpn.at(-1)}` : "00"}`,
      sha12(sortedHex(ciphers).join(",")),
      sha12(signatures.length ? `${hashed}_${signatureAlgorithms.join(",")}` : hashed),
    ].join("_");
    return {
      ja4,
      sni,
      alpnOffered,
      extensions: types.map(hex4),
      supportedGroups: groups.map(hex4),
      signatureAlgorithms,
    };
  } catch {
    return null;
  }
}
