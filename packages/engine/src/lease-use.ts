// SPDX-License-Identifier: Apache-2.0
// When a lease was last used, so one that nobody uses gives its place back long before its deadline.
import { type BrowserControl, type RetirementReason, WIRE_LIMITS } from "@belljar/contracts";

/** `BELLJAR_TEST_SESSION_IDLE_MS` is test-only: a shorter wait, also for daemons and owners a test starts. */
const sessionIdleMs = (): number =>
  Number(process.env.BELLJAR_TEST_SESSION_IDLE_MS) || WIRE_LIMITS.SESSION_IDLE_MS;

export class LeaseUse {
  #lastMs = Date.now();
  readonly #holds = new Set<{ readonly untilMs: number }>();
  /** Why the lease ended, once it has. */
  endedBy?: RetirementReason;

  constructor(private readonly idleMs: number = sessionIdleMs()) {}

  touch(): void {
    this.#lastMs = Math.max(this.#lastMs, Date.now());
  }

  /** In use until the returned call, or `untilMs`, whichever comes first: a driver, a viewer, a running call, a review. */
  hold(untilMs = Number.POSITIVE_INFINITY): () => void {
    const held = { untilMs };
    this.touch();
    this.#holds.add(held);
    return () => {
      if (this.#holds.delete(held)) this.#lastMs = Math.max(this.#lastMs, Math.min(Date.now(), untilMs));
    };
  }

  /** When the lease ends if whoever uses it now stops now: never later than it can turn out to be. */
  endsAtMs(nowMs = Date.now()): number {
    for (const held of this.#holds) {
      this.#lastMs = Math.max(this.#lastMs, Math.min(nowMs, held.untilMs));
      if (held.untilMs <= nowMs) this.#holds.delete(held);
    }
    return this.#lastMs + this.idleMs;
  }
}

const uses = new WeakMap<BrowserControl, LeaseUse>();

export function bindLeaseUse(control: BrowserControl, use: LeaseUse): void {
  uses.set(control, use);
}

/** The use of the lease behind `control`. A remote control has none here: its server keeps it. */
export function leaseUse(control: BrowserControl): LeaseUse {
  const known = uses.get(control);
  if (known) return known;
  const use = new LeaseUse(Number.POSITIVE_INFINITY);
  uses.set(control, use);
  return use;
}
