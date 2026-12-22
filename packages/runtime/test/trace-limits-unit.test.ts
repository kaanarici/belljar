// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  MAX_LEASE_TRACE_BYTES,
  MAX_TRACE_BYTES,
  MAX_TRACES_PER_LEASE,
  TraceRefusedError,
} from "@belljar/contracts/traces";
import type { NetworkCapture } from "../src/network-capture.ts";
import { SessionTracer } from "../src/session-tracing.ts";
import { parseAndVerifyTrace, TraceRecorder } from "../src/trace.ts";
import { compileTrace } from "../src/trace-compiler.ts";

const page = (id: number, tree: string) => ({
  url: "https://shop.test/",
  snapshotId: id,
  tree,
  estimatedTokens: 1,
});

function tracer() {
  const capture = {
    getExchangeCount: () => 0,
    waitForInFlightApiRequests: async () => {},
    getApiExchangesSince: () => ({ exchanges: [], nextCursor: 0, dropped: 0 }),
  } as unknown as NetworkCapture;
  const t = new SessionTracer(capture);
  const start = (traceId?: string) =>
    t.start(traceId === undefined ? {} : { traceId }, {
      principalId: "p",
      startUrl: "https://shop.test/",
      withTurn: (fn) => fn(),
    });
  return { t, start };
}

const refusal = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    if (error instanceof TraceRefusedError) return error.reason;
    throw error;
  }
};

describe("recording limits", () => {
  test("a recording that reaches its size limit is a signed, unbroken prefix that says what is missing", () => {
    const maxBytes = 64 * 1024;
    const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/", maxBytes });
    recorder.recordNavigate({ url: "https://shop.test/", finalUrl: "https://shop.test/", status: 200 });
    // Multi-byte text: the limit is on file bytes, not string length.
    for (let i = 1; i <= 50; i++) recorder.recordSnapshot(page(i, "é".repeat(2_000)));
    // Would still fit, but recording it would hide the hole before it.
    recorder.recordNavigate({ url: "https://shop.test/late", finalUrl: "https://shop.test/late" });

    const signed = recorder.finalize();
    expect(Buffer.byteLength(signed.ndjson)).toBeLessThanOrEqual(maxBytes);
    const { entries } = parseAndVerifyTrace(signed.ndjson, signed.publicKeyPem);
    const kept = entries.filter((e) => e.kind === "snapshot").map((e) => e.snapshotId);
    expect(kept.length).toBeGreaterThan(5);
    expect(kept).toEqual(kept.map((_, i) => i + 1));
    expect(entries.at(-1)).toMatchObject({ kind: "gap", reason: "size_limit", dropped: 51 - kept.length });
    expect(signed.droppedEntries).toBe(51 - kept.length);
    expect(signed.ndjson).not.toContain("/late");
    // Replaying a cut recording would silently skip its missing steps.
    expect(() => compileTrace(signed)).toThrow(/incomplete_trace/);
  });

  test("the last recordings are kept and the next one is refused before it starts", async () => {
    const { t, start } = tracer();
    for (let i = 0; i < MAX_TRACES_PER_LEASE; i++) await start(`rec-${i}`).stop();
    expect(refusal(() => start())).toBe("trace_limit_exceeded");
    expect(t.active).toBeUndefined();
    expect(t.finished.map((f) => f.summary.traceId)).toEqual(
      Array.from({ length: MAX_TRACES_PER_LEASE }, (_, i) => `rec-${i}`),
    );
  });

  test("an id is never reused and only one recording is active", async () => {
    const { start } = tracer();
    const first = start("checkout");
    expect(refusal(() => start("other"))).toBe("trace_already_active");
    await first.stop();
    expect(refusal(() => start("checkout"))).toBe("trace_already_exists");
  });

  test("a session never holds more than its byte budget, and stopping a full recording stays fast", async () => {
    const { t, start } = tracer();
    const tree = "x".repeat(1024 * 1024);
    const stops: number[] = [];
    while (refusal(() => start()) === undefined) {
      for (let i = 0; i < 40; i++) t.recorder?.recordSnapshot(page(i, tree));
      const before = performance.now();
      const signed = await t.stopActive();
      stops.push(performance.now() - before);
      expect(signed?.droppedEntries).toBeGreaterThan(0);
    }
    const held = t.finished.reduce((sum, f) => sum + f.file.byteLength, 0);
    expect(held).toBeLessThanOrEqual(MAX_LEASE_TRACE_BYTES);
    expect(held).toBeGreaterThan(MAX_LEASE_TRACE_BYTES - 2 * MAX_TRACE_BYTES);
    // Blocks the daemon's event loop; unbounded recordings took 700 to 900 ms at 210 MiB.
    expect(Math.min(...stops)).toBeLessThan(250);
  });
});
