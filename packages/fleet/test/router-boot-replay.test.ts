// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { type CreateLease, HTTP_V1_ROUTES } from "@belljar/contracts";
import { SqliteCreateIntentStore } from "../src/intents.ts";
import { FleetRouter } from "../src/router.ts";

const ACTOR = { principalId: "tenant-boot", credentialId: "k1" };
const SPEC = { ttlMs: 60_000 } as unknown as CreateLease;

/** One daemon whose create journal survives reboots: a dead boot's attempt answers 410, a live one replays. */
function daemon() {
  const state = { boot: 1, uncertain: false, creates: 0 };
  const journal = new Map<string, { leaseId: string; boot: number }>();
  const json = (status: number, body: unknown) => Response.json(body, { status });
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === HTTP_V1_ROUTES.capacity) {
      return json(200, {
        nodeId: "n1",
        bootId: `boot-${state.boot}`,
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "d",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 0,
        activeSlots: 0,
        maxActiveSlots: 8,
        freeMemoryMiB: 10_000,
        freeCores: 8,
        coldCost: { memoryMiB: 1229, cores: 0.45 },
        warmPromotionCost: { memoryMiB: 768, cores: 0.44 },
      });
    }
    const attemptId = new Headers(init?.headers).get("idempotency-key") ?? "";
    let entry = journal.get(attemptId);
    if (entry && entry.boot !== state.boot) {
      return json(410, { error: { code: "lease_lost", reason: "owner_boot_lost" } });
    }
    if (!entry) {
      state.creates += 1;
      entry = { leaseId: `L${state.creates}`, boot: state.boot };
      journal.set(attemptId, entry);
    }
    if (state.uncertain) return json(503, { error: { code: "service_unavailable" } });
    const deadlineMs = Date.now() + 60_000;
    const acquired = {
      ok: true,
      leaseId: entry.leaseId,
      requestId: attemptId,
      principalId: ACTOR.principalId,
      generation: 1,
      state: "pending",
      acquiredAtMs: Date.now(),
      deadlineMs,
    };
    const status = { leaseId: entry.leaseId, generation: 1, state: "pending", deadlineMs };
    return json(201, { handle: "", bootId: `boot-${state.boot}`, acquired, status });
  };
  return { state, fetch: fetch as typeof globalThis.fetch };
}

async function setup() {
  const node = daemon();
  const store = new SqliteCreateIntentStore(":memory:");
  const router = new FleetRouter({
    nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "cap" }],
    routeSecret: "x".repeat(40),
    intentStore: store,
    staleAfterMs: 1e12,
    reconcileIntervalMs: 0,
    fetch: node.fetch,
  });
  await router.pool.pollAllNow();
  return { node, router, store };
}

describe("FleetRouter create after an owner reboot", () => {
  test("a stale cached boot id replays the attempt instead of declaring a live lease lost", async () => {
    const { node, router } = await setup();
    try {
      node.state.boot = 2; // reboot before the router's next poll
      node.state.uncertain = true;
      const first = await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      expect(first).toMatchObject({ ok: false, status: 503, code: "placement_unknown" });
      await router.pool.pollAllNow();
      node.state.uncertain = false;

      const retry = await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      expect(retry.ok).toBe(true);
      if (!retry.ok) return;
      expect(retry.reply.acquired.leaseId).toBe("L1");
      expect(router.owner(retry.reply.handle)?.bootId).toBe("boot-2");
      expect(node.state.creates).toBe(1);

      const replay = await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      expect(replay.ok && router.owner(replay.reply.handle)?.bootId).toBe("boot-2");
    } finally {
      await router.close();
    }
  });

  test("an attempt the dead boot served is still answered lost by the daemon journal", async () => {
    const { node, router, store } = await setup();
    try {
      node.state.uncertain = true;
      await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      node.state.boot = 2;
      node.state.uncertain = false;
      await router.pool.pollAllNow();

      const retry = await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      expect(retry).toMatchObject({ ok: false, status: 410, code: "lease_lost" });
      expect((await store.get(ACTOR.principalId, ACTOR.credentialId, "k1"))?.state).toBe("lost");
      expect(node.state.creates).toBe(1);
    } finally {
      await router.close();
    }
  });

  test("a double node reboot between capacity poll and create reply signs with the serving daemon boot id", async () => {
    const { node, router } = await setup();
    try {
      // Router's cached capacity still has boot-1; node reboots twice (boot-2 -> boot-3) before poll.
      node.state.boot = 2;
      node.state.boot = 3;
      const created = await router.place(ACTOR, "k-double-reboot", SPEC, { bearerToken: "tok" });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.reply.bootId).toBe("boot-3");
      expect(router.owner(created.reply.handle)?.bootId).toBe("boot-3");

      // Subsequent idempotent replay before capacity poll also keeps boot-3.
      const replayed = await router.place(ACTOR, "k-double-reboot", SPEC, { bearerToken: "tok" });
      expect(replayed.ok && router.owner(replayed.reply.handle)?.bootId).toBe("boot-3");
    } finally {
      await router.close();
    }
  });
});
