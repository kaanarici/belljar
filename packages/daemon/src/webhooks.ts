// SPDX-License-Identifier: Apache-2.0
import { type OpReply, type OpRequest, type RetirementReceipt, WebhookRegistry } from "@belljar/contracts";
import { isConfirmedRetirementReceipt, type LeaseContext, type ManagedLease } from "./lease-model.ts";

export class DaemonWebhooks extends WebhookRegistry {
  private readonly seen = new WeakSet<object>();

  onRetired?: (id: string) => void;

  bind(ctx: LeaseContext, admitted?: (id: string) => void) {
    ctx.onAdmitted = (id) => {
      admitted?.(id);
      const lease = ctx.leases.get(id);
      if (lease) this.emit(lease.principalId, "lease.created", id);
    };
    ctx.onRetired = (id) => {
      const lease = ctx.leases.get(id);
      if (lease?.state.kind === "reaped") this.retired(lease, lease.state.receipt);
      this.onRetired?.(id);
    };
  }

  // A provider may reap independently on deadline or crash. Observe confirmed receipts
  // before compaction evicts them, without taking over the lease manager's teardown.
  observeProvider(ctx: LeaseContext, lease: ManagedLease) {
    if (lease.state.kind !== "active" || this.seen.has(lease) || !this.subscribed(lease.principalId)) return;
    const status = ctx.backend.status(lease.leaseId);
    if (status?.state === "reaped" && status.retirement && isConfirmedRetirementReceipt(status.retirement))
      this.retired(lease, status.retirement);
  }

  private retired(lease: ManagedLease, receipt: RetirementReceipt) {
    if (this.seen.has(lease) || receipt.leaseId !== lease.leaseId) return;
    this.seen.add(lease);
    const lost = lease.failureCode || receipt.reason === "engine_crash";
    this.emit(lease.principalId, lost ? "lease.lost" : "lease.ended", lease.leaseId);
  }

  // The runtime retains the event object across repeated pauses and cached op replays.
  handoff(principal: string, leaseId: string, op: OpRequest["op"], reply: OpReply): Record<string, string> {
    if (op !== "handoffPause" && op !== "handoffResume") return {};
    const last = reply.meta.recentHandoffEvents?.at(-1);
    if (!last || this.seen.has(last)) return {};
    const pause = op === "handoffPause";
    if (last.state !== (pause ? "paused_for_human" : "resumed")) return {};
    this.seen.add(last);
    const event = pause ? "handoff.paused" : "handoff.resumed";
    this.emit(principal, event, leaseId);
    return { "x-belljar-handoff-event": event };
  }
}
