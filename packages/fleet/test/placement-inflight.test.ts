// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CapacityV1, CreateLease } from "@belljar/contracts";
import { MAX_PENDING_EVENTS, NodePlacementPool } from "../src/placement.ts";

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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDeferredFetch(): {
  pendingPolls: Array<ReturnType<typeof createDeferred<Response>>>;
  fetch: typeof globalThis.fetch;
} {
  const pendingPolls: Array<ReturnType<typeof createDeferred<Response>>> = [];
  const fetch = (async (_input: string | URL | Request) => {
    const deferred = createDeferred<Response>();
    pendingPolls.push(deferred);
    return deferred.promise;
  }) as typeof globalThis.fetch;
  return { pendingPolls, fetch };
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

  test("preserves creates accepted while a /capacity poll is in flight and syncs on a subsequent poll", async () => {
    const { pendingPolls, fetch } = makeDeferredFetch();
    const pool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      sampleK: 1,
      staleAfterMs: 60_000,
      fetch,
    });

    // Initial poll: 1-slot node starts with 1 free slot.
    const initialPoll = pool.pollNode("n1");
    expect(pendingPolls).toHaveLength(1);
    pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 1 })));
    await initialPoll;
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");

    // Start a /capacity poll while 1 slot is free, and hold its response open.
    const delayedPoll = pool.pollNode("n1");
    expect(pendingPolls).toHaveLength(2);

    // While the poll is in flight, a create is accepted and fills the only slot.
    pool.recordAcceptedCreate("n1", false);
    expect(pool.selectCandidate(SPEC)).toBeNull();

    // Delayed poll replies with stale pre-create capacity (1 free slot).
    pendingPolls[1]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 1 })));
    await delayedPoll;

    // Effective capacity must remain 0 (ineligible), not revert to 1.
    expect(pool.getNodeCapacity("n1")?.activeSlots).toBe(0);
    expect(pool.selectCandidate(SPEC)).toBeNull();

    // A subsequent poll started AFTER the create reconciles the pending delta with server truth.
    const syncFullPoll = pool.pollNode("n1");
    expect(pendingPolls).toHaveLength(3);
    pendingPolls[2]?.resolve(Response.json(makeCap("n1", { activeSlots: 1, maxActiveSlots: 1 })));
    await syncFullPoll;
    expect(pool.getNodeCapacity("n1")?.activeSlots).toBe(1);
    expect(pool.selectCandidate(SPEC)).toBeNull();

    // Once the lease completes on the node, the next poll restores eligibility (the old delta was pruned).
    const syncFreePoll = pool.pollNode("n1");
    expect(pendingPolls).toHaveLength(4);
    pendingPolls[3]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 1 })));
    await syncFreePoll;
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");
    pool.stop();
  });

  test("ignores out-of-order /capacity poll replies so an older poll cannot overwrite a newer one", async () => {
    const { pendingPolls, fetch } = makeDeferredFetch();
    const pool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      sampleK: 1,
      staleAfterMs: 60_000,
      fetch,
    });

    // poll1 starts before poll2.
    const poll1 = pool.pollNode("n1");
    const poll2 = pool.pollNode("n1");
    expect(pendingPolls).toHaveLength(2);

    // poll2 resolves first showing 0 available slots.
    pendingPolls[1]?.resolve(Response.json(makeCap("n1", { activeSlots: 1, maxActiveSlots: 1 })));
    const cap2 = await poll2;
    expect(cap2?.activeSlots).toBe(1);
    expect(pool.selectCandidate(SPEC)).toBeNull();

    // poll1 resolves later with stale 1 available slot -> must be ignored.
    pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 1 })));
    const cap1 = await poll1;
    expect(cap1).toBeNull();
    expect(pool.getNodeCapacity("n1")?.activeSlots).toBe(1);
    expect(pool.selectCandidate(SPEC)).toBeNull();

    // A newer poll started afterward still applies normally.
    const poll3 = pool.pollNode("n1");
    expect(pendingPolls).toHaveLength(3);
    pendingPolls[2]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 1 })));
    const cap3 = await poll3;
    expect(cap3?.activeSlots).toBe(0);
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");
    pool.stop();
  });

  test("preserves ended leases recorded while a stale /capacity poll is in flight", async () => {
    const { pendingPolls, fetch } = makeDeferredFetch();
    const pool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      sampleK: 1,
      staleAfterMs: 60_000,
      fetch,
    });

    const initialPoll = pool.pollNode("n1");
    pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 1, maxActiveSlots: 1 })));
    await initialPoll;
    expect(pool.selectCandidate(SPEC)).toBeNull();

    // Start a poll while the node is full, then end the lease while the poll is in flight.
    const delayedPoll = pool.pollNode("n1");
    expect(pendingPolls).toHaveLength(2);

    // recordEndedLease records the end delta and triggers an immediate refresh poll (pendingPolls[2]).
    pool.recordEndedLease("n1");
    expect(pendingPolls).toHaveLength(3);
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");

    // Stale delayedPoll returns activeSlots: 1; end delta (seq > pollStartSeq) keeps node eligible.
    pendingPolls[1]?.resolve(Response.json(makeCap("n1", { activeSlots: 1, maxActiveSlots: 1 })));
    await delayedPoll;
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");

    // Refresh poll triggered after recordEndedLease reconciles to activeSlots: 0.
    pendingPolls[2]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 1 })));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(pool.getNodeCapacity("n1")?.activeSlots).toBe(0);
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");
    pool.stop();
  });

  test("does not double-count a concurrent accept already reflected in a 2-slot node's /capacity reply", async () => {
    const { pendingPolls, fetch } = makeDeferredFetch();
    const pool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      sampleK: 1,
      staleAfterMs: 60_000,
      fetch,
    });

    const initialPoll = pool.pollNode("n1");
    pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 2 })));
    await initialPoll;

    // Poll starts while activeSlots is 0, then a create is accepted before the node handles /capacity.
    const inflightPoll = pool.pollNode("n1");
    pool.recordAcceptedCreate("n1", false);
    expect(pool.getPendingEventCount("n1")).toBe(1);

    // Node's /capacity reply ALREADY reflects that accepted lease (activeSlots: 1).
    pendingPolls[1]?.resolve(Response.json(makeCap("n1", { activeSlots: 1, maxActiveSlots: 2 })));
    await inflightPoll;

    // The in-flight accept was reconciled into activeSlots, leaving 1 free slot (not 0).
    expect(pool.getPendingEventCount("n1")).toBe(0);
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");

    // Accepting a second lease now fills the remaining slot cleanly.
    pool.recordAcceptedCreate("n1", false);
    expect(pool.selectCandidate(SPEC)).toBeNull();
    pool.stop();
  });

  test("reconciles 1 accept before poll + 1 accept during poll whether /capacity saw 1 or both", async () => {
    // Subcase A: poll sees only the pre-poll accept (activeSlots: 1).
    {
      const { pendingPolls, fetch } = makeDeferredFetch();
      const pool = new NodePlacementPool({
        nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
        sampleK: 1,
        staleAfterMs: 60_000,
        fetch,
      });

      const init = pool.pollNode("n1");
      pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 2 })));
      await init;

      pool.recordAcceptedCreate("n1", false);
      const poll = pool.pollNode("n1");
      pool.recordAcceptedCreate("n1", false);

      pendingPolls[1]?.resolve(Response.json(makeCap("n1", { activeSlots: 1, maxActiveSlots: 2 })));
      await poll;

      // Pre-poll accept pruned, post-poll accept preserved -> effective active = 1 + 1 = 2 (full).
      expect(pool.getPendingEventCount("n1")).toBe(1);
      expect(pool.selectCandidate(SPEC)).toBeNull();
      pool.stop();
    }

    // Subcase B: poll sees BOTH accepts (activeSlots: 2).
    {
      const { pendingPolls, fetch } = makeDeferredFetch();
      const pool = new NodePlacementPool({
        nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
        sampleK: 1,
        staleAfterMs: 60_000,
        fetch,
      });

      const init = pool.pollNode("n1");
      pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 2 })));
      await init;

      pool.recordAcceptedCreate("n1", false);
      const poll = pool.pollNode("n1");
      pool.recordAcceptedCreate("n1", false);

      pendingPolls[1]?.resolve(Response.json(makeCap("n1", { activeSlots: 2, maxActiveSlots: 2 })));
      await poll;

      // Both pre-poll and post-poll accepts reconciled -> effective active = 2 (not 3).
      expect(pool.getPendingEventCount("n1")).toBe(0);
      expect(pool.selectCandidate(SPEC)).toBeNull();

      // Ending 1 lease immediately frees 1 slot instead of canceling a phantom extra accept.
      pool.recordEndedLease("n1");
      expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");
      pool.stop();
    }
  });

  test("reconciles a concurrent accept cleanly during the first-ever poll", async () => {
    // Stale first poll (activeSlots: 0) preserves concurrent accept on a 1-slot node.
    {
      const { pendingPolls, fetch } = makeDeferredFetch();
      const pool = new NodePlacementPool({
        nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
        sampleK: 1,
        staleAfterMs: 60_000,
        fetch,
      });

      const firstPoll = pool.pollNode("n1");
      pool.recordAcceptedCreate("n1", false);
      pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 1 })));
      await firstPoll;

      expect(pool.getPendingEventCount("n1")).toBe(1);
      expect(pool.selectCandidate(SPEC)).toBeNull();
      pool.stop();
    }

    // First poll already observing the accept (activeSlots: 1) reconciles it on a 2-slot node.
    {
      const { pendingPolls, fetch } = makeDeferredFetch();
      const pool = new NodePlacementPool({
        nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
        sampleK: 1,
        staleAfterMs: 60_000,
        fetch,
      });

      const firstPoll = pool.pollNode("n1");
      pool.recordAcceptedCreate("n1", false);
      pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 1, maxActiveSlots: 2 })));
      await firstPoll;

      expect(pool.getPendingEventCount("n1")).toBe(0);
      expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");
      pool.stop();
    }
  });

  test("consumes an in-flight ended lease already reflected in /capacity so effective slots stay at 0", async () => {
    const { pendingPolls, fetch } = makeDeferredFetch();
    const pool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      sampleK: 1,
      staleAfterMs: 60_000,
      fetch,
    });

    const init = pool.pollNode("n1");
    pendingPolls[0]?.resolve(Response.json(makeCap("n1", { activeSlots: 1, maxActiveSlots: 1 })));
    await init;
    expect(pool.selectCandidate(SPEC)).toBeNull();

    // Poll starts while activeSlots is 1, lease ends concurrently, and poll already observes activeSlots: 0.
    const inflightPoll = pool.pollNode("n1");
    pool.recordEndedLease("n1");
    pendingPolls[1]?.resolve(Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 1 })));
    await inflightPoll;

    // The concurrent end was consumed -> effective active = 0 (not -1), so the next accept fills the 1-slot node.
    expect(pool.getPendingEventCount("n1")).toBe(0);
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");
    pool.recordAcceptedCreate("n1", false);
    expect(pool.selectCandidate(SPEC)).toBeNull();
    pool.stop();
  });

  test("bounds pendingEvents under repeated failed polls and clears cleanly on recovery", async () => {
    let failPolls = true;
    const pool = new NodePlacementPool({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "k" }],
      sampleK: 1,
      staleAfterMs: 60_000,
      breakerFailureThreshold: 10_000,
      fetch: (async (_input: string | URL | Request) => {
        if (failPolls) return new Response("unavailable", { status: 503 });
        return Response.json(makeCap("n1", { activeSlots: 0, maxActiveSlots: 2 }));
      }) as typeof globalThis.fetch,
    });

    // Stop background auto-polling on recordEndedLease so we control polls explicitly.
    pool.stop();
    const overflowCount = MAX_PENDING_EVENTS + 250;
    for (let i = 0; i < overflowCount; i++) {
      if (i % 5 === 0) {
        await pool.pollNode("n1");
      }
      if (i % 2 === 0) {
        pool.recordAcceptedCreate("n1", false);
      } else {
        pool.recordEndedLease("n1");
      }
      expect(pool.getPendingEventCount("n1")).toBeLessThanOrEqual(MAX_PENDING_EVENTS);
    }
    expect(pool.getPendingEventCount("n1")).toBe(MAX_PENDING_EVENTS);

    // Once polling recovers, the bounded backlog reconciles completely.
    failPolls = false;
    const recovered = await pool.pollNode("n1");
    expect(recovered?.activeSlots).toBe(0);
    expect(pool.getPendingEventCount("n1")).toBe(0);
    expect(pool.selectCandidate(SPEC)?.nodeId).toBe("n1");
  });
});
