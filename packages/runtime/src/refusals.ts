import { randomUUID } from "node:crypto";
import type { ActionRefusalReason, ActionStep, ActReceipt, BatchActionReceipt } from "@belljar/contracts";

type SessionRefusal = Extract<ActionRefusalReason, "hook_denied" | "controller_busy" | "stale_turn">;
type LeaseRef = { leaseId: string; generation: number };

export function refusedActReceipt(
  lease: LeaseRef,
  step: ActionStep,
  reason: SessionRefusal,
  detail: string,
): ActReceipt {
  const target = "target" in step && step.target !== undefined ? step.target : undefined;
  return {
    actionId: randomUUID(),
    leaseId: lease.leaseId,
    generation: lease.generation,
    op: step.op,
    ...(target !== undefined ? { target: typeof target === "string" ? target : target.ref } : {}),
    durationMs: 0,
    ok: false,
    outcome: "action_failed",
    effect: "refused",
    evidence: { reason },
    url: "",
    title: "",
    error: detail,
  };
}

export function refusedBatchReceipt(
  lease: LeaseRef,
  reason: SessionRefusal,
  detail: string,
): BatchActionReceipt {
  return {
    actionId: randomUUID(),
    leaseId: lease.leaseId,
    generation: lease.generation,
    verb: "batch",
    ok: false,
    startedAtMs: Date.now(),
    durationMs: 0,
    totalMs: 0,
    outcome: "action_failed",
    effect: "refused",
    evidence: { reason },
    url: "",
    title: "",
    detail,
    steps: [],
    networkReceipts: [],
    apiExchanges: [],
  };
}
