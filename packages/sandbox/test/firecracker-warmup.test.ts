// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RenderProfile } from "@belljar/contracts";
import { HostLockHeldError } from "../src/host-lock.ts";
import {
  computeRenderProfileDigest,
  FirecrackerLeaseProvider,
  GUEST_INIT_PROTOCOL,
  generateManifestSigningKeyPair,
  type SignedCohortManifest,
  sha256File,
  signCohortManifest,
} from "../src/index.ts";
import type { CohortManifestPayload } from "../src/manifest.ts";
import { createMockFirecrackerSpawner, type MockFirecrackerInstance } from "../src/mock-vmm.ts";
import { prewarmSandboxAssets } from "../src/prewarm.ts";

describe("Firecracker warm lifecycle, page-cache prewarm, auto-refill & pre-attached clean blank tab", () => {
  let artifactDir = "";
  let kernelPath = "";
  let rootfsPath = "";
  let manifest!: SignedCohortManifest;
  let publicKeyPem = "";
  const chromeDigest = "sha256-warmup-chrome-digest";
  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };

  beforeAll(() => {
    artifactDir = mkdtempSync(join(tmpdir(), "belljar-warmup-fc-"));
    kernelPath = join(artifactDir, "vmlinux");
    rootfsPath = join(artifactDir, "rootfs.ext4");
    writeFileSync(kernelPath, Buffer.alloc(128 * 1024, 0x4b));
    writeFileSync(rootfsPath, Buffer.alloc(256 * 1024, 0x52));

    const kp = generateManifestSigningKeyPair();
    publicKeyPem = kp.publicKeyPem;
    const payload: CohortManifestPayload = {
      version: "1.0",
      cohortId: "warmup-test-cohort",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest,
      chromeVersion: "159.0.8154.58",
      renderProfileDigest: computeRenderProfileDigest(renderProfile),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      issuedAt: "2026-12-09T00:00:00.000Z",
    };
    manifest = signCohortManifest(payload, kp.privateKeyPem);
  });

  afterAll(() => {
    if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
  });

  test("prewarmSandboxAssets reads cohort files and skips missing paths", async () => {
    const res = await prewarmSandboxAssets([kernelPath, rootfsPath, join(artifactDir, "nonexistent.bin")], {
      preferFallback: true,
    });
    expect(res.filesWarmed).toBe(2);
    expect(res.bytesRead).toBe(128 * 1024 + 256 * 1024);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("warmChrome pre-attached clean blank tab skips Target.createTarget/attachToTarget on healthy guest and falls back fail-closed when unhealthy", async () => {
    const healthyInstances: MockFirecrackerInstance[] = [];
    const healthyProvider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 1,
      warmChrome: true,
      prewarmPageCache: true,
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        preattachBlankTarget: true,
        onVmmCreated: (inst) => healthyInstances.push(inst),
      }),
    });

    try {
      await healthyProvider.warmup(1);
      expect(healthyProvider.warmCount).toBe(1);

      const deadline = Date.now() + 10_000;
      const acq = await healthyProvider.acquire(
        {
          principalId: "tenant-fast",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-preattach-ok",
        deadline,
      );
      expect(acq.ok).toBe(true);
      if (!acq.ok) return;

      const { lease } = await healthyProvider.ready(acq);
      const trace = healthyProvider.getSandboxTrace(lease.leaseId);
      expect(trace?.chromePrewarmed).toBe(true);
      expect(trace?.preattachedTargetReused).toBe(true);

      const inst = healthyInstances[0]!;
      expect(inst.cdpMethods).not.toContain("Target.createTarget");
      expect(inst.cdpMethods).not.toContain("Target.attachToTarget");
      await healthyProvider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await healthyProvider.close();
    }

    // Fail-closed fallback when pre-attached session rejects!
    const fallbackInstances: MockFirecrackerInstance[] = [];
    const fallbackProvider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 1,
      warmChrome: true,
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        preattachBlankTarget: true,
        failPreattachedSession: true,
        onVmmCreated: (inst) => fallbackInstances.push(inst),
      }),
    });

    try {
      await fallbackProvider.warmup(1);
      const deadline = Date.now() + 10_000;
      const acq = await fallbackProvider.acquire(
        {
          principalId: "tenant-fallback",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-preattach-fallback",
        deadline,
      );
      expect(acq.ok).toBe(true);
      if (!acq.ok) return;

      const { lease } = await fallbackProvider.ready(acq);
      const trace = fallbackProvider.getSandboxTrace(lease.leaseId);
      expect(trace?.chromePrewarmed).toBe(true);
      expect(trace?.preattachedTargetReused).toBe(false);

      const inst = fallbackInstances[0]!;
      expect(inst.cdpMethods).toContain("Target.createTarget");
      expect(inst.cdpMethods).toContain("Target.attachToTarget");
      await fallbackProvider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await fallbackProvider.close();
    }
  });

  test("single-flight background warm-pool refill replenishes on acquire()/end() and cancels cleanly on stopRefill()/close()", async () => {
    let spawnCount = 0;
    const baseSpawner = createMockFirecrackerSpawner({ chromeDigest });
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 2,
      warmChrome: true,
      autoRefill: true,
      warmRefillQuietMs: 0,
      admission: { hostMemoryMiB: 16_384, hostPhysicalCores: 8 },
      spawnVmm: async (req) => {
        spawnCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return baseSpawner(req);
      },
    });

    try {
      await provider.warmup(2);
      expect(provider.warmCount).toBe(2);
      expect(spawnCount).toBe(2);

      // Acquire consumes 1 warm VM and automatically triggers single-flight background refill!
      const deadline = Date.now() + 15_000;
      const acq1 = await provider.acquire(
        {
          principalId: "tenant-refill",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-refill-1",
        deadline,
      );
      expect(acq1.ok).toBe(true);
      if (!acq1.ok) return;

      // Wait for background refill to bring warmCount back to 2
      const waitDeadline = Date.now() + 3_000;
      while (provider.warmCount < 2 && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(provider.warmCount).toBe(2);
      expect(spawnCount).toBe(3);

      // Now call stopRefill() and verify another acquire + close leaves 0 orphan VMs/PIDs
      provider.stopRefill();
      const acq2 = await provider.acquire(
        {
          principalId: "tenant-refill-2",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-refill-2",
        deadline,
      );
      expect(acq2.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      expect(provider.warmCount).toBe(1);
      expect(spawnCount).toBe(3);

      await provider.end(acq1.leaseId, acq1.generation, "completed");
      await new Promise((r) => setTimeout(r, 80));
      // Still no refill after stopRefill()
      expect(spawnCount).toBe(3);
    } finally {
      await provider.close();
    }

    expect(provider.warmCount).toBe(0);
    expect(provider.liveTrackedPids).toEqual([]);
    expect(provider.getAdmissionSnapshot().slots).toEqual({
      active: 0,
      warm: 0,
      inFlight: 0,
      total: 0,
    });
  });

  test("concurrent end() during slow cold boot joins bootPromise and destroys VM before releasing HostAdmissionController capacity", async () => {
    let releaseSlowSpawn!: () => void;
    let spawnStartedResolve!: () => void;
    const spawnStarted = new Promise<void>((r) => {
      spawnStartedResolve = r;
    });
    const slowSpawnGate = new Promise<void>((r) => {
      releaseSlowSpawn = r;
    });

    const baseSpawner = createMockFirecrackerSpawner({ chromeDigest });
    let spawnedAlive = false;
    let spawnedKilled = false;

    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "cold_vm",
      warmVmPoolSize: 0,
      maxConcurrent: 1,
      admission: {
        hostMemoryMiB: 4_096,
        hostPhysicalCores: 4,
        ramReserveFraction: 0.1,
        perLeaseActiveMemoryMiB: 1_024,
        maxActiveSlots: 1,
      },
      spawnVmm: async (req) => {
        spawnStartedResolve();
        await slowSpawnGate;
        const handle = await baseSpawner(req);
        spawnedAlive = true;
        const origKill = handle.killAndReap.bind(handle);
        return {
          ...handle,
          isAlive: () => spawnedAlive && handle.isAlive(),
          killAndReap: async () => {
            await origKill();
            spawnedAlive = false;
            spawnedKilled = true;
          },
        };
      },
    });

    try {
      const deadline = Date.now() + 15_000;
      const acq1 = await provider.acquire(
        {
          principalId: "tenant-cold-1",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-cold-1",
        deadline,
      );
      expect(acq1.ok).toBe(true);
      if (!acq1.ok) return;

      // Start slow cold boot in ready()
      const readyPromise = provider.ready(acq1).catch((err) => err as Error);
      await spawnStarted;

      // Concurrently revoke & call end() while bootUnboundMicroVm is still in flight!
      let endSettled = false;
      provider.revokeLease(acq1.leaseId, acq1.generation);
      const endPromise = provider.end(acq1.leaseId, acq1.generation, "client_ended").then((r) => {
        endSettled = true;
        return r;
      });

      await new Promise((r) => setTimeout(r, 40));

      // CRITICAL: end() MUST NOT have returned or released admission capacity while cold boot is still in flight!
      expect(endSettled).toBe(false);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(1);

      // A concurrent second acquire on this 1-slot host MUST be refused while VM #1 is still booting!
      const acq2WhileBooting = await provider.acquire(
        {
          principalId: "tenant-cold-2",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-cold-2-refused",
        deadline,
      );
      expect(acq2WhileBooting.ok).toBe(false);

      // Now let the slow boot finish -> end() MUST destroy the produced VM BEFORE releasing admission!
      releaseSlowSpawn();
      const [endReceipt, readyErr] = await Promise.all([endPromise, readyPromise]);

      expect(endSettled).toBe(true);
      expect(endReceipt.leaseId).toBe(acq1.leaseId);
      expect(readyErr).toBeInstanceOf(Error);
      expect(spawnedKilled).toBe(true);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(0);
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("provider runs pool VMs at cpu.weight=1, caps them on bind, holds a stable host lock independent of runtimeDir, and preserves survivor dirs", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "belljar-hostlock-"));
    const deadDir = join(runtimeDir, "vm-dead");
    const survivorDir = join(runtimeDir, "vm-stuck");
    mkdirSync(deadDir, { recursive: true });
    mkdirSync(survivorDir, { recursive: true });
    const cgroupLog: string[] = [];
    const baseSpawner = createMockFirecrackerSpawner({ chromeDigest });
    const reclaimLog: string[] = [];
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 1,
      runtimeDir,
      hostLock: true,
      hostReclaimAdapter: {
        async exec({ command, args }) {
          reclaimLog.push(`${command} ${args.join(" ")}`);
          return { stdout: command === "ip" && args[0] === "netns" ? "belljar-vm-3\n" : "", stderr: "" };
        },
        listProcesses: () => [
          { pid: 999991, argv: ["firecracker", "--api-sock", join(survivorDir, "api.sock")] },
        ],
        kill: () => {},
        isAlive: (pid) => pid === 999991,
        sleep: async () => {},
      },
      spawnVmm: async (req) => ({
        ...(await baseSpawner(req)),
        cgroup: {
          path: `/cg/${req.id}`,
          warmup: () => cgroupLog.push("warmup"),
          activate: (cores) => cgroupLog.push(`activate:${cores}`),
          kill: () => true,
          remove: () => {},
        },
      }),
    });
    try {
      // A second provider with default (unique) runtimeDir STILL collides on the shared host lock.
      expect(
        () =>
          new FirecrackerLeaseProvider({
            manifest,
            manifestPublicKeyPem: publicKeyPem,
            hostLock: true,
            spawnVmm: baseSpawner,
          }),
      ).toThrow(HostLockHeldError);

      const report = await provider.reconcileOrphans();
      expect(report.netns).toEqual(["belljar-vm-3"]);
      expect(report.survivingWorkDirs).toEqual([survivorDir]);
      expect(report.dirs).toEqual([deadDir]);
      expect(existsSync(deadDir)).toBe(false);
      expect(existsSync(survivorDir)).toBe(true);
      expect(reclaimLog.at(-1)).toBe("ip netns del belljar-vm-3");

      await provider.warmup(1);
      expect(cgroupLog).toEqual(["warmup"]);
      const deadline = Date.now() + 10_000;
      const acq = await provider.acquire(
        {
          principalId: "tenant-cg",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-cg",
        deadline,
      );
      expect(acq.ok).toBe(true);
      if (!acq.ok) return;
      const { lease } = await provider.ready(acq);
      expect(cgroupLog).toEqual(["warmup", "activate:2"]);
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
    }
    const next = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      hostLock: true,
      spawnVmm: baseSpawner,
    });
    await next.close();
    rmSync(runtimeDir, { recursive: true, force: true });
  });
});
