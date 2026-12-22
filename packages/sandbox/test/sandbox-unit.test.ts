import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ControlAuthError,
  type LeaseProvider,
  type RenderProfile,
  type SessionSpec,
  StaleGenerationError,
} from "@belljar/contracts";
import { isProcessAlive, LocalLeaseProvider, resolvePersona } from "@belljar/engine";
import {
  computeRenderProfileDigest,
  FirecrackerLeaseProvider,
  GUEST_INIT_PROTOCOL,
  GuestRebindError,
  generateManifestSigningKeyPair,
  ManifestVerificationError,
  type SignedCohortManifest,
  sha256File,
  signCohortManifest,
} from "../src/index.ts";
import { buildGuestLaunchBindFields } from "../src/lease-binding.ts";
import {
  type CohortManifestPayload,
  clearManifestHashCache,
  getManifestHashCacheStats,
  validateCohortManifestPayload,
  verifyCohortManifest,
} from "../src/manifest.ts";
import { createMockFirecrackerSpawner, type MockFirecrackerInstance } from "../src/mock-vmm.ts";
import type { NetnsSystemAdapter } from "../src/netns-egress.ts";
import { createRealFirecrackerSpawner, MIN_FIRECRACKER_MEM_SIZE_MIB } from "../src/provider.ts";
import type { VcpuAffinityRequest } from "../src/vcpu-affinity.ts";

describe("packages/sandbox FirecrackerLeaseProvider", () => {
  let artifactDir: string;
  let kernelPath: string;
  let rootfsPath: string;
  let snapStatePath: string;
  let snapMemPath: string;
  let keyPair: { publicKeyPem: string; privateKeyPem: string };
  let renderProfile: RenderProfile;
  let targetServer: http.Server;
  let targetOrigin: string;

  const chromeDigest = "sha256-chrome-159-0-8154-58-pinned";

  function buildManifestPayload(): CohortManifestPayload {
    return {
      version: "1.0",
      cohortId: "belljar-fc-linux-x64-v1",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest,
      renderProfileDigest: computeRenderProfileDigest(renderProfile),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      snapshotFormatVersion: "fc-snap-v1",
      snapshotStatePath: snapStatePath,
      snapshotStateSha256: sha256File(snapStatePath),
      snapshotMemPath: snapMemPath,
      snapshotMemSha256: sha256File(snapMemPath),
      chromePageCachePrewarmed: true,
      issuedAt: "2026-12-08T00:00:00.000Z",
    };
  }

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), "belljar-fc-artifacts-"));
    kernelPath = join(artifactDir, "vmlinux-6.1.188");
    rootfsPath = join(artifactDir, "rootfs.ext4");
    snapStatePath = join(artifactDir, "os-prechrome.state");
    snapMemPath = join(artifactDir, "os-prechrome.mem");
    writeFileSync(kernelPath, "mock-vmlinux-6.1.188-bytes");
    writeFileSync(rootfsPath, "mock-ext4-rootfs-bytes");
    writeFileSync(snapStatePath, "mock-firecracker-state-bytes");
    writeFileSync(snapMemPath, "mock-firecracker-mem-prewarmed-chrome-page-cache");

    keyPair = generateManifestSigningKeyPair();
    renderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };

    targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("egress-port-5002-ok");
    });
    targetServer.listen(0, "127.0.0.1");
    await once(targetServer, "listening");
    targetOrigin = `http://127.0.0.1:${(targetServer.address() as net.AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    rmSync(artifactDir, { recursive: true, force: true });
  });

  test("signed CohortManifest fails closed on signature or digest tampering", () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem, "key-1");
    const valid = verifyCohortManifest(manifest, keyPair.publicKeyPem, {
      verifyFilesOnDisk: true,
      expectedChromeDigest: chromeDigest,
      expectedRenderProfileDigest: computeRenderProfileDigest(renderProfile),
    });
    expect(valid.valid).toBe(true);
    expect(valid.errors).toEqual([]);

    // Tamper chromeDigest without re-signing -> fails closed
    const tampered = {
      ...manifest,
      payload: { ...manifest.payload, chromeDigest: "sha256-wrong-chrome" },
    };
    const tamperedRes = verifyCohortManifest(tampered, keyPair.publicKeyPem);
    expect(tamperedRes.valid).toBe(false);
    expect(tamperedRes.errors.length).toBeGreaterThanOrEqual(2);

    // Wrong verification key -> fails closed
    const otherKeys = generateManifestSigningKeyPair();
    const wrongKeyRes = verifyCohortManifest(manifest, otherKeys.publicKeyPem);
    expect(wrongKeyRes.valid).toBe(false);
    expect(wrongKeyRes.errors).toContain("invalid Ed25519 signature");
  });

  test("cold_vm boot configures via Firecracker UDS API, bridges port 5002 egress, and enforces scoped control tokens", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    const createdVmms: MockFirecrackerInstance[] = [];

    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      verifyManifestFilesOnDisk: true,
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        onVmmCreated: (inst) => createdVmms.push(inst),
      }),
    });

    try {
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-fc-1",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-fc-cold-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, receipt, controlToken } = await provider.ready(pending);
      expect(receipt.isolationClass).toBe("microvm_single_use");
      expect(lease.generation).toBe(2);
      expect(lease.controlTokenHash).toBe(controlToken.tokenHash);
      expect(JSON.stringify(lease)).not.toContain(controlToken.token);

      const trace = provider.getSandboxTrace(lease.leaseId);
      expect(trace?.bootStrategy).toBe("cold_vm");
      expect(trace?.crngReseeded).toBe(true);
      expect(trace?.nicCount).toBe(0);

      // Verify exact Firecracker cold_vm config + start API calls on UDS
      const vmm = createdVmms[0]!;
      expect(vmm.apiCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
        "GET /version",
        "PUT /machine-config",
        "PUT /boot-source",
        "PUT /drives/root",
        "PUT /vsock",
        "PUT /actions",
      ]);

      // Verify independent guest-to-host port 5002 egress UDS bridge through HostEgressBroker
      const allowedRes = await vmm.sendHttpOverEgressUds(`${targetOrigin}/`);
      expect(allowedRes.statusCode).toBe(200);
      expect(allowedRes.body).toBe("egress-port-5002-ok");

      const ssrfRes = await vmm.sendHttpOverEgressUds("http://169.254.169.254/latest/meta-data/");
      expect(ssrfRes.statusCode).toBe(403);
      expect(ssrfRes.body).toContain("ssrf_private_ip_blocked");

      const egressStats = provider.getEgressListenerStats(lease.leaseId);
      expect(egressStats?.acceptedConnections).toBe(2);

      // Scoped control token enforcement: opaque leaseId clone (no token) MUST be rejected!
      const clonedLease = JSON.parse(JSON.stringify(lease)) as typeof lease;
      await expect(provider.openControl(clonedLease, "full")).rejects.toThrow(ControlAuthError);
      await expect(provider.openControl(clonedLease, "full", { token: "pbct_wrong" })).rejects.toThrow(
        ControlAuthError,
      );
      await expect(
        provider.openControl({ ...clonedLease, generation: 1 }, "full", { token: controlToken.token }),
      ).rejects.toThrow(StaleGenerationError);

      // Valid owner token opens control and navigates
      const ownerCtrl = await provider.openControl(clonedLease, "full", { token: controlToken.token });
      expect(ownerCtrl.role).toBe("owner");
      const nav = await ownerCtrl.navigate(`${targetOrigin}/`, { waitUntil: "load" });
      expect(nav.receipt.outcome).toBe("ok");

      // Second concurrent owner MUST be rejected
      await expect(provider.openControl(clonedLease, "full", { token: controlToken.token })).rejects.toThrow(
        ControlAuthError,
      );

      // Observer token can coexist and read, but CANNOT mutate!
      const observerToken = provider.issueControlToken(lease.leaseId, lease.generation, {
        role: "observer",
        capability: "read",
      });
      await expect(provider.openControl(clonedLease, "full", { token: observerToken.token })).rejects.toThrow(
        ControlAuthError,
      );

      const observerCtrl = await provider.openControl(clonedLease, "read", { token: observerToken.token });
      expect(observerCtrl.role).toBe("observer");
      expect(await observerCtrl.queryText("#ok")).toBe("mock-microvm-dom-ok");
      await expect(observerCtrl.navigate(`${targetOrigin}/`)).rejects.toThrow(ControlAuthError);

      // Revoking observer token immediately blocks further calls
      expect(provider.revokeControlToken(lease.leaseId, observerToken.tokenId)).toBe(true);
      await expect(provider.openControl(clonedLease, "read", { token: observerToken.token })).rejects.toThrow(
        ControlAuthError,
      );

      const retired = await provider.end(lease.leaseId, lease.generation, "completed");
      expect(retired.idempotentReplay).toBe(false);
      expect(existsSync(vmm.workDir)).toBe(false);
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("cold_vm FAILS CLOSED when guest reports unexpected NICs (nicCount > 0)", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        nicCount: 1,
      }),
    });

    try {
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-fc-nic",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-nic-fail",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      await expect(provider.ready(pending)).rejects.toThrow(GuestRebindError);
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("refuses staged extension dirs fail-closed before admitting or booting a VM", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    const created: MockFirecrackerInstance[] = [];
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      spawnVmm: createMockFirecrackerSpawner({ chromeDigest, onVmmCreated: (inst) => created.push(inst) }),
    });
    try {
      const deadline = Date.now() + 10_000;
      const spec: SessionSpec = {
        principalId: "tenant-ext",
        engineDigest: chromeDigest,
        renderProfile,
        egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
        deadlineMs: deadline,
        stagedExtensionDirs: ["/tmp/belljar-ext-unused"],
      };
      await expect(provider.acquire(spec, "req-ext-1", deadline)).rejects.toThrow(
        "extensions_unsupported_on_firecracker",
      );
      expect(created.length).toBe(0);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(0);
    } finally {
      await provider.close();
    }
  });

  test("cold_vm and warm_vm_pool strategies work end-to-end, reject manifest mismatch, detect action_unknown_after_dispatch, and reap orphans", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    const createdCold: MockFirecrackerInstance[] = [];

    // 1. cold_vm mode + action_unknown_after_dispatch when vsock control breaks mid-navigate
    const coldProvider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        dropControlOnNavigate: true,
        onVmmCreated: (inst) => createdCold.push(inst),
      }),
    });
    try {
      const deadline = Date.now() + 10_000;
      const pending = await coldProvider.acquire(
        {
          principalId: "tenant-cold",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-cold-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await coldProvider.ready(pending);
      expect(createdCold[0]!.apiCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
        "GET /version",
        "PUT /machine-config",
        "PUT /boot-source",
        "PUT /drives/root",
        "PUT /vsock",
        "PUT /actions",
      ]);

      const ctrl = await coldProvider.openControl(lease, "full", { token: controlToken.token });
      const nav = await ctrl.navigate(`${targetOrigin}/`);
      expect(nav.receipt.outcome).toBe("action_unknown_after_dispatch");
      await coldProvider.end(lease.leaseId, lease.generation, "engine_crash");
    } finally {
      await coldProvider.close();
    }

    // 2. warm_vm_pool mode + orphan reconciler + manifest mismatch rejection
    const runtimeDir = mkdtempSync(join(tmpdir(), "belljar-fc-orphan-"));
    const orphanDir = join(runtimeDir, "vm-orphaned-dead");
    mkdirSync(orphanDir, { recursive: true });

    const warmProvider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 2,
      runtimeDir,
      spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
    });
    try {
      await warmProvider.warmup(2);
      expect(warmProvider.warmCount).toBe(2);

      // Reconciler removes orphaned vm-* dir while preserving live warm VMs!
      const reapedOrphans = await warmProvider.reconcileOrphans();
      expect(reapedOrphans.dirs).toEqual([orphanDir]);
      expect(reapedOrphans.killedPids).toEqual([]);
      expect(existsSync(orphanDir)).toBe(false);
      expect(warmProvider.warmCount).toBe(2);

      // Acquire with wrong engineDigest fails closed with ManifestVerificationError
      const deadline = Date.now() + 10_000;
      const badDigest = await warmProvider.acquire(
        {
          principalId: "tenant-bad",
          engineDigest: "sha256-tampered",
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-bad-digest",
        deadline,
      );
      expect(badDigest.ok).toBe(true);
      if (badDigest.ok) {
        await expect(warmProvider.ready(badDigest)).rejects.toThrow(ManifestVerificationError);
        await warmProvider.end(badDigest.leaseId, badDigest.generation, "client_ended");
      }

      // Valid warm_vm_pool allocation consumes 1 pre-booted single-use microVM
      const okPending = await warmProvider.acquire(
        {
          principalId: "tenant-warm",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-warm-1",
        deadline,
      );
      expect(okPending.ok).toBe(true);
      if (okPending.ok) {
        const { lease, receipt } = await warmProvider.ready(okPending);
        expect(receipt.bootMode).toBe("warm_pool");
        expect(warmProvider.warmCount).toBe(1);
        await warmProvider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await warmProvider.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  test("rejects echoed imageDigest as chromeDigest, rejects chromeReady:false, reaps timed-out VMM spawner child, and enforces concurrent owner/end safety", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);

    // 1. Guest echoing imageDigest as engineDigest MUST fail closed when chromeDigest is distinct.
    const echoProvider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        echoImageDigestAsEngineDigest: true,
      }),
    });
    try {
      const deadline = Date.now() + 5_000;
      const pending = await echoProvider.acquire(
        {
          principalId: "tenant-echo-digest",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-echo-digest",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (pending.ok) {
        await expect(echoProvider.ready(pending)).rejects.toThrow(GuestRebindError);
      }
      expect(echoProvider.liveTrackedPids).toEqual([]);
    } finally {
      await echoProvider.close();
    }

    // 2. Guest reporting chromeReady:false MUST fail closed and reap VMM.
    const notReadyProvider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        chromeReady: false,
      }),
    });
    try {
      const deadline = Date.now() + 5_000;
      const pending = await notReadyProvider.acquire(
        {
          principalId: "tenant-not-ready",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-not-ready",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (pending.ok) {
        await expect(notReadyProvider.ready(pending)).rejects.toThrow(GuestRebindError);
      }
      expect(notReadyProvider.liveTrackedPids).toEqual([]);
    } finally {
      await notReadyProvider.close();
    }

    // 3. Real Firecracker spawner kills & reaps child if API socket never appears before timeout.
    const workDir = mkdtempSync(join(tmpdir(), "belljar-fc-spawn-timeout-"));
    try {
      const pidFile = join(workDir, "child.pid");
      const fakeBin = join(workDir, "hang-vmm.sh");
      writeFileSync(fakeBin, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 30\n`);
      chmodSync(fakeBin, 0o755);
      const spawner = createRealFirecrackerSpawner(fakeBin, 400);
      await expect(
        spawner({
          id: "vm-timeout-test",
          apiSocketPath: join(workDir, "never-created.sock"),
          vsockUdsPath: join(workDir, "vm.sock"),
          workDir,
          bootStrategy: "cold_vm",
        }),
      ).rejects.toThrow(/Timed out/);
      const childPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      expect(Number.isFinite(childPid)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }

    // 4. Concurrent openControl owner race + concurrent end() single-flight + pending deadline expiry.
    const raceProvider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      maxConcurrent: 1,
      spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
    });
    try {
      const shortDeadline = Date.now() + 70;
      const pendingOnly = await raceProvider.acquire(
        {
          principalId: "tenant-fc-expire",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: shortDeadline,
        },
        "req-fc-expire",
        shortDeadline,
      );
      expect(pendingOnly.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 130));

      const deadline = Date.now() + 5_000;
      const acquired = await raceProvider.acquire(
        {
          principalId: "tenant-fc-race",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-fc-race",
        deadline,
      );
      expect(acquired.ok).toBe(true);
      if (!acquired.ok) return;
      const { lease, controlToken } = await raceProvider.ready(acquired);

      const [r1, r2] = await Promise.allSettled([
        raceProvider.openControl(lease, "full", { token: controlToken.token }),
        raceProvider.openControl(lease, "full", { token: controlToken.token }),
      ]);
      expect([r1, r2].filter((r) => r.status === "fulfilled").length).toBe(1);
      expect([r1, r2].filter((r) => r.status === "rejected").length).toBe(1);

      const [e1, e2] = await Promise.all([
        raceProvider.end(lease.leaseId, lease.generation, "completed"),
        raceProvider.end(lease.leaseId, lease.generation, "client_ended"),
      ]);
      expect(e1.idempotentReplay).toBe(false);
      expect(e2.idempotentReplay).toBe(true);
      expect(e1.reapedPid).toBe(e2.reapedPid);
      expect(raceProvider.liveTrackedPids).toEqual([]);
    } finally {
      await raceProvider.close();
    }
  });

  test("cold_vm wires two-phase vCPU affinity and reaps VMM cleanly", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    const affinityCalls: VcpuAffinityRequest[] = [];

    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      verifyManifestFilesOnDisk: true,
      bootStrategy: "cold_vm",
      vcpuAffinity: {
        burstCpus: "0-7",
        steadyCpus: "0-1",
        hook: (req) => {
          affinityCalls.push(req);
        },
      },
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
      }),
    });

    try {
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-affinity",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-affinity-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease } = await provider.ready(pending);

      expect(affinityCalls.map((a) => `${a.phase}:${a.cpus}`)).toEqual([
        "unpinned_burst:0-7",
        "pinned_steady:0-1",
      ]);

      const trace = provider.getSandboxTrace(lease.leaseId);
      expect(trace?.vcpuAffinityPhase).toBe("pinned_steady");

      await provider.end(lease.leaseId, lease.generation, "completed");
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("build-rootfs.sh passes bash -n and emit-manifest.ts emits valid signed CohortManifest", () => {
    const rootfsScript = resolve(import.meta.dir, "../rootfs/build-rootfs.sh");
    const emitterScript = resolve(import.meta.dir, "../rootfs/emit-manifest.ts");
    execFileSync("bash", ["-n", rootfsScript], { stdio: "pipe" });

    const outDir = mkdtempSync(join(tmpdir(), "belljar-manifest-emit-"));
    try {
      const outManifest = join(outDir, "cohort-manifest.json");
      const keyPrefix = join(outDir, "cohort-key");
      execFileSync(
        process.execPath,
        [
          emitterScript,
          "--cohort-id",
          "belljar-fc-ubuntu2404-x86_64",
          "--firecracker-version",
          "1.18.0",
          "--kernel-path",
          kernelPath,
          "--rootfs-path",
          rootfsPath,
          "--chrome-digest",
          chromeDigest,
          "--chrome-version",
          "159.0.8154.58",
          "--cpu-template",
          "T2S",
          "--font-count",
          "184",
          "--font-family-count",
          "52",
          "--generate-key-prefix",
          keyPrefix,
          "--out",
          outManifest,
        ],
        { stdio: "pipe" },
      );

      const signed = JSON.parse(readFileSync(outManifest, "utf8")) as SignedCohortManifest;
      const pubPem = readFileSync(`${keyPrefix}.pub.pem`, "utf8");
      const payloadCheck = validateCohortManifestPayload(signed.payload);
      expect(payloadCheck.valid).toBe(true);
      expect(signed.payload.chromeVersion).toBe("159.0.8154.58");
      expect(signed.payload.cpuTemplate).toBe("T2S");
      expect(signed.payload.fontCount).toBe(184);
      expect(signed.payload.fontFamilyCount).toBe(52);

      const verified = verifyCohortManifest(signed, pubPem, {
        verifyFilesOnDisk: true,
        expectedChromeDigest: chromeDigest,
        expectedRenderProfileDigest: computeRenderProfileDigest(renderProfile),
        expectedGuestInitProtocol: GUEST_INIT_PROTOCOL,
        expectedCpuTemplate: "T2S",
      });
      expect(verified.valid).toBe(true);

      const badCpu = verifyCohortManifest(signed, pubPem, {
        expectedCpuTemplate: "C3",
      });
      expect(badCpu.valid).toBe(false);
      expect(badCpu.errors.some((e) => e.includes("cpuTemplate mismatch"))).toBe(true);

      const invalid = validateCohortManifestPayload({ version: "2.0", kernelSha256: "not-hex" });
      expect(invalid.valid).toBe(false);
      expect(invalid.errors.length).toBeGreaterThan(2);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("build-rootfs.sh tracks each mount individually and refuses rm -rf when any mountpoint stays mounted", () => {
    const rootfsScript = resolve(import.meta.dir, "../rootfs/build-rootfs.sh");
    const scriptText = readFileSync(rootfsScript, "utf8");
    expect(scriptText).toContain("MOUNTED_DEV=1");
    expect(scriptText).toContain("MOUNTED_DEVPTS=1");
    expect(scriptText).toContain("MOUNTED_PROC=1");
    expect(scriptText).toContain("MOUNTED_SYS=1");
    expect(scriptText).toContain("MOUNTED_ROOTFS=0");

    // Extract unmount_one + has_active_mounts_under_workdir + cleanup directly from build-rootfs.sh
    // and execute them against stub mountpoint/umount binaries in an isolated temp directory.
    const startIdx = scriptText.indexOf("MOUNTED_ROOTFS=0");
    const endIdx = scriptText.indexOf("trap cleanup EXIT");
    expect(startIdx).toBeGreaterThan(0);
    expect(endIdx).toBeGreaterThan(startIdx);
    const cleanupSnippet = scriptText.slice(startIdx, endIdx);

    const testDir = mkdtempSync(join(tmpdir(), "belljar-mount-safety-"));
    try {
      const binDir = join(testDir, "bin");
      const workDir = join(testDir, "work");
      const rootfsDir = join(workDir, "rootfs");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(rootfsDir, "dev"), { recursive: true });
      mkdirSync(join(rootfsDir, "proc"), { recursive: true });
      const sentinelFile = join(rootfsDir, "dev", "host-sentinel");
      writeFileSync(sentinelFile, "DO_NOT_DELETE_HOST_DEV\n");

      // Stub mountpoint: reports $ROOTFS_DIR/dev as STILL mounted whenever sentinel flag exists.
      const stuckFlag = join(testDir, "dev.mounted");
      writeFileSync(stuckFlag, "1");
      writeFileSync(
        join(binDir, "mountpoint"),
        `#!/usr/bin/env bash
if [[ "$1" == "-q" && "$2" == "${rootfsDir}/dev" && -f "${stuckFlag}" ]]; then
  exit 0
fi
exit 1
`,
      );
      chmodSync(join(binDir, "mountpoint"), 0o755);

      // Stub umount: fails on first test (refusing to unmount stuck dev bind mount).
      writeFileSync(join(binDir, "umount"), "#!/usr/bin/env bash\nexit 1\n");
      chmodSync(join(binDir, "umount"), 0o755);

      const stuckHarness = join(testDir, "test-stuck.sh");
      writeFileSync(
        stuckHarness,
        `#!/usr/bin/env bash
set -euo pipefail
export PATH="${binDir}:$PATH"
WORK_DIR="${workDir}"
ROOTFS_DIR="${rootfsDir}"
${cleanupSnippet}
MOUNTED_DEV=1
cleanup
`,
      );
      const stuckRes = spawnSync("bash", [stuckHarness], { encoding: "utf8" });
      expect(stuckRes.status).not.toBe(0);
      expect(stuckRes.stderr).toContain("Refusing to rm -rf");
      expect(existsSync(sentinelFile)).toBe(true);
      expect(existsSync(workDir)).toBe(true);

      // Now allow umount to clear the stuck flag: partial mount cleanup MUST unmount and remove WORK_DIR.
      writeFileSync(
        join(binDir, "umount"),
        `#!/usr/bin/env bash
rm -f "${stuckFlag}"
exit 0
`,
      );
      chmodSync(join(binDir, "umount"), 0o755);

      const cleanRes = spawnSync("bash", [stuckHarness], { encoding: "utf8" });
      expect(cleanRes.status).toBe(0);
      expect(existsSync(workDir)).toBe(false);
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  test("KVM C protocol: init-json.h skips whitespace after colon cleanly", () => {
    const guestDir = resolve(import.meta.dir, "../guest");
    const cTestDir = mkdtempSync(join(tmpdir(), "belljar-c-proto-test-"));

    try {
      const harnessSrc = join(cTestDir, "test_harness.c");
      const harnessBin = join(cTestDir, "test_harness");
      writeFileSync(
        harnessSrc,
        `#include <assert.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

#include "init-json.h"

int main(void) {
    /* init-json.h handles optional whitespace after colon (e.g. Python json.dumps). */
    const char *spaced_bind =
        "{\\"type\\": \\"BIND\\", \\"leaseId\\": \\"lease-ws-1\\", \\"generation\\": 7, \\"nonce\\": \\"n-42\\", \\"requireVmgenidReseed\\": true}";
    char lid[64] = {0};
    char nonce[64] = {0};
    long gen = 0;
    bool req_reseed = false;
    assert(extract_json_string(spaced_bind, "leaseId", lid, sizeof(lid)));
    assert(strcmp(lid, "lease-ws-1") == 0);
    assert(extract_json_string(spaced_bind, "nonce", nonce, sizeof(nonce)));
    assert(strcmp(nonce, "n-42") == 0);
    assert(extract_json_int(spaced_bind, "generation", &gen) && gen == 7);
    assert(extract_json_bool(spaced_bind, "requireVmgenidReseed", &req_reseed) && req_reseed == true);

    /* Top-level chrome* launch keys must extract cleanly even when nested renderProfile precedes them. */
    const char *persona_bind =
        "{\\"type\\":\\"BIND\\",\\"renderProfile\\":{\\"mode\\":\\"headless-new\\",\\"windowPosition\\":{\\"x\\":64,\\"y\\":48},\\"locale\\":\\"de-DE\\",\\"timeZone\\":\\"Europe/Berlin\\"},\\"userAgent\\":\\"Mozilla/5.0 Chrome/159.0.0.0\\",\\"chromeScreenInfo\\":\\"{1920x1080 workAreaLeft=0 workAreaTop=27 workAreaRight=0 workAreaBottom=0}\\",\\"chromeWindowSize\\":\\"1440,900\\",\\"chromeWindowPosition\\":\\"64,48\\",\\"chromeLocale\\":\\"de-DE\\",\\"chromeAcceptLanguages\\":\\"de-DE,de,en-US,en\\",\\"chromeTimeZone\\":\\"Europe/Berlin\\"}";
    char ua[128] = {0};
    char scr[128] = {0};
    char wsize[32] = {0};
    char wpos[32] = {0};
    char loc[32] = {0};
    char alang[64] = {0};
    char tz[64] = {0};
    assert(extract_json_string(persona_bind, "userAgent", ua, sizeof(ua)));
    assert(strcmp(ua, "Mozilla/5.0 Chrome/159.0.0.0") == 0);
    assert(extract_json_string(persona_bind, "chromeScreenInfo", scr, sizeof(scr)));
    assert(strcmp(scr, "{1920x1080 workAreaLeft=0 workAreaTop=27 workAreaRight=0 workAreaBottom=0}") == 0);
    assert(extract_json_string(persona_bind, "chromeWindowSize", wsize, sizeof(wsize)));
    assert(strcmp(wsize, "1440,900") == 0);
    assert(extract_json_string(persona_bind, "chromeWindowPosition", wpos, sizeof(wpos)));
    assert(strcmp(wpos, "64,48") == 0);
    assert(extract_json_string(persona_bind, "chromeLocale", loc, sizeof(loc)));
    assert(strcmp(loc, "de-DE") == 0);
    assert(extract_json_string(persona_bind, "chromeAcceptLanguages", alang, sizeof(alang)));
    assert(strcmp(alang, "de-DE,de,en-US,en") == 0);
    assert(extract_json_string(persona_bind, "chromeTimeZone", tz, sizeof(tz)));
    assert(strcmp(tz, "Europe/Berlin") == 0);

    /* Top-level disablePdfViewer extracts even after a nested renderProfile.enablePdfViewer. */
    const char *pdf_bind =
        "{\\"type\\":\\"BIND\\",\\"renderProfile\\":{\\"mode\\":\\"headless-new\\",\\"enablePdfViewer\\":false},\\"disablePdfViewer\\":true}";
    bool disable_pdf = false;
    assert(extract_json_bool(pdf_bind, "disablePdfViewer", &disable_pdf) && disable_pdf == true);
    bool absent_pdf = false;
    assert(!extract_json_bool(persona_bind, "disablePdfViewer", &absent_pdf) && absent_pdf == false);

    printf("C_PROTOCOL_TESTS_OK\\n");
    return 0;
}
`,
      );

      execFileSync(
        "cc",
        ["-O2", "-Wall", "-Wextra", "-Werror", `-I${guestDir}`, harnessSrc, "-o", harnessBin],
        { stdio: "pipe" },
      );
      const out = execFileSync(harnessBin, [], { encoding: "utf8" });
      expect(out.trim()).toBe("C_PROTOCOL_TESTS_OK");
    } finally {
      rmSync(cTestDir, { recursive: true, force: true });
    }
  });

  test("enforces 768 MiB Firecracker RAM floor (512 MiB rejected)", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    expect(MIN_FIRECRACKER_MEM_SIZE_MIB).toBe(768);
    expect(
      () =>
        new FirecrackerLeaseProvider({
          manifest,
          manifestPublicKeyPem: keyPair.publicKeyPem,
          bootStrategy: "cold_vm",
          memSizeMib: 512,
          spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
        }),
    ).toThrow(RangeError);
  });

  test("guest/init.c includes WebRTC UDP block, strict prefs checks, 15s ready timeout, EWMH _NET_WORKAREA, Lavapipe, and Xvfb; build-rootfs installs x11-utils", async () => {
    const initSrc = readFileSync(resolve(import.meta.dir, "../guest/init.c"), "utf8");
    const rootfsSrc = readFileSync(resolve(import.meta.dir, "../rootfs/build-rootfs.sh"), "utf8");
    for (const requiredFlag of [
      "--disable-blink-features=AutomationControlled",
      "--disable-infobars",
      "--user-agent=",
      "--window-size=1440,900",
      "chromeScreenInfo",
      "chromeWindowSize",
      "chromeWindowPosition",
      "chromeLocale",
      "chromeAcceptLanguages",
      "chromeTimeZone",
      "accept_languages",
      "disablePdfViewer",
      "prewarmed->disable_pdf_viewer != requested->disable_pdf_viewer",
      '\\"plugins\\":{\\"always_open_pdf_externally\\":true}',
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "/tmp/belljar-profile/Default/Preferences",
      "ip_handling_policy",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=HttpsUpgrades,HttpsFirstBalancedMode",
      "--disable-features=DnsOverHttps,HttpsUpgrades,HttpsFirstBalancedMode",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--metrics-recording-only",
      "BELLJAR_GPU_LAVAPIPE",
      "--use-gl=angle",
      "--use-angle=vulkan",
      "--enable-features=Vulkan",
      "--ignore-gpu-blocklist",
      "BELLJAR_XVFB",
      "/usr/bin/Xvfb",
      '"-noreset"',
      "#define CHROME_READY_TIMEOUT_MS 15000",
      "setup_webrtc_preferences",
      "webrtc_prefs_mkdir_failed",
      "webrtc_prefs_open_failed",
      "webrtc_prefs_write_failed",
      "webrtc_prefs_fsync_failed",
      "webrtc_prefs_close_failed",
      "webrtc_prefs_chown_failed",
      "configure_xvfb_workarea",
      "/usr/bin/xprop",
      "_NET_SUPPORTED",
      "_NET_WORKAREA",
      "0,27,1440,873",
    ]) {
      expect(initSrc).toContain(requiredFlag);
    }
    expect(rootfsSrc).toContain("x11-utils");

    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    const observedBootArgs: string[] = [];
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "cold_vm",
      graphicsMode: "lavapipe",
      displayMode: "xvfb",
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        onApiCall: (method, path, body) => {
          if (method === "PUT" && path === "/boot-source" && body && typeof body === "object") {
            const ba = (body as { boot_args?: unknown }).boot_args;
            if (typeof ba === "string") observedBootArgs.push(ba);
          }
        },
      }),
    });
    try {
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "fc-lavapipe-xvfb",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-fc-lavapipe",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease } = await provider.ready(pending);
      expect(observedBootArgs.length).toBe(1);
      expect(observedBootArgs[0]).toContain("BELLJAR_GPU_LAVAPIPE=1");
      expect(observedBootArgs[0]).toContain("BELLJAR_XVFB=1");
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
    }
  });

  test("verifyCohortManifest caches file hashes by stat metadata and invalidates on disk mutation", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "belljar-manifest-cache-"));
    try {
      const kPath = join(tempDir, "vmlinux");
      const rPath = join(tempDir, "rootfs.ext4");
      writeFileSync(kPath, "kernel-bytes-v1");
      writeFileSync(rPath, "rootfs-bytes-v1");

      const basePayload = buildManifestPayload();
      clearManifestHashCache();
      const payload: CohortManifestPayload = {
        ...basePayload,
        kernelPath: kPath,
        kernelSha256: sha256File(kPath),
        rootfsPath: rPath,
        rootfsSha256: sha256File(rPath),
        snapshotStatePath: undefined,
        snapshotStateSha256: undefined,
        snapshotMemPath: undefined,
        snapshotMemSha256: undefined,
      };
      const manifest = signCohortManifest(payload, keyPair.privateKeyPem);

      const afterInitial = getManifestHashCacheStats();
      expect(afterInitial.misses).toBe(2);

      // First and second verifyCohortManifest calls MUST hit the stat cache (0 additional misses)!
      const res1 = verifyCohortManifest(manifest, keyPair.publicKeyPem, { verifyFilesOnDisk: true });
      const res2 = verifyCohortManifest(manifest, keyPair.publicKeyPem, { verifyFilesOnDisk: true });
      expect(res1.valid).toBe(true);
      expect(res2.valid).toBe(true);
      const afterCached = getManifestHashCacheStats();
      expect(afterCached.misses).toBe(2);
      expect(afterCached.hits).toBeGreaterThanOrEqual(4);

      // Mutating rootfs on disk MUST invalidate the stat cache and fail closed!
      writeFileSync(rPath, "rootfs-bytes-v2-tampered-length");
      const res3 = verifyCohortManifest(manifest, keyPair.publicKeyPem, { verifyFilesOnDisk: true });
      expect(res3.valid).toBe(false);
      expect(res3.errors.some((e) => e.includes("rootfs sha256 mismatch"))).toBe(true);
      expect(getManifestHashCacheStats().misses).toBe(3);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function readyLease(provider: LeaseProvider, spec: Omit<SessionSpec, "deadlineMs">) {
    const deadline = Date.now() + 15_000;
    const pending = await provider.acquire(
      { ...spec, deadlineMs: deadline },
      `req-${spec.principalId}`,
      deadline,
    );
    if (!pending.ok) throw new Error(`acquire refused: ${pending.reason}`);
    return provider.ready(pending);
  }

  for (const kind of ["local", "firecracker"] as const) {
    test(`${kind} provider: concurrent owner openControl admits exactly one owner and end() fences both`, async () => {
      const provider =
        kind === "local"
          ? new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 })
          : new FirecrackerLeaseProvider({
              manifest: signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem),
              manifestPublicKeyPem: keyPair.publicKeyPem,
              spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
            });
      try {
        const { lease, controlToken } = await readyLease(provider, {
          principalId: `owner-race-${kind}`,
          engineDigest: provider instanceof LocalLeaseProvider ? provider.engineInfo.digest : chromeDigest,
          renderProfile,
          egressPolicy: {},
        });
        const attempts = await Promise.allSettled([
          provider.openControl(lease, "full", { token: controlToken.token }),
          provider.openControl(lease, "full", { token: controlToken.token }),
        ]);
        const owners = attempts.filter((a) => a.status === "fulfilled");
        const refusals = attempts.flatMap((a) => (a.status === "rejected" ? [a.reason] : []));
        expect(owners).toHaveLength(1);
        expect(refusals).toHaveLength(1);
        expect(refusals[0]).toBeInstanceOf(ControlAuthError);
        expect((refusals[0] as ControlAuthError).reason).toBe("owner_already_attached");

        const receipt = await provider.end(lease.leaseId, lease.generation, "completed");
        expect(receipt.idempotentReplay).toBe(false);
        expect((await provider.end(lease.leaseId, lease.generation, "completed")).idempotentReplay).toBe(
          true,
        );
        await expect(provider.openControl(lease, "full", { token: controlToken.token })).rejects.toThrow();
        expect(provider.getAdmissionSnapshot().slots.total).toBe(0);
      } finally {
        await provider.close();
      }
    }, 30_000);
  }

  test("netns_tap never starts the vsock egress listener; vsock_connect still does", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    const netnsAdapter: NetnsSystemAdapter = {
      async exec() {
        return { stdout: "", stderr: "" };
      },
      async startDnsProxy(opts) {
        return {
          bindHost: opts.bindHost,
          port: opts.port,
          setPolicy() {},
          seal() {},
          unseal() {},
          close() {},
        };
      },
    };
    for (const egressTransport of ["netns_tap", "vsock_connect"] as const) {
      const runtimeDir = mkdtempSync(join(tmpdir(), `belljar-fc-${egressTransport}-`));
      const provider = new FirecrackerLeaseProvider({
        manifest,
        manifestPublicKeyPem: keyPair.publicKeyPem,
        runtimeDir,
        egressTransport,
        netnsTap: { systemAdapter: netnsAdapter, tempConfigDir: join(runtimeDir, "netns") },
        spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
      });
      try {
        const { lease } = await readyLease(provider, {
          principalId: `b8-${egressTransport}`,
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowPublicInternet: true },
        });
        const vmDir = readdirSync(runtimeDir).find((entry) => entry.startsWith("vm-"));
        const egressUds = readdirSync(join(runtimeDir, vmDir ?? "")).filter((entry) =>
          entry.endsWith("_5002"),
        );
        const trace = provider.getSandboxTrace(lease.leaseId);
        expect(trace?.egressTransport).toBe(egressTransport);
        if (egressTransport === "netns_tap") {
          expect(egressUds).toEqual([]);
          expect(trace?.vsockEgressPath).toBeUndefined();
          expect(provider.getEgressListenerStats(lease.leaseId)).toBeNull();
        } else {
          expect(egressUds).toHaveLength(1);
          expect(trace?.vsockEgressPath).toEndWith("_5002");
          expect(provider.getEgressListenerStats(lease.leaseId)).not.toBeNull();
        }
        await provider.end(lease.leaseId, lease.generation, "completed");
      } finally {
        await provider.close();
        rmSync(runtimeDir, { recursive: true, force: true });
      }
    }
  });

  test("init.c passes -noreset to Xvfb and reaps zombies without blocking", () => {
    const initSrc = readFileSync(resolve(import.meta.dir, "../guest/init.c"), "utf8");
    const xvfbSectionStart = initSrc.indexOf("start_guest_xvfb");
    const xvfbSectionEnd = initSrc.indexOf("bring_up_loopback");
    expect(xvfbSectionStart).toBeGreaterThan(0);
    expect(xvfbSectionEnd).toBeGreaterThan(xvfbSectionStart);
    const xvfbFn = initSrc.slice(xvfbSectionStart, xvfbSectionEnd);
    expect(xvfbFn).toContain('"/usr/bin/Xvfb"');
    expect(xvfbFn).toContain('"-noreset"');

    // Egress pump must not close idle WebSockets/SSE after 30s, and PID 1 must reap zombies non-blockingly.
    const proxySrc = readFileSync(resolve(import.meta.dir, "../guest/init-proxy.h"), "utf8");
    expect(initSrc).toContain("belljar_run_egress_proxy_loop");
    expect(proxySrc).toContain("poll(pfds, nfds, -1)");
    expect(proxySrc).not.toContain("30000");
    expect(initSrc).toContain("waitpid(-1, NULL, WNOHANG)");
  });

  test("Firecracker guest BIND forwards per-lease persona geometry, locale, timezone, and UA without failing cohort verification", async () => {
    const manifest = signCohortManifest(
      { ...buildManifestPayload(), chromeVersion: "159.0.8154.58" },
      keyPair.privateKeyPem,
    );
    const createdVmms: MockFirecrackerInstance[] = [];
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      verifyManifestFilesOnDisk: true,
      bootStrategy: "cold_vm",
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        onVmmCreated: (inst) => createdVmms.push(inst),
      }),
    });

    try {
      const persona = resolvePersona(
        { preset: "linux-desktop", geo: "DE", seed: 12 },
        { hostPlatform: "linux", hostArch: "x64" },
      );
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-fc-persona",
          engineDigest: chromeDigest,
          renderProfile: persona.renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-fc-persona",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease } = await provider.ready(pending);
      const lastBind = createdVmms[0]?.lastBind;
      expect(lastBind).toBeDefined();
      expect(lastBind?.userAgent).toContain("X11; Linux x86_64");
      expect(lastBind?.userAgent).toContain("Chrome/159.0.0.0");
      expect(lastBind?.chromeLocale).toBe("de-DE");
      expect(lastBind?.chromeAcceptLanguages).toBe("de-DE,de,en-US,en");
      expect(lastBind?.chromeTimeZone).toBe("Europe/Berlin");
      expect(lastBind?.disablePdfViewer).toBeUndefined();
      expect(lastBind?.chromeWindowPosition).toMatch(/^\d+,\d+$/);
      expect(lastBind?.chromeScreenInfo).toContain("workAreaTop=");
      expect(createdVmms[0]?.cdpMethods).toContain("Emulation.setUserAgentOverride");
      expect(createdVmms[0]?.cdpMethods).toContain("Emulation.setTimezoneOverride");
      expect(createdVmms[0]?.cdpMethods).toContain("Emulation.setLocaleOverride");
      expect(createdVmms[0]?.cdpMethods).toContain("Emulation.setHardwareConcurrencyOverride");

      await provider.end(lease.leaseId, lease.generation, "completed");
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("enablePdfViewer: false reaches the guest BIND and splits the render-profile digest; default is unchanged", () => {
    const manifest = signCohortManifest(
      { ...buildManifestPayload(), chromeVersion: "159.0.8154.58" },
      keyPair.privateKeyPem,
    );
    const stock = { mode: "headless-new" as const };
    expect(buildGuestLaunchBindFields(manifest, stock)).not.toHaveProperty("disablePdfViewer");
    expect(buildGuestLaunchBindFields(manifest, { ...stock, enablePdfViewer: true })).not.toHaveProperty(
      "disablePdfViewer",
    );
    expect(buildGuestLaunchBindFields(manifest, { ...stock, enablePdfViewer: false }).disablePdfViewer).toBe(
      true,
    );

    const stockDigest = computeRenderProfileDigest(stock);
    expect(computeRenderProfileDigest({ ...stock, enablePdfViewer: true })).toBe(stockDigest);
    expect(computeRenderProfileDigest({ ...stock, enablePdfViewer: false })).not.toBe(stockDigest);
  });
});
