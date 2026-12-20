// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncompleteCloseError, type RenderProfile, UnconfirmedProcessExitError } from "@belljar/contracts";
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
import { UnreapedVmmBootError } from "../src/provider.ts";

describe("Firecracker teardown retryability, confirmed process exit, and single-flight destroy", () => {
  let artifactDir = "";
  let kernelPath = "";
  let rootfsPath = "";
  let keyPair!: { publicKeyPem: string; privateKeyPem: string };
  const chromeDigest = "sha256-teardown-custody-chrome";
  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };

  beforeAll(() => {
    artifactDir = mkdtempSync(join(tmpdir(), "belljar-fc-teardown-"));
    kernelPath = join(artifactDir, "vmlinux");
    rootfsPath = join(artifactDir, "rootfs.ext4");
    writeFileSync(kernelPath, "fake-kernel");
    writeFileSync(rootfsPath, "fake-rootfs");
    keyPair = generateManifestSigningKeyPair();
  });

  afterAll(() => {
    if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
  });

  function makeSignedManifest() {
    const payload: CohortManifestPayload = {
      version: "1.0",
      cohortId: "teardown-custody-cohort",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest,
      renderProfileDigest: computeRenderProfileDigest(renderProfile),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      issuedAt: new Date().toISOString(),
    };
    return signCohortManifest(payload, keyPair.privateKeyPem);
  }

  test("unconfirmed VMM exit rejects end(), keeps admission and tracked PID held, and retry confirms teardown", async () => {
    const killCalls: number[] = [];
    const provider = new FirecrackerLeaseProvider({
      manifest: makeSignedManifest(),
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      maxConcurrent: 1,
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        refuseExitCount: 1,
        onKillAndReap: (_inst, callNum) => {
          killCalls.push(callNum);
        },
      }),
    });

    try {
      const deadline = Date.now() + 15_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-retry",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-retry-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease } = await provider.ready(pending);
      expect(provider.liveTrackedPids.length).toBe(1);

      // First end() observes { exited: false } -> MUST throw UnconfirmedProcessExitError and NOT release capacity!
      await expect(provider.end(lease.leaseId, lease.generation, "completed")).rejects.toThrow(
        UnconfirmedProcessExitError,
      );
      expect(killCalls).toEqual([1]);
      expect(provider.liveTrackedPids.length).toBe(1);

      // Admission capacity MUST STILL be held (maxConcurrent: 1 refuses a new lease until exit is confirmed!)
      const blocked = await provider.acquire(
        {
          principalId: "tenant-other",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-blocked-while-unreaped",
        deadline,
      );
      expect(blocked.ok).toBe(false);

      // Second end() MUST genuinely retry killAndReap() on the preserved slot and succeed!
      const receipt = await provider.end(lease.leaseId, lease.generation, "completed");
      expect(killCalls).toEqual([1, 2]);
      expect(receipt.idempotentReplay).toBe(false);
      expect(provider.liveTrackedPids).toEqual([]);

      // Admission capacity is now released
      const afterReap = await provider.acquire(
        {
          principalId: "tenant-after",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-after-reap",
        deadline,
      );
      expect(afterReap.ok).toBe(true);
      if (afterReap.ok) {
        await provider.end(afterReap.leaseId, afterReap.generation, "completed");
      }
    } finally {
      await provider.close();
    }
  });

  test("concurrent ready() + end() on a cold boot shares a single destroySlot() without double teardown", async () => {
    const killCalls: number[] = [];
    const provider = new FirecrackerLeaseProvider({
      manifest: makeSignedManifest(),
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      maxConcurrent: 2,
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        startInstanceDelayMs: 60,
        onKillAndReap: (_inst, callNum) => {
          killCalls.push(callNum);
        },
      }),
    });

    try {
      const deadline = Date.now() + 15_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-race",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-race-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const readyPromise = provider.ready(pending);
      // Wait just long enough for ready() to enter bootUnboundMicroVm and await InstanceStart
      await new Promise((resolve) => setTimeout(resolve, 15));
      const endPromise = provider.end(pending.leaseId, pending.generation, "client_ended");

      const [readySettled, endSettled] = await Promise.allSettled([readyPromise, endPromise]);
      expect(readySettled.status).toBe("rejected");
      expect(endSettled.status).toBe("fulfilled");
      // Single-flight slot.destroyPromise guarantees killAndReap() ran EXACTLY ONCE!
      expect(killCalls).toEqual([1]);
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("readiness failure preserves VM slot custody and propagates UnconfirmedProcessExitError until end() retry confirms exit", async () => {
    const killCalls: number[] = [];
    let vmWorkDir = "";
    const provider = new FirecrackerLeaseProvider({
      manifest: makeSignedManifest(),
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      maxConcurrent: 1,
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        corruptBoundNonce: true,
        refuseExitCount: 1,
        onVmmCreated: (inst) => {
          vmWorkDir = inst.workDir;
        },
        onKillAndReap: (_inst, callNum) => {
          killCalls.push(callNum);
        },
      }),
    });

    try {
      const deadline = Date.now() + 15_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-ready-fail",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-ready-fail-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      // ready() fails during guest bind AND first killAndReap returns { exited: false } -> MUST NOT fabricate reaped receipt!
      await expect(provider.ready(pending)).rejects.toThrow(UnconfirmedProcessExitError);
      expect(killCalls).toEqual([1]);
      expect(provider.getLeaseStatus(pending.leaseId)?.state).not.toBe("reaped");
      expect(provider.liveTrackedPids.length).toBe(1);
      expect(existsSync(vmWorkDir)).toBe(true);
      expect(provider.getAdmissionSnapshot().slots.total).toBe(1);

      // Retrying end() destroys the preserved VM, cleans up workdir, and releases admission
      const currentGen = provider.getLeaseStatus(pending.leaseId)!.generation;
      const receipt = await provider.end(pending.leaseId, currentGen, "engine_crash");
      expect(killCalls).toEqual([1, 2]);
      expect(receipt.idempotentReplay).toBe(false);
      expect(provider.liveTrackedPids).toEqual([]);
      expect(existsSync(vmWorkDir)).toBe(false);
      expect(provider.getAdmissionSnapshot().slots.total).toBe(0);
    } finally {
      await provider.close();
    }
  });

  test("failed warm boot and spawner UnreapedVmmBootError retain retryable handle, workdir, and admission until confirmed teardown", async () => {
    // Part A: warm boot fails after VMM spawn (version mismatch) with unconfirmed exit
    const warmKillCalls: number[] = [];
    let warmWorkDir = "";
    const warmProvider = new FirecrackerLeaseProvider({
      manifest: makeSignedManifest(),
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 1,
      maxConcurrent: 1,
      spawnVmm: createMockFirecrackerSpawner({
        firecrackerVersion: "9.9.9-wrong",
        chromeDigest,
        refuseExitCount: 1,
        onVmmCreated: (inst) => {
          warmWorkDir = inst.workDir;
        },
        onKillAndReap: (_inst, callNum) => {
          warmKillCalls.push(callNum);
        },
      }),
    });

    try {
      await expect(warmProvider.warmup(1)).rejects.toThrow(UnconfirmedProcessExitError);
      expect(warmKillCalls).toEqual([1]);
      expect(warmProvider.liveTrackedPids.length).toBe(1);
      expect(existsSync(warmWorkDir)).toBe(true);
      // Warm refill admission stays held while the orphaned VMM is still alive!
      expect(warmProvider.getAdmissionSnapshot().slots.total).toBe(1);

      // close() retries the retained orphaned cleanup handle, confirms exit, cleans workdir, and releases admission
      await warmProvider.close();
      expect(warmKillCalls).toEqual([1, 2]);
      expect(warmProvider.liveTrackedPids).toEqual([]);
      expect(existsSync(warmWorkDir)).toBe(false);
      expect(warmProvider.getAdmissionSnapshot().slots.total).toBe(0);
    } finally {
      await warmProvider.close().catch(() => {});
    }

    // Part B: spawner throws UnreapedVmmBootError (API socket timeout with unconfirmed kill) during cold boot
    let bootKillCalls = 0;
    let bootAlive = true;
    let bootWorkDir = "";
    const coldProvider = new FirecrackerLeaseProvider({
      manifest: makeSignedManifest(),
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      maxConcurrent: 1,
      spawnVmm: async (req) => {
        bootWorkDir = req.workDir;
        const handle = {
          id: req.id,
          pid: 987_654,
          apiSocketPath: req.apiSocketPath,
          vsockUdsPath: req.vsockUdsPath,
          workDir: req.workDir,
          isAlive: () => bootAlive,
          killAndReap: async () => {
            bootKillCalls += 1;
            if (bootKillCalls === 1) return { exited: false };
            bootAlive = false;
            return { exited: true };
          },
        };
        throw new UnreapedVmmBootError(handle, new Error("Timed out waiting for Firecracker API socket"));
      },
    });

    try {
      const deadline = Date.now() + 15_000;
      const pending = await coldProvider.acquire(
        {
          principalId: "tenant-api-timeout",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-api-timeout-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      // ready() triggers end() on the recovered UnreapedVmmBootError handle; first kill returns { exited: false }
      await expect(coldProvider.ready(pending)).rejects.toThrow(UnconfirmedProcessExitError);
      expect(bootKillCalls).toBe(1);
      expect(coldProvider.liveTrackedPids).toEqual([987_654]);
      expect(existsSync(bootWorkDir)).toBe(true);
      expect(coldProvider.getAdmissionSnapshot().slots.total).toBe(1);

      // Retrying end() confirms exit, deletes workdir, and releases admission
      const gen = coldProvider.getLeaseStatus(pending.leaseId)!.generation;
      const receipt = await coldProvider.end(pending.leaseId, gen, "engine_crash");
      expect(bootKillCalls).toBe(2);
      expect(receipt.reapedPid).toBe(987_654);
      expect(coldProvider.liveTrackedPids).toEqual([]);
      expect(existsSync(bootWorkDir)).toBe(false);
      expect(coldProvider.getAdmissionSnapshot().slots.total).toBe(0);
    } finally {
      await coldProvider.close();
    }
  });

  test("failed close() preserves warm VM slot, workdir, and admission, rejects with IncompleteCloseError, and succeeds cleanly on retry", async () => {
    const killCalls: number[] = [];
    let vmWorkDir = "";
    const provider = new FirecrackerLeaseProvider({
      manifest: makeSignedManifest(),
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 1,
      maxConcurrent: 1,
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        refuseExitCount: 1,
        onVmmCreated: (inst) => {
          vmWorkDir = inst.workDir;
        },
        onKillAndReap: (_inst, callNum) => {
          killCalls.push(callNum);
        },
      }),
    });

    try {
      await provider.warmup(1);
      expect(provider.warmCount).toBe(1);
      expect(existsSync(vmWorkDir)).toBe(true);
      expect(provider.getAdmissionSnapshot().slots.warm).toBe(1);

      // First close() MUST reject with IncompleteCloseError, keep warm VM + workdir + admission intact!
      await expect(provider.close()).rejects.toThrow(IncompleteCloseError);
      expect(killCalls).toEqual([1]);
      expect(provider.warmCount).toBe(1);
      expect(provider.liveTrackedPids.length).toBe(1);
      expect(existsSync(vmWorkDir)).toBe(true);
      expect(provider.getAdmissionSnapshot().slots.warm).toBe(1);

      // Second close() retries destruction, confirms exit, removes workdir, and releases admission!
      await provider.close();
      expect(killCalls).toEqual([1, 2]);
      expect(provider.warmCount).toBe(0);
      expect(provider.liveTrackedPids).toEqual([]);
      expect(existsSync(vmWorkDir)).toBe(false);
      expect(provider.getAdmissionSnapshot().slots.total).toBe(0);
    } finally {
      await provider.close().catch(() => {});
    }
  });
});
