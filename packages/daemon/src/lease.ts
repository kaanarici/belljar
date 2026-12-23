// SPDX-License-Identifier: Apache-2.0
import type { CdpGateway } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import type { BrowserLease, QuietBrowserControl, StagedExtension } from "@belljar/engine";
import type { RuntimeSession, SessionRender } from "@belljar/runtime";
import type { Actor } from "./auth.ts";
import type { Grant } from "./grants.ts";
import { OpLane } from "./ops.ts";

/** A browser that is up and the session driving it. */
export interface RunningLease {
  readonly lease: Contracts.ReadyLease;
  readonly receipt: Contracts.ReadinessReceipt;
  readonly control: QuietBrowserControl;
  readonly runtime: RuntimeSession;
}

/** A lease being ended: cut off from everything first, then confirmed gone. */
export interface Ending {
  readonly reason: Contracts.RetirementReason;
  readonly fenced: Promise<Contracts.RetirementReceipt>;
  readonly confirmed: Promise<Contracts.RetirementReceipt>;
}

export class Lease {
  /** As the create request was answered. */
  readonly acquired: Contracts.PendingLease;
  readonly leaseId: string;
  readonly principalId: string;
  readonly keyId: string;
  readonly capability: Contracts.ControlCapability;
  /** The longest it may last, whatever reviews need. */
  readonly maxTtlMs?: number;
  /** Set from the moment its browser is ready until it is cut off. */
  running?: RunningLease;
  /** Why it never became ready. */
  failureCode?: string;
  ending?: Ending;
  /** The last attempt to end it failed; another may work. */
  hasFailedToEnd = false;
  retirement?: Contracts.RetirementReceipt;
  owner?: Grant;
  session?: Grant;
  readonly issued = new Map<string, { asked: string; grant: Grant; endpoint: Contracts.ControlEndpoint }>();
  readonly gateways = new Map<string, Promise<CdpGateway>>();
  readonly ops = new OpLane();
  /** What uploads under way may still write. */
  readonly uploading = new Set<{ bytes: number }>();
  readonly archivedTraces = new Set<string>();
  /** Handoff events already sent to webhooks. */
  readonly announced = new WeakSet<object>();
  /** How far the audit log has read this lease's network receipts. */
  auditedReceipts = 0;
  /** Ready, failed or ended: nobody has to wait any longer. */
  readonly settled = Promise.withResolvers<void>();
  /** Settles when it is ready or has failed. */
  starting?: Promise<void>;
  /** Settles when its browser is gone and that is written down. */
  retiring!: Promise<Contracts.RetirementReceipt>;

  constructor(
    actor: Actor,
    readonly browser: BrowserLease,
    readonly asked: Contracts.CreateLease,
    readonly render: SessionRender,
    readonly extensions: readonly StagedExtension[],
    /** The version of the saved login `asked.profileId` names; 0 when nothing was saved yet. */
    readonly profileVersion = 0,
  ) {
    const { leaseId, requestId, generation, acquiredAtMs, spec } = browser;
    const { principalId, deadlineMs } = spec;
    this.acquired = {
      ok: true,
      leaseId,
      requestId,
      principalId,
      generation,
      state: "pending",
      acquiredAtMs,
      deadlineMs,
    };
    this.leaseId = leaseId;
    this.principalId = actor.principalId;
    this.keyId = actor.keyId;
    this.capability = actor.capability;
    this.maxTtlMs = actor.maxTtlMs;
  }

  get isOver(): boolean {
    return this.ending !== undefined || this.hasFailedToEnd || this.retirement !== undefined;
  }
}

export function egressBytes(control: QuietBrowserControl | undefined): number {
  return Object.values(control?.bytesByResourceType() ?? {}).reduce((total, bytes) => total + bytes, 0);
}
