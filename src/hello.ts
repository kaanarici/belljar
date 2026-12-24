// SPDX-License-Identifier: Apache-2.0
// The first bytes of a line to a site. They come before anything is encrypted and say what the line is for: Chrome
// offers HTTP/2 on every line for pages, and never on one for a WebSocket.
import type net from "node:net";

const HANDSHAKE = 0x16;
const ALPN = 0x10;
const MAX_HELLO = 32 * 1024;

/** Reads what a client says first, up to a whole TLS record, and puts it back. */
export function readHello(socket: net.Socket): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  let seen = Buffer.alloc(0);
  const read = (chunk: Buffer) => {
    seen = Buffer.concat([seen, chunk]);
    const isWhole = seen[0] !== HANDSHAKE || (seen.length >= 5 && seen.length >= 5 + seen.readUInt16BE(3));
    if (!isWhole && seen.length < MAX_HELLO) return;
    socket.off("data", read).pause();
    socket.unshift(seen);
    resolve(seen);
  };
  socket.on("data", read).once("close", () => reject(new Error("closed too early")));
  socket.resume();
  return promise;
}

export const isTls = (hello: Buffer) => hello[0] === HANDSHAKE;
/** Whether it is a TLS greeting that offers HTTP/2. */
export function offersHttp2(hello: Buffer): boolean {
  if (!isTls(hello)) return false;
  try {
    // Record, handshake, version, random; then three lists, each behind its length.
    let at = 5 + 4 + 2 + 32;
    at += 1 + hello.readUInt8(at);
    at += 2 + hello.readUInt16BE(at);
    at += 1 + hello.readUInt8(at);
    const end = at + 2 + hello.readUInt16BE(at);
    for (at += 2; at < end; ) {
      const [type, length] = [hello.readUInt16BE(at), hello.readUInt16BE(at + 2)];
      if (type === ALPN) return hello.subarray(at + 4, at + 4 + length).includes("\x02h2", 0, "latin1");
      at += 4 + length;
    }
  } catch {
    // Cut short: not one of Chrome's.
  }
  return false;
}
