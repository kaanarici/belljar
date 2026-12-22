// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import {
  attachInternalReadyToken,
  ControlAuthError,
  ControlTokenStore,
  LeaseStateMachine,
  readInternalReadyToken,
  StaleGenerationError,
  UnconfirmedProcessExitError,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { QuietBrowserControl } from "./control.ts";
import * as LeaseCapacity from "./lease-capacity.ts";
import { evictRetired, leaseStatus } from "./lease-status.ts";
import { bindLeaseUse, LeaseUse } from "./lease-use.ts";

export type { LeaseRecordBase } from "./lease-capacity.ts";

const DEADLINE_RETRY_BASE_MS = 250;
const DEADLINE_RETRY_MAX_MS = 30_000;

/**
 * Lease custody core shared by `LocalLeaseProvider` and `FirecrackerLeaseProvider`: lease table,
 * scoped control tokens, single-owner attach, deadline enforcement, and coalesced retirement.
 */
export class LeaseCustody<R extends LeaseCapacity.LeaseRecordBase> {
  readonly leases = new Map<string, R>();
  readonly tokens = new ControlTokenStore();
  activeCount = 0;
  private closing = false;
  /** Deadline teardowns that are retrying: `attempt` settles with the in-flight or next attempt. */
  private readonly deadlineRetries = new Map<
    R,
    { wake: () => void; attempt: Promise<Contracts.RetirementReceipt> }
  >();

  constructor(
    private readonly retirement: LeaseCapacity.LeaseRetirement<R>,
    private readonly controlTokenTtlMs?: number,
  ) {}

  require(leaseId: string): R {
    const record = this.leases.get(leaseId);
    if (!record) {
      throw new Error(`Unknown lease: ${leaseId}`);
    }
    return record;
  }

  window(
    spec: Contracts.SessionSpec,
    requestId: string,
    deadlineMs: number,
    gate: { closed: boolean; maxConcurrent: number },
  ): LeaseCapacity.AcquireWindow {
    if (gate.closed) {
      return { ok: false, refusal: LeaseCapacity.refuseAcquire(requestId, "provider_closed") };
    }
    if (this.activeCount >= gate.maxConcurrent) {
      return {
        ok: false,
        refusal: LeaseCapacity.refuseAcquire(
          requestId,
          `max_concurrent_reached (${gate.maxConcurrent})`,
          250,
        ),
      };
    }
    const nowMs = Date.now();
    const effectiveDeadline = Math.min(spec.deadlineMs, deadlineMs);
    if (effectiveDeadline <= nowMs) {
      return { ok: false, refusal: LeaseCapacity.refuseAcquire(requestId, "deadline_already_expired") };
    }
    return { ok: true, nowMs, deadlineMs: effectiveDeadline };
  }

  newRecord(
    leaseId: string,
    spec: Contracts.SessionSpec,
    requestId: string,
    window: { nowMs: number; deadlineMs: number },
  ): LeaseCapacity.LeaseRecordBase {
    return {
      spec: { ...spec, deadlineMs: window.deadlineMs },
      requestId,
      machine: new LeaseStateMachine({
        leaseId,
        principalId: spec.principalId,
        deadlineMs: window.deadlineMs,
        nowMs: window.nowMs,
      }),
      use: new LeaseUse(),
      ownerAttaching: false,
      observerControls: new Set(),
    };
  }

  /** Registers a pending lease and arms host-side deadline enforcement so unreadied leases cannot pin capacity. */
  track(leaseId: string, record: R): Contracts.AcquireResult {
    this.leases.set(leaseId, record);
    this.activeCount += 1;
    this.armDeadline(leaseId, record);
    const snap = record.machine.snapshot();
    return {
      ok: true,
      leaseId,
      requestId: record.requestId,
      principalId: snap.principalId,
      generation: snap.generation,
      state: "pending",
      acquiredAtMs: snap.createdAtMs,
      deadlineMs: snap.deadlineMs,
    };
  }

  /** Looks again when the lease could end at the soonest; whatever used it since has moved that time. */
  private armDeadline(leaseId: string, record: R): void {
    clearTimeout(record.deadlineTimer);
    record.deadlineTimer = setTimeout(
      () => {
        record.deadlineTimer = undefined;
        const { atMs, reason } = this.dueOf(record);
        if (atMs > Date.now()) this.armDeadline(leaseId, record);
        else void this.expire(leaseId, record, reason);
      },
      Math.max(1, this.dueOf(record).atMs - Date.now()),
    );
  }

  private dueOf(record: R): { atMs: number; reason: Contracts.RetirementReason } {
    const { deadlineMs } = record.machine;
    const idleAtMs = record.use.endsAtMs();
    return idleAtMs < deadlineMs
      ? { atMs: idleAtMs, reason: "idle_expired" }
      : { atMs: deadlineMs, reason: "deadline_expired" };
  }

  /** See `LeaseProvider.endsAt`. */
  endsAt(leaseId: string): { atMs: number; reason: Contracts.RetirementReason } | undefined {
    const record = this.leases.get(leaseId);
    if (!record) return undefined;
    const { endedBy } = record.use;
    return endedBy ? { atMs: 0, reason: endedBy } : this.dueOf(record);
  }

  /** See `LeaseProvider.extendForReview`: moves the timer, the tokens and every attached control together. */
  extendForReview(
    leaseId: string,
    generation: number,
    untilMs: number,
    maxTtlMs: number = WIRE_LIMITS.MAX_TTL_MS,
  ): number {
    const record = this.require(leaseId);
    record.machine.assertGeneration(generation);
    if (record.endingPromise || record.machine.state !== "leased")
      throw new Error(`Lease ${leaseId} is in state ${record.machine.state}, cannot start a review`);
    const before = record.machine.deadlineMs;
    const deadlineMs = record.machine.extendForReview(untilMs, maxTtlMs);
    if (deadlineMs === before) return deadlineMs;
    record.spec.deadlineMs = deadlineMs;
    this.tokens.extendLease(leaseId, before, deadlineMs);
    for (const control of [record.ownerControl, ...record.observerControls]) control?.setDeadline(deadlineMs);
    this.armDeadline(leaseId, record);
    return deadlineMs;
  }

  /** Transitions to `ready` and issues the owner token bound to the rebound generation. */
  issueReady(
    lease: Contracts.PendingLease,
    record: R,
    generation: number,
    nowMs: number,
    receipt: Contracts.ReadinessReceipt,
  ): Contracts.ReadyResult {
    record.machine.transition("ready", generation, nowMs);
    record.readiness = receipt;
    const controlToken = this.tokens.issue({
      leaseId: lease.leaseId,
      generation,
      principalId: lease.principalId,
      role: "owner",
      capability: "full",
      ...(this.controlTokenTtlMs !== undefined ? { ttlMs: this.controlTokenTtlMs } : {}),
      leaseDeadlineMs: record.spec.deadlineMs,
      nowMs,
    });
    const readyLease: Contracts.ReadyLease = attachInternalReadyToken(
      {
        leaseId: lease.leaseId,
        requestId: lease.requestId,
        principalId: lease.principalId,
        generation,
        state: "ready",
        acquiredAtMs: lease.acquiredAtMs,
        readyAtMs: nowMs,
        deadlineMs: record.spec.deadlineMs,
        controlTokenHash: controlToken.tokenHash,
      },
      controlToken.token,
    );
    return { lease: readyLease, receipt, controlToken };
  }

  /**
   * Retires a lease whose `ready()` failed. Cleanup errors are swallowed only when the provider no
   * longer holds slot custody; unconfirmed exits always propagate so callers never see a fake reap.
   */
  async retireFailedReady(leaseId: string, record: R, retainsCustody: () => boolean): Promise<void> {
    if (record.endingPromise || record.machine.state === "reaped") return;
    try {
      await this.end(leaseId, record.machine.generation, "engine_crash");
    } catch (cleanupError) {
      if (cleanupError instanceof UnconfirmedProcessExitError || retainsCustody()) {
        throw cleanupError;
      }
    }
  }

  getLeaseStatus(leaseId: string): Contracts.LeaseStatus | undefined {
    return leaseStatus(this.leases.get(leaseId));
  }
  evictRetiredLeases(olderThanMs = 15 * 60_000, maxRetained = 2_048): number {
    return evictRetired(this.leases, olderThanMs, maxRetained);
  }
  issueControlToken(
    leaseId: string,
    generation: number,
    options: Contracts.IssueControlTokenOptions,
  ): Contracts.ScopedControlToken {
    const record = this.require(leaseId);
    record.machine.assertGeneration(generation);
    record.machine.assertNotExpired();
    if (record.machine.state !== "ready" && record.machine.state !== "leased") {
      throw new Error(`Lease ${leaseId} is in state ${record.machine.state}, cannot issue token`);
    }
    return this.tokens.issue({
      leaseId,
      generation,
      principalId: record.spec.principalId,
      role: options.role,
      ...(options.capability !== undefined ? { capability: options.capability } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      leaseDeadlineMs: record.spec.deadlineMs,
    });
  }

  revokeControlToken(leaseId: string, tokenIdOrHash: string): boolean {
    const revoked = this.tokens.revokeToken(leaseId, tokenIdOrHash);
    const record = this.leases.get(leaseId);
    if (!revoked || !record) return revoked;
    const matches = (control: QuietBrowserControl) =>
      control.tokenId === tokenIdOrHash || control.tokenHash === tokenIdOrHash;
    if (record.ownerControl && matches(record.ownerControl)) {
      void record.ownerControl.close();
      record.ownerControl = undefined;
    }
    for (const observer of record.observerControls) {
      if (matches(observer)) {
        void observer.close();
        record.observerControls.delete(observer);
      }
    }
    return revoked;
  }

  /**
   * Verifies the scoped token, enforces a single mutation owner (including concurrent attaches),
   * and re-checks lease state and token liveness after the async attach before publishing the control.
   */
  async attachControl(
    lease: Contracts.ReadyLease,
    capability: Contracts.ControlCapability,
    options: Contracts.ControlAttachOptions,
    bind: (record: R) => LeaseCapacity.SlotControlBinding,
  ): Promise<QuietBrowserControl> {
    const record = this.require(lease.leaseId);
    record.machine.assertGeneration(lease.generation);
    record.machine.assertNotExpired();
    if (record.machine.state !== "ready" && record.machine.state !== "leased") {
      throw new Error(`Lease ${lease.leaseId} is in state ${record.machine.state}, cannot open control`);
    }

    const verified = this.tokens.verify({
      leaseId: lease.leaseId,
      generation: lease.generation,
      principalId: lease.principalId,
      rawToken: options.token ?? readInternalReadyToken(lease),
      requestedCapability: capability,
      ...(options.role ? { requestedRole: options.role } : {}),
    });
    const isOwner = verified.role === "owner";
    if (isOwner && (record.ownerAttaching || (record.ownerControl && !record.ownerControl.isClosed))) {
      throw new ControlAuthError(
        "owner_already_attached",
        lease.leaseId,
        "a single mutation owner is already attached to this lease",
      );
    }
    if (record.machine.state === "ready") {
      record.machine.transition("leased", lease.generation);
    }
    const binding = bind(record);
    const readiness = record.readiness;
    if (!readiness) {
      throw new Error(`Lease ${lease.leaseId} has no readiness receipt`);
    }

    const notLeased = () =>
      new Error(`Lease ${lease.leaseId} is no longer leased (state=${record.machine.state})`);
    if (isOwner) record.ownerAttaching = true;
    let control: QuietBrowserControl | undefined;
    try {
      control = await QuietBrowserControl.attach({
        ...binding,
        leaseId: lease.leaseId,
        principalId: lease.principalId,
        generation: lease.generation,
        capability,
        role: verified.role,
        tokenId: verified.tokenId,
        tokenHash: verified.tokenHash,
        deadlineMs: record.spec.deadlineMs,
        egressPolicy: record.spec.egressPolicy,
        readiness,
        assertActive: () => {
          record.machine.assertGeneration(lease.generation);
          record.machine.assertNotExpired();
          this.tokens.assertActiveRecord(verified);
          if (record.machine.state !== "leased") throw notLeased();
        },
      });
      if (record.endingPromise || record.machine.state !== "leased") throw notLeased();
      this.tokens.assertActiveRecord(verified);
      bindLeaseUse(control, record.use);
      record.use.touch();
    } catch (error) {
      if (isOwner) record.ownerAttaching = false;
      await control?.close();
      throw error;
    }

    if (isOwner) {
      record.ownerControl = control;
      record.ownerAttaching = false;
    } else {
      record.observerControls.add(control);
    }
    return control;
  }

  /**
   * Fences a lease without retiring it; returns the record when the generation still matches.
   * The deadline timer stays armed so a lease whose caller never follows up with `end()` still expires.
   */
  revoke(leaseId: string, generation: number): R | undefined {
    const record = this.leases.get(leaseId);
    if (!record || record.machine.generation !== generation) return undefined;
    this.fenceAuthority(leaseId, record, generation);
    return record;
  }

  async end(
    leaseId: string,
    generation: number,
    reason: Contracts.RetirementReason,
  ): Promise<Contracts.RetirementReceipt> {
    const record = this.leases.get(leaseId);
    if (!record) {
      throw new StaleGenerationError(leaseId, generation, -1);
    }
    record.machine.assertGeneration(generation);
    if (record.machine.state === "reaped" && record.reapedReceipt) {
      return { ...record.reapedReceipt, idempotentReplay: true };
    }
    if (record.endingPromise) {
      // A caller joining a retrying deadline teardown gets the next attempt now, not the backoff.
      const retry = this.deadlineRetries.get(record);
      retry?.wake();
      return { ...(await (retry?.attempt ?? record.endingPromise)), idempotentReplay: true };
    }
    const run =
      reason === "deadline_expired" || reason === "idle_expired"
        ? this.performEndUntilReaped(leaseId, record, generation, reason)
        : this.performEnd(leaseId, record, generation, reason);
    const ending: Promise<Contracts.RetirementReceipt> = run.catch((error: unknown) => {
      if (record.endingPromise === ending) {
        record.endingPromise = undefined;
      }
      throw error;
    });
    record.endingPromise = ending;
    return ending;
  }

  /** Ends every unreaped lease for provider shutdown, collecting failures instead of short-circuiting. */
  endAll(reason: Contracts.RetirementReason, errors: unknown[]): Promise<void>[] {
    this.closing = true;
    for (const retry of this.deadlineRetries.values()) retry.wake();
    for (const record of this.leases.values()) {
      clearTimeout(record.deadlineTimer);
      record.deadlineTimer = undefined;
    }
    const tasks: Promise<void>[] = [];
    for (const [leaseId, record] of this.leases) {
      if (record.machine.state !== "reaped") {
        tasks.push(
          this.end(leaseId, record.machine.generation, reason).then(
            () => {},
            (error: unknown) => {
              errors.push(error);
            },
          ),
        );
      }
    }
    return tasks;
  }

  /** Retires an expired lease; if it joined a client `end()` that failed, it takes over the teardown. */
  private async expire(leaseId: string, record: R, reason: Contracts.RetirementReason): Promise<void> {
    while (!this.closing && record.machine.state !== "reaped" && this.leases.get(leaseId) === record) {
      try {
        await this.end(leaseId, record.machine.generation, reason);
        return;
      } catch {
        // A joined client end() failed; loop to start a retrying deadline teardown.
      }
    }
  }

  /**
   * Deadline teardown has no caller to retry it, so a failed release backs off and retries until the
   * lease is reaped; it gives up only on provider shutdown, which reports the error through `endAll`.
   */
  private async performEndUntilReaped(
    leaseId: string,
    record: R,
    generation: number,
    reason: Contracts.RetirementReason,
  ): Promise<Contracts.RetirementReceipt> {
    const settle = () => {
      const next = Promise.withResolvers<Contracts.RetirementReceipt>();
      next.promise.catch(() => {});
      return next;
    };
    let next = settle();
    const retry = { wake: () => {}, attempt: next.promise };
    this.deadlineRetries.set(record, retry);
    try {
      for (let attempt = 0; ; attempt++) {
        const run = this.performEnd(leaseId, record, generation, reason);
        run.then(next.resolve, next.reject);
        try {
          return await run;
        } catch (error) {
          if (this.closing || this.leases.get(leaseId) !== record) throw error;
        }
        next = settle();
        retry.attempt = next.promise;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(
            resolve,
            Math.min(DEADLINE_RETRY_MAX_MS, DEADLINE_RETRY_BASE_MS * 2 ** attempt),
          );
          retry.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        retry.wake = () => {};
      }
    } finally {
      this.deadlineRetries.delete(record);
    }
  }

  private fenceAuthority(leaseId: string, record: R, generation: number): void {
    record.workerAutoAttachOff?.();
    record.workerAutoAttachOff = undefined;
    this.tokens.revokeLease(leaseId);
    record.machine.revoke(generation);
    record.ownerAttaching = false;
  }

  private async performEnd(
    leaseId: string,
    record: R,
    generation: number,
    reason: Contracts.RetirementReason,
  ): Promise<Contracts.RetirementReceipt> {
    record.use.endedBy = reason;
    this.fenceAuthority(leaseId, record, generation);
    await this.retirement.fence(record, leaseId, reason);

    const trace = record.ownerControl?.flightTrace();
    if (record.ownerControl) {
      await record.ownerControl.close();
      record.ownerControl = undefined;
    }
    for (const observer of [...record.observerControls]) {
      await observer.close();
      record.observerControls.delete(observer);
    }

    const reapedPid = await this.retirement.release(record, reason);
    this.activeCount = Math.max(0, this.activeCount - 1);

    const outcome: Contracts.TerminalOutcome =
      reason === "deadline_expired" || reason === "idle_expired"
        ? "lease_expired"
        : reason === "egress_violation"
          ? "egress_refused"
          : (trace?.terminalOutcome ?? "ok");
    const receipt = record.machine.reap(generation, reason, outcome, reapedPid);
    clearTimeout(record.deadlineTimer);
    record.deadlineTimer = undefined;
    const fullReceipt: Contracts.RetirementReceipt = {
      ...receipt,
      ...(trace ? { trace: { ...trace, endedAtMs: receipt.reapedAtMs, terminalOutcome: outcome } } : {}),
    };
    record.reapedReceipt = fullReceipt;
    return fullReceipt;
  }
}
