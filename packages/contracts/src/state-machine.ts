import { BelljarError } from "./errors.ts";
import { WIRE_LIMITS } from "./http-types.ts";
import type { LeaseState, RetirementReason, RetirementReceipt, TerminalOutcome } from "./types.ts";

export class StaleGenerationError extends BelljarError {
  readonly code = "STALE_GENERATION";
  readonly leaseId: string;
  readonly expectedGeneration: number;
  readonly actualGeneration: number;

  constructor(leaseId: string, expectedGeneration: number, actualGeneration: number) {
    super(
      `Stale generation for lease ${leaseId}: expected ${expectedGeneration}, current is ${actualGeneration}`,
    );
    this.name = "StaleGenerationError";
    this.leaseId = leaseId;
    this.expectedGeneration = expectedGeneration;
    this.actualGeneration = actualGeneration;
  }
}

export class InvalidLeaseTransitionError extends BelljarError {
  readonly code = "INVALID_LEASE_TRANSITION";
  readonly leaseId: string;
  readonly from: LeaseState;
  readonly to: LeaseState;

  constructor(leaseId: string, from: LeaseState, to: LeaseState) {
    super(`Invalid lease transition for ${leaseId}: ${from} -> ${to}`);
    this.name = "InvalidLeaseTransitionError";
    this.leaseId = leaseId;
    this.from = from;
    this.to = to;
  }
}

/** `86_460_000` as "24 hours and 1 minute". */
export function durationText(ms: number): string {
  const s = Math.round(ms / 1_000);
  const parts = [
    [Math.floor(s / 3_600), "hour"],
    [Math.floor(s / 60) % 60, "minute"],
    [s % 60, "second"],
  ] as const;
  return parts.flatMap(([n, unit]) => (n > 0 ? [`${n} ${unit}${n === 1 ? "" : "s"}`] : [])).join(" and ");
}

/** Why no session can last `ttlMs`, or undefined when one can. */
export function sessionTooLong(ttlMs: number, maxTtlMs: number = WIRE_LIMITS.MAX_TTL_MS): string | undefined {
  if (ttlMs <= maxTtlMs) return undefined;
  return `A session can last at most ${durationText(maxTtlMs)} (ttlMs ${maxTtlMs}); ${ttlMs} was asked for.`;
}

/** What to tell a caller whose session its own clock ended, or undefined when something else did. */
export function expiryMessage(reason: string | undefined): string | undefined {
  if (reason === "idle_expired")
    return `This session ended because nobody used it for ${durationText(WIRE_LIMITS.SESSION_IDLE_MS)}. Open a new one.`;
  if (reason === "deadline_expired")
    return `This session reached the end of its time. Open a new one, for up to ${durationText(WIRE_LIMITS.MAX_TTL_MS)} with ttlMs.`;
  return undefined;
}

export class LeaseExpiredError extends BelljarError {
  readonly code = "LEASE_EXPIRED";
  readonly leaseId: string;
  readonly deadlineMs: number;
  /** `idle_expired` or `deadline_expired` when the server said which. */
  readonly reason?: string;

  constructor(leaseId: string, deadlineMs: number, reason?: string) {
    super(expiryMessage(reason) ?? `Lease ${leaseId} expired at ${deadlineMs}`);
    this.name = "LeaseExpiredError";
    this.leaseId = leaseId;
    this.deadlineMs = deadlineMs;
    if (reason !== undefined) this.reason = reason;
  }
}

/** A review was asked to last longer than its session may. */
export class ReviewTooLongError extends BelljarError {
  readonly code = "REVIEW_TOO_LONG";
  readonly reason = "review_exceeds_session_limit";

  constructor(maxSessionMs: number, leftMs: number) {
    super(
      `This review does not fit: a review can keep a session for at most ${durationText(maxSessionMs)} and this one can go on for ${Math.max(0, Math.floor(leftMs / 1000))} s more. Ask for less time or open a new session.`,
    );
    this.name = "ReviewTooLongError";
  }
}

const ALLOWED_TRANSITIONS: Record<LeaseState, readonly LeaseState[]> = {
  pending: ["allocated", "revoked"],
  allocated: ["rebinding", "revoked"],
  rebinding: ["ready", "revoked"],
  ready: ["leased", "revoked"],
  leased: ["revoked"],
  revoked: ["reaped"],
  reaped: [],
};

export interface LeaseSnapshot {
  leaseId: string;
  principalId: string;
  generation: number;
  state: LeaseState;
  deadlineMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  retirementReceipt?: RetirementReceipt;
}

export class LeaseStateMachine {
  readonly leaseId: string;
  readonly principalId: string;
  readonly createdAtMs: number;

  private _deadlineMs: number;
  private _generation: number;
  private _state: LeaseState = "pending";
  private _updatedAtMs: number;
  private _revokedAtMs?: number;
  private _retirement?: RetirementReceipt;

  constructor(options: {
    leaseId: string;
    principalId: string;
    deadlineMs: number;
    initialGeneration?: number;
    nowMs?: number;
  }) {
    const now = options.nowMs ?? Date.now();
    this.leaseId = options.leaseId;
    this.principalId = options.principalId;
    this._deadlineMs = options.deadlineMs;
    this.createdAtMs = now;
    this._updatedAtMs = now;
    this._generation = options.initialGeneration ?? 1;
  }

  get deadlineMs(): number {
    return this._deadlineMs;
  }

  /**
   * Keeps the lease until `untilMs` for a person's review; never shortens it. Refuses when that would make
   * the lease outlive `maxTtlMs` from its start (`MAX_REVIEWED_SESSION_MS` when no lower limit is set).
   */
  extendForReview(untilMs: number, maxTtlMs: number): number {
    this.assertNotExpired();
    const most = maxTtlMs < WIRE_LIMITS.MAX_TTL_MS ? maxTtlMs : WIRE_LIMITS.MAX_REVIEWED_SESSION_MS;
    const latest = this.createdAtMs + most;
    if (untilMs > this._deadlineMs) {
      if (untilMs > latest) throw new ReviewTooLongError(most, latest - Date.now());
      this._deadlineMs = untilMs;
    }
    return this._deadlineMs;
  }

  get generation(): number {
    return this._generation;
  }

  get state(): LeaseState {
    return this._state;
  }

  snapshot(): LeaseSnapshot {
    return {
      leaseId: this.leaseId,
      principalId: this.principalId,
      generation: this._generation,
      state: this._state,
      deadlineMs: this.deadlineMs,
      createdAtMs: this.createdAtMs,
      updatedAtMs: this._updatedAtMs,
      ...(this._retirement ? { retirementReceipt: this._retirement } : {}),
    };
  }

  assertGeneration(generation: number): void {
    if (generation !== this._generation) {
      throw new StaleGenerationError(this.leaseId, generation, this._generation);
    }
  }

  assertNotExpired(nowMs = Date.now()): void {
    if (nowMs > this.deadlineMs) {
      throw new LeaseExpiredError(this.leaseId, this.deadlineMs);
    }
  }

  transition(next: LeaseState, expectedGeneration: number, nowMs = Date.now()): number {
    this.assertGeneration(expectedGeneration);
    if (next !== "revoked" && next !== "reaped") {
      this.assertNotExpired(nowMs);
    }
    const allowed = ALLOWED_TRANSITIONS[this._state];
    if (!allowed.includes(next)) {
      throw new InvalidLeaseTransitionError(this.leaseId, this._state, next);
    }
    if (next === "rebinding") {
      this._generation += 1;
    }
    this._state = next;
    this._updatedAtMs = nowMs;
    if (next === "revoked") {
      this._revokedAtMs = nowMs;
    }
    return this._generation;
  }

  revoke(expectedGeneration: number, nowMs = Date.now()): void {
    this.assertGeneration(expectedGeneration);
    if (this._state === "revoked" || this._state === "reaped") {
      return;
    }
    this.transition("revoked", expectedGeneration, nowMs);
  }

  reap(
    expectedGeneration: number,
    reason: RetirementReason,
    outcome: TerminalOutcome,
    reapedPid?: number,
    nowMs = Date.now(),
  ): RetirementReceipt {
    this.assertGeneration(expectedGeneration);
    if (this._state === "reaped" && this._retirement) {
      return { ...this._retirement, idempotentReplay: true };
    }
    if (this._state !== "revoked") {
      this.transition("revoked", expectedGeneration, nowMs);
    }
    this.transition("reaped", expectedGeneration, nowMs);
    const receipt: RetirementReceipt = {
      leaseId: this.leaseId,
      generation: this._generation,
      reason,
      outcome,
      revokedAtMs: this._revokedAtMs ?? nowMs,
      reapedAtMs: nowMs,
      ...(reapedPid !== undefined ? { reapedPid } : {}),
      idempotentReplay: false,
    };
    this._retirement = receipt;
    return receipt;
  }
}
