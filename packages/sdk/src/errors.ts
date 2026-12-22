// SPDX-License-Identifier: Apache-2.0
import { BelljarError, type RetirementReason } from "@belljar/contracts";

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
