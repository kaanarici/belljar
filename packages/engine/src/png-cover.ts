// SPDX-License-Identifier: Apache-2.0
// Paints over parts of a PNG. Rows nothing is painted on keep the bytes Chrome gave them.
import { promisify } from "node:util";
import * as zlib from "node:zlib";

const inflate = promisify(zlib.inflate);
const deflate = promisify<Buffer, zlib.ZlibOptions, Buffer>(zlib.deflate);
const SIGNATURE_BYTES = 8;
const CHANNELS: Readonly<Record<number, number>> = { 2: 3, 6: 4 };
const UP = 2;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface Chunk {
  readonly type: string;
  readonly data: Buffer;
  readonly whole: Buffer;
}

function* chunksOf(png: Buffer): Generator<Chunk> {
  for (let at = SIGNATURE_BYTES; at < png.length; ) {
    const end = at + 12 + png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    yield { type, data: png.subarray(at + 8, end - 4), whole: png.subarray(at, end) };
    at = end;
  }
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const whole = Buffer.alloc(body.length + 8);
  whole.writeUInt32BE(data.length);
  body.copy(whole, 4);
  whole.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return whole;
}

/** Turns a row from differences into colours, in place. `above` is the row before it, as colours. */
function unfilter(filter: number, row: Buffer, above: Buffer, step: number): void {
  const { length } = row;
  for (let i = 0; i < length; i++) {
    const left = i < step ? 0 : (row[i - step] ?? 0);
    const up = above[i] ?? 0;
    let guess = 0;
    if (filter === 1) guess = left;
    else if (filter === UP) guess = up;
    else if (filter === 3) guess = (left + up) >> 1;
    else if (filter === 4) {
      const corner = i < step ? 0 : (above[i - step] ?? 0);
      const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
      guess = a <= b && a <= c ? left : b <= c ? up : corner;
    } else if (filter !== 0) throw new Error(`PNG filter ${filter} is unknown`);
    row[i] = (row[i] ?? 0) + guess;
  }
}

export const pngSize = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

/** The picture with stripes over `rects`, which are in pixels. The same picture if they all lie outside it. */
export async function coverPng(png: Buffer, rects: readonly Rect[]): Promise<Buffer> {
  const { width, height } = pngSize(png);
  const boxes = rects
    .map(({ x, y, ...size }) => ({
      left: Math.max(0, Math.floor(x)),
      top: Math.max(0, Math.floor(y)),
      right: Math.min(width, Math.ceil(x + size.width)),
      bottom: Math.min(height, Math.ceil(y + size.height)),
    }))
    .filter(({ left, top, right, bottom }) => left < right && top < bottom);
  if (!boxes.length) return png;

  const [depth, color = 0, , , interlace] = png.subarray(24, 29);
  const step = CHANNELS[color];
  if (depth !== 8 || !step || interlace) throw new Error("not a PNG as Chrome makes them");
  const chunks = [...chunksOf(png)];
  const data = chunks.filter(({ type }) => type === "IDAT").map((idat) => idat.data);
  const pixels = await inflate(Buffer.concat(data));
  const stride = width * step + 1;
  if (pixels.length !== stride * height) throw new Error("the PNG has another size than it says");

  const first = Math.min(...boxes.map(({ top }) => top));
  const last = Math.max(...boxes.map(({ bottom }) => bottom));
  let above: Buffer = Buffer.alloc(stride - 1);
  /** The row above as it is written, painted or not. */
  let written: Buffer = above;
  // The row after the last painted one is a difference to it, so it is written anew as well.
  for (let y = 0; y <= Math.min(last, height - 1); y++) {
    const at = y * stride;
    const packed = pixels.subarray(at + 1, at + stride);
    const row = Buffer.from(packed);
    unfilter(pixels[at] ?? 0, row, above, step);
    above = row;
    if (y < first) {
      written = row;
      continue;
    }
    const painted = Buffer.from(row);
    for (const { left, top, right, bottom } of boxes) {
      if (y < top || y >= bottom) continue;
      for (let x = left; x < right; x++) {
        const shade = ((x + y) >> 3) & 1 ? 0x22 : 0x66;
        painted.fill(shade, x * step, x * step + 3);
        if (step === 4) painted[x * step + 3] = 0xff;
      }
    }
    pixels[at] = UP;
    for (let i = 0; i < packed.length; i++) packed[i] = (painted[i] ?? 0) - (written[i] ?? 0);
    written = painted;
  }
  const idat = chunk("IDAT", await deflate(pixels, { level: 3 }));
  const firstData = chunks.findIndex(({ type }) => type === "IDAT");
  const parts = chunks.flatMap(({ type, whole }, i) =>
    i === firstData ? [idat] : type === "IDAT" ? [] : [whole],
  );
  return Buffer.concat([png.subarray(0, SIGNATURE_BYTES), ...parts]);
}
