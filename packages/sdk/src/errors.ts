// SPDX-License-Identifier: Apache-2.0
import { BelljarError, type RetirementReason } from "@belljar/contracts";

export interface LeaseRefusal {
  readonly outcome: "capacity_refused";
  readonly reason: string;
  readonly retryAfterMs?: number;
}

/** The provider refused a lease (`browser.open()`/`resume()`/`fork()`); `retryAfterMs` hints when to retry. */
export class LeaseRefusedError extends BelljarError {
  readonly code = "lease_refused";
  readonly outcome: LeaseRefusal["outcome"];
  readonly reason: string;
  readonly retryAfterMs?: number;

  constructor(refusal: LeaseRefusal) {
    super(`Browser lease refused (${refusal.outcome}): ${refusal.reason}`, { retryable: true });
    this.name = "LeaseRefusedError";
    this.outcome = refusal.outcome;
    this.reason = refusal.reason;
    if (refusal.retryAfterMs !== undefined) this.retryAfterMs = refusal.retryAfterMs;
  }
}

/** Why a session stopped: its retirement reason, or `gate_ended` when an `onGate` hook returned `end()`. */
export type SessionClosedReason = RetirementReason | "gate_ended";

/** Thrown by every call on a session (or parked session) that is closed or closing. */
export class SessionClosedError extends BelljarError {
  readonly code = "session_closed";
  readonly reason: SessionClosedReason;

  constructor(reason: SessionClosedReason, message = `session is closed (${reason})`) {
    super(message);
    this.name = "SessionClosedError";
    this.reason = reason;
  }
}
