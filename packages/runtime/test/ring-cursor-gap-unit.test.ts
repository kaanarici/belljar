// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import * as Contracts from "@belljar/contracts";
import type { CdpSessionBridge } from "../src/cdp-bridge.ts";
import { executeBatch } from "../src/executor.ts";
import { NetworkCapture } from "../src/network-capture.ts";
import { SessionTracer } from "../src/session-tracing.ts";
import { parseAndVerifyTrace } from "../src/trace.ts";

const ORIGIN = "https://ring.test";
type Handler = (params: Record<string, unknown>) => void;

class TestRing<T> {
  private readonly items: T[] = [];
  dropped = 0;
  constructor(private readonly capacity: number) {}
  push(item: T): void {
    if (this.items.length >= this.capacity) {
      this.items.shift();
      this.dropped += 1;
    }
    this.items.push(item);
  }
  toArray(): T[] {
    return [...this.items];
  }
  get total(): number {
    return this.dropped + this.items.length;
  }
  sliceSince(since: number): { items: T[]; nextCursor: number; dropped: number } {
    const all = this.toArray();
    const total = this.total;
    if (since < this.dropped) return { items: all, nextCursor: total, dropped: this.dropped - since };
    if (since > total) return { items: all, nextCursor: total, dropped: since - total };
    return { items: all.slice(since - this.dropped), nextCursor: total, dropped: 0 };
  }
}

function makeReceipt(n: number): Contracts.NetworkReceipt {
  return {
    requestId: `nr-${n}`,
    leaseId: "lease-ring",
    generation: 1,
    url: `${ORIGIN}/r/${n}`,
    method: "GET",
    origin: ORIGIN,
    host: "ring.test",
    resourceType: "fetch",
    status: 200,
    requestHeaders: {},
    responseHeaders: {},
    bytesSent: 0,
    bytesReceived: 16,
    startedAtMs: 1_000 + n,
    durationMs: 2,
    allowed: true,
  };
}

function makeBridgeAndCapture(
  bodies: Record<string, string>,
  options: { maxExchanges?: number; maxExchangeBytes?: number } = {},
) {
  const handlers = new Map<string, Set<Handler>>();
  const on = (method: string, handler: Handler) => {
    const set = handlers.get(method) ?? new Set<Handler>();
    set.add(handler);
    handlers.set(method, set);
    return () => set.delete(handler);
  };
  const send = async (method: string, params?: Record<string, unknown>) => {
    if (method === "Network.getResponseBody") {
      return { body: bodies[String(params?.requestId)] ?? "", base64Encoded: false };
    }
    return {};
  };
  const bridge = { on, onAny: on, send, sendBrowser: send } as unknown as CdpSessionBridge;
  const capture = new NetworkCapture(bridge, options);
  const emitExchange = (requestId: string, path: string) => {
    for (const h of [...(handlers.get("Network.requestWillBeSent") ?? [])]) {
      h({ requestId, type: "Fetch", request: { url: `${ORIGIN}${path}`, method: "GET" } });
    }
    for (const h of [...(handlers.get("Network.responseReceived") ?? [])]) {
      h({ requestId, response: { status: 200, headers: { "content-type": "application/json" } } });
    }
    for (const h of [...(handlers.get("Network.loadingFinished") ?? [])]) {
      h({ requestId, encodedDataLength: (bodies[requestId] ?? "").length });
    }
  };
  return { bridge, capture, emitExchange };
}

function makeRingControl(
  ring: TestRing<Contracts.NetworkReceipt>,
  onExtract?: () => Promise<void> | void,
  withDirectSlice = false,
) {
  const control: Contracts.BrowserControl = {
    leaseId: "lease-ring",
    generation: 1,
    capability: "full",
    role: "owner",
    navigate: async (url) => ({
      receipt: {
        actionId: "nav",
        leaseId: "lease-ring",
        generation: 1,
        verb: "navigate",
        ok: true,
        startedAtMs: Date.now(),
        durationMs: 1,
        outcome: "ok",
      },
      url,
      finalUrl: url,
      status: 200,
      navMs: 1,
    }),
    evaluateIsolated: async <T = unknown>(expression: string): Promise<T> => {
      if (expression.includes("location.href")) {
        return { url: ORIGIN, title: "Ring Test" } as T;
      }
      await onExtract?.();
      return "ok" as T;
    },
    waitForSelector: async () => true,
    queryText: async () => "ok",
    screenshot: async () => new Uint8Array(),
    networkReceipts: () => ring.toArray(),
    ...(withDirectSlice
      ? {
          networkReceiptCursor: () => ring.total,
          sliceNetworkReceipts: (since: number) => {
            const { items, nextCursor, dropped } = ring.sliceSince(since);
            return { receipts: items, nextCursor, dropped };
          },
        }
      : {}),
    bytesByResourceType: () => Contracts.createEmptyResourceByteMap(),
    egressMeteringStats: () => ({
      tier: "direct",
      egressLabel: "direct",
      costUsdPerGb: 0,
      ingressBytes: 0,
      egressBytes: 0,
      totalBilledBytes: 0,
      blockedRequests: 0,
      strippedRequests: 0,
      strippedBytesEstimate: 0,
      estimatedTrafficCostUsd: 0,
      estimatedSavedTrafficCostUsd: 0,
      droppedReceipts: ring.dropped,
      bytesByResourceType: Contracts.createEmptyResourceByteMap(),
    }),
    flightTrace: () => ({
      leaseId: "lease-ring",
      generation: 1,
      principalId: "p1",
      startedAtMs: 0,
      actions: [],
      network: ring.toArray(),
      bytesByResourceType: Contracts.createEmptyResourceByteMap(),
      terminalOutcome: "ok",
    }),
    close: async () => {},
  };
  return control;
}

describe("ring-cursor overrun gap detection (batch & session-tracing)", () => {
  test("executeBatch returns new receipts on a full ring and emits evidenceGap when cursor falls off the ring", async () => {
    const ring = new TestRing<Contracts.NetworkReceipt>(4);
    for (let i = 1; i <= 4; i++) ring.push(makeReceipt(i));
    const { capture } = makeBridgeAndCapture({});

    // Case 1: Ring is already full at batch start; 2 new receipts arrive during the batch (no gap, must not be silent empty).
    const control1 = makeRingControl(ring, () => {
      ring.push(makeReceipt(5));
      ring.push(makeReceipt(6));
    });
    const receipt1 = await executeBatch(control1, null, capture, [{ op: "extract", selector: "body" }], {
      settle: false,
    });
    expect(receipt1.networkReceipts.map((r) => r.requestId)).toEqual(["nr-5", "nr-6"]);
    expect(receipt1.evidenceGap).toBeUndefined();

    // Case 2: Cursor falls off the ring during the batch (7 new receipts in a capacity-4 ring -> 3 dropped).
    const control2 = makeRingControl(ring, () => {
      for (let i = 7; i <= 13; i++) ring.push(makeReceipt(i));
    });
    const receipt2 = await executeBatch(control2, null, capture, [{ op: "extract", selector: "body" }], {
      settle: false,
    });
    expect(receipt2.networkReceipts.map((r) => r.requestId)).toEqual(["nr-10", "nr-11", "nr-12", "nr-13"]);
    expect(receipt2.evidenceGap).toEqual({
      droppedNetworkReceipts: 3,
      droppedApiExchanges: 0,
    });

    // Case 3: Direct sliceNetworkReceipts path (as implemented by QuietBrowserControl) reports gap identically.
    const control3 = makeRingControl(
      ring,
      () => {
        for (let i = 14; i <= 19; i++) ring.push(makeReceipt(i));
      },
      true,
    );
    const receipt3 = await executeBatch(control3, null, capture, [{ op: "extract", selector: "body" }], {
      settle: false,
    });
    expect(receipt3.networkReceipts.map((r) => r.requestId)).toEqual(["nr-16", "nr-17", "nr-18", "nr-19"]);
    expect(receipt3.evidenceGap).toEqual({
      droppedNetworkReceipts: 2,
      droppedApiExchanges: 0,
    });
  });

  test("executeBatch emits evidenceGap when CapturedTraffic ring evicts all exchanges under tight byte cap", async () => {
    const ring = new TestRing<Contracts.NetworkReceipt>(4);
    const { capture, emitExchange } = makeBridgeAndCapture(
      { e1: JSON.stringify({ n: 1 }), e2: JSON.stringify({ n: 2 }) },
      { maxExchangeBytes: 64 },
    );
    const control = makeRingControl(ring, async () => {
      emitExchange("e1", "/api/1");
      emitExchange("e2", "/api/2");
      await capture.flushPendingBodies();
    });

    const receipt = await executeBatch(control, null, capture, [{ op: "extract", selector: "body" }], {
      settle: false,
    });
    expect(receipt.apiExchanges).toEqual([]);
    expect(receipt.evidenceGap).toEqual({
      droppedNetworkReceipts: 0,
      droppedApiExchanges: 2,
    });
  });

  test("SessionTracer emits explicit gap entry on overrun cursor without duplicating retained exchanges", async () => {
    const bodies: Record<string, string> = {};
    for (let i = 1; i <= 7; i++) bodies[`r${i}`] = JSON.stringify({ id: i });
    const { capture, emitExchange } = makeBridgeAndCapture(bodies, { maxExchanges: 3 });

    const tracer = new SessionTracer(capture);
    const handle = tracer.start(
      { traceId: "overrun-trace" },
      {
        principalId: "p1",
        startUrl: ORIGIN,
        withTurn: (fn) => fn(),
      },
    );

    // Emit 7 exchanges before flush in a capacity-3 ring -> 4 fall off the ring.
    for (let i = 1; i <= 7; i++) emitExchange(`r${i}`, `/api/item/${i}`);
    await capture.flushPendingBodies();

    const firstFlush = tracer.flush();
    expect(firstFlush).toEqual({ recorded: 3, dropped: 4 });
    expect(handle.droppedExchanges).toBe(4);

    // Repeated flush with no new traffic must NOT duplicate retained exchanges or re-emit the gap.
    const secondFlush = tracer.flush();
    expect(secondFlush).toEqual({ recorded: 0, dropped: 0 });

    const signed = await handle.stop();
    expect(signed.droppedExchanges).toBe(4);
    const verified = parseAndVerifyTrace(signed.ndjson, signed.publicKeyPem);
    const gaps = verified.entries.filter((e) => e.kind === "gap");
    const httpUrls = verified.entries.filter((e) => e.kind === "http").map((e) => e.url);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ kind: "gap", reason: "http_ring_overrun", dropped: 4 });
    expect(httpUrls).toEqual([`${ORIGIN}/api/item/5`, `${ORIGIN}/api/item/6`, `${ORIGIN}/api/item/7`]);
  });

  test("SessionTracer signals gap instead of silent empty when byte cap evicts every exchange since cursor", async () => {
    const { capture, emitExchange } = makeBridgeAndCapture(
      { b1: JSON.stringify({ id: 1 }), b2: JSON.stringify({ id: 2 }) },
      { maxExchangeBytes: 64 },
    );
    const tracer = new SessionTracer(capture);
    const handle = tracer.start(
      { traceId: "empty-overrun-trace" },
      { principalId: "p1", startUrl: ORIGIN, withTurn: (fn) => fn() },
    );

    emitExchange("b1", "/api/b1");
    emitExchange("b2", "/api/b2");
    await capture.flushPendingBodies();

    expect(tracer.flush()).toEqual({ recorded: 0, dropped: 2 });
    expect(tracer.flush()).toEqual({ recorded: 0, dropped: 0 });
    const signed = await handle.stop();
    expect(signed.droppedExchanges).toBe(2);
    const verified = parseAndVerifyTrace(signed.ndjson, signed.publicKeyPem);
    expect(verified.entries.filter((e) => e.kind === "gap")).toEqual([
      expect.objectContaining({ kind: "gap", reason: "http_ring_overrun", dropped: 2 }),
    ]);
  });
});
