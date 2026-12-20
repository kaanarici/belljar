// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostAdmissionController, type HostAdmissionOptions, type RenderProfile } from "@belljar/contracts";
import { type BrowserSlot, BrowserSlots } from "../src/browser-slots.ts";
import type { QuietCdpClient } from "../src/cdp.ts";
import type { LaunchedChrome } from "../src/chrome.ts";
import type { HostEgressBroker } from "../src/egress.ts";
import { makeRenderKey } from "../src/slot-setup.ts";

const PROFILE_A: RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
};

const PROFILE_B: RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1440, height: 900 },
  locale: "fr-FR",
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeSlot(id: string, renderKey: string, admissionSlotId: string, pid: number): BrowserSlot {
  const chrome = {
    pid,
    exited: Promise.resolve(0),
    killAndReap: async () => ({ exited: true }),
  } as unknown as LaunchedChrome;
  const cdp = {
    isClosed: false,
    close: () => {},
  } as unknown as QuietCdpClient;
  const broker = {
    port: 0,
    revoke: () => {},
    close: async () => {},
  } as unknown as HostEgressBroker;
  return {
    id,
    chrome,
    cdp,
    broker,
    browserVersion: "159.0.8154.58",
    rawUserAgent: "Chrome/159.0.8154.58",
    renderKey,
    admissionSlotId,
    initialSessionId: `session-${id}`,
    initialTargetId: `target-${id}`,
    initialMainFrameId: `frame-${id}`,
    ownerPrincipalId: null,
    reusable: false,
  };
}

class StubBrowserSlots extends BrowserSlots {
  createCalls = 0;
  inFlightCreates = 0;
  peakInFlightCreates = 0;
  destroyedIds: string[] = [];

  constructor(
    executablePath: string,
    options: {
      warmPoolSize?: number;
      admission?: HostAdmissionController | HostAdmissionOptions;
      warmSlots: BrowserSlot[];
      inFlightWarmups: Set<Promise<void>>;
      isClosing: () => boolean;
      onCreate: (
        callIndex: number,
        profile: RenderProfile,
        opts: { admissionSlotId?: string; spkiPins?: readonly string[]; signal?: AbortSignal },
      ) => Promise<void>;
    },
  ) {
    super(
      {
        executablePath,
        warmPoolSize: options.warmPoolSize ?? 2,
        admission: options.admission,
      },
      options.warmSlots,
      options.inFlightWarmups,
      options.isClosing,
    );
    this.onCreate = options.onCreate;
  }

  private readonly onCreate: (
    callIndex: number,
    profile: RenderProfile,
    opts: { admissionSlotId?: string; spkiPins?: readonly string[]; signal?: AbortSignal },
  ) => Promise<void>;

  override async createSlot(
    profile: RenderProfile,
    options: {
      deadlineMs?: number;
      signal?: AbortSignal;
      admissionSlotId?: string;
      retainAdmissionOnFailure?: boolean;
      spkiPins?: readonly string[];
    } = {},
  ): Promise<BrowserSlot> {
    const callIndex = ++this.createCalls;
    this.inFlightCreates += 1;
    if (this.inFlightCreates > this.peakInFlightCreates) {
      this.peakInFlightCreates = this.inFlightCreates;
    }
    try {
      await this.onCreate(callIndex, profile, options);
      const renderKey = makeRenderKey(
        profile,
        options.spkiPins,
        this.graphicsMode,
        this.displayMode,
        this.extraChromeArgs,
      );
      const id = `slot-${callIndex}`;
      return makeFakeSlot(id, renderKey, options.admissionSlotId ?? id, 10_000 + callIndex);
    } finally {
      this.inFlightCreates -= 1;
    }
  }

  override async destroySlot(slot: BrowserSlot): Promise<number> {
    this.destroyedIds.push(slot.id);
    return slot.chrome.pid;
  }
}

describe("BrowserSlots warmup & replenish (Chrome-free)", () => {
  let fakeDir = "";
  let fakeChromePath = "";

  beforeAll(() => {
    fakeDir = mkdtempSync(join(tmpdir(), "belljar-fake-chrome-unit-"));
    fakeChromePath = join(fakeDir, "fake-chrome.sh");
    writeFileSync(fakeChromePath, '#!/bin/sh\necho "Google Chrome 159.0.8154.58"\n', "utf8");
    chmodSync(fakeChromePath, 0o755);
  });

  afterAll(() => {
    if (fakeDir) rmSync(fakeDir, { recursive: true, force: true });
  });

  test("warmup(profile, 4) with maxConcurrentRefills=2 produces all 4 warm slots in 2 waves of 2", async () => {
    const warmSlots: BrowserSlot[] = [];
    const inFlightWarmups = new Set<Promise<void>>();
    const admission = new HostAdmissionController({
      hostMemoryMiB: 65_536,
      hostPhysicalCores: 8,
      maxConcurrentRefills: 2,
    });
    const slots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 4,
      admission,
      warmSlots,
      inFlightWarmups,
      isClosing: () => false,
      onCreate: async () => {
        await delay(35);
      },
    });

    await slots.warmup(PROFILE_A, 4);

    expect(warmSlots).toHaveLength(4);
    expect(slots.createCalls).toBe(4);
    expect(slots.peakInFlightCreates).toBe(2);
    expect(inFlightWarmups.size).toBe(0);
    const snap = admission.getAdmissionSnapshot();
    expect(snap.slots).toEqual({ active: 0, warm: 4, inFlight: 0, total: 4 });
    expect(snap.rejections.refill_cap_reached).toBe(0);
  });

  test("concurrent warmup(profile, 2) calls coalesce, never over-spawn past 2, and both await readiness", async () => {
    const warmSlots: BrowserSlot[] = [];
    const inFlightWarmups = new Set<Promise<void>>();
    const gate = deferred<void>();
    const admission = new HostAdmissionController({
      hostMemoryMiB: 65_536,
      hostPhysicalCores: 8,
      maxConcurrentRefills: 2,
    });
    const slots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 2,
      admission,
      warmSlots,
      inFlightWarmups,
      isClosing: () => false,
      onCreate: async () => {
        await gate.promise;
      },
    });

    let p1Settled = false;
    let p2Settled = false;
    const p1 = slots.warmup(PROFILE_A, 2).then(() => {
      p1Settled = true;
    });
    const p2 = slots.warmup(PROFILE_A, 2).then(() => {
      p2Settled = true;
    });

    await delay(20);
    expect(slots.createCalls).toBe(2);
    expect(inFlightWarmups.size).toBe(2);
    expect(p1Settled).toBe(false);
    expect(p2Settled).toBe(false);

    gate.resolve();
    await Promise.all([p1, p2]);

    expect(p1Settled).toBe(true);
    expect(p2Settled).toBe(true);
    expect(slots.createCalls).toBe(2);
    expect(warmSlots).toHaveLength(2);
    expect(inFlightWarmups.size).toBe(0);
    expect(admission.getAdmissionSnapshot().slots).toEqual({ active: 0, warm: 2, inFlight: 0, total: 2 });
  });

  test("warmup waits for refill_cap release across distinct keys and stops without spinning when externally saturated", async () => {
    const warmSlots: BrowserSlot[] = [];
    const inFlightWarmups = new Set<Promise<void>>();
    const admission = new HostAdmissionController({
      hostMemoryMiB: 65_536,
      hostPhysicalCores: 8,
      maxConcurrentRefills: 2,
    });
    const slots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 2,
      admission,
      warmSlots,
      inFlightWarmups,
      isClosing: () => false,
      onCreate: async () => {
        await delay(25);
      },
    });

    await Promise.all([slots.warmup(PROFILE_A, 2), slots.warmup(PROFILE_B, 2)]);

    expect(slots.peakInFlightCreates).toBe(2);
    expect(warmSlots).toHaveLength(4);
    expect(admission.getAdmissionSnapshot().slots).toEqual({ active: 0, warm: 4, inFlight: 0, total: 4 });

    // Externally occupy all refill tokens: warmup must break cleanly without spinning.
    const ext1 = admission.tryAdmitWarmRefill("ext-1");
    const ext2 = admission.tryAdmitWarmRefill("ext-2");
    expect(ext1.admitted).toBe(true);
    expect(ext2.admitted).toBe(true);

    const beforeCalls = slots.createCalls;
    await slots.warmup(PROFILE_A, 4);
    expect(slots.createCalls).toBe(beforeCalls);
    expect(inFlightWarmups.size).toBe(0);

    admission.releaseSlot("ext-1");
    admission.releaseSlot("ext-2");
  });

  test("hard host_memory_ceiling stops warmup cleanly without spinning or admission leaks", async () => {
    const warmSlots: BrowserSlot[] = [];
    const inFlightWarmups = new Set<Promise<void>>();
    // 1250 MiB * 0.8 usable = 1000 MiB -> fits exactly 2 warm slots at 500 MiB each.
    const admission = new HostAdmissionController({
      hostMemoryMiB: 1_250,
      hostPhysicalCores: 8,
      ramReserveFraction: 0.2,
      perLeaseWarmMemoryMiB: 500,
      maxConcurrentRefills: 2,
    });
    const slots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 4,
      admission,
      warmSlots,
      inFlightWarmups,
      isClosing: () => false,
      onCreate: async () => {
        await delay(15);
      },
    });

    await slots.warmup(PROFILE_A, 4);

    expect(warmSlots).toHaveLength(2);
    expect(slots.createCalls).toBe(2);
    expect(inFlightWarmups.size).toBe(0);
    const snap = admission.getAdmissionSnapshot();
    expect(snap.slots).toEqual({ active: 0, warm: 2, inFlight: 0, total: 2 });
    expect(snap.rejections.host_memory_ceiling).toBeGreaterThanOrEqual(1);
  });

  test("scheduleReplenish refills deficit concurrently up to maxConcurrentRefills and scopes tracking per render key", async () => {
    const warmSlots: BrowserSlot[] = [];
    const inFlightWarmups = new Set<Promise<void>>();
    const gate = deferred<void>();
    const admission = new HostAdmissionController({
      hostMemoryMiB: 65_536,
      hostPhysicalCores: 8,
      maxConcurrentRefills: 2,
    });
    const slots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 4,
      admission,
      warmSlots,
      inFlightWarmups,
      isClosing: () => false,
      onCreate: async () => {
        await gate.promise;
      },
    });

    // Deficit is 4, cap is 2 -> schedules 2 concurrent refills at once.
    slots.scheduleReplenish(PROFILE_A);
    expect(inFlightWarmups.size).toBe(2);
    expect(slots.createCalls).toBe(2);
    expect(slots.peakInFlightCreates).toBe(2);

    // Repeating while cap is full schedules 0 additional refills.
    slots.scheduleReplenish(PROFILE_A);
    expect(slots.createCalls).toBe(2);

    gate.resolve();
    await Promise.allSettled([...inFlightWarmups]);
    expect(warmSlots).toHaveLength(2);
    expect(inFlightWarmups.size).toBe(0);

    // Per-key tracking: warmPoolSize=1 for key A must not block key B while key A is in flight.
    const keyWarmSlots: BrowserSlot[] = [];
    const keyInFlight = new Set<Promise<void>>();
    const keyGate = deferred<void>();
    const keySlots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 1,
      admission: new HostAdmissionController({
        hostMemoryMiB: 65_536,
        hostPhysicalCores: 8,
        maxConcurrentRefills: 2,
      }),
      warmSlots: keyWarmSlots,
      inFlightWarmups: keyInFlight,
      isClosing: () => false,
      onCreate: async () => {
        await keyGate.promise;
      },
    });

    keySlots.scheduleReplenish(PROFILE_A);
    expect(keyInFlight.size).toBe(1);
    keySlots.scheduleReplenish(PROFILE_B);
    expect(keyInFlight.size).toBe(2);

    keyGate.resolve();
    await Promise.allSettled([...keyInFlight]);
    expect(keyWarmSlots).toHaveLength(2);
    expect(keyInFlight.size).toBe(0);

    // Failed background replenish releases admission cleanly with zero unhandled rejection.
    const failWarmSlots: BrowserSlot[] = [];
    const failInFlight = new Set<Promise<void>>();
    const failAdmission = new HostAdmissionController({
      hostMemoryMiB: 65_536,
      hostPhysicalCores: 8,
      maxConcurrentRefills: 2,
    });
    const failSlots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 2,
      admission: failAdmission,
      warmSlots: failWarmSlots,
      inFlightWarmups: failInFlight,
      isClosing: () => false,
      onCreate: async () => {
        await delay(10);
        throw new Error("simulated_background_replenish_failure");
      },
    });
    failSlots.scheduleReplenish(PROFILE_A);
    expect(failInFlight.size).toBe(2);
    await Promise.allSettled([...failInFlight]);
    expect(failInFlight.size).toBe(0);
    expect(failWarmSlots).toHaveLength(0);
    expect(failAdmission.getAdmissionSnapshot().slots).toEqual({
      active: 0,
      warm: 0,
      inFlight: 0,
      total: 0,
    });
  });

  test("partial lane failure and close-during-boot release admission cleanly with zero floating work", async () => {
    const warmSlots: BrowserSlot[] = [];
    const inFlightWarmups = new Set<Promise<void>>();
    const admission = new HostAdmissionController({
      hostMemoryMiB: 65_536,
      hostPhysicalCores: 8,
      maxConcurrentRefills: 2,
    });
    let secondCompleted = false;
    const slots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 4,
      admission,
      warmSlots,
      inFlightWarmups,
      isClosing: () => false,
      onCreate: async (callIndex) => {
        if (callIndex === 1) {
          await delay(15);
          throw new Error("simulated_slot_launch_error");
        }
        await delay(45);
        secondCompleted = true;
      },
    });

    await expect(slots.warmup(PROFILE_A, 4)).rejects.toThrow("simulated_slot_launch_error");
    expect(secondCompleted).toBe(true);
    expect(slots.inFlightCreates).toBe(0);
    expect(slots.createCalls).toBe(2);
    expect(warmSlots).toHaveLength(1);
    expect(inFlightWarmups.size).toBe(0);
    expect(admission.getAdmissionSnapshot().slots).toEqual({ active: 0, warm: 1, inFlight: 0, total: 1 });

    // Closing while a warmup slot is in flight destroys the slot and releases admission.
    let closing = false;
    const closeGate = deferred<void>();
    const closeWarmSlots: BrowserSlot[] = [];
    const closeInFlight = new Set<Promise<void>>();
    const closeAdmission = new HostAdmissionController({
      hostMemoryMiB: 65_536,
      hostPhysicalCores: 8,
      maxConcurrentRefills: 2,
    });
    const closeSlots = new StubBrowserSlots(fakeChromePath, {
      warmPoolSize: 1,
      admission: closeAdmission,
      warmSlots: closeWarmSlots,
      inFlightWarmups: closeInFlight,
      isClosing: () => closing,
      onCreate: async () => {
        await closeGate.promise;
      },
    });

    const p = closeSlots.warmup(PROFILE_A, 1);
    expect(closeInFlight.size).toBe(1);
    closing = true;
    closeGate.resolve();
    await p;
    await Promise.allSettled([...closeInFlight]);

    expect(closeSlots.destroyedIds).toEqual(["slot-1"]);
    expect(closeWarmSlots).toHaveLength(0);
    expect(closeInFlight.size).toBe(0);
    expect(closeAdmission.getAdmissionSnapshot().slots).toEqual({
      active: 0,
      warm: 0,
      inFlight: 0,
      total: 0,
    });
  });
});
