// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CapturedApiExchange } from "@belljar/contracts";
import {
  CapturedTraffic,
  DEFAULT_MAX_CAPTURED_EXCHANGE_BYTES,
  DEFAULT_MAX_CAPTURED_EXCHANGES,
  estimateExchangeBytes,
} from "../src/captured-traffic.ts";
import type { CdpSessionBridge } from "../src/cdp-bridge.ts";
import { NetworkCapture } from "../src/network-capture.ts";

const ORIGIN = "https://shop.test";
type Handler = (params: Record<string, unknown>) => void;

function makeExchange(index: number, overrides: Partial<CapturedApiExchange> = {}): CapturedApiExchange {
  return {
    requestId: `req-${index}`,
    method: "GET",
    url: `${ORIGIN}/api/item/${index}`,
    origin: ORIGIN,
    pathname: `/api/item/${index}`,
    queryParams: {},
    status: 200,
    contentType: "application/json",
    requestHeaders: {},
    responseHeaders: { "content-type": "application/json" },
    responseBody: { id: index },
    responseBytes: 16,
    durationMs: 5,
    authRequired: false,
    capturedAtMs: 1_700_000_000_000 + index,
    ...overrides,
  };
}

function fakeBridge(bodies: Record<string, string> = {}) {
  const handlers = new Map<string, Set<Handler>>();
  const on = (method: string, handler: Handler) => {
    const set = handlers.get(method) ?? new Set<Handler>();
    set.add(handler);
    handlers.set(method, set);
    return () => set.delete(handler);
  };
  const send = async (method: string, params?: Record<string, unknown>) => {
    if (method !== "Network.getResponseBody") return {};
    return { body: bodies[String(params?.requestId)] ?? "", base64Encoded: false };
  };
  const bridge = { on, onAny: on, send, sendBrowser: send } as unknown as CdpSessionBridge;
  const emit = (method: string, params: Record<string, unknown>) => {
    for (const handler of [...(handlers.get(method) ?? [])]) handler(params);
  };
  return { bridge, emit };
}

function captureHarness(
  bodies: Record<string, string>,
  options: { maxExchanges?: number; maxExchangeBytes?: number } = {},
) {
  const { bridge, emit } = fakeBridge(bodies);
  const capture = new NetworkCapture(bridge, options);
  const emitExchange = (requestId: string, path: string, type = "Fetch", method = "GET") => {
    emit("Network.requestWillBeSent", { requestId, type, request: { url: `${ORIGIN}${path}`, method } });
    emit("Network.responseReceived", {
      requestId,
      response: { status: 200, headers: { "content-type": "application/json" } },
    });
    emit("Network.loadingFinished", {
      requestId,
      encodedDataLength: (bodies[requestId] ?? "").length,
    });
  };
  return { capture, emitExchange };
}

describe("CapturedTraffic bounds", () => {
  test("exports production defaults for exchange count and byte caps", () => {
    expect(DEFAULT_MAX_CAPTURED_EXCHANGES).toBe(500);
    expect(DEFAULT_MAX_CAPTURED_EXCHANGE_BYTES).toBe(16 * 1024 * 1024);
  });

  test("enforces count cap with FIFO eviction, monotonic cursors, and observedSince filtering", () => {
    const traffic = new CapturedTraffic({ maxExchanges: 5 });

    for (let i = 1; i <= 12; i++) {
      traffic.pushExchange(makeExchange(i), {
        seq: i * 10,
        resourceType: i % 2 === 0 ? "xhr" : "fetch",
        startedAtMs: 1_000 + i,
      });
    }

    expect(traffic.totalCapturedCount).toBe(12);
    expect(traffic.evictedExchangeCount).toBe(7);

    const allRetained = traffic.sliceExchanges(0);
    expect(allRetained.map((ex) => ex.requestId)).toEqual(["req-8", "req-9", "req-10", "req-11", "req-12"]);

    // Pre-eviction cursor clamps to the earliest retained exchange.
    expect(traffic.sliceExchanges(3).map((ex) => ex.requestId)).toEqual([
      "req-8",
      "req-9",
      "req-10",
      "req-11",
      "req-12",
    ]);

    // Monotonic post-eviction cursor returns only exchanges captured after index 10 (#11, #12).
    expect(traffic.sliceExchanges(10).map((ex) => ex.requestId)).toEqual(["req-11", "req-12"]);
    expect(traffic.sliceExchanges(12)).toEqual([]);

    const expectedBytes = allRetained.reduce((sum, ex) => sum + estimateExchangeBytes(ex), 0);
    expect(traffic.retainedBytes).toBe(expectedBytes);

    const observed = traffic.observedSince(100);
    expect(observed.map((ex) => `${ex.requestId}:${ex.resourceType}`)).toEqual([
      "req-11:fetch",
      "req-12:xhr",
    ]);
  });

  test("enforces byte cap across 20 x 1 KiB JSON responses without losing newest entries", () => {
    const maxExchangeBytes = 4_096;
    const traffic = new CapturedTraffic({ maxExchangeBytes });
    const payload = "a".repeat(1_024);

    for (let i = 1; i <= 20; i++) {
      traffic.pushExchange(
        makeExchange(i, {
          responseBody: { index: i, data: payload },
          responseBytes: payload.length + 24,
        }),
        { seq: i, resourceType: "fetch", startedAtMs: 2_000 + i },
      );
      expect(traffic.retainedBytes).toBeLessThanOrEqual(maxExchangeBytes);
    }

    const retained = traffic.sliceExchanges(0);
    expect(retained.length).toBeGreaterThan(0);
    expect(retained.length).toBeLessThan(20);
    expect(retained.at(-1)?.requestId).toBe("req-20");
    expect(traffic.totalCapturedCount).toBe(20);
    expect(traffic.evictedExchangeCount).toBe(20 - retained.length);
    expect(traffic.retainedBytes).toBeLessThanOrEqual(maxExchangeBytes);
    expect(traffic.retainedBytes).toBe(retained.reduce((sum, ex) => sum + estimateExchangeBytes(ex), 0));

    // Recent entries remain queryable via monotonic cursor and seq filter.
    expect(traffic.sliceExchanges(19).map((ex) => ex.requestId)).toEqual(["req-20"]);
    expect(traffic.observedSince(18).map((ex) => ex.requestId)).toEqual(["req-19", "req-20"]);
  });

  test("safely bounds a single oversized response or request body without wiping prior entries", () => {
    const maxExchangeBytes = 4_096;
    const traffic = new CapturedTraffic({ maxExchangeBytes });

    traffic.pushExchange(makeExchange(1), { seq: 1, resourceType: "fetch", startedAtMs: 100 });
    traffic.pushExchange(makeExchange(2), { seq: 2, resourceType: "fetch", startedAtMs: 200 });

    // Oversized responseBody with small requestBody: truncates responseBody and keeps requestBody + prior entries.
    const hugeResponse = { items: "x".repeat(12_000) };
    traffic.pushExchange(
      makeExchange(3, {
        method: "POST",
        requestBody: { page: 1 },
        responseBody: hugeResponse,
        responseBytes: 12_020,
      }),
      { seq: 3, resourceType: "fetch", startedAtMs: 300 },
    );

    expect(traffic.retainedBytes).toBeLessThanOrEqual(maxExchangeBytes);
    expect(traffic.totalCapturedCount).toBe(3);
    expect(traffic.evictedExchangeCount).toBe(0);

    const retained = traffic.sliceExchanges(0);
    expect(retained.map((ex) => ex.requestId)).toEqual(["req-1", "req-2", "req-3"]);
    const hugeEntry = retained[2];
    expect(hugeEntry?.requestBody).toEqual({ page: 1 });
    expect(hugeEntry?.responseBody).toEqual({
      __truncated: true,
      bytes: Buffer.byteLength(JSON.stringify(hugeResponse), "utf8"),
    });

    // Oversized requestBody and responseBody together: both are bounded without throwing.
    traffic.pushExchange(
      makeExchange(4, {
        method: "POST",
        requestBody: { upload: "q".repeat(8_000) },
        responseBody: { result: "r".repeat(8_000) },
        responseBytes: 8_020,
      }),
      { seq: 4, resourceType: "xhr", startedAtMs: 400 },
    );

    expect(traffic.retainedBytes).toBeLessThanOrEqual(maxExchangeBytes);
    const bothBounded = traffic.sliceExchanges(3)[0];
    expect(bothBounded?.requestId).toBe("req-4");
    expect(bothBounded?.requestBody).toMatchObject({ __truncated: true });
    expect(bothBounded?.responseBody).toMatchObject({ __truncated: true });
  });

  test("handles tiny byte caps smaller than a single skeleton exchange without throwing or breaking cursors", () => {
    const traffic = new CapturedTraffic({ maxExchangeBytes: 64 });
    traffic.pushExchange(makeExchange(1), { seq: 1, resourceType: "fetch", startedAtMs: 100 });
    traffic.pushExchange(makeExchange(2), { seq: 2, resourceType: "fetch", startedAtMs: 200 });

    expect(traffic.retainedBytes).toBeLessThanOrEqual(64);
    expect(traffic.totalCapturedCount).toBe(2);
    expect(traffic.evictedExchangeCount).toBe(2);
    expect(traffic.sliceExchanges(0)).toEqual([]);
    expect(traffic.sliceExchanges(1)).toEqual([]);
  });

  test("NetworkCapture.getExchangeCount and getApiExchanges work seamlessly across eviction boundaries", async () => {
    const bodies: Record<string, string> = {};
    for (let i = 1; i <= 10; i++) {
      bodies[`r${i}`] = JSON.stringify({ n: i });
    }
    const { capture, emitExchange } = captureHarness(bodies, { maxExchanges: 4 });

    for (let i = 1; i <= 3; i++) {
      emitExchange(`r${i}`, `/api/step/${i}`, "Fetch");
    }
    await capture.flushPendingBodies();
    const earlyCursor = capture.getExchangeCount();
    expect(earlyCursor).toBe(3);

    for (let i = 4; i <= 8; i++) {
      emitExchange(`r${i}`, `/api/step/${i}`, "XHR");
    }
    await capture.flushPendingBodies();
    const midCursor = capture.getExchangeCount();
    expect(midCursor).toBe(8);
    const mark = capture.markActionStart(ORIGIN);

    emitExchange("r9", "/api/step/9", "Fetch", "POST");
    emitExchange("r10", "/api/step/10", "XHR", "POST");
    await capture.flushPendingBodies();

    expect(capture.getExchangeCount()).toBe(10);
    expect(capture.getApiExchanges(0).map((ex) => ex.pathname)).toEqual([
      "/api/step/7",
      "/api/step/8",
      "/api/step/9",
      "/api/step/10",
    ]);
    // Cursor from before eviction still yields all retained exchanges.
    expect(capture.getApiExchanges(earlyCursor).map((ex) => ex.pathname)).toEqual([
      "/api/step/7",
      "/api/step/8",
      "/api/step/9",
      "/api/step/10",
    ]);
    // Cursor taken after eviction only returns the 2 exchanges captured after midCursor.
    expect(capture.getApiExchanges(midCursor).map((ex) => ex.pathname)).toEqual([
      "/api/step/9",
      "/api/step/10",
    ]);
    expect(
      capture.getObservedExchangesSince(mark.seq).map((ex) => `${ex.pathname}:${ex.resourceType}`),
    ).toEqual(["/api/step/9:fetch", "/api/step/10:xhr"]);
  });

  test("NetworkCapture forwards maxExchangeBytes and truncates oversized CDP JSON responses", async () => {
    const bigBody = JSON.stringify({ payload: "z".repeat(10_000) });
    const smallBody = JSON.stringify({ ok: true });
    const { capture, emitExchange } = captureHarness(
      { big: bigBody, small: smallBody },
      { maxExchangeBytes: 4_096 },
    );

    emitExchange("big", "/api/huge", "Fetch");
    emitExchange("small", "/api/small", "Fetch");
    await capture.flushPendingBodies();

    expect(capture.getExchangeCount()).toBe(2);
    const exchanges = capture.getApiExchanges(0);
    expect(exchanges.map((ex) => ex.pathname)).toEqual(["/api/huge", "/api/small"]);
    expect(exchanges[0]?.responseBody).toMatchObject({ __truncated: true });
    expect(exchanges[1]?.responseBody).toEqual({ ok: true });
  });
});
