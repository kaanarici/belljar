// SPDX-License-Identifier: Apache-2.0

/**
 * Minimal RFC 7049 / Chromium crdtp::cbor codec for Chrome DevTools Protocol pipes.
 *
 * Chrome's `--remote-debugging-pipe=cbor` frames every top-level message as a CBOR
 * tag 24 (0xD8 0x18) followed by a 4-byte-length byte string (0x5A <u32be>) whose
 * body is an indefinite-length map (0xBF ... 0xFF). Nested `result`/`params` maps
 * may themselves be wrapped in tag 24 envelopes.
 */

const TAG_CBOR_ENVELOPE_HI = 0xd8;
const TAG_CBOR_ENVELOPE_LO = 0x18;
const BYTES_UINT32_HEADER = 0x5a;
const MAP_INDEF_START = 0xbf;
const ARRAY_INDEF_START = 0x9f;
const INDEF_BREAK = 0xff;

function pushUintHeader(out: number[], major: number, val: number): void {
  const base = major << 5;
  if (val < 24) {
    out.push(base | val);
  } else if (val < 0x100) {
    out.push(base | 24, val);
  } else if (val < 0x10000) {
    out.push(base | 25, (val >>> 8) & 0xff, val & 0xff);
  } else if (val < 0x100000000) {
    out.push(base | 26, (val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
  } else {
    const hi = Math.floor(val / 0x100000000);
    const lo = val >>> 0;
    out.push(
      base | 27,
      (hi >>> 24) & 0xff,
      (hi >>> 16) & 0xff,
      (hi >>> 8) & 0xff,
      hi & 0xff,
      (lo >>> 24) & 0xff,
      (lo >>> 16) & 0xff,
      (lo >>> 8) & 0xff,
      lo & 0xff,
    );
  }
}

function encodeValueInto(out: number[], value: unknown): void {
  if (value === null || value === undefined) {
    out.push(0xf6);
    return;
  }
  if (typeof value === "boolean") {
    out.push(value ? 0xf5 : 0xf4);
    return;
  }
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff) {
      if (value >= 0) {
        pushUintHeader(out, 0, value);
      } else {
        pushUintHeader(out, 1, -1 - value);
      }
      return;
    }
    const fbuf = Buffer.allocUnsafe(9);
    fbuf[0] = 0xfb;
    fbuf.writeDoubleBE(value, 1);
    for (let i = 0; i < 9; i++) out.push(fbuf[i] ?? 0);
    return;
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    pushUintHeader(out, 3, bytes.length);
    for (let i = 0; i < bytes.length; i++) out.push(bytes[i] ?? 0);
    return;
  }
  if (value instanceof Uint8Array) {
    pushUintHeader(out, 2, value.length);
    for (let i = 0; i < value.length; i++) out.push(value[i] ?? 0);
    return;
  }
  if (Array.isArray(value)) {
    out.push(ARRAY_INDEF_START);
    for (const item of value) encodeValueInto(out, item);
    out.push(INDEF_BREAK);
    return;
  }
  if (typeof value === "object") {
    out.push(MAP_INDEF_START);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      encodeValueInto(out, k);
      encodeValueInto(out, v);
    }
    out.push(INDEF_BREAK);
    return;
  }
  out.push(0xf6);
}

function encodeEnvelopeInto(out: number[], value: unknown): void {
  const body: number[] = [];
  encodeValueInto(body, value);
  out.push(
    TAG_CBOR_ENVELOPE_HI,
    TAG_CBOR_ENVELOPE_LO,
    BYTES_UINT32_HEADER,
    (body.length >>> 24) & 0xff,
    (body.length >>> 16) & 0xff,
    (body.length >>> 8) & 0xff,
    body.length & 0xff,
  );
  for (let i = 0; i < body.length; i++) {
    out.push(body[i] ?? 0);
  }
}

/**
 * Encode a CDP message object into Chromium's framed crdtp::cbor envelope.
 * Chromium crdtp requires the top-level `params` value (if present) to be wrapped
 * in an inner tag-24 envelope (0xD8 0x18 0x5A <u32be> <map>).
 */
export function encodeCdpCbor(message: Record<string, unknown>): Buffer {
  const body: number[] = [MAP_INDEF_START];
  for (const [k, v] of Object.entries(message)) {
    if (v === undefined) continue;
    encodeValueInto(body, k);
    if (k === "params" && v && typeof v === "object" && !Array.isArray(v)) {
      encodeEnvelopeInto(body, v);
    } else {
      encodeValueInto(body, v);
    }
  }
  body.push(INDEF_BREAK);

  const out = Buffer.allocUnsafe(7 + body.length);
  out[0] = TAG_CBOR_ENVELOPE_HI;
  out[1] = TAG_CBOR_ENVELOPE_LO;
  out[2] = BYTES_UINT32_HEADER;
  out.writeUInt32BE(body.length, 3);
  for (let i = 0; i < body.length; i++) {
    out[7 + i] = body[i] ?? 0;
  }
  return out;
}

class CborReader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  private readByte(): number {
    if (this.pos >= this.buf.length) {
      throw new Error(`CBOR unexpected EOF at offset ${this.pos}`);
    }
    const b = this.buf[this.pos] ?? 0;
    this.pos += 1;
    return b;
  }

  private readArg(info: number): number {
    if (info < 24) return info;
    if (info === 24) return this.readByte();
    if (info === 25) {
      const b0 = this.readByte();
      const b1 = this.readByte();
      return (b0 << 8) | b1;
    }
    if (info === 26) {
      const b0 = this.readByte();
      const b1 = this.readByte();
      const b2 = this.readByte();
      const b3 = this.readByte();
      return ((b0 << 24) >>> 0) + (b1 << 16) + (b2 << 8) + b3;
    }
    if (info === 27) {
      let hi = 0;
      for (let i = 0; i < 4; i++) hi = hi * 256 + this.readByte();
      let lo = 0;
      for (let i = 0; i < 4; i++) lo = lo * 256 + this.readByte();
      return hi * 0x100000000 + lo;
    }
    throw new Error(`Unsupported CBOR additional info ${info}`);
  }

  readValue(): unknown {
    const initial = this.readByte();
    const major = initial >>> 5;
    const info = initial & 0x1f;

    if (major === 0) return this.readArg(info);
    if (major === 1) return -1 - this.readArg(info);
    if (major === 2) {
      if (info === 31) {
        const chunks: Uint8Array[] = [];
        while (this.pos < this.buf.length && this.buf[this.pos] !== INDEF_BREAK) {
          const chunk = this.readValue();
          if (chunk instanceof Uint8Array) chunks.push(chunk);
        }
        this.readByte();
        return Buffer.concat(chunks);
      }
      const len = this.readArg(info);
      const slice = this.buf.subarray(this.pos, this.pos + len);
      this.pos += len;
      return slice;
    }
    if (major === 3) {
      if (info === 31) {
        let s = "";
        while (this.pos < this.buf.length && this.buf[this.pos] !== INDEF_BREAK) {
          s += String(this.readValue());
        }
        this.readByte();
        return s;
      }
      const len = this.readArg(info);
      const slice = this.buf.subarray(this.pos, this.pos + len);
      this.pos += len;
      return Buffer.from(slice).toString("utf8");
    }
    if (major === 4) {
      const arr: unknown[] = [];
      if (info === 31) {
        while (this.pos < this.buf.length && this.buf[this.pos] !== INDEF_BREAK) {
          arr.push(this.readValue());
        }
        this.readByte();
        return arr;
      }
      const len = this.readArg(info);
      for (let i = 0; i < len; i++) arr.push(this.readValue());
      return arr;
    }
    if (major === 5) {
      const obj: Record<string, unknown> = {};
      if (info === 31) {
        while (this.pos < this.buf.length && this.buf[this.pos] !== INDEF_BREAK) {
          const key = String(this.readValue());
          obj[key] = this.readValue();
        }
        this.readByte();
        return obj;
      }
      const len = this.readArg(info);
      for (let i = 0; i < len; i++) {
        const key = String(this.readValue());
        obj[key] = this.readValue();
      }
      return obj;
    }
    if (major === 6) {
      const tag = this.readArg(info);
      const inner = this.readValue();
      if (tag === 24 && inner instanceof Uint8Array) {
        return new CborReader(inner).readValue();
      }
      return inner;
    }
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22 || info === 23) return null;
      if (info === 25) {
        const b0 = this.readByte();
        const b1 = this.readByte();
        const half = (b0 << 8) | b1;
        const sign = half & 0x8000 ? -1 : 1;
        const exp = (half >>> 10) & 0x1f;
        const frac = half & 0x3ff;
        if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
        if (exp === 31) return frac === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
        return sign * 2 ** (exp - 15) * (1 + frac / 1024);
      }
      if (info === 26) {
        const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
        this.pos += 4;
        return view.getFloat32(0, false);
      }
      if (info === 27) {
        const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
        this.pos += 8;
        return view.getFloat64(0, false);
      }
      return null;
    }
    throw new Error(`Unsupported CBOR major type ${major}`);
  }
}

/** Decode a Chromium crdtp::cbor CDP message buffer into a plain JS object. */
export function decodeCdpCbor(buf: Uint8Array): Record<string, unknown> {
  const value = new CborReader(buf).readValue();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error("Decoded CBOR CDP message was not an object");
}

/**
 * Extract complete CBOR envelope frames from an accumulating byte buffer.
 * Returns decoded message buffers and the unconsumed trailing slice.
 */
export function extractCborFrames(accum: Buffer): { frames: Buffer[]; remainder: Buffer } {
  const frames: Buffer[] = [];
  let offset = 0;
  while (offset + 7 <= accum.length) {
    if (
      accum[offset] !== TAG_CBOR_ENVELOPE_HI ||
      accum[offset + 1] !== TAG_CBOR_ENVELOPE_LO ||
      accum[offset + 2] !== BYTES_UINT32_HEADER
    ) {
      throw new Error(
        `Unexpected CBOR frame prefix at offset ${offset}: 0x${accum
          .subarray(offset, Math.min(accum.length, offset + 8))
          .toString("hex")}`,
      );
    }
    const payloadLen = accum.readUInt32BE(offset + 3);
    const totalLen = 7 + payloadLen;
    if (offset + totalLen > accum.length) break;
    frames.push(accum.subarray(offset, offset + totalLen));
    offset += totalLen;
  }
  const remainder = offset === 0 ? accum : Buffer.from(accum.subarray(offset));
  return { frames, remainder };
}
