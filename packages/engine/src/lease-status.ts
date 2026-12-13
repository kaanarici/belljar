// SPDX-License-Identifier: Apache-2.0
import { type LeaseStatus, sanitizeRetirementReceipt } from "@belljar/contracts";
import type { LeaseRecordBase } from "./lease-capacity.ts";

export function leaseStatus(record: LeaseRecordBase | undefined): LeaseStatus | undefined {
  if (!record) return undefined;
  const snap = record.machine.snapshot();
  const status: LeaseStatus = {
    leaseId: snap.leaseId,
    generation: snap.generation,
    state: snap.state,
    deadlineMs: snap.deadlineMs,
  };
  if ((snap.state === "ready" || snap.state === "leased") && record.readiness) {
    status.ready = {
      lease: {
        leaseId: snap.leaseId,
        requestId: record.requestId,
        principalId: record.spec.principalId,
        generation: snap.generation,
        state: snap.state,
        acquiredAtMs: snap.createdAtMs,
        readyAtMs: record.readiness.reboundAtMs,
        deadlineMs: snap.deadlineMs,
      },
      receipt: record.readiness,
    };
  }
  if (record.reapedReceipt) {
    status.retirement = sanitizeRetirementReceipt(record.reapedReceipt);
  }
  return status;
}

export function evictRetired<R extends LeaseRecordBase>(
  leases: Map<string, R>,
  olderThanMs: number,
  maxRetained: number,
): number {
  const cutoff = Date.now() - Math.max(0, olderThanMs);
  const retired: Array<{ leaseId: string; reapedAtMs: number }> = [];
  for (const [leaseId, record] of leases) {
    if (record.machine.state === "reaped" && record.reapedReceipt) {
      retired.push({ leaseId, reapedAtMs: record.reapedReceipt.reapedAtMs });
    }
  }
  retired.sort((a, b) => a.reapedAtMs - b.reapedAtMs);
  let evicted = 0;
  for (const entry of retired) {
    if (entry.reapedAtMs < cutoff || retired.length - evicted > maxRetained) {
      leases.delete(entry.leaseId);
      evicted += 1;
    }
  }
  return evicted;
}
