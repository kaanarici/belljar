// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { HostAdmissionController, type HostAdmissionOptions } from "@belljar/contracts";
import type { SignedCohortManifest } from "../src/manifest.ts";
import type { MicroVmHost, MicroVmSlot, OrphanedVmCleanup } from "../src/microvm.ts";
import { WarmPool } from "../src/warm-pool.ts";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface FakeVmHostHarness {
  readonly vms: MicroVmHost;
  readonly bootStarts: number[];
  readonly destroyedIds: string[];
  bootCalls: number;
  inFlightBoots: number;
  peakInFlightBoots: number;
}

function createFakeVmHost(
  onBoot: (callIndex: number, admissionSlotId?: string) => Promise<void>,
): FakeVmHostHarness {
  const start = performance.now();
  const harness: FakeVmHostHarness = {
    bootStarts: [],
    destroyedIds: [],
    bootCalls: 0,
    inFlightBoots: 0,
    peakInFlightBoots: 0,
    vms: {
      unreapedCleanups: new Set<OrphanedVmCleanup>(),
      async boot(_strategy: string, _deadline: number, opts?: { admissionSlotId?: string }) {
        const callIndex = ++harness.bootCalls;
        harness.bootStarts.push(performance.now() - start);
        harness.inFlightBoots += 1;
        if (harness.inFlightBoots > harness.peakInFlightBoots) {
          harness.peakInFlightBoots = harness.inFlightBoots;
        }
        try {
          await onBoot(callIndex, opts?.admissionSlotId);
          return {
            id: `vm-${callIndex}`,
            bootStrategy: "warm_vm_pool",
            admissionSlotId: opts?.admissionSlotId,
          } as unknown as MicroVmSlot;
        } finally {
          harness.inFlightBoots -= 1;
        }
      },
      async destroySlot(slot: MicroVmSlot) {
        harness.destroyedIds.push(slot.id);
      },
      retainSlot(slot: MicroVmSlot, admissionSlotId?: string) {
        const orphan = { id: slot.id, admissionSlotId } as unknown as OrphanedVmCleanup;
        harness.vms.unreapedCleanups.add(orphan);
        return orphan;
      },
    } as unknown as MicroVmHost,
  };
  return harness;
}

function createPool(options: {
  size: number;
  refillQuietMs?: number;
  admission?: HostAdmissionOptions;
  onBoot: (callIndex: number, admissionSlotId?: string) => Promise<void>;
}) {
  const harness = createFakeVmHost(options.onBoot);
  const admission = new HostAdmissionController({
    hostMemoryMiB: 65_536,
    hostPhysicalCores: 8,
    maxConcurrentRefills: 2,
    ...options.admission,
  });
  const pool = new WarmPool({
    vms: harness.vms,
    admission,
    manifest: {} as SignedCohortManifest,
    bootStrategy: "warm_vm_pool",
    size: options.size,
    autoRefill: true,
    prewarmPageCache: false,
    ...(options.refillQuietMs !== undefined ? { refillQuietMs: options.refillQuietMs } : {}),
    verifyCohort: () => {},
    isClosing: () => false,
  });
  return { pool, harness, admission };
}

describe("WarmPool parallel refill lanes & adaptive quiet delay (KVM-free)", () => {
  test("warmup(4) with maxConcurrentRefills=2 boots 2 VMs in parallel (~80ms instead of ~160ms)", async () => {
    const { pool, harness, admission } = createPool({
      size: 4,
      admission: { maxConcurrentRefills: 2 },
      onBoot: async () => {
        await delay(40);
      },
    });

    const t0 = performance.now();
    await pool.warmup(4);
    const elapsedMs = performance.now() - t0;

    expect(pool.count).toBe(4);
    expect(harness.bootCalls).toBe(4);
    expect(harness.peakInFlightBoots).toBe(2);
    expect(elapsedMs).toBeGreaterThanOrEqual(70);
    expect(elapsedMs).toBeLessThan(140);
    expect(admission.getAdmissionSnapshot().slots).toEqual({ active: 0, warm: 4, inFlight: 0, total: 4 });
  });

  test("warmup(4) with maxConcurrentRefills=1 stays strictly sequential", async () => {
    const { pool, harness, admission } = createPool({
      size: 4,
      admission: { maxConcurrentRefills: 1 },
      onBoot: async () => {
        await delay(40);
      },
    });

    const t0 = performance.now();
    await pool.warmup(4);
    const elapsedMs = performance.now() - t0;

    expect(pool.count).toBe(4);
    expect(harness.bootCalls).toBe(4);
    expect(harness.peakInFlightBoots).toBe(1);
    expect(elapsedMs).toBeGreaterThanOrEqual(145);
    expect(admission.getAdmissionSnapshot().slots).toEqual({ active: 0, warm: 4, inFlight: 0, total: 4 });
  });

  test("empty pool uses adaptive ~100ms recovery by default, partially stocked accelerates when drained, and explicit refillQuietMs is honored", async () => {
    // 1. Empty pool with default refillQuietMs triggers fast adaptive recovery (~100ms, not 2000ms).
    const empty = createPool({
      size: 2,
      admission: { maxConcurrentRefills: 2 },
      onBoot: async () => {
        await delay(10);
      },
    });
    try {
      const t0 = performance.now();
      empty.pool.scheduleRefill();
      await Promise.all(empty.pool.pending());
      const elapsedMs = performance.now() - t0;

      expect(empty.pool.count).toBe(2);
      expect(empty.harness.peakInFlightBoots).toBe(2);
      expect(empty.harness.bootStarts[0] ?? 0).toBeGreaterThanOrEqual(75);
      expect(elapsedMs).toBeLessThan(400);
    } finally {
      empty.pool.stop();
    }

    // 2. Partially stocked pool waits in the longer 500ms adaptive window, then accelerates when take() empties it.
    const partial = createPool({
      size: 2,
      admission: { maxConcurrentRefills: 2 },
      onBoot: async () => {
        await delay(5);
      },
    });
    try {
      await partial.pool.warmup(2);
      expect(partial.pool.count).toBe(2);

      // Take 1 slot -> pool partially stocked (count=1), starts 500ms adaptive wait.
      const first = partial.pool.take();
      expect(first).toBeDefined();
      if (first?.admissionSlotId) partial.admission.releaseSlot(first.admissionSlotId);
      const tWait = performance.now();
      partial.pool.scheduleRefill();
      await delay(140);
      expect(partial.harness.bootCalls).toBe(2);

      // Drain the last slot -> pool hits 0 and accelerates immediately (since >100ms already elapsed).
      const second = partial.pool.take();
      expect(second).toBeDefined();
      if (second?.admissionSlotId) partial.admission.releaseSlot(second.admissionSlotId);
      await Promise.all(partial.pool.pending());
      const acceleratedMs = performance.now() - tWait;

      expect(partial.pool.count).toBe(2);
      expect(acceleratedMs).toBeLessThan(350);
    } finally {
      partial.pool.stop();
    }

    // 3. Explicit refillQuietMs is honored verbatim even when the pool is empty.
    const explicit = createPool({
      size: 1,
      refillQuietMs: 220,
      onBoot: async () => {},
    });
    try {
      explicit.pool.scheduleRefill();
      await delay(130);
      expect(explicit.harness.bootCalls).toBe(0);
      await Promise.all(explicit.pool.pending());
      expect(explicit.harness.bootCalls).toBe(1);
      expect(explicit.harness.bootStarts[0] ?? 0).toBeGreaterThanOrEqual(190);
    } finally {
      explicit.pool.stop();
    }
  });

  test("partial lane failure waits for sibling lanes to settle and releases admission cleanly with zero leaks", async () => {
    let secondBootFinished = false;
    const { pool, harness, admission } = createPool({
      size: 4,
      admission: { maxConcurrentRefills: 2 },
      onBoot: async (callIndex) => {
        if (callIndex === 1) {
          await delay(15);
          throw new Error("simulated_vm_boot_failure");
        }
        await delay(50);
        secondBootFinished = true;
      },
    });

    await expect(pool.warmup(4)).rejects.toThrow("simulated_vm_boot_failure");

    expect(secondBootFinished).toBe(true);
    expect(harness.inFlightBoots).toBe(0);
    expect(harness.bootCalls).toBe(2);
    expect(pool.pending()).toEqual([]);
    expect(pool.count).toBe(1);
    expect(admission.getAdmissionSnapshot().slots).toEqual({ active: 0, warm: 1, inFlight: 0, total: 1 });

    const errors: unknown[] = [];
    await Promise.all(pool.destroyAll(errors));
    expect(errors).toEqual([]);
    expect(pool.count).toBe(0);
    expect(harness.destroyedIds).toEqual(["vm-2"]);
    expect(admission.getAdmissionSnapshot().slots).toEqual({ active: 0, warm: 0, inFlight: 0, total: 0 });
  });

  test("host_memory_ceiling during parallel warmup stops cleanly without leaking admission", async () => {
    const { pool, harness, admission } = createPool({
      size: 4,
      admission: {
        hostMemoryMiB: 1_250,
        ramReserveFraction: 0.2,
        perLeaseWarmMemoryMiB: 500,
        maxConcurrentRefills: 2,
      },
      onBoot: async () => {
        await delay(20);
      },
    });

    await pool.warmup(4);

    expect(pool.count).toBe(2);
    expect(harness.bootCalls).toBe(2);
    expect(harness.peakInFlightBoots).toBe(2);
    const snap = admission.getAdmissionSnapshot();
    expect(snap.slots).toEqual({ active: 0, warm: 2, inFlight: 0, total: 2 });
    expect(snap.rejections.host_memory_ceiling).toBeGreaterThanOrEqual(1);
  });
});
