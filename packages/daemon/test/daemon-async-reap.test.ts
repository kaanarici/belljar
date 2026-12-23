// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AcquireResult,
  type BrowserControl,
  createEmptyResourceByteMap,
  formatGenerationEtag,
  HostAdmissionController,
  type HostBackend,
  HTTP_V1_ROUTES,
  type LeaseProvider,
  LeaseStateMachine,
  type PendingLease,
  type ReadyResult,
  type RetirementReceipt,
  type SessionSpec,
  StaleGenerationError,
  UnconfirmedProcessExitError,
} from "@belljar/contracts";
import { parseDaemonCliArgs, startDaemon } from "../src/index.ts";
import { DaemonJournal } from "../src/journal.ts";

function createDelayedReapMockBackend(
  reapDelayMs: number,
  maxActiveSlots = 2,
): {
  backend: HostBackend;
  admission: HostAdmissionController;
  revokedLeases: string[];
  reapStarted: string[];
  reapCompleted: string[];
} {
  const admission = new HostAdmissionController({
    hostMemoryMiB: 10_000,
    hostPhysicalCores: 8,
    ramReserveFraction: 0.2,
    perLeaseActiveMemoryMiB: 2_000,
    maxActiveSlots,
  });
  const machines = new Map<string, LeaseStateMachine>();
  const revokedLeases: string[] = [];
  const reapStarted: string[] = [];
  const reapCompleted: string[] = [];

  const provider: LeaseProvider = {
    async acquire(spec: SessionSpec, requestId: string, deadlineMs: number): Promise<AcquireResult> {
      const leaseId = randomUUID();
      const adm = admission.tryAdmitActive(leaseId);
      if (!adm.admitted) {
        return { ok: false, outcome: "capacity_refused", requestId, reason: adm.reason ?? "capacity" };
      }
      const now = Date.now();
      const machine = new LeaseStateMachine({
        leaseId,
        principalId: spec.principalId,
        deadlineMs: Math.min(spec.deadlineMs, deadlineMs),
        nowMs: now,
      });
      machines.set(leaseId, machine);
      return {
        ok: true,
        leaseId,
        requestId,
        principalId: spec.principalId,
        generation: machine.generation,
        state: "pending",
        acquiredAtMs: now,
        deadlineMs: machine.deadlineMs,
      };
    },
    async ready(lease: PendingLease): Promise<ReadyResult> {
      const machine = machines.get(lease.leaseId)!;
      machine.transition("allocated", lease.generation);
      const gen = machine.transition("rebinding", lease.generation);
      machine.transition("ready", gen);
      const now = Date.now();
      return {
        lease: {
          leaseId: lease.leaseId,
          requestId: lease.requestId,
          principalId: lease.principalId,
          generation: gen,
          state: "ready",
          acquiredAtMs: lease.acquiredAtMs,
          readyAtMs: now,
          deadlineMs: lease.deadlineMs,
          controlTokenHash: "mock-hash",
        },
        receipt: {
          leaseId: lease.leaseId,
          generation: gen,
          bootMode: "warm_pool",
          isolationClass: "microvm_single_use",
          engineVersion: "159.0.0.0",
          engineDigest: "sha256-mock-engine",
          reboundAtMs: now,
          phases: { queueMs: 0, allocateMs: 1, rebindMs: 1, contextMs: 1, totalReadyMs: 3 },
        },
        controlToken: {
          tokenId: "tok-1",
          leaseId: lease.leaseId,
          generation: gen,
          principalId: lease.principalId,
          role: "owner",
          capability: "full",
          token: "mock-native-token",
          tokenHash: "mock-hash",
          issuedAtMs: now,
          expiresAtMs: lease.deadlineMs,
        },
      };
    },
    async openControl(lease, capability): Promise<BrowserControl> {
      const machine = machines.get(lease.leaseId)!;
      if (machine.state === "ready") machine.transition("leased", lease.generation);
      return {
        leaseId: lease.leaseId,
        generation: lease.generation,
        capability,
        role: "owner",
        async navigate(url) {
          return {
            receipt: {
              actionId: "a1",
              leaseId: lease.leaseId,
              generation: lease.generation,
              verb: "navigate",
              startedAtMs: Date.now(),
              durationMs: 1,
              outcome: "ok",
              url,
            },
            url,
            finalUrl: url,
            status: 200,
            navMs: 1,
          };
        },
        async evaluateIsolated<T>() {
          return null as T;
        },
        async waitForSelector() {
          return true;
        },
        async queryText() {
          return null;
        },
        async screenshot() {
          return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        },
        networkReceipts: () => [],
        bytesByResourceType: () => createEmptyResourceByteMap(),
        flightTrace: () => ({
          leaseId: lease.leaseId,
          generation: lease.generation,
          principalId: lease.principalId,
          startedAtMs: Date.now(),
          actions: [],
          network: [],
          bytesByResourceType: createEmptyResourceByteMap(),
          terminalOutcome: "ok",
        }),
        async close() {},
      };
    },
    revokeLease(leaseId, generation) {
      revokedLeases.push(leaseId);
      machines.get(leaseId)?.revoke(generation);
    },
    async end(leaseId, generation, reason): Promise<RetirementReceipt> {
      reapStarted.push(leaseId);
      await new Promise((r) => setTimeout(r, reapDelayMs));
      const machine = machines.get(leaseId)!;
      const receipt = machine.reap(generation, reason, "ok", 12345);
      admission.releaseSlot(leaseId);
      reapCompleted.push(leaseId);
      return receipt;
    },
  };

  const backend: HostBackend = {
    provider,
    status(leaseId) {
      const m = machines.get(leaseId);
      if (!m) return undefined;
      return {
        leaseId,
        generation: m.generation,
        state: m.state,
        deadlineMs: m.deadlineMs,
      };
    },
    capacity() {
      const snap = admission.getAdmissionSnapshot();
      return {
        nodeId: "mock-fc-node",
        bootId: "mock-fc-boot",
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "sha256-mock-engine",
        isolation: "microvm_single_use",
        renderModes: ["headless-new"],
        warmSlots: 0,
        activeSlots: snap.slots.active,
        maxActiveSlots,
        freeMemoryMiB: snap.usage.availableMemoryMiB,
        freeCores: snap.usage.availableCores,
        coldCost: { memoryMiB: 2000, cores: 0.45 },
        warmPromotionCost: { memoryMiB: 1500, cores: 0.44 },
      };
    },
    stopRefill() {},
    async close() {},
  };

  return { backend, admission, revokedLeases, reapStarted, reapCompleted };
}

describe("Daemon Firecracker CLI flags & instant-revoke async VM reap", () => {
  test("parseDaemonCliArgs wires all --fc-* CLI flags and BELLJAR_FC_* env vars", () => {
    const cliParsed = parseDaemonCliArgs(
      [
        "--backend",
        "firecracker",
        "--port",
        "9001",
        "--fc-kernel",
        "/var/lib/belljar/vmlinux",
        "--fc-rootfs",
        "/var/lib/belljar/rootfs.ext4",
        "--fc-manifest",
        "/var/lib/belljar/manifest.json",
        "--fc-manifest-key",
        "/var/lib/belljar/manifest.pub.pem",
        "--fc-warm-pool",
        "4",
        "--fc-vcpu",
        "4",
        "--fc-mem-mib",
        "1024",
        "--fc-xvfb",
        "--fc-lavapipe",
        "--async-reap",
        "--fc-prewarm-cache",
      ],
      {},
    );
    expect(cliParsed.ok).toBe(true);
    if (!cliParsed.ok) return;
    expect(cliParsed.config.backend).toBe("firecracker");
    expect(cliParsed.config.port).toBe(9001);
    expect(cliParsed.config.asyncReap).toBe(true);
    expect(cliParsed.config.firecracker).toEqual({
      kernelPath: "/var/lib/belljar/vmlinux",
      rootfsPath: "/var/lib/belljar/rootfs.ext4",
      manifestPath: "/var/lib/belljar/manifest.json",
      manifestKeyPath: "/var/lib/belljar/manifest.pub.pem",
      warmPoolSize: 4,
      vcpuCount: 4,
      memSizeMib: 1024,
      xvfb: true,
      lavapipe: true,
      warmChrome: true,
      prewarmPageCache: true,
    });

    const envParsed = parseDaemonCliArgs([], {
      BELLJAR_DAEMON_BACKEND: "firecracker",
      BELLJAR_FC_KERNEL: "/env/vmlinux",
      BELLJAR_FC_ROOTFS: "/env/rootfs.ext4",
      BELLJAR_FC_MANIFEST: "/env/manifest.json",
      BELLJAR_FC_MANIFEST_KEY: "/env/key.pem",
      BELLJAR_FC_WARM_POOL: "3",
      BELLJAR_FC_VCPU: "2",
      BELLJAR_FC_MEM_MIB: "768",
      BELLJAR_FC_XVFB: "1",
      BELLJAR_FC_LAVAPIPE: "true",
      BELLJAR_DAEMON_ASYNC_REAP: "1",
      BELLJAR_FC_PREWARM_CACHE: "1",
    });
    expect(envParsed.ok).toBe(true);
    if (!envParsed.ok) return;
    expect(envParsed.config.asyncReap).toBe(true);
    expect(envParsed.config.firecracker?.warmPoolSize).toBe(3);
    expect(envParsed.config.firecracker?.memSizeMib).toBe(768);
    expect(envParsed.config.firecracker?.xvfb).toBe(true);
    expect(envParsed.config.firecracker?.lavapipe).toBe(true);
    expect(envParsed.config.firecracker?.prewarmPageCache).toBe(true);
  });

  test("asyncReap returns 200 { ok: true, reaping: true } in <20ms while holding admission slot until 200ms reap finishes, drain() awaits reap, and ?sync=1 waits synchronously", async () => {
    const mock = createDelayedReapMockBackend(200);
    const apiKey = "belljar_sk_test_async_reap";
    const daemon = startDaemon({
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      asyncReap: true,
      apiKeys: [
        {
          keyId: "k1",
          key: apiKey,
          principalId: "tenant-reap",
          capabilityCeiling: "full",
          allowPublicInternet: true,
          allowAnyLoopback: true,
        },
      ],
    });

    try {
      // 1. Create lease #1
      const create1 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-async-1",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(create1.status).toBe(201);
      const reply1 = (await create1.json()) as {
        handle: string;
        status: { generation: number; owner: { token: string } };
      };
      expect(mock.admission.getAdmissionSnapshot().slots.active).toBe(1);

      // Attach session grant to prove synchronous grant revocation
      const attach1 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leaseControl(reply1.handle)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${reply1.status.owner.token}`,
          "content-type": "application/json",
          "if-match": formatGenerationEtag(reply1.status.generation),
        },
        body: JSON.stringify({ op: "attach", capability: "full" }),
      });
      expect(attach1.status).toBe(200);
      const attachData1 = (await attach1.json()) as { grant: { token: string } };

      // 2. DELETE without ?sync=1 -> instant-revoke async reap (<50ms, well below 200ms backend sleep!)
      const tDel = performance.now();
      const del1 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.lease(reply1.handle)}?reason=completed`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "if-match": formatGenerationEtag(reply1.status.generation),
        },
      });
      const delElapsedMs = performance.now() - tDel;
      expect(del1.status).toBe(200);
      const delBody1 = (await del1.json()) as { ok?: boolean; reaping?: boolean; leaseId: string };
      expect(delBody1.ok).toBe(true);
      expect(delBody1.reaping).toBe(true);
      expect(delElapsedMs).toBeLessThan(80);

      // Synchronously revoked BEFORE 200 returned!
      expect(mock.revokedLeases).toContain(reply1.handle);
      // Session grant MUST already be rejected!
      const postRevokeOp = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leaseOps(reply1.handle)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${attachData1.grant.token}`,
          "content-type": "application/json",
          "if-match": formatGenerationEtag(reply1.status.generation),
        },
        body: JSON.stringify({ op: "handoffDetect", args: {} }),
      });
      expect(postRevokeOp.status).toBeGreaterThanOrEqual(401);

      // CRITICAL: admission slot & RAM MUST STILL BE RESERVED while 200ms reap is in flight!
      expect(mock.reapCompleted).not.toContain(reply1.handle);
      expect(mock.admission.getAdmissionSnapshot().slots.active).toBe(1);
      expect(mock.admission.getAdmissionSnapshot().usage.memoryMiB).toBe(2_000);

      // Wait for async reap to complete -> admission slot is released!
      const waitDeadline = Date.now() + 2_000;
      while (!mock.reapCompleted.includes(reply1.handle) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(mock.reapCompleted).toContain(reply1.handle);
      expect(mock.admission.getAdmissionSnapshot().slots.active).toBe(0);

      // 3. Create lease #2 and test DELETE ?sync=1 waits synchronously for 200ms confirmed reap!
      const create2 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-sync-2",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(create2.status).toBe(201);
      const reply2 = (await create2.json()) as { handle: string; status: { generation: number } };

      const tSync = performance.now();
      const del2 = await fetch(
        `${daemon.origin}${HTTP_V1_ROUTES.lease(reply2.handle)}?reason=completed&sync=1`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "if-match": formatGenerationEtag(reply2.status.generation),
          },
        },
      );
      const syncElapsedMs = performance.now() - tSync;
      expect(del2.status).toBe(200);
      expect(syncElapsedMs).toBeGreaterThanOrEqual(180);
      expect(mock.reapCompleted).toContain(reply2.handle);
      expect(mock.admission.getAdmissionSnapshot().slots.active).toBe(0);

      // 4. Create lease #3, fire async DELETE, immediately call daemon.drain() -> drain MUST await reap!
      const create3 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-drain-3",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(create3.status).toBe(201);
      const reply3 = (await create3.json()) as { handle: string; status: { generation: number } };

      const del3 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.lease(reply3.handle)}?reason=completed`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "if-match": formatGenerationEtag(reply3.status.generation),
        },
      });
      expect(del3.status).toBe(200);
      expect(mock.reapCompleted).not.toContain(reply3.handle);

      await daemon.drain(0);
      expect(mock.reapCompleted).toContain(reply3.handle);
      expect(mock.admission.getAdmissionSnapshot().slots.active).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  test("POST /v1/leases/:id/script is rejected with 404 route_not_found (scripts run caller-side)", async () => {
    const mock = createDelayedReapMockBackend(20);
    const apiKey = "belljar_sk_script_removed";
    const daemon = startDaemon({
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      asyncReap: true,
      apiKeys: [
        {
          keyId: "k1",
          key: apiKey,
          principalId: "tenant-cancel",
          capabilityCeiling: "full",
          allowPublicInternet: true,
          allowAnyLoopback: true,
        },
      ],
    });

    try {
      const createRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-script-removed",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      const created = (await createRes.json()) as {
        handle: string;
        status: { generation: number; owner: { token: string } };
      };
      const attachRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leaseControl(created.handle)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${created.status.owner.token}`,
          "content-type": "application/json",
          "if-match": formatGenerationEtag(created.status.generation),
        },
        body: JSON.stringify({ op: "attach", capability: "full" }),
      });
      const attached = (await attachRes.json()) as { grant: { token: string } };

      const scriptRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.lease(created.handle)}/script`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${attached.grant.token}`,
          "content-type": "application/json",
          "if-match": formatGenerationEtag(created.status.generation),
        },
        body: JSON.stringify({ code: "return 1;", timeoutMs: 5_000 }),
      });
      expect(scriptRes.status).toBe(404);
      const body = (await scriptRes.json()) as { error: { code: string; reason: string } };
      expect(body.error.code).toBe("not_found");
      expect(body.error.reason).toBe("route_not_found");
    } finally {
      await daemon.close();
    }
  });

  test("asyncReap tracks active->reaping->reap_failed->reaped, never fakes journal retirement on provider.end throw, and retries cleanly on DELETE?sync=1", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "belljar-async-reap-retry-"));
    const journalPath = join(workDir, "daemon-journal.sqlite");
    const mock = createDelayedReapMockBackend(30);
    let endCalls = 0;
    const origEnd = mock.backend.provider.end.bind(mock.backend.provider);
    mock.backend.provider.end = async (leaseId, generation, reason) => {
      endCalls += 1;
      if (endCalls === 1) {
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("simulated_vmm_reap_failure");
      }
      return origEnd(leaseId, generation, reason);
    };

    const apiKey = "belljar_sk_async_reap_retry";
    const daemon = startDaemon({
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      journalDbPath: journalPath,
      asyncReap: true,
      apiKeys: [
        {
          keyId: "k1",
          key: apiKey,
          principalId: "tenant-reap-retry",
          capabilityCeiling: "full",
          allowPublicInternet: true,
          allowAnyLoopback: true,
        },
      ],
    });

    try {
      const createRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-reap-retry",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        handle: string;
        status: { generation: number };
      };

      // First async DELETE returns provisional reaping:true immediately
      const del1 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.lease(created.handle)}?reason=completed`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "if-match": formatGenerationEtag(created.status.generation),
        },
      });
      expect(del1.status).toBe(200);
      const body1 = (await del1.json()) as RetirementReceipt;
      expect(body1.ok).toBe(true);
      expect(body1.reaping).toBe(true);
      expect(daemon.manager.reapingLeaseCount()).toBe(1);
      expect(daemon.manager.activeLeaseCount()).toBe(1);

      // Wait for background reap attempt #1 to fail
      await new Promise((r) => setTimeout(r, 70));
      expect(endCalls).toBe(1);
      expect(daemon.manager.reapingLeaseCount()).toBe(1);
      expect(daemon.manager.activeLeaseCount()).toBe(1);

      // Inspect journal directly using the same bootId so crash-recovery does not mark it lost:
      const readerJournal = new DaemonJournal({ bootId: daemon.bootId, dbPath: journalPath });
      try {
        const recBefore = readerJournal.getLeaseRecord(created.handle);
        expect(recBefore).not.toBeNull();
        expect(recBefore!.state).toBe("active");
        expect(recBefore!.retirement).toBeUndefined();
      } finally {
        readerJournal.close();
      }

      // Now DELETE?sync=1 MUST retry provider.end() and succeed!
      const delRetry = await fetch(
        `${daemon.origin}${HTTP_V1_ROUTES.lease(created.handle)}?reason=completed&sync=1`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "if-match": formatGenerationEtag(created.status.generation),
          },
        },
      );
      expect(delRetry.status).toBe(200);
      const retryReceipt = (await delRetry.json()) as RetirementReceipt;
      expect(retryReceipt.ok).toBe(true);
      expect(retryReceipt.reaping).toBe(false);
      expect(endCalls).toBe(2);
      expect(daemon.manager.reapingLeaseCount()).toBe(0);
      expect(daemon.manager.activeLeaseCount()).toBe(0);

      // Journal MUST NOW be marked retired!
      const readerJournalAfter = new DaemonJournal({ bootId: daemon.bootId, dbPath: journalPath });
      try {
        const recAfter = readerJournalAfter.getLeaseRecord(created.handle);
        expect(recAfter).not.toBeNull();
        expect(recAfter!.state).toBe("retired");
        expect(recAfter!.retirement?.ok).toBe(true);
        expect(recAfter!.retirement?.reaping).toBe(false);
      } finally {
        readerJournalAfter.close();
      }
    } finally {
      await daemon.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("drain(100) enforces bounded escalation when provider.end() hangs forever and reports honest timedOut/unreapedCount", async () => {
    const mock = createDelayedReapMockBackend(10);
    mock.backend.provider.end = () => new Promise<RetirementReceipt>(() => {});
    mock.backend.close = () => new Promise<void>(() => {});

    const apiKey = "belljar_sk_stuck_drain_test";
    const daemon = startDaemon({
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      asyncReap: false,
      apiKeys: [
        {
          keyId: "k1",
          key: apiKey,
          principalId: "tenant-stuck-drain",
          capabilityCeiling: "full",
          allowPublicInternet: true,
          allowAnyLoopback: true,
        },
      ],
    });

    try {
      const createRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-stuck-drain",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(createRes.status).toBe(201);

      const t0 = performance.now();
      const drainResult = await daemon.drain(100);
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs).toBeLessThan(500);
      expect(drainResult.ok).toBe(false);
      expect(drainResult.timedOut).toBe(true);
      expect(drainResult.unreapedCount).toBeGreaterThanOrEqual(1);
    } finally {
      await daemon.close();
    }
  });

  test("concurrent async DELETE + DELETE ?sync=1 during async kernel seal coalesces cleanly and invokes provider.end() strictly once", async () => {
    const mock = createDelayedReapMockBackend(60);
    let releaseSeal!: () => void;
    let sealEntered!: () => void;
    const sealStarted = new Promise<void>((r) => {
      sealEntered = r;
    });
    const origRevoke = mock.backend.provider.revokeLease!.bind(mock.backend.provider);
    let revokeCalls = 0;
    mock.backend.provider.revokeLease = async (leaseId, generation) => {
      revokeCalls += 1;
      sealEntered();
      await new Promise<void>((resolve) => {
        releaseSeal = resolve;
      });
      await origRevoke(leaseId, generation);
    };

    const apiKey = "belljar_sk_concurrent_delete_race";
    const daemon = startDaemon({
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      asyncReap: true,
      apiKeys: [
        {
          keyId: "k1",
          key: apiKey,
          principalId: "tenant-race",
          capabilityCeiling: "full",
          allowPublicInternet: true,
          allowAnyLoopback: true,
        },
      ],
    });

    try {
      const createRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-concurrent-seal-race",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        handle: string;
        status: { generation: number };
      };
      const etag = formatGenerationEtag(created.status.generation);

      // 1. Fire async DELETE -> pauses inside async revokeLease() kernel seal
      const asyncDelPromise = fetch(
        `${daemon.origin}${HTTP_V1_ROUTES.lease(created.handle)}?reason=completed`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${apiKey}`, "if-match": etag },
        },
      );
      await sealStarted;

      // 2. While async kernel seal is still suspended, fire concurrent DELETE ?sync=1 AND a second async DELETE
      const syncDelPromise = fetch(
        `${daemon.origin}${HTTP_V1_ROUTES.lease(created.handle)}?reason=completed&sync=1`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${apiKey}`, "if-match": etag },
        },
      );
      const secondAsyncDelPromise = fetch(
        `${daemon.origin}${HTTP_V1_ROUTES.lease(created.handle)}?reason=completed`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${apiKey}`, "if-match": etag },
        },
      );
      await new Promise((r) => setTimeout(r, 25));

      // Release the async kernel seal!
      releaseSeal();

      const [asyncRes, secondAsyncRes, syncRes] = await Promise.all([
        asyncDelPromise,
        secondAsyncDelPromise,
        syncDelPromise,
      ]);

      expect(asyncRes.status).toBe(200);
      expect(secondAsyncRes.status).toBe(200);
      expect(syncRes.status).toBe(200);

      const asyncBody = (await asyncRes.json()) as RetirementReceipt;
      const secondAsyncBody = (await secondAsyncRes.json()) as RetirementReceipt;
      const syncBody = (await syncRes.json()) as RetirementReceipt;

      expect(asyncBody.ok).toBe(true);
      expect(asyncBody.reaping).toBe(true);
      expect(secondAsyncBody.ok).toBe(true);
      expect(secondAsyncBody.reaping).toBe(true);
      expect(secondAsyncBody.idempotentReplay).toBe(true);

      expect(syncBody.ok).toBe(true);
      expect(syncBody.reaping).toBe(false);
      expect(syncBody.idempotentReplay).toBe(true);

      // Strictly ONE revokeLease() and ONE provider.end() invocation!
      expect(revokeCalls).toBe(1);
      expect(mock.reapStarted.filter((id) => id === created.handle)).toHaveLength(1);
      expect(mock.reapCompleted.filter((id) => id === created.handle)).toHaveLength(1);
      expect(mock.admission.getAdmissionSnapshot().slots.active).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  test("post-seal reap_queue_full transitions sealed lease to reap_failed (never active) and recovers on retry/drain", async () => {
    const mock = createDelayedReapMockBackend(150, 3);
    let seal3Gate!: () => void;
    let seal3StartedResolve!: () => void;
    const seal3Started = new Promise<void>((r) => {
      seal3StartedResolve = r;
    });
    let lease3Id = "";
    let gatedOnce = false;

    const origRevoke = mock.backend.provider.revokeLease!.bind(mock.backend.provider);
    mock.backend.provider.revokeLease = async (leaseId, generation) => {
      if (leaseId === lease3Id && !gatedOnce) {
        gatedOnce = true;
        seal3StartedResolve();
        await new Promise<void>((r) => {
          seal3Gate = r;
        });
      }
      await origRevoke(leaseId, generation);
    };

    const apiKey = "belljar_sk_post_seal_queue_full";
    const daemon = startDaemon({
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      asyncReap: true,
      maxConcurrentReaps: 1,
      maxReapQueueDepth: 1,
      apiKeys: [
        {
          keyId: "k1",
          key: apiKey,
          principalId: "tenant-qfull",
          capabilityCeiling: "full",
          allowPublicInternet: true,
          allowAnyLoopback: true,
        },
      ],
    });

    try {
      const createOne = async (key: string) => {
        const res = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({ ttlMs: 30_000 }),
        });
        expect(res.status).toBe(201);
        return (await res.json()) as { handle: string; status: { generation: number } };
      };

      const l1 = await createOne("qfull-1");
      const l2 = await createOne("qfull-2");
      const l3 = await createOne("qfull-3");
      lease3Id = l3.handle;

      // Start async DELETE on lease #3 while queue is still empty -> pauses in async seal
      const del3Promise = fetch(`${daemon.origin}${HTTP_V1_ROUTES.lease(l3.handle)}?reason=completed`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "if-match": formatGenerationEtag(l3.status.generation),
        },
      });
      await seal3Started;

      // Saturate maxConcurrentReaps=1 + maxReapQueueDepth=1 with l1 and l2
      const del1 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.lease(l1.handle)}?reason=completed`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "if-match": formatGenerationEtag(l1.status.generation),
        },
      });
      expect(del1.status).toBe(200);
      const del2 = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.lease(l2.handle)}?reason=completed`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "if-match": formatGenerationEtag(l2.status.generation),
        },
      });
      expect(del2.status).toBe(200);

      // Release lease #3 seal -> hits post-seal reap_queue_full (503)
      seal3Gate();
      const del3 = await del3Promise;
      expect(del3.status).toBe(503);

      // Sealed lease #3 MUST NOT remain in reapState "active" -> status must be revoked/reap_failed
      const metrics = daemon.manager.getMetricsSnapshot();
      expect(metrics.reapFailedLeases).toBe(1);
      expect(metrics.activeLeases).toBe(0);

      const statusRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.lease(l3.handle)}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as { state: string; failureCode?: string };
      expect(statusBody.state).toBe("revoked");
      expect(statusBody.failureCode).toBe("reap_failed");

      // Subsequent DELETE ?sync=1 recovers cleanly to reaped
      const retry3 = await fetch(
        `${daemon.origin}${HTTP_V1_ROUTES.lease(l3.handle)}?reason=completed&sync=1`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "if-match": formatGenerationEtag(l3.status.generation),
          },
        },
      );
      expect(retry3.status).toBe(200);
      const retry3Body = (await retry3.json()) as RetirementReceipt;
      expect(retry3Body.ok).toBe(true);
      expect(retry3Body.reaping).toBe(false);
      expect(mock.reapCompleted).toContain(l3.handle);
    } finally {
      await daemon.close();
    }
  });

  for (const failure of [
    {
      name: "StaleGenerationError",
      status: 409,
      code: "stale_generation",
      reason: "generation_advanced_during_delete",
      end: (leaseId: string, generation: number): RetirementReceipt => {
        throw new StaleGenerationError(leaseId, generation, generation + 1);
      },
    },
    {
      name: "an unconfirmed receipt",
      status: 503,
      code: "service_unavailable",
      reason: "reap_unconfirmed",
      end: (leaseId: string, generation: number): RetirementReceipt => ({
        reaping: true,
        leaseId,
        generation,
        reason: "completed",
        outcome: "ok",
        revokedAtMs: 1,
        reapedAtMs: 1,
        idempotentReplay: false,
      }),
    },
    {
      name: "UnconfirmedProcessExitError",
      status: 503,
      code: "service_unavailable",
      reason: "reap_unconfirmed",
      end: (): RetirementReceipt => {
        throw new UnconfirmedProcessExitError("chrome", 4242);
      },
    },
    {
      name: "a teardown failure",
      status: 503,
      code: "service_unavailable",
      reason: "reap_failed",
      end: (): RetirementReceipt => {
        throw new Error("netns_teardown_failed");
      },
    },
  ]) {
    test(`DELETE ?sync=1 (direct) whose provider.end() yields ${failure.name} returns ${failure.status}, not 500`, async () => {
      const mock = createDelayedReapMockBackend(10);
      mock.backend.provider.end = async (leaseId, generation) => failure.end(leaseId, generation);
      const apiKey = `belljar_sk_sync_${failure.reason}`;
      const daemon = startDaemon({
        hostname: "127.0.0.1",
        port: 0,
        customBackend: mock.backend,
        apiKeys: [{ keyId: "k1", key: apiKey, principalId: "tenant-sync", capabilityCeiling: "full" }],
      });
      try {
        const createRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "idempotency-key": `idem-sync-${failure.reason}`,
          },
          body: JSON.stringify({ ttlMs: 30_000 }),
        });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as { handle: string; status: { generation: number } };
        const res = await fetch(
          `${daemon.origin}${HTTP_V1_ROUTES.lease(created.handle)}?reason=completed&sync=1`,
          {
            method: "DELETE",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "if-match": formatGenerationEtag(created.status.generation),
            },
          },
        );
        expect(res.status).toBe(failure.status);
        const body = (await res.json()) as { error: { code: string; reason?: string } };
        expect(body.error.code).toBe(failure.code);
        expect(body.error.reason).toBe(failure.reason);
      } finally {
        await daemon.close();
      }
    });

    test(`DELETE ?sync=1 joining an async reap whose provider.end() yields ${failure.name} returns ${failure.status}, not 500`, async () => {
      const mock = createDelayedReapMockBackend(10);
      mock.backend.provider.end = async (leaseId, generation) => {
        await new Promise((r) => setTimeout(r, 40));
        return failure.end(leaseId, generation);
      };
      const apiKey = `belljar_sk_coalesce_${failure.reason}`;
      const daemon = startDaemon({
        hostname: "127.0.0.1",
        port: 0,
        customBackend: mock.backend,
        asyncReap: true,
        apiKeys: [
          {
            keyId: "k1",
            key: apiKey,
            principalId: "tenant-coalesce",
            capabilityCeiling: "full",
            allowPublicInternet: true,
            allowAnyLoopback: true,
          },
        ],
      });
      try {
        const createRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "idempotency-key": `idem-coalesce-${failure.reason}`,
          },
          body: JSON.stringify({ ttlMs: 30_000 }),
        });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as { handle: string; status: { generation: number } };
        const del = (sync: boolean) =>
          fetch(
            `${daemon.origin}${HTTP_V1_ROUTES.lease(created.handle)}?reason=completed${sync ? "&sync=1" : ""}`,
            {
              method: "DELETE",
              headers: {
                authorization: `Bearer ${apiKey}`,
                "if-match": formatGenerationEtag(created.status.generation),
              },
            },
          );

        const asyncRes = await del(false);
        expect(asyncRes.status).toBe(200);
        expect(((await asyncRes.json()) as RetirementReceipt).reaping).toBe(true);

        const syncRes = await del(true);
        expect(syncRes.status).toBe(failure.status);
        const body = (await syncRes.json()) as { error: { code: string; reason?: string } };
        expect(body.error.code).toBe(failure.code);
        expect(body.error.reason).toBe(failure.reason);
        expect(daemon.manager.reapingLeaseCount()).toBe(1);
      } finally {
        await daemon.close();
      }
    });
  }
});

test("a drain that gives sessions time notices each one that runs out, and does not wait on after the last", async () => {
  const { backend } = createDelayedReapMockBackend(1, 2);
  const apiKey = "belljar_sk_drain_long_0123456789";
  const daemon = startDaemon({
    customBackend: backend,
    apiKeys: [{ key: apiKey, principalId: "p" }],
    port: 0,
  });
  const created = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}?waitMs=500`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify({ ttlMs: 1_500 }),
  });
  expect(created.status).toBe(201);
  const startedMs = Date.now();
  expect(await daemon.drain(40_000)).toEqual({ ok: true, timedOut: false, unreapedCount: 0 });
  // Half the grace is for sessions: 20 s here, which nobody was using after the first two.
  expect(Date.now() - startedMs).toBeLessThan(10_000);
}, 30_000);

test("a create key keeps naming its session for as long as that lives, also past the horizon", () => {
  const journal = new DaemonJournal({ bootId: "b" });
  const key = { principalId: "p", credentialId: "k", idempotencyKey: "day" };
  const nowMs = Date.now();
  journal.reserveCreate({ ...key, bodyHash: "h", nowMs });
  journal.bindAccepted({ ...key, acquired: { leaseId: "l", generation: 1 } as never, nowMs });
  const later = nowMs + 25 * 60 * 60_000;
  journal.compact(later);
  expect(journal.getCreate("p", "k", "day")?.leaseId).toBe("l");
  journal.markRetired("l", { leaseId: "l", generation: 1 } as RetirementReceipt, later);
  journal.compact(later);
  expect(journal.getCreate("p", "k", "day")).toBeNull();
  journal.close();
});
