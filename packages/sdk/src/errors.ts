// SPDX-License-Identifier: Apache-2.0
import { BelljarError, type RetirementReason } from "@belljar/contracts";

/** Why a session stopped: its retirement reason, or `gate_ended` when an `onGate` hook returned `end()`. */
export type SessionClosedReason = RetirementReason | "gate_ended";

/**
 * The server did not confirm that these ended, so they may stay open until their time is up. The client still
 * holds them: `close()` tries again.
 */
export class SessionsLeftOpenError extends BelljarError {
  readonly code = "sessions_left_open";

  /** `leaseIds` has `undefined` for one that was asked for and never confirmed. */
  constructor(
    readonly leaseIds: readonly (string | undefined)[],
    readonly errors: readonly unknown[],
    /** Its address, when it did not answer. */
    server?: string,
  ) {
    const names = leaseIds.map((id) => id ?? "one never confirmed").join(", ");
    const where = server
      ? `The Belljar server at ${server} does not answer, so nobody can say whether they ended. `
      : "";
    super(`${where}${leaseIds.length} session(s) may still be open on the server: ${names}`, {
      retryable: true,
      cause: errors[0],
    });
    this.name = "SessionsLeftOpenError";
  }
}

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

/** Nobody listens at the address of the server. */
export class ServerUnreachableError extends BelljarError {
  readonly code = "endpoint_unavailable";
  constructor(server: string, cause: unknown, { hasEnded = false } = {}) {
    const what = hasEnded
      ? "is gone, so this session ended. Open a new one"
      : "does not answer. Check that it runs there, then try again";
    super(`The Belljar server at ${server} ${what}`, { retryable: !hasEnded, cause });
    this.name = "ServerUnreachableError";
  }
}
