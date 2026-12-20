// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CapacityV1, CreateLease } from "@belljar/contracts";
import { type CreateHandle, NodePlacementPool } from "../src/placement.ts";

const SPEC = { ttlMs: 60_000 } as unknown as CreateLease;

function makeCap(overrides: Partial<CapacityV1> = {}): CapacityV1 {
  return {
    nodeId: "n1",
    bootId: "boot-n1",
    sampledAtMs: Date.now(),
    state: "accepting",
    engineDigest: "sha256:test",
    isolation: "process_single_use",
    renderModes: ["headless-new"],
    warmSlots: 0,
    activeSlots: 0,
    maxActiveSlots: 6,
    freeMemoryMiB: 64_000,
    freeCores: 32,
    coldCost: { memoryMiB: 1_000, cores: 0.5 },
    warmPromotionCost: { memoryMiB: 500, cores: 0.25 },
    ...overrides,
  };
}

function makePool() {
  const pendingPolls: Array<(cap: CapacityV1) => void> = [];
  const pool = new NodePlacementPool({
    nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
    sampleK: 1,
    staleAfterMs: 60_000,
    fetch: (() =>
      new Promise<Response>((resolve) => {
        pendingPolls.push((cap) => resolve(Response.json(cap)));
      })) as unknown as typeof globalThis.fetch,
  });
  const poll = async (cap: CapacityV1) => {
    const p = pool.pollNode("n1");
    pendingPolls.shift()?.(cap);
    await p;
  };
  return { pool, pendingPolls, poll };
}

/** Counts how many more creates the pool would admit right now, then releases the probes. */
function admittable(pool: NodePlacementPool): { total: number; warm: number } {
  const probes: CreateHandle[] = [];
  let warm = 0;
  for (let i = 0; i < 64; i++) {
    const candidate = pool.selectCandidate(SPEC);
    if (!candidate) break;
    if (candidate.warm) warm += 1;
    probes.push(pool.beginCreate(candidate.nodeId, candidate.warm));
  }
  for (const release of probes) release();
  return { total: probes.length, warm };
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

describe("NodePlacementPool in-flight creates already counted by /capacity", () => {
  test("Wave 113B repro: cold spawns admitted on the daemon are not double-counted", async () => {
    const { pool, poll } = makePool();
    await poll(makeCap({ warmSlots: 2 }));
    expect(admittable(pool)).toEqual({ total: 6, warm: 2 });

    const cold = [
      pool.beginCreate("n1", false),
      pool.beginCreate("n1", false),
      pool.beginCreate("n1", false),
    ];
    expect(admittable(pool).total).toBe(3);

    // The daemon admits before spawning, so /capacity already counts the 3 slow cold spawns.
    await poll(makeCap({ warmSlots: 2, activeSlots: 3, freeMemoryMiB: 61_000, freeCores: 30.5 }));
    expect(admittable(pool)).toEqual({ total: 3, warm: 2 });

    for (const create of cold) {
      create.accept();
      create();
    }
    expect(pool.getPendingEventCount("n1")).toBe(0);
    expect(admittable(pool).total).toBe(3);
    pool.stop();
  });

  test("a burst before any poll still cannot stampede past maxActiveSlots", async () => {
    const { pool, poll } = makePool();
    await poll(makeCap());
    const burst: CreateHandle[] = [];
    for (let i = 0; i < 6; i++) {
      const candidate = pool.selectCandidate(SPEC);
      expect(candidate?.nodeId).toBe("n1");
      burst.push(pool.beginCreate("n1", false));
    }
    expect(pool.selectCandidate(SPEC)).toBeNull();

    // A poll that has only seen 4 of the 6 admissions so far keeps the node full.
    await poll(makeCap({ activeSlots: 4 }));
    expect(pool.selectCandidate(SPEC)).toBeNull();
    await poll(makeCap({ activeSlots: 6 }));
    expect(pool.selectCandidate(SPEC)).toBeNull();

    for (const create of burst) {
      create.accept();
      create();
    }
    expect(pool.getPendingEventCount("n1")).toBe(0);
    expect(pool.selectCandidate(SPEC)).toBeNull();
    pool.stop();
  });

  test("accepting a create already counted in a poll does not push a duplicate pending accept", async () => {
    const { pool, poll } = makePool();
    await poll(makeCap());
    const counted = pool.beginCreate("n1", false);
    await poll(makeCap({ activeSlots: 1 }));
    const uncounted = pool.beginCreate("n1", false);

    counted.accept();
    counted.accept();
    counted();
    expect(pool.getPendingEventCount("n1")).toBe(0);

    uncounted.accept();
    uncounted();
    expect(pool.getPendingEventCount("n1")).toBe(1);
    expect(admittable(pool).total).toBe(4);
    pool.stop();
  });

  test("a counted create that fails refreshes /capacity; an uncounted one does not", async () => {
    const { pool, pendingPolls, poll } = makePool();
    await poll(makeCap());
    const uncounted = pool.beginCreate("n1", false);
    uncounted();
    expect(pendingPolls).toHaveLength(0);

    const refused = pool.beginCreate("n1", false);
    await poll(makeCap({ activeSlots: 1 }));
    expect(admittable(pool).total).toBe(5);
    refused();
    refused();
    expect(pendingPolls).toHaveLength(1);
    pendingPolls.shift()?.(makeCap({ activeSlots: 0 }));
    await flush();
    expect(pool.getNodeCapacity("n1")?.activeSlots).toBe(0);
    expect(admittable(pool).total).toBe(6);

    // A stopped pool never schedules the refresh.
    const late = pool.beginCreate("n1", false);
    await poll(makeCap({ activeSlots: 1 }));
    pool.stop();
    late();
    expect(pendingPolls).toHaveLength(0);
  });

  test("warm promotion, lease end and cold spawn interleave without under- or over-counting", async () => {
    const { pool, pendingPolls, poll } = makePool();
    await poll(makeCap({ maxActiveSlots: 3, warmSlots: 2 }));
    expect(admittable(pool)).toEqual({ total: 3, warm: 2 });

    // Warm promotion observed in /capacity while still in flight.
    const warm = pool.beginCreate("n1", true);
    expect(admittable(pool)).toEqual({ total: 2, warm: 1 });
    await poll(makeCap({ maxActiveSlots: 3, warmSlots: 1, activeSlots: 1 }));
    expect(admittable(pool)).toEqual({ total: 2, warm: 1 });
    warm.accept();
    warm();
    expect(pool.getPendingEventCount("n1")).toBe(0);

    // A cold spawn starts, then the warm lease ends; the end-triggered poll sees the cold admission.
    const cold = pool.beginCreate("n1", false);
    pool.recordEndedLease("n1");
    expect(pendingPolls).toHaveLength(1);
    expect(admittable(pool).total).toBe(2);
    pendingPolls.shift()?.(makeCap({ maxActiveSlots: 3, warmSlots: 1, activeSlots: 1 }));
    await flush();
    expect(pool.getPendingEventCount("n1")).toBe(0);
    expect(admittable(pool)).toEqual({ total: 2, warm: 1 });

    cold.accept();
    cold();
    expect(pool.getPendingEventCount("n1")).toBe(0);
    expect(admittable(pool).total).toBe(2);

    // Steady-state poll agrees and nothing drifts.
    await poll(makeCap({ maxActiveSlots: 3, warmSlots: 1, activeSlots: 1 }));
    expect(admittable(pool)).toEqual({ total: 2, warm: 1 });
    pool.stop();
  });

  test("a daemon reboot un-counts surviving in-flight creates", async () => {
    const { pool, poll } = makePool();
    await poll(makeCap());
    const create = pool.beginCreate("n1", false);
    await poll(makeCap({ activeSlots: 1 }));
    expect(admittable(pool).total).toBe(5);
    await poll(makeCap({ bootId: "boot-n1-b", activeSlots: 0 }));
    expect(admittable(pool).total).toBe(5);
    create.accept();
    expect(pool.getPendingEventCount("n1")).toBe(1);
    pool.stop();
    create();
  });

  test("default staleAfterMs scales with pollIntervalMs so healthy nodes do not go stale before their next poll", async () => {
    const fetchOk = (async () => Response.json(makeCap())) as unknown as typeof globalThis.fetch;
    const slowPool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      pollIntervalMs: 10_000,
      fetch: fetchOk,
    });
    const defaultPool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      fetch: fetchOk,
    });
    const explicitPool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      pollIntervalMs: 60_000,
      staleAfterMs: 4_000,
      fetch: fetchOk,
    });
    try {
      await slowPool.pollNode("n1");
      await defaultPool.pollNode("n1");
      await explicitPool.pollNode("n1");
      const now = Date.now();

      // With pollIntervalMs=10s and omitted staleAfterMs, node stays eligible past 6s (until 3x=30s).
      expect(slowPool.hasAcceptingNode(now + 7_000)).toBe(true);
      expect(slowPool.selectCandidate(SPEC, new Set(), now + 7_000)?.nodeId).toBe("n1");
      expect(slowPool.hasAcceptingNode(now + 31_000)).toBe(false);
      expect(slowPool.selectCandidate(SPEC, new Set(), now + 31_000)).toBeNull();

      // Default pollIntervalMs=2s preserves the 6s staleness window.
      expect(defaultPool.hasAcceptingNode(now + 5_000)).toBe(true);
      expect(defaultPool.hasAcceptingNode(now + 7_000)).toBe(false);

      // Explicit staleAfterMs is still honored verbatim.
      expect(explicitPool.hasAcceptingNode(now + 3_000)).toBe(true);
      expect(explicitPool.hasAcceptingNode(now + 5_000)).toBe(false);
    } finally {
      slowPool.stop();
      defaultPool.stop();
      explicitPool.stop();
    }
  });
});
