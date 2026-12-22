// SPDX-License-Identifier: Apache-2.0
import { BelljarError, type RetirementReason } from "@belljar/contracts";

/** Every browser is busy. `retryAfterMs` says when to ask again. */
export class LeaseRefusedError extends BelljarError {
  readonly code = "lease_refused";
  readonly outcome = "capacity_refused";

  constructor(
    readonly reason: string,
    readonly retryAfterMs?: number,
  ) {
    super(`Browser lease refused (capacity_refused): ${reason}`, { retryable: true });
    this.name = "LeaseRefusedError";
  }
}

/** Why a session stopped: its retirement reason, or `gate_ended` when an `onGate` hook returned `end()`. */
export type SessionClosedReason = RetirementReason | "gate_ended";

/** Thrown by every call on a session that is closed or closing. */
export class SessionClosedError extends BelljarError {
  readonly code = "session_closed";
  readonly reason: SessionClosedReason;

  constructor(reason: SessionClosedReason, message = `session is closed (${reason})`) {
    super(message);
    this.name = "SessionClosedError";
    this.reason = reason;
  }
}
