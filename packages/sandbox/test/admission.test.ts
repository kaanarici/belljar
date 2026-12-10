import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { HostAdmissionController, type RenderProfile } from "@belljar/contracts";
import {
  computeRenderProfileDigest,
  FirecrackerLeaseProvider,
  GUEST_INIT_PROTOCOL,
  generateManifestSigningKeyPair,
  sha256File,
  signCohortManifest,
} from "../src/index.ts";
import type { CohortManifestPayload } from "../src/manifest.ts";
import { createMockFirecrackerSpawner } from "../src/mock-vmm.ts";
import { detectHostCapacity } from "../src/provider.ts";

describe("HostAdmissionController", () => {
  test("enforces active + warm + in-flight combined memory ceiling with exact rejection counters", () => {
    // 10,000 MiB host with 20% reserve -> 8,000 MiB usable.
    // Active = 2,000 MiB, Warm = 1,000 MiB.
    const ctrl = new HostAdmissionController({
      hostMemoryMiB: 10_000,
      hostPhysicalCores: 16,
      ramReserveFraction: 0.2,
      cpuReserveFraction: 0.3,
      maxConcurrentRefills: 3,
      perLeaseActiveMemoryMiB: 2_000,
      perLeaseWarmMemoryMiB: 1_000,
      perLeaseActiveCores: 0.5,
      perLeaseWarmCores: 0.01,
    });

    // Admit 2 active slots (4,000 MiB)
    const a1 = ctrl.tryAdmitActive("active-1");
    const a2 = ctrl.tryAdmitActive("active-2");
    expect(a1.admitted).toBe(true);
    expect(a2.admitted).toBe(true);

    // Admit 2 warm refills -> in-flight (2,000 MiB), total = 6,000 MiB
    const w1 = ctrl.tryAdmitWarmRefill("warm-1");
    const w2 = ctrl.tryAdmitWarmRefill("warm-2");
    expect(w1.admitted).toBe(true);
    expect(w2.admitted).toBe(true);

    // Mark w1 ready -> warm=1, inFlight=1, memory unchanged at 6,000 MiB
    expect(ctrl.markWarmReady("warm-1")).toBe(true);

    // Admit 1 more warm refill -> total 7,000 MiB
    const w3 = ctrl.tryAdmitWarmRefill("warm-3");
    expect(w3.admitted).toBe(true);

    // Now used = 7,000 MiB / 8,000 MiB usable.
    // Another cold active (+2,000 -> 9,000 > 8,000) MUST be rejected by host_memory_ceiling!
    const a3 = ctrl.tryAdmitActive("active-3");
    expect(a3.admitted).toBe(false);
    expect(a3.reason).toBe("host_memory_ceiling");

    // Promoting warm-1 to active only adds delta (2,000 - 1,000 = +1,000 -> 8,000 <= 8,000) -> MUST succeed!
    const promoted = ctrl.promoteWarmToActive("warm-1", "active-3");
    expect(promoted.admitted).toBe(true);
    expect(promoted.slotId).toBe("active-3");

    const snap = ctrl.getAdmissionSnapshot();
    expect(snap.slots).toEqual({ active: 3, clones: 0, warm: 0, inFlight: 2, total: 5 });
    expect(snap.usage.memoryMiB).toBe(8_000);
    expect(snap.usage.availableMemoryMiB).toBe(0);
    expect(snap.rejections.host_memory_ceiling).toBe(1);

    // Next warm refill (+1,000 > 8,000) must also fail with host_memory_ceiling (not refill_cap_reached)
    const w4 = ctrl.tryAdmitWarmRefill("warm-4");
    expect(w4.admitted).toBe(false);
    expect(w4.reason).toBe("host_memory_ceiling");
    expect(ctrl.getAdmissionSnapshot().rejections.host_memory_ceiling).toBe(2);
  });

  test("enforces host_cpu_ceiling and refill_cap_reached accurately (matches 64 GiB / 8-core model)", () => {
    // Research model: 64 GiB (65536 MiB), 8 cores -> 51.2 GiB usable, 5.6 usable cores.
    // With 8 warm slots (0.01 core each = 0.08), remaining = 5.52 cores -> 12 mixed active slots (0.45 each = 5.40).
    const ctrl = new HostAdmissionController({
      hostMemoryMiB: 65_536,
      hostPhysicalCores: 8,
      ramReserveFraction: 0.2,
      cpuReserveFraction: 0.3,
      maxConcurrentRefills: 2,
      perLeaseActiveMemoryMiB: 1_229,
      perLeaseWarmMemoryMiB: 461,
      perLeaseActiveCores: 0.45,
      perLeaseWarmCores: 0.01,
    });

    // Test refill_cap_reached: 2 concurrent refills succeed, 3rd is rejected until one finishes.
    const r1 = ctrl.tryAdmitWarmRefill("w1");
    const r2 = ctrl.tryAdmitWarmRefill("w2");
    const r3 = ctrl.tryAdmitWarmRefill("w3");
    expect(r1.admitted).toBe(true);
    expect(r2.admitted).toBe(true);
    expect(r3.admitted).toBe(false);
    expect(r3.reason).toBe("refill_cap_reached");

    // Mark both ready and fill up to 8 warm slots in batches of 2.
    ctrl.markWarmReady("w1");
    ctrl.markWarmReady("w2");
    for (let i = 3; i <= 8; i++) {
      const w = ctrl.tryAdmitWarmRefill(`w${i}`);
      expect(w.admitted).toBe(true);
      expect(ctrl.markWarmReady(`w${i}`)).toBe(true);
    }

    // Now admit 12 cold active leases -> all 12 must fit; 13th must hit host_cpu_ceiling!
    for (let i = 1; i <= 12; i++) {
      expect(ctrl.tryAdmitActive(`a${i}`).admitted).toBe(true);
    }
    const a13 = ctrl.tryAdmitActive("a13");
    expect(a13.admitted).toBe(false);
    expect(a13.reason).toBe("host_cpu_ceiling");

    // Promoting warm slot w1 (+0.44 cores -> 5.48 + 0.44 = 5.92 > 5.6) must also reject with host_cpu_ceiling!
    const badPromote = ctrl.promoteWarmToActive("w1", "a13");
    expect(badPromote.admitted).toBe(false);
    expect(badPromote.reason).toBe("host_cpu_ceiling");

    const snap = ctrl.getAdmissionSnapshot();
    expect(snap.slots).toEqual({ active: 12, clones: 0, warm: 8, inFlight: 0, total: 20 });
    expect(snap.rejections.refill_cap_reached).toBe(1);
    expect(snap.rejections.host_cpu_ceiling).toBe(2);
    expect(snap.rejections.host_memory_ceiling).toBe(0);
  });

  test("releaseSlot is strictly idempotent with zero double-counting on repeated releases or failed launches", () => {
    const ctrl = new HostAdmissionController({
      hostMemoryMiB: 8_000,
      hostPhysicalCores: 4,
      perLeaseActiveMemoryMiB: 1_000,
      perLeaseWarmMemoryMiB: 500,
      perLeaseActiveCores: 0.5,
      perLeaseWarmCores: 0.01,
    });

    const a1 = ctrl.tryAdmitActive("slot-a");
    const w1 = ctrl.tryAdmitWarmRefill("slot-w");
    expect(a1.admitted).toBe(true);
    expect(w1.admitted).toBe(true);

    // Promote w1 -> active-b
    expect(ctrl.markWarmReady("slot-w")).toBe(true);
    const p = ctrl.promoteWarmToActive("slot-w", "slot-b");
    expect(p.admitted).toBe(true);

    // Releasing old warm ID must be a no-op (was renamed on promotion)
    expect(ctrl.releaseSlot("slot-w")).toBe(false);
    expect(ctrl.getAdmissionSnapshot().slots).toEqual({
      active: 2,
      clones: 0,
      warm: 0,
      inFlight: 0,
      total: 2,
    });

    // Releasing slot-b three times must decrement exactly once
    expect(ctrl.releaseSlot("slot-b")).toBe(true);
    expect(ctrl.releaseSlot("slot-b")).toBe(false);
    expect(ctrl.releaseSlot("slot-b")).toBe(false);
    expect(ctrl.getAdmissionSnapshot().slots).toEqual({
      active: 1,
      clones: 0,
      warm: 0,
      inFlight: 0,
      total: 1,
    });

    // Release slot-a -> returns cleanly to 0 usage
    expect(ctrl.releaseSlot("slot-a")).toBe(true);
    expect(ctrl.releaseSlot("slot-a")).toBe(false);
    const finalSnap = ctrl.getAdmissionSnapshot();
    expect(finalSnap.slots).toEqual({ active: 0, clones: 0, warm: 0, inFlight: 0, total: 0 });
    expect(finalSnap.usage.memoryMiB).toBe(0);
    expect(finalSnap.usage.cores).toBe(0);
  });

  test("a 15 GiB / 8-core host admits 40 CoW clones at clone weight and still enforces both ceilings", () => {
    // The real /dev/kvm proof host: 15,990 MiB, 8 cores -> 12,792 MiB and 5.6 cores usable. At full active weight
    // (768 MiB / 0.45 cores) it refused at 12 leases; 40 clones measured 47.5 MiB PSS each.
    const host = {
      hostMemoryMiB: 15_990,
      hostPhysicalCores: 8,
      perLeaseActiveMemoryMiB: 768,
      maxActiveSlots: 41,
    };
    const ctrl = new HostAdmissionController(host);
    expect(ctrl.getAdmissionSnapshot().config).toMatchObject({
      perLeaseCloneMemoryMiB: 192,
      perLeaseCloneCores: 0.1,
    });
    expect(ctrl.tryAdmitActive("source").admitted).toBe(true);
    for (let i = 0; i < 40; i++) {
      expect(ctrl.tryAdmitClone(`clone-${i}`)).toEqual({
        admitted: true,
        slotId: `clone-${i}`,
        kind: "clone",
      });
    }
    let snap = ctrl.getAdmissionSnapshot();
    expect(snap.slots).toEqual({ active: 41, clones: 40, warm: 0, inFlight: 0, total: 41 });
    expect(snap.usage.memoryMiB).toBe(768 + 40 * 192);
    expect(snap.usage.cores).toBe(0.45 + 40 * 0.1);
    // maxActiveSlots counts clones too.
    expect(ctrl.tryAdmitClone("clone-41").reason).toBe("max_active_slots_reached");

    // CPU: 0.45 + 51 * 0.1 = 5.55 <= 5.6; the 52nd clone would need 5.65.
    const cpuBound = new HostAdmissionController({ ...host, maxActiveSlots: undefined });
    cpuBound.tryAdmitActive("source");
    for (let i = 0; i < 51; i++) expect(cpuBound.tryAdmitClone().admitted).toBe(true);
    expect(cpuBound.tryAdmitClone().reason).toBe("host_cpu_ceiling");
    expect(cpuBound.tryAdmitActive().reason).toBe("host_cpu_ceiling");

    // Memory: 768 + 62 * 192 = 12,672 <= 12,792; the 63rd clone would need 12,864.
    const memBound = new HostAdmissionController({
      ...host,
      maxActiveSlots: undefined,
      hostPhysicalCores: 64,
    });
    memBound.tryAdmitActive("source");
    for (let i = 0; i < 62; i++) expect(memBound.tryAdmitClone().admitted).toBe(true);
    expect(memBound.tryAdmitClone().reason).toBe("host_memory_ceiling");
    expect(memBound.getAdmissionSnapshot().rejections.host_memory_ceiling).toBe(1);

    // Released clones free exactly their clone weight; a second release is a no-op.
    expect(ctrl.releaseSlot("clone-0")).toBe(true);
    expect(ctrl.releaseSlot("clone-0")).toBe(false);
    snap = ctrl.getAdmissionSnapshot();
    expect(snap.slots).toEqual({ active: 40, clones: 39, warm: 0, inFlight: 0, total: 40 });
    expect(snap.usage.memoryMiB).toBe(768 + 39 * 192);
    for (let i = 1; i < 40; i++) ctrl.releaseSlot(`clone-${i}`);
    ctrl.releaseSlot("source");
    expect(ctrl.getAdmissionSnapshot().usage).toMatchObject({ memoryMiB: 0, cores: 0 });
  });

  test("FirecrackerLeaseProvider wires HostAdmissionController across warmup, promotion, failed launch, and reap", async () => {
    const artifactDir = mkdtempSync(join(tmpdir(), "belljar-adm-test-"));
    const kernelPath = join(artifactDir, "vmlinux");
    const rootfsPath = join(artifactDir, "rootfs.ext4");
    writeFileSync(kernelPath, "kernel-bytes");
    writeFileSync(rootfsPath, "rootfs-bytes");

    const keyPair = generateManifestSigningKeyPair();
    const renderProfile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    const chromeDigest = "sha256-chrome-adm-test";
    const payload: CohortManifestPayload = {
      version: "1.0",
      cohortId: "adm-test-cohort",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest,
      renderProfileDigest: computeRenderProfileDigest(renderProfile),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      issuedAt: "2026-12-09T00:00:00.000Z",
    };
    const manifest = signCohortManifest(payload, keyPair.privateKeyPem);

    let failNextSpawn = false;
    const baseSpawner = createMockFirecrackerSpawner({ chromeDigest });
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 2,
      maxConcurrent: 4,
      memSizeMib: 2_000,
      admission: {
        // Usable RAM = 0.8 * 5,000 = 4,000 MiB -> fits 1 active (2,000) + 1 warm (1,000) = 3,000, NOT 2 active + 1 warm (5,000)!
        hostMemoryMiB: 5_000,
        hostPhysicalCores: 8,
        ramReserveFraction: 0.2,
        cpuReserveFraction: 0.3,
        maxConcurrentRefills: 2,
        perLeaseActiveMemoryMiB: 2_000,
        perLeaseWarmMemoryMiB: 1_000,
        perLeaseActiveCores: 0.5,
        perLeaseWarmCores: 0.01,
      },
      spawnVmm: async (req) => {
        if (failNextSpawn) {
          failNextSpawn = false;
          throw new Error("simulated_vmm_launch_crash");
        }
        return baseSpawner(req);
      },
    });

    try {
      await provider.warmup(2);
      expect(provider.warmCount).toBe(2);
      expect(provider.getAdmissionSnapshot().slots).toEqual({
        active: 0,
        clones: 0,
        warm: 2,
        inFlight: 0,
        total: 2,
      });

      const deadline = Date.now() + 10_000;
      // Lease 1 promotes warm VM #1 -> active=1 (2000), warm=1 (1000) -> 3000 <= 4000
      const acq1 = await provider.acquire(
        {
          principalId: "p1",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-1",
        deadline,
      );
      expect(acq1.ok).toBe(true);
      if (!acq1.ok) return;
      expect(provider.getAdmissionSnapshot().slots).toEqual({
        active: 1,
        clones: 0,
        warm: 1,
        inFlight: 0,
        total: 2,
      });

      // Lease 2 promotes warm VM #2 -> active=2 (4000), warm=0 -> 4000 <= 4000
      const acq2 = await provider.acquire(
        {
          principalId: "p2",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-2",
        deadline,
      );
      expect(acq2.ok).toBe(true);
      if (!acq2.ok) return;
      expect(provider.getAdmissionSnapshot().slots).toEqual({
        active: 2,
        clones: 0,
        warm: 0,
        inFlight: 0,
        total: 2,
      });

      // Lease 3 MUST be rejected by host_memory_ceiling!
      const acq3 = await provider.acquire(
        {
          principalId: "p3",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-3",
        deadline,
      );
      expect(acq3.ok).toBe(false);
      if (!acq3.ok) {
        expect(acq3.reason).toBe("host_memory_ceiling");
      }
      expect(provider.getAdmissionSnapshot().rejections.host_memory_ceiling).toBe(1);

      // End both leases (including idempotent double end) -> active returns cleanly to 0
      const ready1 = await provider.ready(acq1);
      await provider.end(ready1.lease.leaseId, ready1.lease.generation, "completed");
      await provider.end(ready1.lease.leaseId, ready1.lease.generation, "completed");
      await provider.end(acq2.leaseId, acq2.generation, "client_ended");
      expect(provider.getAdmissionSnapshot().slots).toEqual({
        active: 0,
        clones: 0,
        warm: 0,
        inFlight: 0,
        total: 0,
      });

      // Failed cold launch MUST release its slot cleanly with zero leak or double-count!
      failNextSpawn = true;
      const acqFail = await provider.acquire(
        {
          principalId: "p-fail",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-fail",
        deadline,
      );
      expect(acqFail.ok).toBe(true);
      if (!acqFail.ok) return;
      await expect(provider.ready(acqFail)).rejects.toThrow("simulated_vmm_launch_crash");
      expect(provider.getAdmissionSnapshot().slots).toEqual({
        active: 0,
        clones: 0,
        warm: 0,
        inFlight: 0,
        total: 0,
      });
    } finally {
      await provider.close();
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  test("default Firecracker admission is sized from the real host; explicit overrides still win", () => {
    const artifactDir = mkdtempSync(join(tmpdir(), "belljar-adm-host-"));
    const kernelPath = join(artifactDir, "vmlinux");
    const rootfsPath = join(artifactDir, "rootfs.ext4");
    writeFileSync(kernelPath, "kernel-bytes");
    writeFileSync(rootfsPath, "rootfs-bytes");
    const keyPair = generateManifestSigningKeyPair();
    const payload: CohortManifestPayload = {
      version: "1.0",
      cohortId: "adm-host-cohort",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest: "sha256-chrome-adm-host",
      renderProfileDigest: computeRenderProfileDigest({ mode: "headless-new" }),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      issuedAt: "2026-12-10T00:00:00.000Z",
    };
    const make = (extra: { memSizeMib?: number; admission?: { hostMemoryMiB: number } }) =>
      new FirecrackerLeaseProvider({
        manifest: signCohortManifest(payload, keyPair.privateKeyPem),
        manifestPublicKeyPem: keyPair.publicKeyPem,
        maxConcurrent: 8,
        runtimeDir: join(artifactDir, "rt"),
        spawnVmm: createMockFirecrackerSpawner({ chromeDigest: payload.chromeDigest }),
        ...extra,
      });
    try {
      const host = detectHostCapacity();
      expect(host).toEqual({
        hostMemoryMiB: Math.floor(totalmem() / (1024 * 1024)),
        hostPhysicalCores: availableParallelism(),
      });
      const detected = make({ memSizeMib: 2_048 }).getAdmissionSnapshot().config;
      expect(detected.hostMemoryMiB).toBe(host.hostMemoryMiB);
      expect(detected.hostPhysicalCores).toBe(host.hostPhysicalCores);
      expect(detected.usableMemoryMiB).toBeCloseTo(host.hostMemoryMiB * 0.8, 6);
      expect(detected.perLeaseActiveMemoryMiB).toBe(2_048);
      expect(detected.perLeaseWarmMemoryMiB).toBe(625);
      expect(detected.maxActiveSlots).toBe(8);
      expect(make({ memSizeMib: 768 }).getAdmissionSnapshot().config.perLeaseWarmMemoryMiB).toBe(625);

      const overridden = make({ admission: { hostMemoryMiB: 5_000 } }).getAdmissionSnapshot().config;
      expect(overridden.hostMemoryMiB).toBe(5_000);
      expect(overridden.hostPhysicalCores).toBe(host.hostPhysicalCores);
    } finally {
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });
});
