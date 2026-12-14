import { describe, expect, test } from "bun:test";
import type { BrowserControl } from "@belljar/contracts";
import type { CdpSessionBridge } from "../src/cdp-bridge.ts";
import {
  awaitExpectation,
  collectObservedRequests,
  findServerRejection,
} from "../src/executor/expectations.ts";
import { NetworkCapture } from "../src/network-capture.ts";

const ORIGIN = "https://shop.test";
type Handler = (params: Record<string, unknown>) => void;

/** Chrome-free CDP bridge: tests emit Network.* events by hand. */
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

function harness(bodies: Record<string, string> = {}) {
  const { bridge, emit } = fakeBridge(bodies);
  const capture = new NetworkCapture(bridge);
  const start = (requestId: string, path: string, type: string, method = "GET") =>
    emit("Network.requestWillBeSent", { requestId, type, request: { url: `${ORIGIN}${path}`, method } });
  const respond = (requestId: string, status: number, contentType = "application/json") =>
    emit("Network.responseReceived", {
      requestId,
      response: { status, headers: { "content-type": contentType } },
    });
  const finish = (requestId: string) => emit("Network.loadingFinished", { requestId, encodedDataLength: 2 });
  return { capture, start, respond, finish };
}

/** What `evaluateInput` observes: post-mark receipts (none here) merged with post-mark exchanges. */
function observedSince(capture: NetworkCapture, seq: number) {
  return collectObservedRequests([], capture.getObservedExchangesSince(seq));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("action network attribution", () => {
  test("a JSON 404 favicon fetched during goto or during the click never becomes server_rejected", async () => {
    const { capture, start, respond, finish } = harness({ fav: '{"error":"not found"}' });
    start("fav", "/favicon.ico", "Other");
    const mark = capture.markActionStart(ORIGIN);
    start("icon", "/apple-touch-icon-precomposed.png", "Image");
    const settleFilter = { sinceSeq: mark.seq, origin: ORIGIN, ignoreStreaming: true };
    expect(capture.hasPendingSettleRequests(settleFilter)).toBe(false);
    respond("fav", 404);
    respond("icon", 404);
    finish("fav");
    finish("icon");
    await capture.flushPendingBodies();
    expect(capture.getApiExchanges()).toEqual([]);
    expect(findServerRejection(observedSince(capture, mark.seq), ORIGIN)).toBeUndefined();
  });

  test("passive assets with JSON error bodies are not API candidates; a JSON 200 document still is", async () => {
    const { capture, start, respond, finish } = harness({ doc: '{"ok":true}', css: '{"e":1}' });
    start("css", "/app.css", "Stylesheet");
    start("doc", "/data.json", "Document");
    respond("css", 404);
    respond("doc", 200);
    expect(capture.getInFlightApiRequests()).toEqual([]);
    finish("css");
    finish("doc");
    await capture.flushPendingBodies();
    expect(capture.getApiExchanges().map((ex) => ex.pathname)).toEqual(["/data.json"]);
    expect(capture.getObservedExchangesSince(0)[0]?.resourceType).toBe("document");
  });

  test("a pre-action fetch 404 whose body lands after stepApiStart does not poison the action", async () => {
    const { capture, start, respond, finish } = harness({ old: '{"error":"gone"}', save: '{"id":1}' });
    start("old", "/api/stale", "Fetch");
    respond("old", 404);
    const mark = capture.markActionStart(ORIGIN);
    const stepApiStart = capture.getExchangeCount();
    start("save", "/api/save", "Fetch", "POST");
    finish("old");
    respond("save", 200);
    finish("save");
    await capture.flushPendingBodies();
    // The completion-order cursor still sees the stale 404; the start-order cursor does not.
    const legacy = collectObservedRequests([], capture.getApiExchanges(stepApiStart));
    expect(findServerRejection(legacy, ORIGIN)?.status).toBe(404);
    const observed = observedSince(capture, mark.seq);
    expect(observed.map((r) => `${r.method} ${r.status} ${r.resourceType}`)).toEqual(["POST 200 fetch"]);
    expect(findServerRejection(observed, ORIGIN)).toBeUndefined();
  });

  test("an action-triggered same-origin fetch/xhr 4xx/5xx is still server_rejected", async () => {
    const { capture, start, respond, finish } = harness({ a: '{"error":"bad"}', b: '{"error":"boom"}' });
    const mark = capture.markActionStart(ORIGIN);
    start("a", "/api/save", "XHR", "POST");
    start("b", "/api/commit", "Fetch", "POST");
    respond("a", 400);
    respond("b", 500);
    finish("b");
    finish("a");
    await capture.flushPendingBodies();
    const rejected = findServerRejection(observedSince(capture, mark.seq), ORIGIN);
    expect(rejected).toEqual({ method: "POST", url: `${ORIGIN}/api/commit`, status: 500 });
  });

  test("legacy exchanges without a resource type keep the fetch default", () => {
    const observed = collectObservedRequests(
      [],
      [
        {
          requestId: "x",
          method: "post",
          url: `${ORIGIN}/api/x`,
          origin: ORIGIN,
          pathname: "/api/x",
          queryParams: {},
          status: 409,
          contentType: "application/json",
          requestHeaders: {},
          responseHeaders: {},
          responseBytes: 0,
          durationMs: 1,
          authRequired: false,
          capturedAtMs: 0,
        },
      ],
    );
    expect(observed[0]?.resourceType).toBe("fetch");
    expect(findServerRejection(observed, ORIGIN)?.status).toBe(409);
  });
});

describe("event-driven settlement", () => {
  test("waitForNetworkIdle resolves right after idleMs and re-arms on a request inside the window", async () => {
    const { capture, start, respond, finish } = harness({ a: "{}", b: "{}" });
    const mark = capture.markActionStart(ORIGIN);
    const filter = { sinceSeq: mark.seq, origin: ORIGIN, ignoreStreaming: true };
    start("a", "/api/a", "Fetch");
    const t0 = performance.now();
    const idle = capture.waitForNetworkIdle(40, 2_000, filter).then((ok) => ({ ok, at: performance.now() }));
    respond("a", 200);
    finish("a");
    const firstDone = performance.now();
    await sleep(20);
    start("b", "/api/b", "Fetch");
    await sleep(7);
    respond("b", 200);
    finish("b");
    const secondDone = performance.now();
    const { ok, at } = await idle;
    expect(ok).toBe(true);
    expect(at - firstDone).toBeGreaterThanOrEqual(40);
    expect(at - secondDone).toBeGreaterThanOrEqual(39);
    expect(at - secondDone).toBeLessThan(55);
    expect(at - t0).toBeLessThan(200);
  });

  test("waitForNetworkIdle wakes on the exact idle boundary rather than a 15 ms poll step", async () => {
    const { capture, start, respond, finish } = harness({ a: "{}" });
    const mark = capture.markActionStart(ORIGIN);
    start("a", "/api/a", "Fetch");
    respond("a", 200);
    finish("a");
    const done = performance.now();
    expect(await capture.waitForNetworkIdle(23, 1_000, { sinceSeq: mark.seq })).toBe(true);
    const elapsed = performance.now() - done;
    expect(elapsed).toBeGreaterThanOrEqual(22);
    expect(elapsed).toBeLessThan(35);
  });

  test("a stuck request times out at the deadline, and close() wakes waiters immediately", async () => {
    const { capture, start } = harness();
    start("stuck", "/api/stuck", "Fetch");
    const t0 = performance.now();
    expect(await capture.waitForNetworkIdle(10, 60)).toBe(false);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(59);
    const waiting = capture.waitForInFlightApiRequests(5_000);
    const closedAt = performance.now();
    capture.close();
    expect(await waiting).toBe(false);
    expect(performance.now() - closedAt).toBeLessThan(200);
  });

  test("waitForInFlightApiRequests resolves as soon as the last API request finishes", async () => {
    const { capture, start, respond, finish } = harness({ a: "{}" });
    start("a", "/api/a", "Fetch");
    const waiting = capture.waitForInFlightApiRequests(2_000).then((ok) => ({ ok, at: performance.now() }));
    await sleep(5);
    respond("a", 200);
    finish("a");
    const doneAt = performance.now();
    const { ok, at } = await waiting;
    expect(ok).toBe(true);
    expect(at - doneAt).toBeLessThan(15);
  });

  test("awaitExpectation resolves on the network event instead of the next 25 ms poll", async () => {
    const { capture, start, respond, finish } = harness({ save: '{"id":1}' });
    const mark = capture.markActionStart(ORIGIN);
    const control = {} as BrowserControl;
    const pending = awaitExpectation(
      control,
      { request: { method: "POST", path: "/api/save" } },
      () => observedSince(capture, mark.seq),
      Date.now() + 2_000,
      (listener) => capture.onNetworkUpdate(listener),
    ).then((verdict) => ({ verdict, at: performance.now() }));
    await sleep(4);
    start("save", "/api/save", "Fetch", "POST");
    respond("save", 201);
    finish("save");
    const sentAt = performance.now();
    const { verdict, at } = await pending;
    expect(verdict).toEqual({
      kind: "matched",
      requestMatched: { method: "POST", url: `${ORIGIN}/api/save`, status: 201 },
    });
    expect(at - sentAt).toBeLessThan(12);
  });
});
