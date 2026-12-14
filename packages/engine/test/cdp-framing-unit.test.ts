// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  CdpConnectionClosedError,
  createPipeTransport,
  DelimitedFrameDecoder,
  QuietCdpClient,
} from "../src/cdp.ts";

const CHUNK_SIZE = 8 * 1024;
const ONE_MIB = 1024 * 1024;
const TWO_MIB = 2 * 1024 * 1024;

function buildUtf8JsonPayload(targetBytes: number, marker: string): Buffer {
  // Include 2-byte (e-acute), 3-byte (CJK), and 4-byte (emoji) UTF-8 sequences near chunk boundaries.
  const unit = `caf\u00e9-\u65e5\u672c\u8a9e-\ud83d\ude80-${marker}-`;
  const prefix = `{"id":1,"result":{"tag":"${marker}","body":"`;
  const suffix = '"}}';
  const bodyTarget = Math.max(0, targetBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix));
  const unitBytes = Buffer.byteLength(unit);
  const repeats = Math.floor(bodyTarget / unitBytes);
  const body = unit.repeat(repeats);
  const padLen = Math.max(0, bodyTarget - Buffer.byteLength(body));
  return Buffer.from(`${prefix}${body}${"a".repeat(padLen)}${suffix}`, "utf8");
}

describe("CDP and delimited O(N) framing", () => {
  test("createPipeTransport reassembles a 1 MiB JSON frame in 128 x 8 KiB chunks with exact split UTF-8 fidelity", () => {
    const writePipe = new PassThrough();
    const readPipe = new PassThrough();
    const transport = createPipeTransport(writePipe, readPipe);
    const frames: string[] = [];
    transport.onMessage((payload) => frames.push(payload));

    const payloadBuf = buildUtf8JsonPayload(ONE_MIB, "pipe-1m");
    expect(payloadBuf.byteLength).toBe(ONE_MIB);
    const wire = Buffer.concat([payloadBuf, Buffer.from([0x00])]);

    // Verify at least one multi-byte UTF-8 sequence straddles an 8 KiB chunk boundary.
    let splitMultiByteBoundaries = 0;
    for (let pos = CHUNK_SIZE; pos < payloadBuf.byteLength; pos += CHUNK_SIZE) {
      const b = payloadBuf[pos] ?? 0;
      if ((b & 0xc0) === 0x80) splitMultiByteBoundaries += 1;
    }
    expect(splitMultiByteBoundaries).toBeGreaterThan(0);

    const started = performance.now();
    let chunkCount = 0;
    for (let off = 0; off < wire.byteLength; off += CHUNK_SIZE) {
      readPipe.emit("data", wire.subarray(off, Math.min(off + CHUNK_SIZE, wire.byteLength)));
      chunkCount += 1;
    }
    const elapsedMs = performance.now() - started;

    expect(chunkCount).toBe(129); // 128 x 8 KiB + 1-byte terminator chunk
    expect(frames).toHaveLength(1);
    expect(frames[0]).toBe(payloadBuf.toString("utf8"));
    expect(frames[0]?.includes("\ufffd")).toBe(false);
    expect((JSON.parse(frames[0]!) as { id: number }).id).toBe(1);
    expect(elapsedMs).toBeLessThan(250);

    transport.close();
  });

  test("createPipeTransport accepts two back-to-back 1.2 MiB legal frames in a single chunk under a 2 MiB per-frame cap", () => {
    const writePipe = new PassThrough();
    const readPipe = new PassThrough();
    const transport = createPipeTransport(writePipe, readPipe, { maxFrameBytes: TWO_MIB });
    const frames: string[] = [];
    let closed = false;
    transport.onMessage((payload) => frames.push(payload));
    transport.onClose(() => {
      closed = true;
    });

    const frameSize = Math.floor(1.2 * ONE_MIB);
    const first = buildUtf8JsonPayload(frameSize, "frame-1");
    const second = buildUtf8JsonPayload(frameSize, "frame-2");
    const combined = Buffer.concat([first, Buffer.from([0x00]), second, Buffer.from([0x00])]);
    expect(combined.byteLength).toBeGreaterThan(TWO_MIB);

    readPipe.emit("data", combined);

    expect(closed).toBe(false);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toBe(first.toString("utf8"));
    expect(frames[1]).toBe(second.toString("utf8"));

    transport.close();
  });

  test("createPipeTransport rejects a single unterminated frame exceeding maxFrameBytes immediately", async () => {
    const writePipe = new PassThrough();
    const readPipe = new PassThrough();
    const maxFrameBytes = 32 * 1024;
    const transport = createPipeTransport(writePipe, readPipe, { maxFrameBytes });
    const client = new QuietCdpClient(transport);

    let closedCount = 0;
    transport.onClose(() => {
      closedCount += 1;
    });

    const pending = client.send("Browser.getVersion");

    // Feed 4 x 8 KiB = exactly 32 KiB (legal so far)
    const block = Buffer.alloc(CHUNK_SIZE, 0x41);
    for (let i = 0; i < 4; i++) {
      readPipe.emit("data", block);
    }
    expect(closedCount).toBe(0);

    // Next byte pushes unterminated frame to maxFrameBytes + 1 -> fails closed immediately!
    readPipe.emit("data", Buffer.from([0x42]));
    expect(closedCount).toBe(1);
    expect(client.isClosed).toBe(true);

    await expect(pending).rejects.toBeInstanceOf(CdpConnectionClosedError);
  });

  test("DelimitedFrameDecoder newline/vsock mode handles 128 x 8 KiB split UTF-8, split CRLF, back-to-back 1.2 MiB frames, and exact cap enforcement", () => {
    const frames: string[] = [];
    const errors: Error[] = [];
    const decoder = new DelimitedFrameDecoder({
      delimiter: 0x0a,
      maxFrameBytes: TWO_MIB,
      stripCr: true,
      onFrame: (f) => frames.push(f),
      onError: (e) => errors.push(e),
    });

    // 1) 1 MiB frame delivered in 128 x 8 KiB chunks + split \r | \n across chunk boundary
    const oneMeg = buildUtf8JsonPayload(ONE_MIB, "vsock-1m");
    const withCr = Buffer.concat([oneMeg, Buffer.from("\r")]);
    for (let off = 0; off < withCr.byteLength; off += CHUNK_SIZE) {
      decoder.push(withCr.subarray(off, Math.min(off + CHUNK_SIZE, withCr.byteLength)));
    }
    decoder.push(Buffer.from("\n"));

    expect(errors).toEqual([]);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toBe(oneMeg.toString("utf8"));

    // 2) Two back-to-back 1.2 MiB frames in a single 2.4 MiB chunk
    const frameSize = Math.floor(1.2 * ONE_MIB);
    const a = buildUtf8JsonPayload(frameSize, "vsock-a");
    const b = buildUtf8JsonPayload(frameSize, "vsock-b");
    decoder.push(Buffer.concat([a, Buffer.from("\n"), b, Buffer.from("\n")]));

    expect(errors).toEqual([]);
    expect(frames).toHaveLength(3);
    expect(frames[1]).toBe(a.toString("utf8"));
    expect(frames[2]).toBe(b.toString("utf8"));

    // 3) Exact maxFrameBytes is accepted; maxFrameBytes + 1 unterminated is rejected immediately
    const exact = Buffer.alloc(TWO_MIB, 0x78);
    decoder.push(exact);
    decoder.push(Buffer.from("\n"));
    expect(errors).toEqual([]);
    expect(frames).toHaveLength(4);
    expect(frames[3]?.length).toBe(TWO_MIB);

    decoder.push(Buffer.alloc(TWO_MIB, 0x79));
    expect(errors).toHaveLength(0);
    decoder.push(Buffer.from("z"));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain(`exceeded ${TWO_MIB} bytes`);
  });

  test("DelimitedFrameDecoder fails closed on aggregate maxBufferedBytes and prevents tiny tail slab pinning", () => {
    const frames: string[] = [];
    const errors: Error[] = [];
    const decoder = new DelimitedFrameDecoder({
      delimiter: 0x0a,
      maxFrameBytes: 4096,
      maxBufferedBytes: 8192,
      onFrame: (f) => frames.push(f),
      onError: (e) => errors.push(e),
    });

    // Large chunk with a complete frame plus a 10-byte tail followed by completion
    const big = Buffer.concat([Buffer.alloc(3000, 0x61), Buffer.from("\n"), Buffer.from("0123456789")]);
    decoder.push(big);
    expect(frames).toEqual(["a".repeat(3000)]);
    decoder.push(Buffer.from("\n"));
    expect(frames).toEqual(["a".repeat(3000), "0123456789"]);
    expect(errors).toEqual([]);

    // Single chunk exceeding aggregate maxBufferedBytes fails immediately
    decoder.push(Buffer.alloc(8193, 0x0a));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("8192");
  });
});
