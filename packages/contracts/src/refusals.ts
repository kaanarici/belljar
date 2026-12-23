// SPDX-License-Identifier: Apache-2.0
// Why something was not done, or why nobody can say whether it was.

import { BelljarError } from "./errors.ts";
import { messageOf } from "./process.ts";
import type { ActionRefusalReason } from "./runtime.ts";

/** The session may only read, or not do this much. */
export class ControlAuthError extends BelljarError {
  readonly code = "CONTROL_AUTH_FAILED";
  constructor(
    readonly reason: "capability_exceeded",
    readonly leaseId: string,
    detail: string,
  ) {
    super(`Control auth failed (${reason}) for lease ${leaseId}: ${detail}`);
    this.name = "ControlAuthError";
  }
}

export class ActionRefusalError extends BelljarError {
  readonly code = "ACTION_REFUSED";
  constructor(
    readonly reason: ActionRefusalReason,
    detail: string,
  ) {
    super(detail);
    this.name = "ActionRefusalError";
  }
}

export class ActionUnknownAfterDispatchError extends BelljarError {
  readonly code = "ACTION_UNKNOWN_AFTER_DISPATCH";
  readonly outcome = "action_unknown_after_dispatch" as const;
  readonly nonIdempotent = true;
  constructor(
    readonly verb: string,
    readonly actionId: string,
    causeMessage: string,
  ) {
    super(
      `Control channel broke after dispatching non-idempotent "${verb}" (${actionId}); outcome is unknown and must not be auto-retried: ${causeMessage}`,
    );
    this.name = "ActionUnknownAfterDispatchError";
  }
}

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

/** The lease is over: its time is up, or somebody ended it. */
export class LeaseExpiredError extends BelljarError {
  readonly code = "LEASE_EXPIRED";
  constructor(
    readonly leaseId: string,
    readonly deadlineMs: number,
    readonly reason?: string,
  ) {
    const how = Date.now() < deadlineMs ? "has ended" : `expired at ${deadlineMs}`;
    super(`Lease ${leaseId} ${reason ? `was lost: ${reason}` : how}`);
    this.name = "LeaseExpiredError";
  }
}

/** A person was to have more time than the session may last. */
export class ReviewTooLongError extends BelljarError {
  readonly code = "REVIEW_TOO_LONG";
  readonly reason = "review_exceeds_session_limit";
  constructor(maxSessionMs: number, leftMs: number) {
    const [minutes, seconds] = [maxSessionMs / 60_000, Math.max(0, Math.floor(leftMs / 1000))];
    super(
      `This review does not fit: a review can keep a session for at most ${minutes} minutes and this one can go on for ${seconds} s more. Ask for less time or open a new session.`,
    );
    this.name = "ReviewTooLongError";
  }
}

/** The caller looked at the lease before something about it changed. */
export class StaleGenerationError extends BelljarError {
  readonly code = "STALE_GENERATION";
  constructor(
    readonly leaseId: string,
    readonly expectedGeneration: number,
    readonly actualGeneration: number,
  ) {
    super(
      `Stale generation for lease ${leaseId}: expected ${expectedGeneration}, current is ${actualGeneration}`,
    );
    this.name = "StaleGenerationError";
  }
}

export class UnconfirmedProcessExitError extends BelljarError {
  readonly code = "UNCONFIRMED_PROCESS_EXIT";
  constructor(
    readonly component: string,
    readonly pid: number,
  ) {
    super(`${component} process (pid=${pid}) did not confirm exit after SIGTERM/SIGKILL`);
    this.name = "UnconfirmedProcessExitError";
  }
}

export class IncompleteCloseError extends BelljarError {
  readonly code = "INCOMPLETE_CLOSE";
  constructor(readonly causes: readonly unknown[]) {
    const why = causes.map(messageOf).join("; ");
    super(`close() failed to confirm teardown of ${causes.length} browser(s): ${why}`);
    this.name = "IncompleteCloseError";
  }
}
