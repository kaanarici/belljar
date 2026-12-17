// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import http from "node:http";
import { createConnection } from "node:net";
import { ScreencastHub } from "../src/screencast-hub.ts";
import {
  type BoundedSseSink,
  createBoundedHttpSseSink,
  createBoundedWebSseStream,
  type ScreencastBridge,
  type ScreencastFrame,
} from "../src/sse-sink.ts";

function fakeBridge(): ScreencastBridge {
  return {
    sessionId: "s1",
    onActiveTabChange: () => () => {},
    dispatchGuardedCdp: async <T extends Record<string, unknown>>() => ({}) as T,
    subscribeGuardedEvents: () => () => {},
  };
}

function makeFrame(index: number, fillByte = "A", size = 1024): ScreencastFrame {
  return {
    index,
    capturedAtMs: Date.now(),
    width: 1280,
    height: 720,
    mimeType: "image/jpeg",
    data: fillByte.repeat(size),
  };
}

describe("ScreencastHub shared frame buffer & bounded viewer shedding", () => {
  test("shares a single Uint8Array buffer by reference across all viewers and late joiners", () => {
    const hub = new ScreencastHub({ handle: fakeBridge(), settleDelayMs: 0 });
    const receivedA: Uint8Array[] = [];
    const receivedB: Uint8Array[] = [];
    const receivedLate: Uint8Array[] = [];
    const makeSink = (out: Uint8Array[]): BoundedSseSink => ({
      write: () => {},
      writeBytes: (bytes) => {
        out.push(bytes);
        return true;
      },
      bufferedBytes: () => 0,
      end: () => {},
    });

    hub.addSink(makeSink(receivedA), 60_000);
    hub.addSink(makeSink(receivedB), 60_000);
    hub.broadcastFrame(makeFrame(1));
    hub.addSink(makeSink(receivedLate), 60_000);

    expect(receivedA.length).toBe(1);
    expect(receivedB.length).toBe(1);
    expect(receivedLate.length).toBe(1);
    // Exact reference equality proves zero per-viewer re-encoding or copying.
    expect(receivedA[0]).toBe(receivedB[0]);
    expect(receivedLate[0]).toBe(receivedA[0]);
    void hub.stop();
  });

  test("coalesces frames and sheds a stalled viewer after maxViewerStallMs without impacting healthy viewers", async () => {
    const hub = new ScreencastHub({
      handle: fakeBridge(),
      settleDelayMs: 0,
      maxViewerBufferedBytes: 64 * 1024,
      maxViewerStallMs: 120,
    });

    let healthyCount = 0;
    let healthyEnded = false;
    const healthy = hub.addSink(
      {
        write: () => {},
        writeBytes: () => {
          healthyCount += 1;
          return true;
        },
        bufferedBytes: () => 0,
        end: () => {
          healthyEnded = true;
        },
      },
      60_000,
    );

    let stalledEnded = false;
    let stalledWrites = 0;
    const stalled = hub.addSink(
      {
        write: () => {},
        writeBytes: () => {
          stalledWrites += 1;
          return false; // backpressured
        },
        bufferedBytes: () => 128 * 1024,
        end: () => {
          stalledEnded = true;
        },
      },
      60_000,
    );

    for (let i = 1; i <= 5; i++) hub.broadcastFrame(makeFrame(i));
    expect(stalledWrites).toBe(0); // byte cap coalesced without writing
    expect(hub.coalescedFramesCount).toBe(5);
    expect(healthyCount).toBe(5);

    await Bun.sleep(170);

    expect(stalledEnded).toBe(true);
    expect(stalled.isActive()).toBe(false);
    expect(hub.shedViewersCount).toBe(1);
    expect(healthyEnded).toBe(false);
    expect(healthy.isActive()).toBe(true);

    // Healthy viewer continues receiving frames after slow viewer was shed.
    hub.broadcastFrame(makeFrame(6));
    expect(healthyCount).toBe(6);
    await hub.stop();
  });

  test("flushes only the latest coalesced frame when a temporarily slow viewer drains", async () => {
    const hub = new ScreencastHub({
      handle: fakeBridge(),
      settleDelayMs: 0,
      maxViewerBufferedBytes: 32 * 1024,
      maxViewerStallMs: 250,
    });

    let backpressured = true;
    let drainFn: (() => void) | undefined;
    const receivedTexts: string[] = [];
    const handle = hub.addSink(
      {
        write: () => {},
        writeBytes: (bytes) => {
          if (backpressured) return false;
          receivedTexts.push(new TextDecoder().decode(bytes));
          return true;
        },
        bufferedBytes: () => (backpressured ? 64 * 1024 : 0),
        onDrain: (fn) => {
          drainFn = fn;
          return () => {
            drainFn = undefined;
          };
        },
        end: () => {},
      },
      60_000,
    );

    hub.broadcastFrame(makeFrame(1, "A", 16));
    hub.broadcastFrame(makeFrame(2, "B", 16));
    hub.broadcastFrame(makeFrame(3, "C", 16));
    expect(receivedTexts.length).toBe(0);

    // Viewer drains before stall cutoff: receives ONLY the latest frame #3, not #1 or #2.
    backpressured = false;
    drainFn?.();
    expect(handle.isActive()).toBe(true);
    expect(receivedTexts.length).toBe(1);
    expect(receivedTexts[0]).toContain('"index":3');
    await hub.stop();
  });

  test("createBoundedHttpSseSink chunks at 64 KiB, backs off on writableLength, and resets socket on stall end", () => {
    const emitter = new EventEmitter();
    const written: Uint8Array[] = [];
    let resetCalled = false;
    let writableLength = 0;
    const fakeRes = Object.assign(emitter, {
      writableEnded: false,
      destroyed: false,
      write(chunk: Uint8Array): boolean {
        written.push(chunk);
        writableLength += chunk.byteLength;
        return writableLength < 128 * 1024;
      },
      end() {
        this.writableEnded = true;
      },
      destroy() {
        this.destroyed = true;
      },
      socket: {
        resetAndDestroy() {
          resetCalled = true;
        },
      },
    });
    Object.defineProperty(fakeRes, "writableLength", { get: () => writableLength });
    const sink = createBoundedHttpSseSink(fakeRes as unknown as http.ServerResponse, {
      chunkBytes: 64 * 1024,
      maxBufferedBytes: 128 * 1024,
    });
    const big = new Uint8Array(192 * 1024);
    big.fill(0x42);

    // First write writes 2 x 64 KiB = 128 KiB and hits the cap; the sink owns the frame (64 KiB pending).
    expect(sink.writeBytes?.(big)).toBe(true);
    // A second frame while the first is still pending is refused, not taken.
    expect(sink.writeBytes?.(new Uint8Array(1))).toBe(false);
    expect(written.length).toBe(2);
    expect(written[0]?.byteLength).toBe(64 * 1024);
    expect(written[1]?.byteLength).toBe(64 * 1024);
    expect(sink.bufferedBytes?.()).toBe(192 * 1024);

    // Drain frees socket buffer and flushes the remaining 64 KiB chunk.
    let drained = false;
    sink.onDrain?.(() => {
      drained = true;
    });
    writableLength = 0;
    emitter.emit("drain");
    expect(drained).toBe(true);
    expect(written.length).toBe(3);
    expect(written[2]?.byteLength).toBe(64 * 1024);

    // Ending while backpressured triggers TCP RST (resetAndDestroy).
    writableLength = 64 * 1024;
    sink.end();
    expect(resetCalled).toBe(true);
  });

  test("createBoundedWebSseStream chunks at 64 KiB and enforces backpressure until pull", async () => {
    const { stream, sink, isClosed } = createBoundedWebSseStream({
      chunkBytes: 64 * 1024,
      maxBufferedBytes: 64 * 1024,
      initialComment: ": connected\n\n",
    });
    const reader = stream.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe(": connected\n\n");

    const payload = new Uint8Array(160 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    sink.writeBytes?.(payload);

    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < payload.length) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      expect(value.byteLength).toBeLessThanOrEqual(64 * 1024);
      chunks.push(value);
      total += value.byteLength;
    }
    expect(Buffer.concat(chunks).equals(Buffer.from(payload))).toBe(true);

    sink.end();
    expect(isClosed()).toBe(true);
    const eof = await reader.read();
    expect(eof.done).toBe(true);
  });

  test("a real HTTP sink that takes part of a frame is never sent the same frame again", async () => {
    // The sink owns a frame bigger than one socket write; the hub must not re-deliver it on drain.
    const hub = new ScreencastHub({ handle: fakeBridge(), settleDelayMs: 0 });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      hub.addSink(createBoundedHttpSseSink(res), 60_000);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const sock = createConnection({ host: "127.0.0.1", port });
    const counts = new Map<number, number>();
    let bytes = 0;
    let tail = "";
    sock.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      const text = tail + chunk.toString("latin1");
      for (const m of text.matchAll(/"index":(\d+),/g)) {
        if (m.index !== undefined && m.index >= tail.length - 16) {
          counts.set(Number(m[1]), (counts.get(Number(m[1])) ?? 0) + 1);
        }
      }
      tail = text.slice(-16);
    });
    sock.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    try {
      for (let i = 0; i < 50 && hub.activeViewers === 0; i++) await Bun.sleep(10);
      // One 3 MiB frame to a reader at full speed: exactly one copy arrives.
      hub.broadcastFrame(makeFrame(1, "J", 3 * 1024 * 1024));
      await Bun.sleep(800);
      expect(counts.get(1)).toBe(1);
      expect(bytes).toBeLessThan(4 * 1024 * 1024);

      // A short reader pause while 100 KiB frames arrive, then full-speed reading again.
      sock.pause();
      for (let i = 2; i <= 6; i++) {
        hub.broadcastFrame(makeFrame(i, "K", 100 * 1024));
        await Bun.sleep(20);
      }
      await Bun.sleep(300);
      sock.resume();
      await Bun.sleep(600);
      for (let i = 2; i <= 6; i++) expect(counts.get(i) ?? 0).toBeLessThanOrEqual(1);
      expect(counts.get(6)).toBe(1);
      expect(bytes).toBeLessThan(5 * 1024 * 1024);
    } finally {
      sock.destroy();
      await hub.stop();
      server.close();
    }
  });
});
