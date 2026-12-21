import type * as Contracts from "@belljar/contracts";
import type { BrowserSlot, OrphanedChromeCleanup } from "./browser-slots.ts";
import { loadConfinedExtensions } from "./extensions.ts";
import * as Identity from "./identity.ts";
import type { LeaseRecordBase } from "./lease-capacity.ts";

export interface ActiveLeaseRecord extends LeaseRecordBase {
  activeAdmissionId: string;
  slot?: BrowserSlot;
  preclaimedSlot?: BrowserSlot;
  preclaimedBootMode?: Contracts.BootMode;
  unreapedCleanup?: OrphanedChromeCleanup;
  sessionId?: string;
  browserContextId?: string;
  preEnabled?: boolean;
  initialMainFrameId?: string;
  identity?: Identity.CoherentIdentity;
  slotAbortController?: AbortController;
  pendingCreateSlot?: Promise<void>;
}
export async function bindSlot(
  lease: Contracts.PendingLease,
  record: ActiveLeaseRecord,
  slot: BrowserSlot,
  bootMode: Contracts.BootMode,
) {
  const rebindStart = performance.now();
  const generation = record.machine.transition("rebinding", lease.generation);
  slot.broker.bind(lease.leaseId, generation, record.spec.egressPolicy, record.spec.upstreamProxy);
  const rebindMs = Math.round(performance.now() - rebindStart);

  const contextStart = performance.now();
  let sessionId: string;
  let browserContextId: string | undefined;
  let preEnabled = false;
  let initialMainFrameId: string | undefined;

  const extensionDirs = record.spec.stagedExtensionDirs ?? [];
  if (extensionDirs.length > 0) {
    await loadConfinedExtensions(slot.cdp, extensionDirs);
  }
  if (
    bootMode === "same_principal_reuse" ||
    record.spec.reusePrincipalSlot ||
    extensionDirs.length > 0 ||
    !slot.initialSessionId
  ) {
    const ctx = await slot.cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
    browserContextId = ctx.browserContextId;
    const target = await slot.cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    });
    const attached = await slot.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    sessionId = attached.sessionId;
  } else {
    // Fresh single-use process: reuse the pristine never-navigated blank target directly for minimal latency!
    sessionId = slot.initialSessionId;
    initialMainFrameId = slot.initialMainFrameId ?? undefined;
    slot.initialSessionId = null;
    slot.initialMainFrameId = null;
    preEnabled = true;
  }

  const identity = Identity.buildCoherentIdentity(
    slot.browserVersion,
    slot.rawUserAgent,
    record.spec.renderProfile,
  );
  const [, workerAutoAttachOff] = await Promise.all([
    Identity.applyCoherentIdentity(slot.cdp, sessionId, identity, record.spec.renderProfile),
    Identity.installWorkerIdentityAutoAttach(slot.cdp, sessionId, identity, record.spec.renderProfile),
  ]);
  record.workerAutoAttachOff = workerAutoAttachOff;
  const contextMs = Math.round(performance.now() - contextStart);

  record.sessionId = sessionId;
  record.browserContextId = browserContextId;
  record.preEnabled = preEnabled;
  record.initialMainFrameId = initialMainFrameId;
  record.identity = identity;
  return { generation, rebindMs, contextMs };
}
