// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CapacityV1, CreateLease } from "@belljar/contracts";
import { NodePlacementPool } from "../src/placement.ts";

const SPEC = { ttlMs: 60_000 } as unknown as CreateLease;

function makeCap(nodeId: string, overrides: Partial<CapacityV1> = {}): CapacityV1 {
  return {
    nodeId,
    bootId: `boot-${nodeId}`,
    sampledAtMs: Date.now(),
    state: "accepting",
    engineDigest: "sha256:test",
    isolation: "process_single_use",
    renderModes: ["headless-new"],
    warmSlots: 0,
    activeSlots: 0,
    maxActiveSlots: 2,
    freeMemoryMiB: 4_000,
    freeCores: 4,
    coldCost: { memoryMiB: 1_000, cores: 0.5 },
    warmPromotionCost: { memoryMiB: 500, cores: 0.25 },
    ...overrides,
  };
}

describe("NodePlacementPool in-flight accounting and capacity refusal penalty", () => {
  test("subtracts locally in-flight creates so bursts inside a poll interval spread across nodes", async () => {
    const caps = new Map<string, CapacityV1>([
      ["n1", makeCap("n1", { maxActiveSlots: 1, warmSlots: 1 })],
      ["n2", makeCap("n2", { maxActiveSlots: 1, warmSlots: 1 })],
    ]);
    const pool = new NodePlacementPool({
      nodes: [
        { nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" },
        { nodeId: "n2", origin: "http://127.0.0.1:7102", capacityKey: "k" },
      ],
      sampleK: 2,
      staleAfterMs: 60_000,
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        const nodeId = url.port === "7101" ? "n1" : "n2";
        return Response.json(caps.get(nodeId));
      }) as typeof globalThis.fetch,
    });
    await pool.pollAllNow();

    const first = pool.selectCandidate(SPEC);
    expect(first).not.toBeNull();
    if (!first) return;
    const releaseFirst = pool.beginCreate(first.nodeId, first.warm);

    const second = pool.selectCandidate(SPEC);
    expect(second).not.toBeNull();
    expect(second?.nodeId).not.toBe(first.nodeId);
    if (!second) return;
    const releaseSecond = pool.beginCreate(second.nodeId, second.warm);

    // Both nodes now have 0 effective slots left in flight.
    expect(pool.selectCandidate(SPEC)).toBeNull();

    releaseFirst();
    releaseSecond();
    expect(pool.selectCandidate(SPEC)).not.toBeNull();

    // Sequential accepted creates also stay subtracted until the next capacity poll refreshes counts.
    const seq1 = pool.selectCandidate(SPEC);
    expect(seq1).not.toBeNull();
    if (!seq1) return;
    pool.recordAcceptedCreate(seq1.nodeId, seq1.warm);
    const seq2 = pool.selectCandidate(SPEC);
    expect(seq2?.nodeId).not.toBe(seq1.nodeId);
    if (seq2) pool.recordAcceptedCreate(seq2.nodeId, seq2.warm);
    expect(pool.selectCandidate(SPEC)).toBeNull();

    await pool.pollAllNow();
    expect(pool.selectCandidate(SPEC)).not.toBeNull();
    pool.stop();
  });

  test("softly penalizes a node after 429 capacity_refused without opening its transport breaker", async () => {
    const caps = new Map<string, CapacityV1>([
      ["n1", makeCap("n1", { maxActiveSlots: 4 })],
      ["n2", makeCap("n2", { maxActiveSlots: 4 })],
    ]);
    const pool = new NodePlacementPool({
      nodes: [
        { nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" },
        { nodeId: "n2", origin: "http://127.0.0.1:7102", capacityKey: "k" },
      ],
      sampleK: 2,
      staleAfterMs: 60_000,
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        const nodeId = url.port === "7101" ? "n1" : "n2";
        return Response.json(caps.get(nodeId));
      }) as typeof globalThis.fetch,
    });
    await pool.pollAllNow();

    pool.recordCapacityRefusal("n1");
    expect(pool.isPlacementBreakerOpen("n1")).toBe(false);
    for (let i = 0; i < 6; i++) {
      expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n2");
    }
    // Still selectable when n2 is excluded.
    expect(pool.selectCandidate(SPEC, new Set(["n2"]))?.nodeId).toBe("n1");
    pool.stop();
  });
});
