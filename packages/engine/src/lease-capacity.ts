// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import type { QuietBrowserControl } from "./control.ts";
import type { QuietBrowserControlOptions } from "./control-state.ts";
import type { LeaseUse } from "./lease-use.ts";

/** Lease bookkeeping shared by every provider; slot custody fields live on the provider's extension. */
export interface LeaseRecordBase {
  readonly spec: Contracts.SessionSpec;
  readonly requestId: string;
  readonly machine: Contracts.LeaseStateMachine;
  readonly use: LeaseUse;
  readiness?: Contracts.ReadinessReceipt;
  ownerControl?: QuietBrowserControl;
  ownerAttaching: boolean;
  observerControls: Set<QuietBrowserControl>;
  workerAutoAttachOff?: () => void;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  endingPromise?: Promise<Contracts.RetirementReceipt>;
  reapedReceipt?: Contracts.RetirementReceipt;
}

/** Slot-specific CDP wiring a provider hands to `QuietBrowserControl.attach`. */
export type SlotControlBinding = Pick<
  QuietBrowserControlOptions,
  | "cdp"
  | "sessionId"
  | "broker"
  | "preEnabled"
  | "initialMainFrameId"
  | "userAgent"
  | "renderProfile"
  | "identity"
  | "secretVault"
  | "onExfilAttempt"
>;

export interface LeaseRetirement<R extends LeaseRecordBase> {
  /** Runs after tokens and the state machine are revoked, before controls close. */
  fence(record: R, leaseId: string, reason: Contracts.RetirementReason): void | Promise<void>;
  /**
   * Destroys or retains the slot and releases admission, returning the reaped pid.
   * Must keep slot references on failure so a retried `end()` still owns the teardown.
   */
  release(record: R, reason: Contracts.RetirementReason): Promise<number | undefined>;
}

export type AcquireWindow =
  | { readonly ok: false; readonly refusal: Contracts.AcquireResult }
  | { readonly ok: true; readonly nowMs: number; readonly deadlineMs: number };

export function refuseAcquire(
  requestId: string,
  reason: string,
  retryAfterMs?: number,
): Contracts.AcquireResult {
  return {
    ok: false,
    outcome: "capacity_refused",
    requestId,
    reason,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function capacityFromAdmission(
  snap: Contracts.HostAdmissionSnapshot,
  fields: Pick<
    Contracts.CapacityV1,
    "nodeId" | "bootId" | "state" | "engineDigest" | "engine" | "isolation" | "renderModes" | "warmSlots"
  > & { maxConcurrent: number },
): Contracts.CapacityV1 {
  const { maxConcurrent, ...rest } = fields;
  return {
    ...rest,
    sampledAtMs: Date.now(),
    activeSlots: snap.slots.active,
    maxActiveSlots: snap.config.maxActiveSlots ?? maxConcurrent,
    freeMemoryMiB: snap.usage.availableMemoryMiB,
    freeCores: snap.usage.availableCores,
    coldCost: {
      memoryMiB: snap.config.perLeaseActiveMemoryMiB,
      cores: snap.config.perLeaseActiveCores,
    },
    warmPromotionCost: {
      memoryMiB: Math.max(0, snap.config.perLeaseActiveMemoryMiB - snap.config.perLeaseWarmMemoryMiB),
      cores: Math.max(
        0,
        Number((snap.config.perLeaseActiveCores - snap.config.perLeaseWarmCores).toFixed(4)),
      ),
    },
    egressCapabilities: { readOnly: true, allowLoopbackOrigins: true },
  };
}

/** Coalesces concurrent teardowns of one slot; a failed attempt clears the cache so a retry re-runs it. */
export function singleFlightTeardown<T>(
  holder: { destroyPromise?: Promise<T> },
  run: () => Promise<T>,
): Promise<T> {
  if (holder.destroyPromise) return holder.destroyPromise;
  const tracked: Promise<T> = run().catch((error: unknown) => {
    if (holder.destroyPromise === tracked) {
      holder.destroyPromise = undefined;
    }
    throw error;
  });
  holder.destroyPromise = tracked;
  return tracked;
}
