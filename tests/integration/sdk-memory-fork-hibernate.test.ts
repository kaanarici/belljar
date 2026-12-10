// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RenderProfile } from "@belljar/contracts";
import {
  computeRenderProfileDigest,
  createMockFirecrackerSpawner,
  FirecrackerLeaseProvider,
  GUEST_INIT_PROTOCOL,
  generateManifestSigningKeyPair,
  sha256File,
  signCohortManifest,
} from "@belljar/sandbox";
import { createBrowser, HibernationHandleError } from "@belljar/sdk";

const renderProfile: RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
};

let artifactDir = "";
let keyPair!: { publicKeyPem: string; privateKeyPem: string };

beforeAll(() => {
  artifactDir = mkdtempSync(join(tmpdir(), "belljar-sdk-fc-fork-"));
  writeFileSync(join(artifactDir, "vmlinux"), "fake-kernel");
  writeFileSync(join(artifactDir, "rootfs.ext4"), "fake-rootfs");
  keyPair = generateManifestSigningKeyPair();
});

afterAll(() => {
  rmSync(artifactDir, { recursive: true, force: true });
});

function makeProvider(snapshotDir: string) {
  const kernelPath = join(artifactDir, "vmlinux");
  const rootfsPath = join(artifactDir, "rootfs.ext4");
  const manifest = signCohortManifest(
    {
      version: "1.0",
      cohortId: "sdk-memory-fork-cohort",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest: "sha256-sdk-fc-chrome",
      renderProfileDigest: computeRenderProfileDigest(renderProfile),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      issuedAt: new Date().toISOString(),
    },
    keyPair.privateKeyPem,
  );
  const vms: Array<{ workDir: string }> = [];
  const spawnVmm = createMockFirecrackerSpawner({
    chromeDigest: "sha256-sdk-fc-chrome",
    onVmmCreated: (vm) => vms.push(vm),
  });
  const provider = new FirecrackerLeaseProvider({
    manifest,
    manifestPublicKeyPem: keyPair.publicKeyPem,
    bootStrategy: "cold_vm",
    maxConcurrent: 6,
    snapshotDir,
    spawnVmm,
  });
  return { provider, vms };
}

describe("SDK + FirecrackerLeaseProvider memory fork & hibernation", () => {
  test("session.fork(2) uses forkMode:'memory' and session.hibernate() / browser.resume() uses kind:'memory'", async () => {
    const snapshotDir = join(mkdtempSync(join(tmpdir(), "belljar-sdk-fc-snaps-")), "snapshots");
    const { provider, vms } = makeProvider(snapshotDir);
    const browser = createBrowser({ provider, defaultRenderProfile: renderProfile });

    try {
      const parent = await browser.open({
        principalId: "tenant-mem",
        allow: ["https://example.com"],
      });

      const [cloneA, cloneB] = await parent.fork(2);
      expect(cloneA).toBeDefined();
      expect(cloneB).toBeDefined();
      if (!cloneA || !cloneB) throw new Error("expected 2 memory clones");
      expect(cloneA.forkMetadata?.forkMode).toBe("memory");
      expect(cloneB.forkMetadata?.forkMode).toBe("memory");
      expect(cloneA.forkMetadata?.parentLeaseId).toBe(parent.lease.leaseId);
      expect(cloneB.forkMetadata?.parentLeaseId).toBe(parent.lease.leaseId);
      expect(cloneA.lease.leaseId).not.toBe(parent.lease.leaseId);
      expect(cloneB.lease.leaseId).not.toBe(cloneA.lease.leaseId);

      // Widening egress on fork fails closed.
      await expect(parent.fork(1, { egressPolicy: { allowPublicInternet: true } })).rejects.toThrow(
        /egressPolicy may only narrow/,
      );

      await cloneA.close();
      await cloneB.close();

      // Hibernate kills the live VMM (0 active slots) and seals a kind:'memory' handle.
      const handle = await parent.hibernate();
      expect(handle.kind).toBe("memory");
      expect(handle.principalId).toBe("tenant-mem");
      expect(provider.getAdmissionSnapshot().slots.active).toBe(0);

      // A local-only browser without resumeMemoryLease fails closed instead of silently losing VM RAM.
      const localBrowser = createBrowser();
      try {
        await expect(localBrowser.resume(handle)).rejects.toBeInstanceOf(HibernationHandleError);
      } finally {
        await localBrowser.close();
      }

      // Same-principal resume restores via Firecracker memory snapshot.
      const resumed = await browser.resume(handle, { principalId: "tenant-mem" });
      expect(resumed.lease.principalId).toBe("tenant-mem");
      expect(provider.getAdmissionSnapshot().slots.active).toBe(1);
      await resumed.close();

      expect(provider.getAdmissionSnapshot().slots.active).toBe(0);
    } finally {
      await browser.close();
      await provider.close();
      expect(vms.every((vm) => !existsSync(vm.workDir))).toBe(true);
      expect(provider.getAdmissionSnapshot().slots.total).toBe(0);
      expect(existsSync(snapshotDir) ? readdirSync(snapshotDir) : []).toEqual([]);
      rmSync(snapshotDir, { recursive: true, force: true });
    }
  });
});
