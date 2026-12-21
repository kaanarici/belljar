// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CapacityV1 } from "@belljar/contracts";
import { createFleetRouterServer } from "../src/index.ts";
import { NodePlacementPool } from "../src/placement.ts";

const CAP_KEY = "cap-key-engine-label-0000000000000000";

function capacity(nodeId: string, port: number, label?: string): [number, CapacityV1] {
  return [
    port,
    {
      nodeId,
      bootId: `boot-${nodeId}`,
      sampledAtMs: Date.now(),
      state: "accepting",
      engineDigest: `sha256:${"a".repeat(64)}`,
      isolation: "process_single_use",
      renderModes: ["headless-new"],
      warmSlots: 0,
      activeSlots: 0,
      maxActiveSlots: 8,
      freeMemoryMiB: 8192,
      freeCores: 8,
      coldCost: { memoryMiB: 256, cores: 0.5 },
      warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
      ...(label
        ? {
            engine: {
              kind: "custom_chromium" as const,
              productName: "Chromium",
              version: "136.0.0.0",
              major: 136,
              digest: `sha256:${"a".repeat(64)}`,
              label,
            },
          }
        : {}),
    },
  ];
}

async function poolWith(caps: Array<[number, CapacityV1]>): Promise<NodePlacementPool> {
  const byPort = new Map(caps.map(([port, cap]) => [String(port), cap]));
  const pool = new NodePlacementPool({
    nodes: caps.map(([port, cap]) => ({
      nodeId: cap.nodeId,
      origin: `http://127.0.0.1:${port}`,
      capacityKey: CAP_KEY,
    })),
    staleAfterMs: 60_000,
    fetch: (async (input: string | URL | Request) => {
      const port = new URL(String(input)).port;
      const cap = byPort.get(port);
      return cap ? Response.json(cap) : new Response("down", { status: 503 });
    }) as unknown as typeof globalThis.fetch,
  });
  for (const [, cap] of caps) await pool.pollNode(cap.nodeId);
  return pool;
}

describe("NodePlacementPool & FleetRouter engineLabel affinity", () => {
  test("routes engineLabel leases strictly to the node advertising that label", async () => {
    const pool = await poolWith([
      capacity("stock-a", 19981),
      capacity("stock-b", 19982),
      capacity("patched", 19983, "patched-v1"),
      capacity("other-patched", 19984, "patched-v2"),
    ]);
    expect(pool.hasFreshNodeForEngineLabel("patched-v1")).toBe(true);
    expect(pool.hasFreshNodeForEngineLabel("does-not-exist")).toBe(false);
    for (let i = 0; i < 25; i++) {
      expect(pool.selectCandidate({ ttlMs: 30_000, engineLabel: "patched-v1" })?.nodeId).toBe("patched");
    }
    const unlabeled = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const id = pool.selectCandidate({ ttlMs: 30_000 })?.nodeId;
      if (id) unlabeled.add(id);
    }
    expect(unlabeled.size).toBeGreaterThan(1);
  });

  test("returns null when no node carries the requested label and 400 engine_label_mismatch via FleetRouter", async () => {
    const pool = await poolWith([capacity("stock-a", 19985), capacity("patched", 19986, "patched-v2")]);
    expect(pool.selectCandidate({ ttlMs: 30_000, engineLabel: "patched-v1" })).toBeNull();
    expect(
      pool.selectCandidate({ ttlMs: 30_000, engineLabel: "patched-v2" }, new Set(["patched"])),
    ).toBeNull();

    const [, cap] = capacity("only-stock", 19987);
    const router = createFleetRouterServer({
      nodes: [{ nodeId: "only-stock", origin: "http://127.0.0.1:19987", capacityKey: CAP_KEY }],
      keyring: { activeKid: "k1", keys: { k1: "fleet-engine-label-unit-secret-material" } },
      intentsDbPath: ":memory:",
      authTokens: [{ key: "belljar_sk_fleet_unit_0123456789abcd", tenantId: "t1", keyId: "k1" }],
      nodeServiceToken: "belljar_svc_fleet_unit_0123456789abcd",
      fetch: (async () => Response.json(cap)) as unknown as typeof globalThis.fetch,
      pollIntervalMs: 60_000,
    });
    try {
      await router.router.pool.pollAllNow();
      const res = await fetch(`${router.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: "Bearer belljar_sk_fleet_unit_0123456789abcd",
          "content-type": "application/json",
          "idempotency-key": "idem-engine-label-400",
        },
        body: JSON.stringify({ ttlMs: 30_000, engineLabel: "nonexistent-engine" }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { code: "bad_request", reason: "engine_label_mismatch" },
      });
    } finally {
      await router.close();
    }
  });
});
