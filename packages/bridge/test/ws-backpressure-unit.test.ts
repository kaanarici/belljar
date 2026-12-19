// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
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
  test("sheds immediately with 1013 and terminate() when buffered + next exceeds the byte ceiling", () => {
    const fake = fakeWs(WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES - 1024 * 1024);
    let shedCode = 0;
    const sock = createBoundedWsSocket(fake.ws, {
      maxStallMs: 200,
      onShed(code) {
        shedCode = code;
      },
    });

    expect(() => sock.send("B".repeat(2 * 1024 * 1024))).toThrow("backpressure");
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

  test("never sets a byte ceiling below one max CDP frame", () => {
    const fake = fakeWs(WIRE_LIMITS.MAX_CDP_FRAME_BYTES - 1024);
    const sock = createBoundedWsSocket(fake.ws, { maxBufferedBytes: 64 * 1024, maxStallMs: 200 });
    sock.send("x".repeat(1024));
    expect(sock.isShed()).toBe(false);
    sock.cleanup();
  });
});

// Same Bun options as bridge/server.ts and daemon-sockets.ts, real sockets, a client that reads at full speed.
async function realSocket(onMessage: (adapter: ReturnType<typeof createBoundedWsSocket>) => void) {
  let shedReason: string | null = null;
  const server = Bun.serve<{ adapter?: ReturnType<typeof createBoundedWsSocket> }>({
    port: 0,
    fetch(req, srv) {
      return srv.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
      backpressureLimit: 2 * WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES,
      closeOnBackpressureLimit: true,
      open(ws) {
        ws.data.adapter = createBoundedWsSocket(ws, {
          onShed: (_code, reason) => {
            shedReason = reason;
          },
        });
      },
      message(ws) {
        if (ws.data.adapter) onMessage(ws.data.adapter);
      },
      drain(ws) {
        ws.data.adapter?.onDrain();
      },
      close(ws) {
        ws.data.adapter?.cleanup();
      },
    },
  });
  const client = new WebSocket(`ws://127.0.0.1:${server.port}`);
  const sizes: number[] = [];
  let close: { code: number; reason: string } | null = null;
  client.onmessage = (ev) => sizes.push(String(ev.data).length);
  client.onclose = (ev) => {
    close = { code: ev.code, reason: ev.reason };
  };
  await new Promise((resolve) => {
    client.onopen = resolve;
  });
  client.send("go");
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && close === null) await Bun.sleep(25);
  if (close === null) client.close();
  server.stop(true);
  return {
    sizes,
    close: close as { code: number; reason: string } | null,
    shedReason: shedReason as string | null,
  };
}

describe("createBoundedWsSocket over a real socket with a healthy reader", () => {
  test("a 3 MiB reply followed by a small event and a second 700 KiB reply all arrive", async () => {
    const big = "s".repeat(3 * 1024 * 1024);
    const r = await realSocket((a) => {
      a.send(big);
      a.send("e".repeat(200));
      a.send("m".repeat(700 * 1024));
      a.send("m".repeat(700 * 1024));
      a.close(1000, "done");
    });
    expect(r.shedReason).toBeNull();
    expect(r.sizes).toEqual([big.length, 200, 700 * 1024, 700 * 1024]);
    expect(r.close?.code).toBe(1000);
  });

  for (const [label, code, reason] of [
    ["stop/revoke", WS_CLOSE_CODES.SCOPE_OR_REVOKED, "control_revoked"],
    ["lease end", WS_CLOSE_CODES.LEASE_ENDED, "lease_closed"],
  ] as const) {
    test(`${label} delivers the in-flight 4 MiB reply and then close code ${code}`, async () => {
      const reply = "r".repeat(4 * 1024 * 1024);
      const r = await realSocket((a) => {
        a.send(reply);
        a.close(code, reason);
      });
      expect(r.sizes).toEqual([reply.length]);
      expect(r.close).toEqual({ code, reason });
    });
  }
});
