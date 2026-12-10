// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EgressPolicy, ReadyLease, RenderProfile } from "@belljar/contracts";
import { CdpConnectionClosedError, QuietBrowserControl } from "@belljar/engine";
import {
  computeRenderProfileDigest,
  FirecrackerLeaseProvider,
  type FirecrackerLeaseProviderOptions,
  type ForkRefusalReason,
  ForkSecurityError,
  GUEST_INIT_PROTOCOL,
  generateManifestSigningKeyPair,
  HibernationError,
  type HibernationRefusalReason,
  sha256File,
  signCohortManifest,
} from "../src/index.ts";
import type { CohortManifestPayload } from "../src/manifest.ts";
import {
  createMockFirecrackerSpawner,
  type MockFirecrackerBehavior,
  type MockFirecrackerInstance,
} from "../src/mock-vmm.ts";
import { sharedMemoryForkParent, type VmmSpawner } from "../src/provider.ts";
import { compactZeroPages } from "../src/sparse-snapshot.ts";

const chromeDigest = "sha256-fork-hibernate-chrome";
const renderProfile: RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
};

let artifactDir = "";
let keyPair!: { publicKeyPem: string; privateKeyPem: string };
let targetServer!: http.Server;
let targetOrigin = "";

beforeAll(async () => {
  artifactDir = mkdtempSync(join(tmpdir(), "belljar-fc-fork-"));
  writeFileSync(join(artifactDir, "vmlinux"), "fake-kernel");
  writeFileSync(join(artifactDir, "rootfs.ext4"), "fake-rootfs");
  keyPair = generateManifestSigningKeyPair();
  targetServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("fork-egress-ok");
  });
  await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
  targetOrigin = `http://127.0.0.1:${(targetServer.address() as net.AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  rmSync(artifactDir, { recursive: true, force: true });
});

function makeManifest() {
  const kernelPath = join(artifactDir, "vmlinux");
  const rootfsPath = join(artifactDir, "rootfs.ext4");
  const payload: CohortManifestPayload = {
    version: "1.0",
    cohortId: "fork-hibernate-cohort",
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

function setup(
  options: Partial<FirecrackerLeaseProviderOptions> & {
    wrapSpawner?: (inner: VmmSpawner) => VmmSpawner;
    mock?: Omit<MockFirecrackerBehavior, "chromeDigest" | "onVmmCreated">;
  } = {},
) {
  const instances: MockFirecrackerInstance[] = [];
  const { wrapSpawner, mock, ...rest } = options;
  const inner = createMockFirecrackerSpawner({
    ...mock,
    chromeDigest,
    onVmmCreated: (i) => instances.push(i),
  });
  const snapshotDir = join(mkdtempSync(join(tmpdir(), "belljar-fc-snaps-")), "snapshots");
  const provider = new FirecrackerLeaseProvider({
    manifest: makeManifest(),
    manifestPublicKeyPem: keyPair.publicKeyPem,
    bootStrategy: "cold_vm",
    maxConcurrent: 4,
    snapshotDir,
    // Deterministic on every host; the Linux `/dev/shm` default is covered by `sharedMemoryForkParent`.
    forkSnapshotDir: snapshotDir,
    // Mock VMs use no guest RAM: size admission explicitly instead of from this host.
    admission: { hostMemoryMiB: 65_536, hostPhysicalCores: 8 },
    spawnVmm: wrapSpawner ? wrapSpawner(inner) : inner,
    ...rest,
  });
  const byLease = (leaseId: string) => {
    const pid = provider.getSandboxTrace(leaseId)?.vmmPid;
    const found = instances.find((i) => i.pid === pid);
    if (!found) throw new Error(`no mock VMM for lease ${leaseId}`);
    return found;
  };
  const ready = async (
    principalId: string,
    egressPolicy: EgressPolicy = { allowLoopbackOrigins: [targetOrigin] },
  ) => {
    const deadline = Date.now() + 15_000;
    const pending = await provider.acquire(
      { principalId, engineDigest: chromeDigest, renderProfile, egressPolicy, deadlineMs: deadline },
      `req-${principalId}`,
      deadline,
    );
    if (!pending.ok) throw new Error(`acquire refused: ${pending.reason}`);
    return (await provider.ready(pending)).lease;
  };
  return { provider, instances, byLease, ready, snapshotDir };
}

function snapshotEntries(snapshotDir: string): string[] {
  return existsSync(snapshotDir) ? readdirSync(snapshotDir) : [];
}

const mode = (path: string) => statSync(path).mode & 0o777;

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const calls = (vmm: MockFirecrackerInstance, method: string, path: string) =>
  vmm.apiCalls.filter((c) => c.method === method && c.path === path);

async function expectRefusal(
  promise: Promise<unknown>,
  reason: ForkRefusalReason | HibernationRefusalReason,
): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error instanceof ForkSecurityError || error instanceof HibernationError).toBe(true);
  if (error instanceof ForkSecurityError || error instanceof HibernationError) {
    expect(error.reason).toBe(reason);
  }
}

describe("Phase 0: base_snapshot boot strategy", () => {
  test("builds one pre-Chrome base snapshot, restores CoW clones with fresh Chrome, cleans up on close", async () => {
    const { provider, instances, byLease, ready, snapshotDir } = setup({ bootStrategy: "base_snapshot" });
    try {
      const [a, b] = await Promise.all([ready("tenant-a"), ready("tenant-b")]);
      expect(a.leaseId).not.toBe(b.leaseId);

      const templates = instances.filter((i) => calls(i, "PUT", "/snapshot/create").length > 0);
      expect(templates.length).toBe(1);
      const template = templates[0];
      if (!template) throw new Error("missing template");
      expect(calls(template, "PUT", "/vsock")[0]?.body).toEqual({ guest_cid: 3, uds_path: "vsock.sock" });
      const bootArgs = calls(template, "PUT", "/boot-source")[0]?.body as { boot_args: string };
      expect(bootArgs.boot_args).toContain("belljar.snapshot_capable=1");
      expect(bootArgs.boot_args).not.toContain("BELLJAR_WARM_CHROME=1");
      expect(template.lastBind).toBeUndefined();

      const baseDirs = snapshotEntries(snapshotDir);
      expect(baseDirs.length).toBe(1);
      const baseDir = join(snapshotDir, baseDirs[0] ?? "");
      expect(mode(snapshotDir)).toBe(0o700);
      expect(mode(baseDir)).toBe(0o700);
      expect(mode(join(baseDir, "vmstate.bin"))).toBe(0o600);
      expect(mode(join(baseDir, "mem.bin"))).toBe(0o600);

      for (const lease of [a, b]) {
        const vmm = byLease(lease.leaseId);
        expect(vmm.restoredFrom).toBe(join(baseDir, "vmstate.bin"));
        expect(calls(vmm, "PUT", "/actions").length).toBe(0);
        expect(calls(vmm, "PUT", "/snapshot/load")[0]?.body).toEqual({
          snapshot_path: join(baseDir, "vmstate.bin"),
          mem_backend: { backend_type: "File", backend_path: join(baseDir, "mem.bin") },
          resume_vm: true,
        });
        expect(vmm.activeVsockPath).toBe(join(vmm.workDir, "vsock.sock"));
        expect(vmm.lastBind?.launchChrome).toBe(true);
        expect(provider.getSandboxTrace(lease.leaseId)?.bootStrategy).toBe("base_snapshot");
      }
      expect(byLease(a.leaseId).workDir).not.toBe(byLease(b.leaseId).workDir);

      await provider.end(a.leaseId, a.generation, "completed");
      await provider.end(b.leaseId, b.generation, "completed");
      expect(provider.liveTrackedPids).toEqual([]);
      expect(snapshotEntries(snapshotDir).length).toBe(1);
    } finally {
      await provider.close();
    }
    expect(provider.liveSnapshotDirs).toEqual([]);
    expect(snapshotEntries(snapshotDir)).toEqual([]);
  });

  test("base_snapshot binds require a confirmed guest CRNG reseed and fail closed without one", async () => {
    const ok = setup({ bootStrategy: "base_snapshot" });
    try {
      const lease = await ok.ready("tenant-rng");
      expect(ok.byLease(lease.leaseId).lastBind?.requireVmgenidReseed).toBe(true);
      expect(ok.provider.getSandboxTrace(lease.leaseId)?.crngReseeded).toBe(true);
      const [clone] = await ok.provider.forkLease(lease.leaseId, 1, { principalId: "tenant-rng" });
      if (!clone) throw new Error("missing clone");
      // Same-principal clones keep the principal's own live RNG state by design.
      expect(ok.byLease(clone.leaseId).lastBind?.requireVmgenidReseed).toBe(false);
    } finally {
      await ok.provider.close();
    }

    const noReseed = setup({ bootStrategy: "base_snapshot", mock: { crngReseededOnSnapshot: false } });
    try {
      await expect(noReseed.ready("tenant-rng")).rejects.toThrow("reseed gate");
      expect(noReseed.provider.getAdmissionSnapshot().slots.active).toBe(0);
    } finally {
      await noReseed.provider.close();
    }
  });

  test("refuses base_snapshot with netns_tap at construction", () => {
    expect(() => setup({ bootStrategy: "base_snapshot", egressTransport: "netns_tap" })).toThrow(RangeError);
  });
});

describe("Phase 1: forkLease (same-principal live clone)", () => {
  test("clones a live lease into independent leases; source survives; close leaves 0 PIDs and 0 snapshot files", async () => {
    const { provider, instances, byLease, ready, snapshotDir } = setup();
    try {
      const source = await ready("tenant-fork");
      const sourceVmm = byLease(source.leaseId);
      const sourceControl = await provider.openControl(source, "full");
      expect(await sourceControl.queryText("body")).toBe("mock-microvm-dom-ok");
      const clones = await provider.forkLease(source.leaseId, 2, { principalId: "tenant-fork" });

      // The source's owner control survives the snapshot's vsock reset via re-dial + re-bind.
      expect(sourceVmm.lastBind?.leaseId).toBe(source.leaseId);
      expect(sourceVmm.lastBind?.launchChrome).toBe(false);
      expect(await sourceControl.queryText("body")).toBe("mock-microvm-dom-ok");

      expect(clones.length).toBe(2);
      const ids = new Set([source.leaseId, ...clones.map((c) => c.leaseId)]);
      expect(ids.size).toBe(3);
      expect(calls(sourceVmm, "PATCH", "/vm").map((c) => c.body)).toEqual([
        { state: "Paused" },
        { state: "Resumed" },
      ]);
      expect(sourceVmm.state).toBe("Running");
      expect(provider.getLeaseStatus(source.leaseId)?.state).toBe("leased");

      const forkDir = snapshotEntries(snapshotDir).find((d) => d.startsWith("fork-"));
      expect(forkDir).toBeDefined();
      for (const clone of clones) {
        expect(clone.principalId).toBe("tenant-fork");
        expect(clone.state).toBe("ready");
        expect(provider.getSandboxTrace(clone.leaseId)?.bootStrategy).toBe("live_fork");
        expect(provider.getSandboxTrace(clone.leaseId)?.vsockEgressPath).not.toBe(
          provider.getSandboxTrace(source.leaseId)?.vsockEgressPath,
        );
        const vmm = byLease(clone.leaseId);
        expect(vmm.restoredFrom).toBe(join(snapshotDir, forkDir ?? "", "vmstate.bin"));
        expect(vmm.activeVsockPath).toBe(join(vmm.workDir, "vsock.sock"));
        expect(vmm.lastBind?.leaseId).toBe(clone.leaseId);
        expect(vmm.lastBind?.launchChrome).toBe(false);
        const res = await vmm.sendHttpOverEgressUds(`${targetOrigin}/`);
        expect(res.statusCode).toBe(200);
        expect(provider.getEgressListenerStats(clone.leaseId)?.acceptedConnections).toBe(1);
      }
      expect(provider.getEgressListenerStats(source.leaseId)?.acceptedConnections).toBe(0);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(3);

      const first = clones[0];
      if (!first) throw new Error("missing clone");
      const control = await provider.openControl(first, "full");
      await control.close();

      // Snapshot files live until the last clone ends.
      await provider.end(first.leaseId, first.generation, "completed");
      expect(snapshotEntries(snapshotDir)).toContain(forkDir ?? "");
      for (const clone of clones.slice(1)) {
        await provider.end(clone.leaseId, clone.generation, "completed");
      }
      expect(snapshotEntries(snapshotDir)).toEqual([]);
      expect(provider.liveTrackedPids).toEqual([sourceVmm.pid]);
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
    expect(instances.every((i) => !existsSync(i.workDir))).toBe(true);
    expect(snapshotEntries(snapshotDir)).toEqual([]);
  });

  test("in-flight source calls reject as stream_swapped; clone ids start above the source's; Fetch is re-armed", async () => {
    const { provider, byLease, ready } = setup({ mock: { holdCdpMethods: ["Page.captureScreenshot"] } });
    try {
      const source = await ready("tenant-inflight");
      const sourceVmm = byLease(source.leaseId);
      const control = await provider.openControl(source, "full");
      const inFlight = control.screenshot().then(
        () => undefined,
        (e: unknown) => e,
      );
      const [clone] = await provider.forkLease(source.leaseId, 1, { principalId: "tenant-inflight" });
      if (!clone) throw new Error("missing clone");

      const error = await inFlight;
      expect(error).toBeInstanceOf(CdpConnectionClosedError);
      expect((error as CdpConnectionClosedError).reason).toBe("stream_swapped");
      expect(await control.queryText("body")).toBe("mock-microvm-dom-ok");

      const lostId = sourceVmm.cdpCalls.find((c) => c.method === "Page.captureScreenshot")?.id ?? Infinity;
      const cloneVmm = byLease(clone.leaseId);
      expect(Math.min(...cloneVmm.cdpCalls.map((c) => c.id))).toBeGreaterThan(lostId);
      // Requests the snapshot left paused are released in the clone and on the source.
      expect(cloneVmm.cdpMethods[0]).toBe("Fetch.disable");
      const sourceAfter = sourceVmm.cdpCalls.filter((c) => c.id > lostId).map((c) => c.method);
      expect(sourceAfter.indexOf("Fetch.disable")).toBeGreaterThan(-1);
      expect(sourceAfter.indexOf("Fetch.enable")).toBeGreaterThan(sourceAfter.indexOf("Fetch.disable"));
    } finally {
      await provider.close();
    }
  });

  test("fork and hibernate restore the active tab after the lease's first tab was closed", async () => {
    const { provider, byLease, ready } = setup();
    const openTabs = async (lease: ReadyLease) => {
      const control = await provider.openControl(lease, "full");
      if (!(control instanceof QuietBrowserControl)) throw new Error("expected a QuietBrowserControl");
      return control;
    };
    try {
      const source = await ready("tenant-tabs");
      const control = await openTabs(source);
      const [first] = await control.listTabs();
      if (!first) throw new Error("missing first tab");
      const second = await control.openTab();
      await control.closeTab(first.targetId);
      expect((await control.listTabs()).map((t) => t.targetId)).toEqual([second.targetId]);
      const firstSession = byLease(source.leaseId).cdpCalls.find(
        (c) => c.method === "Page.enable",
      )?.sessionId;

      const [clone] = await provider.forkLease(source.leaseId, 1, { principalId: "tenant-tabs" });
      if (!clone) throw new Error("missing clone");
      const cloneControl = await openTabs(clone);
      expect((await cloneControl.listTabs()).map((t) => t.targetId)).toEqual([second.targetId]);
      expect(await cloneControl.queryText("body")).toBe("mock-microvm-dom-ok");
      await cloneControl.close();

      // With no owner control the first tab's session is all the provider knows, and it is gone:
      // the snapshot falls back to the live page target and resume attaches to it.
      await control.close();
      const snap = await provider.hibernateLease(source.leaseId, { principalId: "tenant-tabs" });
      const resumed = await provider.resumeHibernatedLease(snap.snapshotId, { principalId: "tenant-tabs" });
      const resumedVmm = byLease(resumed.leaseId);
      expect(
        resumedVmm.cdpCalls.some((c) => c.method === "Target.attachToTarget" && c.sessionId === undefined),
      ).toBe(true);
      const resumedControl = await openTabs(resumed);
      expect((await resumedControl.listTabs()).map((t) => t.targetId)).toEqual([second.targetId]);
      expect(await resumedControl.queryText("body")).toBe("mock-microvm-dom-ok");
      // After the fallback attach, nothing addresses the closed first tab's session.
      const attachAt = resumedVmm.cdpCalls.findIndex((c) => c.method === "Target.attachToTarget");
      expect(resumedVmm.cdpCalls.slice(attachAt).map((c) => c.sessionId)).not.toContain(firstSession);
    } finally {
      await provider.close();
    }
  });

  test("a second fork or hibernate during a fork's snapshot + reattach is refused as source_busy", async () => {
    const { provider, ready } = setup();
    try {
      const source = await ready("tenant-busy");
      const first = provider.forkLease(source.leaseId, 1, { principalId: "tenant-busy" });
      await expectRefusal(
        provider.forkLease(source.leaseId, 1, { principalId: "tenant-busy" }),
        "source_busy",
      );
      await expectRefusal(
        provider.hibernateLease(source.leaseId, { principalId: "tenant-busy" }),
        "source_busy",
      );
      expect((await first).length).toBe(1);
      expect((await provider.forkLease(source.leaseId, 1, { principalId: "tenant-busy" })).length).toBe(1);
    } finally {
      await provider.close();
    }
  });

  test("a source revoked during the snapshot yields no clones and no hibernation entry", async () => {
    let onSnapshot: (() => void) | undefined;
    const { provider, instances, ready, snapshotDir } = setup({
      mock: {
        onApiCall: (method, path) => {
          if (method === "PUT" && path === "/snapshot/create") onSnapshot?.();
        },
      },
    });
    try {
      const forkSource = await ready("tenant-revoke");
      onSnapshot = () => void provider.revokeLease(forkSource.leaseId, forkSource.generation);
      const vmmCount = instances.length;
      await expect(
        provider.forkLease(forkSource.leaseId, 1, { principalId: "tenant-revoke" }),
      ).rejects.toThrow();
      expect(instances.length).toBe(vmmCount);

      const hibSource = await ready("tenant-revoke-hib");
      onSnapshot = () => void provider.revokeLease(hibSource.leaseId, hibSource.generation);
      await expectRefusal(
        provider.hibernateLease(hibSource.leaseId, { principalId: "tenant-revoke-hib" }),
        "source_not_ready",
      );
      expect(snapshotEntries(snapshotDir)).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("clone egress policy override is enforced by each clone's fresh broker", async () => {
    const { provider, byLease, ready } = setup();
    try {
      const source = await ready("tenant-narrow");
      const [clone] = await provider.forkLease(source.leaseId, 1, {
        principalId: "tenant-narrow",
        egressPolicy: {},
      });
      if (!clone) throw new Error("missing clone");
      const res = await byLease(clone.leaseId).sendHttpOverEgressUds(`${targetOrigin}/`);
      expect(res.statusCode).toBe(403);
      expect((await byLease(source.leaseId).sendHttpOverEgressUds(`${targetOrigin}/`)).statusCode).toBe(200);
    } finally {
      await provider.close();
    }
  });

  test("fails closed before pausing the source: cross-tenant, bad count, unknown lease", async () => {
    const { provider, byLease, ready } = setup();
    try {
      const source = await ready("tenant-owner");
      await expectRefusal(
        provider.forkLease(source.leaseId, 1, { principalId: "tenant-attacker" }),
        "cross_tenant_fork_forbidden",
      );
      await expectRefusal(
        provider.forkLease(source.leaseId, 0, { principalId: "tenant-owner" }),
        "invalid_fork_count",
      );
      await expectRefusal(
        provider.forkLease(source.leaseId, 17, { principalId: "tenant-owner" }),
        "invalid_fork_count",
      );
      await expectRefusal(
        provider.forkLease("no-such-lease", 1, { principalId: "tenant-owner" }),
        "source_not_ready",
      );
      expect(calls(byLease(source.leaseId), "PATCH", "/vm")).toEqual([]);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(1);
    } finally {
      await provider.close();
    }
  });

  test("netns_tap providers refuse to fork", async () => {
    const { provider } = setup({ egressTransport: "netns_tap" });
    try {
      await expectRefusal(provider.forkLease("any", 1, { principalId: "p" }), "fork_requires_vsock_connect");
    } finally {
      await provider.close();
    }
  });

  test("capacity shortfall refuses atomically without pausing or leaking admission", async () => {
    const { provider, instances, byLease, ready } = setup({ maxConcurrent: 2 });
    try {
      const source = await ready("tenant-cap");
      const vmmCount = instances.length;
      await expectRefusal(
        provider.forkLease(source.leaseId, 2, { principalId: "tenant-cap" }),
        "host_capacity_refused",
      );
      expect(instances.length).toBe(vmmCount);
      expect(calls(byLease(source.leaseId), "PATCH", "/vm")).toEqual([]);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(1);
      const [clone] = await provider.forkLease(source.leaseId, 1, { principalId: "tenant-cap" });
      expect(clone?.principalId).toBe("tenant-cap");
    } finally {
      await provider.close();
    }
  });

  test("a failing clone ends every clone: all-or-nothing with 0 leaked PIDs, slots, or snapshot files", async () => {
    let spawns = 0;
    const { provider, ready, snapshotDir } = setup({
      wrapSpawner: (inner) => async (req) => {
        spawns += 1;
        if (spawns === 3) throw new Error("injected clone spawn failure");
        return inner(req);
      },
    });
    try {
      const source = await ready("tenant-atomic");
      await expect(provider.forkLease(source.leaseId, 2, { principalId: "tenant-atomic" })).rejects.toThrow(
        "injected clone spawn failure",
      );
      expect(provider.liveTrackedPids.length).toBe(1);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(1);
      expect(snapshotEntries(snapshotDir)).toEqual([]);
    } finally {
      await provider.close();
    }
  });
});

describe("Phase 2: hibernateLease / resumeHibernatedLease", () => {
  test("hibernation frees the VMM and slot; resume restores the live page for the same principal only", async () => {
    const { provider, byLease, ready, snapshotDir } = setup({ maxConcurrent: 1 });
    try {
      const source = await ready("tenant-sleep");
      const sourceVmm = byLease(source.leaseId);
      const snap = await provider.hibernateLease(source.leaseId, {
        principalId: "tenant-sleep",
        ttlMs: 60_000,
      });

      expect(snap.principalId).toBe("tenant-sleep");
      expect(snap.sourceLeaseId).toBe(source.leaseId);
      expect(snap.expiresAtMs - snap.createdAtMs).toBe(60_000);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(0);
      expect(provider.liveTrackedPids).toEqual([]);
      expect(sourceVmm.state).toBe("Paused");
      expect(provider.getLeaseStatus(source.leaseId)?.state).toBe("reaped");
      const hibDir = join(snapshotDir, `hib-${snap.snapshotId}`);
      expect(mode(hibDir)).toBe(0o700);
      for (const f of ["vmstate.bin", "mem.bin", "manifest.json"]) expect(mode(join(hibDir, f))).toBe(0o600);

      await expectRefusal(
        provider.resumeHibernatedLease(snap.snapshotId, { principalId: "tenant-thief" }),
        "principal_mismatch",
      );
      expect(existsSync(hibDir)).toBe(true);

      const resumed: ReadyLease = await provider.resumeHibernatedLease(snap.snapshotId, {
        principalId: "tenant-sleep",
      });
      expect(resumed.principalId).toBe("tenant-sleep");
      expect(resumed.leaseId).not.toBe(source.leaseId);
      expect(provider.getSandboxTrace(resumed.leaseId)?.bootStrategy).toBe("hibernation_resume");
      const resumedVmm = byLease(resumed.leaseId);
      expect(resumedVmm.restoredFrom).toBe(join(hibDir, "vmstate.bin"));
      expect(resumedVmm.lastBind?.launchChrome).toBe(false);
      expect((await resumedVmm.sendHttpOverEgressUds(`${targetOrigin}/`)).statusCode).toBe(200);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(1);

      // Single use: consumed on resume; files live only while the resumed VM does.
      await expectRefusal(
        provider.resumeHibernatedLease(snap.snapshotId, { principalId: "tenant-sleep" }),
        "snapshot_not_found",
      );
      expect(existsSync(hibDir)).toBe(true);
      await provider.end(resumed.leaseId, resumed.generation, "completed");
      expect(existsSync(hibDir)).toBe(false);
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("expired, tampered, and deleted snapshots fail closed and leave no files", async () => {
    const { provider, ready, snapshotDir } = setup();
    try {
      const short = await provider.hibernateLease((await ready("tenant-ttl")).leaseId, {
        principalId: "tenant-ttl",
        ttlMs: 20,
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      await expectRefusal(
        provider.resumeHibernatedLease(short.snapshotId, { principalId: "tenant-ttl" }),
        "snapshot_not_found",
      );
      expect(existsSync(join(snapshotDir, `hib-${short.snapshotId}`))).toBe(false);

      const tampered = await provider.hibernateLease((await ready("tenant-mac")).leaseId, {
        principalId: "tenant-mac",
      });
      const manifestPath = join(snapshotDir, `hib-${tampered.snapshotId}`, "manifest.json");
      const doc = JSON.parse(readFileSync(manifestPath, "utf8")) as { manifest: { expiresAtMs: number } };
      doc.manifest.expiresAtMs += 86_400_000;
      writeFileSync(manifestPath, JSON.stringify(doc));
      await expectRefusal(
        provider.resumeHibernatedLease(tampered.snapshotId, { principalId: "tenant-mac" }),
        "snapshot_integrity_failed",
      );
      expect(existsSync(manifestPath)).toBe(false);

      const kept = await provider.hibernateLease((await ready("tenant-del")).leaseId, {
        principalId: "tenant-del",
      });
      expect(provider.deleteHibernatedSnapshot(kept.snapshotId)).toBe(true);
      expect(provider.deleteHibernatedSnapshot(kept.snapshotId)).toBe(false);
      await provider.hibernateLease((await ready("tenant-close")).leaseId, { principalId: "tenant-close" });
      expect(snapshotEntries(snapshotDir).length).toBe(1);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(0);
    } finally {
      await provider.close();
    }
    expect(snapshotEntries(snapshotDir)).toEqual([]);
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("a same-size vmstate.bin swap fails the manifest hash; reconcileOrphans sweeps stale snapshot dirs", async () => {
    const { provider, ready, snapshotDir } = setup();
    try {
      const snap = await provider.hibernateLease((await ready("tenant-hash")).leaseId, {
        principalId: "tenant-hash",
      });
      const statePath = join(snapshotDir, `hib-${snap.snapshotId}`, "vmstate.bin");
      const bytes = readFileSync(statePath);
      const at = bytes.length - 2;
      bytes[at] = (bytes[at] ?? 0) ^ 0x01;
      writeFileSync(statePath, bytes);
      await expectRefusal(
        provider.resumeHibernatedLease(snap.snapshotId, { principalId: "tenant-hash" }),
        "snapshot_integrity_failed",
      );

      const held = await provider.hibernateLease((await ready("tenant-held")).leaseId, {
        principalId: "tenant-held",
      });
      for (const stale of ["fork-stale", "hib-stale", "base-stale", "unrelated"]) {
        mkdirSync(join(snapshotDir, stale));
      }
      const reaped = provider.reconcileOrphans().map((p) => p.slice(snapshotDir.length + 1));
      expect(reaped.sort()).toEqual(["base-stale", "fork-stale", "hib-stale"]);
      expect(snapshotEntries(snapshotDir).sort()).toEqual([`hib-${held.snapshotId}`, "unrelated"]);
    } finally {
      await provider.close();
    }
  });

  test("cross-principal hibernation is refused without pausing the source", async () => {
    const { provider, byLease, ready } = setup();
    try {
      const source = await ready("tenant-owner");
      await expectRefusal(
        provider.hibernateLease(source.leaseId, { principalId: "tenant-other" }),
        "principal_mismatch",
      );
      expect(calls(byLease(source.leaseId), "PATCH", "/vm")).toEqual([]);
      expect(provider.getLeaseStatus(source.leaseId)?.state).toBe("ready");
    } finally {
      await provider.close();
    }
  });
});

describe("guest clock sync on every bind", () => {
  test("base restore, fork source + clone, and hibernation resume all bind with hostTimeMs and report clockSynced", async () => {
    const { provider, byLease, ready } = setup({ bootStrategy: "base_snapshot" });
    try {
      const before = Date.now();
      const source = await ready("tenant-clock");
      const [clone] = await provider.forkLease(source.leaseId, 1, { principalId: "tenant-clock" });
      if (!clone) throw new Error("missing clone");
      const cloneVmm = byLease(clone.leaseId);
      const snap = await provider.hibernateLease(clone.leaseId, { principalId: "tenant-clock" });
      const resumed = await provider.resumeHibernatedLease(snap.snapshotId, { principalId: "tenant-clock" });
      const binds = [byLease(source.leaseId).lastBind, cloneVmm.lastBind, byLease(resumed.leaseId).lastBind];
      // The source's last BIND is its re-attach after the fork snapshot.
      expect(binds.map((b) => b?.launchChrome)).toEqual([false, false, false]);
      for (const bind of binds) {
        expect(bind?.hostTimeMs).toBeGreaterThanOrEqual(before);
        expect(bind?.hostTimeMs).toBeLessThanOrEqual(Date.now());
      }
      for (const lease of [source, resumed]) {
        expect(provider.getSandboxTrace(lease.leaseId)?.clockSynced).toBe(true);
        expect(provider.getSandboxTrace(lease.leaseId)?.clockSkewMs).toBeGreaterThanOrEqual(0);
      }
    } finally {
      await provider.close();
    }

    const legacy = setup({ mock: { legacyGuest: true } });
    try {
      const lease = await legacy.ready("tenant-legacy-clock");
      expect(legacy.provider.getSandboxTrace(lease.leaseId)?.clockSynced).toBeUndefined();
    } finally {
      await legacy.provider.close();
    }
  });
});

describe("fast fork and hibernate snapshots", () => {
  test("clones restore while the source re-attaches; the source stays busy until it re-attached", async () => {
    let sourcePid = -1;
    let releaseSource = () => {};
    let blockReattach = true;
    const reattachStarted = Promise.withResolvers<void>();
    const { provider, instances, byLease, ready } = setup({
      mock: {
        onBind: (vmm, req) => {
          if (vmm.pid !== sourcePid || req.launchChrome || !blockReattach) return undefined;
          blockReattach = false;
          reattachStarted.resolve();
          return new Promise((resolve) => {
            releaseSource = () => resolve(undefined);
          });
        },
      },
    });
    try {
      const source = await ready("tenant-parallel");
      const sourceVmm = byLease(source.leaseId);
      sourcePid = sourceVmm.pid;
      const forking = provider.forkLease(source.leaseId, 2, { principalId: "tenant-parallel" });
      await reattachStarted.promise;
      await waitFor(() => instances.filter((i) => i.restoredFrom && i.lastBind).length === 2);
      await expectRefusal(
        provider.forkLease(source.leaseId, 1, { principalId: "tenant-parallel" }),
        "source_busy",
      );
      await expectRefusal(
        provider.hibernateLease(source.leaseId, { principalId: "tenant-parallel" }),
        "source_busy",
      );
      releaseSource();
      const clones = await forking;
      expect(clones.length).toBe(2);
      expect(calls(sourceVmm, "PUT", "/snapshot/create")[0]?.body).toMatchObject({
        sync_snapshot_files: false,
      });
      expect((await provider.forkLease(source.leaseId, 1, { principalId: "tenant-parallel" })).length).toBe(
        1,
      );
      expect(provider.getAdmissionSnapshot().slots).toMatchObject({ active: 4, clones: 3 });
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("a failed source re-attach ends every clone and leaks no PID, admission, or snapshot file", async () => {
    let sourcePid = -1;
    const { provider, ready, byLease, snapshotDir } = setup({
      mock: {
        onBind: (vmm, req) =>
          vmm.pid === sourcePid && !req.launchChrome ? Promise.resolve("drop") : undefined,
      },
    });
    try {
      const source = await ready("tenant-reattach-fail");
      sourcePid = byLease(source.leaseId).pid;
      await expect(
        provider.forkLease(source.leaseId, 2, { principalId: "tenant-reattach-fail" }),
      ).rejects.toThrow();
      expect(provider.liveTrackedPids).toEqual([sourcePid]);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(1);
      expect(snapshotEntries(snapshotDir).filter((d) => d.startsWith("fork-"))).toEqual([]);
      expect(provider.liveSnapshotDirs).toEqual([]);
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("fork snapshots go to forkSnapshotDir (0700 / 0600) and are deleted with their last clone", async () => {
    const root = mkdtempSync(join(tmpdir(), "belljar-fc-forkdir-"));
    const forkDir = join(root, "forks");
    const { provider, byLease, ready, snapshotDir } = setup({ forkSnapshotDir: forkDir });
    try {
      const source = await ready("tenant-forkdir");
      const [clone] = await provider.forkLease(source.leaseId, 1, { principalId: "tenant-forkdir" });
      if (!clone) throw new Error("missing clone");
      const entries = snapshotEntries(forkDir);
      expect(entries.length).toBe(1);
      const dir = join(forkDir, entries[0] ?? "");
      expect(entries[0]).toStartWith("fork-");
      expect(mode(forkDir)).toBe(0o700);
      expect(mode(dir)).toBe(0o700);
      for (const f of ["vmstate.bin", "mem.bin"]) expect(mode(join(dir, f))).toBe(0o600);
      expect(byLease(clone.leaseId).restoredFrom).toBe(join(dir, "vmstate.bin"));
      expect(snapshotEntries(snapshotDir)).toEqual([]);
      await provider.end(clone.leaseId, clone.generation, "completed");
      expect(snapshotEntries(forkDir)).toEqual([]);
    } finally {
      await provider.close();
      rmSync(root, { recursive: true, force: true });
    }

    const shm = mkdtempSync(join(tmpdir(), "belljar-fc-shm-"));
    try {
      expect(sharedMemoryForkParent(1, "darwin", shm)).toBeUndefined();
      expect(sharedMemoryForkParent(1, "linux", shm)).toBe(shm);
      expect(sharedMemoryForkParent(Number.MAX_SAFE_INTEGER, "linux", shm)).toBeUndefined();
      expect(sharedMemoryForkParent(1, "linux", join(shm, "missing"))).toBeUndefined();
    } finally {
      rmSync(shm, { recursive: true, force: true });
    }
  });

  test("hibernation skips the fsync and compacts mem.bin's zero pages without changing what a resume reads", async () => {
    const { provider, byLease, ready, snapshotDir } = setup();
    try {
      const source = await ready("tenant-sparse");
      const sourceVmm = byLease(source.leaseId);
      const snap = await provider.hibernateLease(source.leaseId, { principalId: "tenant-sparse" });
      expect(calls(sourceVmm, "PUT", "/snapshot/create")[0]?.body).toMatchObject({
        sync_snapshot_files: false,
      });
      const memPath = join(snapshotDir, `hib-${snap.snapshotId}`, "mem.bin");
      const compacted = await provider.getHibernatedSnapshot(snap.snapshotId);
      if (process.platform === "linux") {
        expect(compacted?.memAllocatedBytes).toBeLessThan(snap.memAllocatedBytes);
      } else {
        expect(compacted?.memAllocatedBytes).toBe(snap.memAllocatedBytes);
      }
      expect(statSync(memPath).size).toBe(256 * 4096);
      const mem = readFileSync(memPath);
      expect(mem.subarray(0, 4096).every((b) => b === 0x5a)).toBe(true);
      expect(mem.subarray(128 * 4096, 129 * 4096).every((b) => b === 0xa5)).toBe(true);
      expect(mem.filter((b) => b !== 0).length).toBe(2 * 4096);

      const resumed = await provider.resumeHibernatedLease(snap.snapshotId, { principalId: "tenant-sparse" });
      expect(provider.getSandboxTrace(resumed.leaseId)?.bootStrategy).toBe("hibernation_resume");
      expect(await provider.getHibernatedSnapshot(snap.snapshotId)).toBeUndefined();
    } finally {
      await provider.close();
    }
    expect(snapshotEntries(snapshotDir)).toEqual([]);
  });

  test("zeroFreedGuestPages boots with init_on_free=1 and drops the guest page cache before hibernating", async () => {
    for (const legacyGuest of [false, true]) {
      const { provider, byLease, ready } = setup({ zeroFreedGuestPages: true, mock: { legacyGuest } });
      try {
        const source = await ready("tenant-drop");
        const sourceVmm = byLease(source.leaseId);
        const bootArgs = calls(sourceVmm, "PUT", "/boot-source")[0]?.body;
        expect(bootArgs).toMatchObject({ boot_args: expect.stringContaining("init_on_free=1") });
        const snap = await provider.hibernateLease(source.leaseId, { principalId: "tenant-drop" });
        // Legacy guests refuse the maintenance port; hibernation goes on without the drop.
        expect(sourceVmm.cacheDrops).toBe(legacyGuest ? 0 : 1);
        const resumed = await provider.resumeHibernatedLease(snap.snapshotId, { principalId: "tenant-drop" });
        expect(provider.getSandboxTrace(resumed.leaseId)?.bootStrategy).toBe("hibernation_resume");
      } finally {
        await provider.close();
      }
    }
    const { provider, byLease, ready } = setup();
    try {
      const source = await ready("tenant-no-drop");
      const sourceVmm = byLease(source.leaseId);
      await provider.hibernateLease(source.leaseId, { principalId: "tenant-no-drop" });
      expect(sourceVmm.cacheDrops).toBe(0);
    } finally {
      await provider.close();
    }
  });

  test("compactZeroPages punches all-zero 4 KiB pages; size and bytes read back are unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-sparse-"));
    try {
      const path = join(dir, "mem.bin");
      const page = 4096;
      const pages = 3 * 256 + 7; // crosses the 1 MiB read chunks
      const data = Buffer.alloc(pages * page + 100);
      const dirty = [0, 1, 255, 256, 600, pages - 1];
      for (const p of dirty) data.fill(p % 251 || 1, p * page, p * page + 17);
      data.fill(0x7f, pages * page); // trailing partial page
      writeFileSync(path, data);

      const result = await compactZeroPages(path);
      expect(result.apparentBytes).toBe(data.length);
      expect(result.zeroBytes).toBe((pages - dirty.length) * page);
      if (process.platform === "linux") {
        expect(result.method).toBe("punch_hole");
        expect(result.allocatedBytesAfter).toBeLessThanOrEqual((dirty.length + 1) * page * 4);
        expect(result.allocatedBytesAfter).toBeLessThan(result.allocatedBytesBefore / 10);
      } else {
        expect(result.method).toBe("none");
        expect(result.allocatedBytesAfter).toBe(result.allocatedBytesBefore);
      }
      expect(statSync(path).size).toBe(data.length);
      expect(readFileSync(path).equals(data)).toBe(true);
      expect(readdirSync(dir)).toEqual(["mem.bin"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("warm base_snapshot pool", () => {
  test("pool VMs restore from the base, PREWARM a sealed Chrome, check out with it, refill, and close clean", async () => {
    const { provider, instances, byLease, ready, snapshotDir } = setup({
      bootStrategy: "base_snapshot",
      warmVmPoolSize: 2,
      autoRefill: true,
    });
    try {
      const before = Date.now();
      await provider.warmup();
      expect(provider.warmCount).toBe(2);
      expect(provider.getAdmissionSnapshot().slots).toMatchObject({ active: 0, warm: 2, inFlight: 0 });
      const pool = instances.filter((i) => i.prewarms.length > 0);
      expect(pool.length).toBe(2);
      for (const vmm of pool) {
        expect(vmm.restoredFrom).toContain(`${snapshotDir}/base-`);
        expect(vmm.prewarms.length).toBe(1);
        expect(vmm.prewarms[0]?.entropyHex).toMatch(/^[0-9a-f]{64}$/);
        expect(vmm.prewarms[0]?.hostTimeMs).toBeGreaterThanOrEqual(before);
        expect(vmm.lastBind).toBeUndefined();
        // Egress stays sealed until BIND.
        await expect(vmm.sendHttpOverEgressUds(`${targetOrigin}/`)).rejects.toThrow();
      }
      expect(pool[0]?.prewarms[0]?.entropyHex).not.toBe(pool[1]?.prewarms[0]?.entropyHex);

      const lease = await ready("tenant-pool");
      const vmm = byLease(lease.leaseId);
      expect(pool).toContain(vmm);
      expect(vmm.lastBind?.requireVmgenidReseed).toBe(true);
      const trace = provider.getSandboxTrace(lease.leaseId);
      expect(trace).toMatchObject({
        bootStrategy: "base_snapshot",
        chromePrewarmed: true,
        preattachedTargetReused: true,
        crngReseeded: true,
        clockSynced: true,
      });
      expect((await vmm.sendHttpOverEgressUds(`${targetOrigin}/`)).statusCode).toBe(200);

      await waitFor(() => provider.warmCount === 2);
      expect(instances.filter((i) => i.prewarms.length > 0).length).toBe(3);
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
    }
    expect(provider.warmCount).toBe(0);
    expect(provider.liveTrackedPids).toEqual([]);
    expect(provider.liveSnapshotDirs).toEqual([]);
    expect(snapshotEntries(snapshotDir)).toEqual([]);
    expect(instances.every((i) => !existsSync(i.workDir))).toBe(true);
  });

  test("a pool VM whose PREWARM cannot prove a reseed or launch Chrome is destroyed, never pooled", async () => {
    for (const mock of [{ crngReseededOnSnapshot: false }, { failPrewarm: true }]) {
      const { provider } = setup({ bootStrategy: "base_snapshot", warmVmPoolSize: 1, mock });
      try {
        await expect(provider.warmup()).rejects.toThrow();
        expect(provider.warmCount).toBe(0);
        expect(provider.getAdmissionSnapshot().slots.total).toBe(0);
        expect(provider.liveTrackedPids).toEqual([]);
      } finally {
        await provider.close();
      }
    }
  });

  test("guests without PREWARM still pool base restores; BIND launches Chrome", async () => {
    const { provider, byLease, ready } = setup({
      bootStrategy: "base_snapshot",
      warmVmPoolSize: 1,
      mock: { legacyGuest: true },
    });
    try {
      await provider.warmup();
      expect(provider.warmCount).toBe(1);
      const lease = await ready("tenant-legacy-pool");
      expect(byLease(lease.leaseId).prewarms).toEqual([]);
      expect(provider.getSandboxTrace(lease.leaseId)?.chromePrewarmed).toBe(false);
      expect(provider.warmCount).toBe(0);
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });
});

describe("guest init-cdp.h framing (shared with guest/init.c)", () => {
  test("probe skips >16 KiB frames and leaves the pipe aligned; cut-off host commands get NUL-terminated", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-init-cdp-"));
    try {
      const bin = join(dir, "harness");
      execFileSync(
        "cc",
        [
          "-O2",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-Wno-unused-function",
          `-I${resolve(import.meta.dir, "../guest")}`,
          join(import.meta.dir, "init-cdp-harness.c"),
          "-o",
          bin,
        ],
        { stdio: "pipe" },
      );
      expect(execFileSync(bin, [], { encoding: "utf8" }).trim()).toBe("INIT_CDP_OK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
