// SPDX-License-Identifier: Apache-2.0
// Minimal RFC 6455 WebSocket handshake & framing over Bun TCPSocket (matches L1 owner-linux.go).
import { createHash } from "node:crypto";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function parseHttpRequest(buf: Buffer): { path: string; key: string; headerEnd: number } | null {
  const idx = buf.indexOf("\r\n\r\n");
  if (idx < 0) return null;
  const headerStr = buf.subarray(0, idx).toString("latin1");
  const lines = headerStr.split("\r\n");
  const reqLine = lines[0] ?? "";
  const parts = reqLine.split(" ");
  const reqPath = parts[1] ?? "";
  let key = "";
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i]!.indexOf(":");
    if (colon > 0) {
      const k = lines[i]!.slice(0, colon).trim().toLowerCase();
      if (k === "sec-websocket-key") {
        key = lines[i]!.slice(colon + 1).trim();
      }
    }
  }
  return { path: reqPath, key, headerEnd: idx + 4 };
}

export function buildWsUpgradeResponse(secWebSocketKey: string): string {
  const accept = createHash("sha1").update(secWebSocketKey + WS_MAGIC).digest("base64");
  return (
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
}

export function encodeWsFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let hdrLen = 2;
  if (len >= 126 && len < 65536) hdrLen = 4;
  else if (len >= 65536) hdrLen = 10;
  const out = Buffer.allocUnsafe(hdrLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
  } else if (len < 65536) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  out.set(payload, hdrLen);
  return out;
}

export interface WsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

export class WsFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): WsFrame[] {
    this.buf = this.buf.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk]);
    const frames: WsFrame[] = [];
    while (this.buf.byteLength >= 2) {
      const b0 = this.buf[0]!;
      const b1 = this.buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let off = 2;
      if (payloadLen === 126) {
        if (this.buf.byteLength < 4) break;
        payloadLen = this.buf.readUInt16BE(2);
        off = 4;
      } else if (payloadLen === 127) {
        if (this.buf.byteLength < 10) break;
        payloadLen = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskOff = off;
      if (masked) off += 4;
      if (this.buf.byteLength < off + payloadLen) break;
      const payload = Buffer.allocUnsafe(payloadLen);
      this.buf.copy(payload, 0, off, off + payloadLen);
      if (masked) {
        const m0 = this.buf[maskOff]!;
        const m1 = this.buf[maskOff + 1]!;
        const m2 = this.buf[maskOff + 2]!;
        const m3 = this.buf[maskOff + 3]!;
        for (let i = 0; i < payloadLen; i++) {
          const m = (i & 3) === 0 ? m0 : (i & 3) === 1 ? m1 : (i & 3) === 2 ? m2 : m3;
          payload[i]! ^= m;
        }
      }
      this.buf = off + payloadLen === this.buf.byteLength ? Buffer.alloc(0) : this.buf.subarray(off + payloadLen);
      frames.push({ fin, opcode, payload });
    }
    return frames;
  }
}
