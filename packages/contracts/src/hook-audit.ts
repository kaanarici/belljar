// SPDX-License-Identifier: Apache-2.0
/** Leaf module (no imports) so `ActReceipt.hooks` can name audit entries without a type cycle. */
export type HookName = "beforeAction" | "afterAction" | "onRefusal" | "onGate" | "onRequest";

/** Decision kinds per hook; `hooks.ts` decision unions use exactly these `kind`s. */
export interface HookDecisionKinds {
  beforeAction: "allow" | "deny" | "replace";
  afterAction: "ok" | "retry";
  onRefusal: "retryAt" | "giveUp";
  onGate: "continue" | "end";
  onRequest: "continue" | "block" | "setHeaders" | "fulfill";
}

/** Why a hook produced no decision: deadline hit, thrown error, or session closed. */
export type HookFault = "timeout" | "error" | "aborted";

export type HookAuditEntry = {
  [H in HookName]: {
    hook: H;
    /** Registration index of the `session.use()` call that produced this entry. */
    index: number;
    decision: HookDecisionKinds[H] | HookFault;
    reason?: string;
    durationMs: number;
  };
}[HookName];
