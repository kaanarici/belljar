// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { WS_CLOSE_CODES } from "@belljar/contracts";
import { createBoundedWsSocket, type RawBunWsLike } from "../src/ws-backpressure.ts";

function fakeWs(initialBuffered = 0) {
  let buffered = initialBuffered;
  let nextSendRc = 1;
  let sendAddBytes = 0;
  let terminated = false;
  let closedWith: { code?: number; reason?: string } | null = null;
  let sentCount = 0;
  const ws: RawBunWsLike = {
    send(data) {
      sentCount += 1;
      buffered += sendAddBytes > 0 ? sendAddBytes : Buffer.byteLength(data);
      return nextSendRc;
    },
    close(code, reason) {
      closedWith = { code, reason };
    },
    terminate() {
      terminated = true;
    },
    getBufferedAmount() {
      return buffered;
    },
  };
  return {
    ws,
    setBuffered: (n: number) => {
      buffered = n;
    },
    setSendBehavior: (rc: number, addBytes = 0) => {
      nextSendRc = rc;
      sendAddBytes = addBytes;
    },
    get terminated() {
      return terminated;
    },
    get closedWith() {
      return closedWith;
    },
    get sentCount() {
      return sentCount;
    },
  };
}

describe("createBoundedWsSocket", () => {
  test("sheds immediately with 1013 and terminate() when buffered + next exceeds maxBufferedBytes", () => {
    const fake = fakeWs(200 * 1024);
    let shedCode = 0;
    const sock = createBoundedWsSocket(fake.ws, {
      maxBufferedBytes: 256 * 1024,
      maxStallMs: 200,
      onShed(code) {
        shedCode = code;
      },
    });

    expect(() => sock.send("B".repeat(100 * 1024))).toThrow("backpressure");
    expect(shedCode).toBe(WS_CLOSE_CODES.BACKPRESSURE);
    expect(fake.terminated).toBe(true);
    expect(sock.isShed()).toBe(true);
    expect(fake.sentCount).toBe(0);
  });

  test("sheds a sub-cap stalled reader after maxStallMs when no drain progress occurs", async () => {
    const fake = fakeWs(0);
    fake.setSendBehavior(-1, 64 * 1024);
    let shedReason = "";
    const sock = createBoundedWsSocket(fake.ws, {
      maxBufferedBytes: 512 * 1024,
      maxStallMs: 80,
      onShed(_code, reason) {
        shedReason = reason;
      },
    });

    // Single 64 KiB frame enters backpressure (-1), well below 512 KiB byte cap.
    sock.send("A".repeat(64 * 1024));
    expect(sock.isShed()).toBe(false);
    expect(fake.terminated).toBe(false);

    await Bun.sleep(130);
    expect(sock.isShed()).toBe(true);
    expect(shedReason).toBe("stall_timeout");
    expect(fake.terminated).toBe(true);
  });

  test("resets stall timer when drain reports progress and does not falsely shed", async () => {
    const fake = fakeWs(0);
    fake.setSendBehavior(-1, 128 * 1024);
    const sock = createBoundedWsSocket(fake.ws, {
      maxBufferedBytes: 512 * 1024,
      maxStallMs: 120,
    });

    sock.send("A".repeat(128 * 1024));
    await Bun.sleep(60);
    fake.setBuffered(64 * 1024);
    sock.onDrain();
    await Bun.sleep(60);
    fake.setBuffered(0);
    sock.onDrain();
    await Bun.sleep(90);

    expect(sock.isShed()).toBe(false);
    expect(fake.terminated).toBe(false);
    sock.cleanup();
  });

  test("preserves clean RFC 6455 close code 1013 for frame_too_large when socket is not backpressured", () => {
    const fake = fakeWs(0);
    const sock = createBoundedWsSocket(fake.ws, { maxBufferedBytes: 512 * 1024, maxStallMs: 120 });

    sock.close(WS_CLOSE_CODES.BACKPRESSURE, "frame_too_large");

    expect(fake.terminated).toBe(false);
    expect(fake.closedWith).toEqual({ code: WS_CLOSE_CODES.BACKPRESSURE, reason: "frame_too_large" });
    expect(sock.isShed()).toBe(false);
  });
});
