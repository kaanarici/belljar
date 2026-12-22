import type * as Contracts from "@belljar/contracts";
import type { BrowserSlot, OrphanedChromeCleanup } from "./browser-slots.ts";
import type { CdpSendOptions } from "./cdp.ts";
import { SecretVault } from "./egress.ts";
import { loadConfinedExtensions } from "./extensions.ts";
import * as Identity from "./identity.ts";
import type { LeaseRecordBase } from "./lease-capacity.ts";
import * as TargetPolicy from "./target-policy.ts";

export interface PreAttachedExtensionTarget {
  readonly sessionId: string;
  readonly targetInfo: Record<string, unknown>;
  readonly waitingForDebugger?: boolean;
}

export interface ExtensionTargetBootstrap {
  takeCustody: () => PreAttachedExtensionTarget[];
  dispose: () => void;
}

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
  extensionBootstrap?: ExtensionTargetBootstrap;
  /** Lease-scoped secrets, layered over the provider vault and wiped when the lease ends. */
  secretVault?: SecretVault;
}

export async function bindSlot(
  lease: Contracts.PendingLease,
  record: ActiveLeaseRecord,
  slot: BrowserSlot,
  bootMode: Contracts.BootMode,
  startupTimeoutMs = 30_000,
) {
  const bindAbort = new AbortController();
  record.slotAbortController = bindAbort;
  const sendOptions: CdpSendOptions = {
    timeoutMs: Math.max(1_000, Math.min(startupTimeoutMs, record.spec.deadlineMs - Date.now())),
    signal: bindAbort.signal,
  };
  try {
    return await bindSlotInner(lease, record, slot, bootMode, sendOptions);
  } finally {
    if (record.slotAbortController === bindAbort) record.slotAbortController = undefined;
  }
}

async function bindSlotInner(
  lease: Contracts.PendingLease,
  record: ActiveLeaseRecord,
  slot: BrowserSlot,
  bootMode: Contracts.BootMode,
  sendOptions?: CdpSendOptions,
) {
  const rebindStart = performance.now();
  const generation = record.machine.transition("rebinding", lease.generation);
  record.secretVault ??= new SecretVault();
  slot.broker.bind(
    lease.leaseId,
    generation,
    record.spec.egressPolicy,
    record.spec.upstreamProxy,
    record.secretVault,
    record.spec.principalId,
  );
  const rebindMs = Math.round(performance.now() - rebindStart);

  const contextStart = performance.now();
  let sessionId: string;
  let browserContextId: string | undefined;
  let preEnabled = false;
  let initialMainFrameId: string | undefined;

  const extensionDirs = record.spec.stagedExtensionDirs ?? [];
  if (
    bootMode === "same_principal_reuse" ||
    record.spec.reusePrincipalSlot ||
    extensionDirs.length > 0 ||
    !slot.initialSessionId
  ) {
    const ctx = await slot.cdp.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      undefined,
      sendOptions,
    );
    browserContextId = ctx.browserContextId;
    const target = await slot.cdp.send<{ targetId: string }>(
      "Target.createTarget",
      {
        url: "about:blank",
        browserContextId,
      },
      sendOptions,
    );
    const attached = await slot.cdp.send<{ sessionId: string }>(
      "Target.attachToTarget",
      {
        targetId: target.targetId,
        flatten: true,
      },
      sendOptions,
    );
    sessionId = attached.sessionId;
  } else {
    // Fresh single-use process: reuse the pristine never-navigated blank target directly for minimal latency!
    sessionId = slot.initialSessionId;
    initialMainFrameId = slot.initialMainFrameId ?? undefined;
    slot.initialSessionId = null;
    slot.initialMainFrameId = null;
    preEnabled = true;
  }

  if (extensionDirs.length > 0) {
    // Hold every extension service worker and non-lease page paused until QuietBrowserControl arms Fetch + socket guards.
    const preAttached: PreAttachedExtensionTarget[] = [];
    const off = slot.cdp.on("Target.attachedToTarget", (params, parentSid) => {
      if (parentSid !== undefined) return;
      const sid = typeof params.sessionId === "string" ? params.sessionId : undefined;
      const info = params.targetInfo as Record<string, unknown> | undefined;
      if (sid && info) {
        preAttached.push({
          sessionId: sid,
          targetInfo: info,
          waitingForDebugger: params.waitingForDebugger === true,
        });
      }
    });
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      off();
    };
    record.extensionBootstrap = {
      takeCustody: () => {
        dispose();
        return preAttached.splice(0);
      },
      dispose,
    };
    // On before any extension worker starts; `ControlState.armWorkerFetch` says why.
    await slot.cdp.send("Fetch.enable", { patterns: TargetPolicy.NO_REQUESTS }, sendOptions);
    await slot.cdp.send("Target.setAutoAttach", TargetPolicy.EXTENSION_AUTO_ATTACH, sendOptions);
    await loadConfinedExtensions(slot.cdp, extensionDirs, sendOptions);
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
