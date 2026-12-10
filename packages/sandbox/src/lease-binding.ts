// SPDX-License-Identifier: Apache-2.0
import {
  type BootMode,
  type PendingLease,
  type ReadinessReceipt,
  type ReadyResult,
  StaleGenerationError,
} from "@belljar/contracts";
import {
  applyCoherentIdentity,
  buildCleanChromeUserAgent,
  buildCoherentIdentity,
  CdpConnectionClosedError,
  installWorkerIdentityAutoAttach,
  QuietCdpClient,
} from "@belljar/engine";
import type { LeaseCustody, LeaseRecordBase } from "@belljar/engine/internal";
import { canonicalizeJson, type SignedCohortManifest, sha256Hex } from "./manifest.ts";
import type { MicroVmHost, MicroVmSlot, OrphanedVmCleanup, SnapshotRestore } from "./microvm.ts";
import type { RestoredPage, SandboxReadinessTrace, SlotOrigin } from "./provider-types.ts";
import { connectVsockControl, SwappableCdpTransport } from "./vsock-protocol.ts";

export interface ActiveSandboxLease extends LeaseRecordBase {
  activeAdmissionId?: string;
  slot?: MicroVmSlot;
  preclaimedWarmSlot?: MicroVmSlot;
  bootPromise?: Promise<MicroVmSlot>;
  unreapedCleanup?: OrphanedVmCleanup;
  sandboxTrace?: SandboxReadinessTrace;
}

export interface BindContext {
  readonly manifestDigest: string;
  readonly verifyMs: number;
  readonly queueMs: number;
  readonly allocateMs: number;
  readonly readyStartPerf: number;
}

export interface CdpPageInfo {
  readonly targetId: string;
  readonly type: string;
}

export interface LeaseBinderDeps {
  readonly custody: LeaseCustody<ActiveSandboxLease>;
  readonly vms: MicroVmHost;
  readonly manifest: SignedCohortManifest;
  readonly verifyCohort: (renderProfile: ActiveSandboxLease["spec"]["renderProfile"]) => {
    manifestDigest: string;
    verifyMs: number;
  };
  readonly isClosing: () => boolean;
}

export function guestUserAgent(manifest: SignedCohortManifest): string | undefined {
  const major = Number.parseInt(manifest.payload.chromeVersion?.split(".")[0] ?? "0", 10);
  return major > 0 ? buildCleanChromeUserAgent(major, "linux") : undefined;
}

function guestLaunchTimings(receipt: { chromeLaunchMs?: number; preattachMs?: number }): {
  guestChromeLaunchMs?: number;
  guestPreattachMs?: number;
} {
  return {
    ...(receipt.chromeLaunchMs !== undefined ? { guestChromeLaunchMs: receipt.chromeLaunchMs } : {}),
    ...(receipt.preattachMs !== undefined ? { guestPreattachMs: receipt.preattachMs } : {}),
  };
}

function publicBootMode(origin: SlotOrigin): BootMode {
  if (origin === "warm_vm_pool") return "warm_pool";
  if (origin === "live_fork" || origin === "hibernation_resume") return "same_principal_reuse";
  return "cold_spawn";
}

/**
 * Finds a restored lease's page. Requests the snapshot left paused under the source's `Fetch` sessions are
 * released first (no client will ever answer their `requestPaused`); the lease control re-enables `Fetch`.
 * Reuses the source's active tab session, or attaches to its target (else any page) if that session is gone.
 */
async function reclaimRestoredPage(cdp: QuietCdpClient, page: RestoredPage): Promise<string> {
  await Promise.all(page.sessionIds.map((sid) => cdp.send("Fetch.disable", undefined, sid).catch(() => {})));
  const alive = await cdp.send("Target.getTargetInfo", undefined, page.sessionId).then(
    () => true,
    () => false,
  );
  if (alive) return page.sessionId;
  const { targetInfos = [] } = await cdp.send<{ targetInfos?: CdpPageInfo[] }>("Target.getTargets");
  const pages = targetInfos.filter((t) => t.type === "page");
  const target = pages.find((t) => t.targetId === page.targetId) ?? pages[0];
  if (!target) throw new Error("restored Chrome has no page target");
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  return sessionId;
}

/** Boots a lease's microVM and runs the generation-fenced guest bind that makes it ready. */
export class LeaseBinder {
  constructor(private readonly deps: LeaseBinderDeps) {}

  /**
   * Boots (or restores) a VM for an `allocated` lease, keeping custody of it on the record throughout so a
   * concurrent `end()` reaps it. Throws if the lease ended meanwhile.
   */
  async bootFor(
    leaseId: string,
    record: ActiveSandboxLease,
    strategy: SlotOrigin,
    restore?: SnapshotRestore,
  ): Promise<MicroVmSlot> {
    const bootPromise = this.deps.vms.boot(strategy, record.spec.deadlineMs, {
      ...(restore ? { restore } : {}),
      onUnreaped: (cleanup) => {
        record.unreapedCleanup = cleanup;
      },
    });
    record.bootPromise = bootPromise;
    let booted: MicroVmSlot;
    try {
      booted = await bootPromise;
    } finally {
      if (record.bootPromise === bootPromise) record.bootPromise = undefined;
    }
    if (!record.slot) record.slot = booted;
    if (record.endingPromise || record.machine.state !== "allocated" || this.deps.isClosing()) {
      throw new Error(
        `Lease ${leaseId} ended concurrently during ${restore ? "snapshot restore" : "microVM boot"}`,
      );
    }
    booted.admissionSlotId = leaseId;
    return booted;
  }

  /** Generation-fenced rebind: binds egress + guest for the new generation, attaches CDP, issues readiness. */
  async bindAndIssueReady(
    lease: PendingLease,
    record: ActiveSandboxLease,
    slot: MicroVmSlot,
    { manifestDigest, verifyMs, queueMs, allocateMs, readyStartPerf }: BindContext,
  ): Promise<ReadyResult> {
    const { custody, manifest, vms } = this.deps;
    const generation = record.machine.transition("rebinding", lease.generation);
    const policyDigest = sha256Hex(canonicalizeJson(record.spec.egressPolicy));

    // Bind egress policy and unseal egress ONLY for this bound generation.
    slot.broker.bind(lease.leaseId, generation, record.spec.egressPolicy);
    if (slot.egress.transport === "netns_tap") {
      const session = slot.egress.session;
      session.bindPolicy(record.spec.egressPolicy);
      const fence = async () => {
        if (record.machine.generation !== generation || record.machine.state !== "rebinding") {
          await session.seal({ permanent: true });
          throw new StaleGenerationError(lease.leaseId, generation, record.machine.generation);
        }
      };
      await fence();
      await session.unseal();
      await fence();
    } else {
      slot.egress.listener.allowEgress();
    }

    const userAgent = guestUserAgent(manifest);
    const bindRes = await slot.controlSession.bind({
      leaseId: lease.leaseId,
      generation,
      imageDigest: manifestDigest,
      expectedChromeDigest: manifest.payload.chromeDigest,
      policyDigest,
      // Every base_snapshot tenant restores one template memory image: refuse it unless the guest CRNG
      // provably reseeded. Fork / resume clones keep one principal's own live RNG state by design.
      requireVmgenidReseed: slot.bootStrategy === "base_snapshot",
      launchChrome: slot.restoredPage === undefined,
      renderProfile: record.spec.renderProfile,
      expectedNicCount: slot.egress.transport === "netns_tap" ? 1 : 0,
      ...(userAgent ? { userAgent } : {}),
      timeoutMs: Math.max(250, record.spec.deadlineMs - Date.now()),
    });
    const { bound, rebindMs } = bindRes;
    slot.bound = bound;

    const pinned = await vms.applyAffinity(slot.id, slot.vmm.pid, "pinned_steady");
    if (pinned) slot.vcpuAffinityPhase = pinned;

    slot.cdpTransport = new SwappableCdpTransport(bindRes.transport);
    const cdp = new QuietCdpClient(
      slot.cdpTransport,
      slot.restoredPage ? { initialMessageId: slot.restoredPage.cdpMessageIdFloor } : {},
    );
    slot.cdp = cdp;

    const contextStart = performance.now();
    const boundMajor = Number.parseInt(bound.engineVersion.split(".")[0] ?? "0", 10) || 140;
    const guestIdentity = buildCoherentIdentity(
      bound.engineVersion,
      buildCleanChromeUserAgent(boundMajor, "linux"),
      record.spec.renderProfile,
      { platform: "Linux", platformVersion: "", architecture: "x86" },
    );
    const applyIdentity = async (sessionId: string) => {
      const [, autoAttachOff] = await Promise.all([
        applyCoherentIdentity(cdp, sessionId, guestIdentity, record.spec.renderProfile),
        installWorkerIdentityAutoAttach(cdp, sessionId, guestIdentity, record.spec.renderProfile),
      ]);
      return autoAttachOff;
    };

    let activeSessionId: string | undefined;
    let workerAutoAttachOff: (() => void) | undefined;
    let preattachedTargetReused = false;

    const reusableSessionId = slot.restoredPage
      ? await reclaimRestoredPage(cdp, slot.restoredPage)
      : bound.chromePrewarmed && bound.preattachedSessionId
        ? bound.preattachedSessionId
        : undefined;
    if (reusableSessionId) {
      try {
        workerAutoAttachOff = await applyIdentity(reusableSessionId);
        activeSessionId = reusableSessionId;
        preattachedTargetReused = true;
      } catch (error) {
        // A restored page must survive intact; never silently swap it for a blank target.
        if (slot.restoredPage) throw error;
        // Strict fail-closed fallback: pre-attached target was not healthy; create a clean blank target.
        workerAutoAttachOff = undefined;
      }
    }

    if (!activeSessionId || !workerAutoAttachOff) {
      const target = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      });
      activeSessionId = attached.sessionId;
      workerAutoAttachOff = await applyIdentity(activeSessionId);
    }

    slot.sessionId = activeSessionId;
    record.workerAutoAttachOff = workerAutoAttachOff;
    const contextMs = Math.round(performance.now() - contextStart);

    if (record.endingPromise || record.machine.state !== "rebinding" || this.deps.isClosing()) {
      throw new Error(`Lease ${lease.leaseId} ended concurrently during readiness setup`);
    }

    const now = Date.now();
    const receipt: ReadinessReceipt = {
      leaseId: lease.leaseId,
      generation,
      bootMode: slot.prewarmed ? "warm_pool" : publicBootMode(slot.bootStrategy),
      isolationClass: "microvm_single_use",
      engineVersion: bound.engineVersion,
      engineDigest: bound.engineDigest,
      reboundAtMs: now,
      phases: {
        queueMs,
        allocateMs,
        rebindMs,
        contextMs,
        totalReadyMs: Math.round(performance.now() - readyStartPerf),
      },
    };
    const result = custody.issueReady(lease, record, generation, now, receipt);
    record.sandboxTrace = {
      leaseId: lease.leaseId,
      generation,
      bootStrategy: slot.bootStrategy,
      manifestDigest,
      firecrackerVersion: slot.firecrackerVersion,
      runtimeInstanceId: bound.runtimeInstanceId,
      vmgenidForkCount: bound.vmgenidForkCount,
      crngReseeded: bound.crngReseeded,
      nicCount: bound.nicCount,
      chromePageCacheWarm: Boolean(slot.controlSession.ready.chromePageCacheWarm),
      chromePrewarmed: Boolean(bound.chromePrewarmed ?? slot.controlSession.ready.chromePrewarmed),
      preattachedTargetReused,
      vsockControlPath: slot.vmm.vsockUdsPath,
      vmmPid: slot.vmm.pid,
      memoryMergeEnabled: vms.enableMemoryMerge,
      egressTransport: slot.egress.transport,
      ...(slot.egress.transport === "netns_tap"
        ? {
            netnsName: slot.egress.session.netnsName,
            tapName: slot.egress.session.tapName,
            guestIp: slot.egress.session.subnet.guestIp,
            gatewayIp: slot.egress.session.subnet.gatewayIp,
          }
        : { vsockEgressPath: slot.egress.listener.udsPath }),
      ...(slot.vcpuAffinityPhase ? { vcpuAffinityPhase: slot.vcpuAffinityPhase } : {}),
      ...(bound.clockSynced !== undefined ? { clockSynced: bound.clockSynced } : {}),
      ...(bound.clockSkewMs !== undefined ? { clockSkewMs: bound.clockSkewMs } : {}),
      // A restored page keeps its source's Chrome: its launch timing would be stale.
      ...(slot.restoredPage ? {} : guestLaunchTimings(slot.prewarmed ?? bound)),
      phasesMs: {
        manifestVerifyMs: verifyMs,
        vmmSpawnMs: slot.vmmSpawnMs,
        vmmConfigOrLoadMs: slot.vmmConfigOrLoadMs,
        vsockReadyMs: slot.vsockReadyMs,
        rebindMs,
      },
    };
    return result;
  }

  /**
   * Re-establishes a running source's control stream after a snapshot (Firecracker resets vsock streams on
   * snapshot): drops the old stream, re-dials (guest answers RESTORED), re-binds the same lease generation,
   * and swaps the stream under the existing CDP client. The guest discards Chrome output from the gap, so
   * calls still in flight are rejected (retryable `stream_swapped`) and the owner control releases requests
   * paused in the gap. On failure the client is closed (fail closed).
   */
  async reattachSource(leaseId: string, record: ActiveSandboxLease, slot: MicroVmSlot): Promise<void> {
    const transport = slot.cdpTransport;
    if (!transport) return;
    try {
      slot.controlSession.close();
      const vmm = slot.vmm;
      const session = await connectVsockControl(vmm.vsockUdsPath, {
        deadlineMs: Date.now() + 10_000,
        isVmmAlive: () => vmm.isAlive(),
        expectState: "RESTORED",
      });
      slot.controlSession = session;
      const { manifestDigest } = this.deps.verifyCohort(record.spec.renderProfile);
      const res = await session.bind({
        leaseId,
        generation: record.machine.generation,
        imageDigest: manifestDigest,
        expectedChromeDigest: this.deps.manifest.payload.chromeDigest,
        policyDigest: sha256Hex(canonicalizeJson(record.spec.egressPolicy)),
        requireVmgenidReseed: false,
        launchChrome: false,
        renderProfile: record.spec.renderProfile,
        timeoutMs: 10_000,
      });
      slot.cdp?.rejectPending(
        new CdpConnectionClosedError("stream_swapped", "CDP reply lost while the VM was snapshotted"),
      );
      transport.resume(res.transport);
    } catch (error) {
      transport.resume();
      transport.close();
      throw error;
    }
    await record.ownerControl?.resetInterception().catch(() => {});
  }
}
