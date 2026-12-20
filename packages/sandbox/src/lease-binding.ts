// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { StaleGenerationError } from "@belljar/contracts";
import {
  applyCoherentIdentity,
  buildCoherentIdentity,
  buildPersonaUserAgent,
  type CoherentIdentity,
  installWorkerIdentityAutoAttach,
  QuietCdpClient,
} from "@belljar/engine";
import {
  buildAcceptLanguages,
  buildScreenInfoArg,
  type LeaseCustody,
  type LeaseRecordBase,
} from "@belljar/engine/internal";
import type { GuestLaunchFields } from "./guest-messages.ts";
import { canonicalizeJson, type SignedCohortManifest, sha256Hex } from "./manifest.ts";
import type { MicroVmHost, MicroVmSlot, OrphanedVmCleanup } from "./microvm.ts";
import type { FirecrackerBootStrategy, SandboxReadinessTrace } from "./provider-types.ts";

export interface ActiveSandboxLease extends LeaseRecordBase {
  activeAdmissionId?: string;
  slot?: MicroVmSlot;
  preclaimedWarmSlot?: MicroVmSlot;
  bootPromise?: Promise<MicroVmSlot>;
  unreapedCleanup?: OrphanedVmCleanup;
  sandboxTrace?: SandboxReadinessTrace;
  identity?: CoherentIdentity;
}

export interface BindContext {
  readonly manifestDigest: string;
  readonly verifyMs: number;
  readonly queueMs: number;
  readonly allocateMs: number;
  readonly readyStartPerf: number;
}

export interface LeaseBinderDeps {
  readonly custody: LeaseCustody<ActiveSandboxLease>;
  readonly vms: MicroVmHost;
  readonly manifest: SignedCohortManifest;
  readonly isClosing: () => boolean;
}

export function guestUserAgent(
  manifest: SignedCohortManifest,
  profile?: Contracts.RenderProfile,
): string | undefined {
  const major = Number.parseInt(manifest.payload.chromeVersion?.split(".")[0] ?? "0", 10);
  return major > 0 ? buildPersonaUserAgent(major, profile, "linux") : undefined;
}

/** The guest's `--screen-info` when BIND carries none; sending it anyway would refuse the prewarmed Chrome. */
const GUEST_DEFAULT_SCREEN_INFO = "{1440x900 workAreaLeft=0 workAreaTop=25 workAreaRight=0 workAreaBottom=0}";

export function buildGuestLaunchBindFields(
  manifest: SignedCohortManifest,
  profile: Contracts.RenderProfile,
): GuestLaunchFields {
  const { viewport, windowPosition: pos, locale } = profile;
  const screenInfo = buildScreenInfoArg(profile).slice("--screen-info=".length);
  const fields: GuestLaunchFields = {
    userAgent: guestUserAgent(manifest, profile),
    chromeScreenInfo: screenInfo === GUEST_DEFAULT_SCREEN_INFO ? undefined : screenInfo,
    chromeWindowSize:
      viewport && (viewport.width !== 1280 || viewport.height !== 720)
        ? `${Math.round(viewport.width)},${Math.round(viewport.height)}`
        : undefined,
    chromeWindowPosition: pos
      ? `${Math.max(0, Math.round(pos.x))},${Math.max(0, Math.round(pos.y))}`
      : undefined,
    chromeLocale: locale && locale.toLowerCase() !== "en-us" ? locale : undefined,
    chromeAcceptLanguages: buildAcceptLanguages(profile),
    chromeTimeZone: profile.timeZone,
  };
  return {
    ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value)),
    ...(profile.enablePdfViewer === false ? { disablePdfViewer: true } : {}),
  };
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

function publicBootMode(strategy: FirecrackerBootStrategy): Contracts.BootMode {
  return strategy === "warm_vm_pool" ? "warm_pool" : "cold_spawn";
}

/** Boots a lease's microVM and runs the generation-fenced guest bind that makes it ready. */
export class LeaseBinder {
  constructor(private readonly deps: LeaseBinderDeps) {}

  /**
   * Boots a VM for an `allocated` lease, keeping custody of it on the record throughout so a
   * concurrent `end()` reaps it. Throws if the lease ended meanwhile.
   */
  async bootFor(
    leaseId: string,
    record: ActiveSandboxLease,
    strategy: FirecrackerBootStrategy,
  ): Promise<MicroVmSlot> {
    const bootPromise = this.deps.vms.boot(strategy, record.spec.deadlineMs, {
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
      throw new Error(`Lease ${leaseId} ended concurrently during microVM boot`);
    }
    booted.admissionSlotId = leaseId;
    return booted;
  }

  private bindGuest(
    lease: Contracts.PendingLease,
    slot: MicroVmSlot,
    record: ActiveSandboxLease,
    generation: number,
    manifestDigest: string,
    policyDigest: string,
  ) {
    const { manifest } = this.deps;
    const launchFields = buildGuestLaunchBindFields(manifest, record.spec.renderProfile);
    return slot.controlSession.bind({
      leaseId: lease.leaseId,
      generation,
      imageDigest: manifestDigest,
      expectedChromeDigest: manifest.payload.chromeDigest,
      policyDigest,
      // Every base_snapshot tenant restores one template memory image: refuse it unless the guest CRNG
      // provably reseeded.
      requireVmgenidReseed: slot.bootStrategy === "base_snapshot",
      renderProfile: record.spec.renderProfile,
      expectedNicCount: slot.egress.transport === "netns_tap" ? 1 : 0,
      ...launchFields,
      timeoutMs: Math.max(250, record.spec.deadlineMs - Date.now()),
    });
  }
  /** Generation-fenced rebind: binds egress + guest for the new generation, attaches CDP, issues readiness. */
  async bindAndIssueReady(
    lease: Contracts.PendingLease,
    record: ActiveSandboxLease,
    slot: MicroVmSlot,
    { manifestDigest, verifyMs, queueMs, allocateMs, readyStartPerf }: BindContext,
  ): Promise<Contracts.ReadyResult> {
    const { custody, vms } = this.deps;
    const generation = record.machine.transition("rebinding", lease.generation);
    const policyDigest = sha256Hex(canonicalizeJson(record.spec.egressPolicy));

    // Bind egress policy and unseal egress ONLY for this bound generation.
    slot.broker.bind(lease.leaseId, generation, record.spec.egressPolicy);
    if (slot.egress.transport === "netns_tap") {
      await this.unsealGuestNetwork(slot.egress, record, generation, lease);
    } else {
      slot.egress.listener.allowEgress();
    }

    const bindRes = await this.bindGuest(lease, slot, record, generation, manifestDigest, policyDigest);
    const { bound, rebindMs } = bindRes;
    slot.bound = bound;

    const pinned = await vms.applyAffinity(slot.id, slot.vmm.pid, "pinned_steady");
    if (pinned) slot.vcpuAffinityPhase = pinned;
    vms.activateCpu(slot);

    const cdp = new QuietCdpClient(bindRes.transport);
    slot.cdp = cdp;

    const contextStart = performance.now();
    const boundMajor = Number.parseInt(bound.engineVersion.split(".")[0] ?? "0", 10) || 140;
    const guestIdentity = buildCoherentIdentity(
      bound.engineVersion,
      buildPersonaUserAgent(boundMajor, record.spec.renderProfile, "linux"),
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

    const reusableSessionId =
      bound.chromePrewarmed && bound.preattachedSessionId ? bound.preattachedSessionId : undefined;
    if (reusableSessionId) {
      try {
        workerAutoAttachOff = await applyIdentity(reusableSessionId);
        activeSessionId = reusableSessionId;
        preattachedTargetReused = true;
      } catch {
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
    record.identity = guestIdentity;
    record.workerAutoAttachOff = workerAutoAttachOff;
    const contextMs = Math.round(performance.now() - contextStart);

    if (record.endingPromise || record.machine.state !== "rebinding" || this.deps.isClosing()) {
      throw new Error(`Lease ${lease.leaseId} ended concurrently during readiness setup`);
    }

    const now = Date.now();
    const receipt: Contracts.ReadinessReceipt = {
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
      ...guestLaunchTimings(slot.prewarmed ?? bound),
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

  private async unsealGuestNetwork(
    egress: Extract<MicroVmSlot["egress"], { transport: "netns_tap" }>,
    record: ActiveSandboxLease,
    generation: number,
    lease: Contracts.PendingLease,
  ) {
    const session = egress.session;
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
  }
}
