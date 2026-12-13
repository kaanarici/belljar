// SPDX-License-Identifier: Apache-2.0
import {
  type AcquireResult,
  attachInternalReadyToken,
  type CapacityV1,
  type ControlAttachOptions,
  ControlAuthError,
  type ControlCapability,
  ControlTokenStore,
  type HostAdmissionSnapshot,
  type IssueControlTokenOptions,
  LeaseStateMachine,
  type LeaseStatus,
  type PendingLease,
  type ReadinessReceipt,
  type ReadyLease,
  type ReadyResult,
  type RetirementReason,
  type RetirementReceipt,
  readInternalReadyToken,
  type ScopedControlToken,
  type SessionSpec,
  StaleGenerationError,
  sanitizeRetirementReceipt,
  type TerminalOutcome,
  UnconfirmedProcessExitError,
} from "@belljar/contracts";
import { QuietBrowserControl, type QuietBrowserControlOptions } from "./control.ts";

/** Lease bookkeeping shared by every provider; slot custody fields live on the provider's extension. */
export interface LeaseRecordBase {
  readonly spec: SessionSpec;
  readonly requestId: string;
  readonly machine: LeaseStateMachine;
  readiness?: ReadinessReceipt;
  ownerControl?: QuietBrowserControl;
  ownerAttaching: boolean;
  observerControls: Set<QuietBrowserControl>;
  workerAutoAttachOff?: () => void;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  endingPromise?: Promise<RetirementReceipt>;
  reapedReceipt?: RetirementReceipt;
}

/** Slot-specific CDP wiring a provider hands to `QuietBrowserControl.attach`. */
export type SlotControlBinding = Pick<
  QuietBrowserControlOptions,
  | "cdp"
  | "sessionId"
  | "broker"
  | "preEnabled"
  | "initialMainFrameId"
  | "userAgent"
  | "renderProfile"
  | "identity"
  | "secretVault"
  | "onExfilAttempt"
>;

export interface LeaseRetirement<R extends LeaseRecordBase> {
  /** Runs after tokens and the state machine are revoked, before controls close. */
  fence(record: R, leaseId: string, reason: RetirementReason): void | Promise<void>;
  /**
   * Destroys or retains the slot and releases admission, returning the reaped pid.
   * Must keep slot references on failure so a retried `end()` still owns the teardown.
   */
  release(record: R, reason: RetirementReason): Promise<number | undefined>;
}

export type AcquireWindow =
  | { readonly ok: false; readonly refusal: AcquireResult }
  | { readonly ok: true; readonly nowMs: number; readonly deadlineMs: number };

export function refuseAcquire(requestId: string, reason: string, retryAfterMs?: number): AcquireResult {
  return {
    ok: false,
    outcome: "capacity_refused",
    requestId,
    reason,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function capacityFromAdmission(
  snap: HostAdmissionSnapshot,
  fields: Pick<
    CapacityV1,
    "nodeId" | "bootId" | "state" | "engineDigest" | "isolation" | "renderModes" | "warmSlots"
  > & { maxConcurrent: number },
): CapacityV1 {
  const { maxConcurrent, ...rest } = fields;
  return {
    ...rest,
    sampledAtMs: Date.now(),
    activeSlots: snap.slots.active,
    maxActiveSlots: snap.config.maxActiveSlots ?? maxConcurrent,
    freeMemoryMiB: snap.usage.availableMemoryMiB,
    freeCores: snap.usage.availableCores,
    coldCost: {
      memoryMiB: snap.config.perLeaseActiveMemoryMiB,
      cores: snap.config.perLeaseActiveCores,
    },
    warmPromotionCost: {
      memoryMiB: Math.max(0, snap.config.perLeaseActiveMemoryMiB - snap.config.perLeaseWarmMemoryMiB),
      cores: Math.max(
        0,
        Number((snap.config.perLeaseActiveCores - snap.config.perLeaseWarmCores).toFixed(4)),
      ),
    },
    egressCapabilities: { readOnly: true, allowLoopbackOrigins: true },
  };
}

/** Coalesces concurrent teardowns of one slot; a failed attempt clears the cache so a retry re-runs it. */
export function singleFlightTeardown<T>(
  holder: { destroyPromise?: Promise<T> },
  run: () => Promise<T>,
): Promise<T> {
  if (holder.destroyPromise) return holder.destroyPromise;
  const tracked: Promise<T> = run().catch((error: unknown) => {
    if (holder.destroyPromise === tracked) {
      holder.destroyPromise = undefined;
    }
    throw error;
  });
  holder.destroyPromise = tracked;
  return tracked;
}

const DEADLINE_RETRY_BASE_MS = 250;
const DEADLINE_RETRY_MAX_MS = 30_000;

/**
 * Lease custody core shared by `LocalLeaseProvider` and `FirecrackerLeaseProvider`: lease table,
 * scoped control tokens, single-owner attach, deadline enforcement, and coalesced retirement.
 */
export class LeaseCustody<R extends LeaseRecordBase> {
  readonly leases = new Map<string, R>();
  readonly tokens = new ControlTokenStore();
  activeCount = 0;
  private closing = false;
  /** Deadline teardowns that are retrying: `attempt` settles with the in-flight or next attempt. */
  private readonly deadlineRetries = new Map<R, { wake: () => void; attempt: Promise<RetirementReceipt> }>();

  constructor(
    private readonly retirement: LeaseRetirement<R>,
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
    spec: SessionSpec,
    requestId: string,
    deadlineMs: number,
    gate: { closed: boolean; maxConcurrent: number },
  ): AcquireWindow {
    if (gate.closed) {
      return { ok: false, refusal: refuseAcquire(requestId, "provider_closed") };
    }
    if (this.activeCount >= gate.maxConcurrent) {
      return {
        ok: false,
        refusal: refuseAcquire(requestId, `max_concurrent_reached (${gate.maxConcurrent})`, 250),
      };
    }
    const nowMs = Date.now();
    const effectiveDeadline = Math.min(spec.deadlineMs, deadlineMs);
    if (effectiveDeadline <= nowMs) {
      return { ok: false, refusal: refuseAcquire(requestId, "deadline_already_expired") };
    }
    return { ok: true, nowMs, deadlineMs: effectiveDeadline };
  }

  newRecord(
    leaseId: string,
    spec: SessionSpec,
    requestId: string,
    window: { nowMs: number; deadlineMs: number },
  ): LeaseRecordBase {
    return {
      spec: { ...spec, deadlineMs: window.deadlineMs },
      requestId,
      machine: new LeaseStateMachine({
        leaseId,
        principalId: spec.principalId,
        deadlineMs: window.deadlineMs,
        nowMs: window.nowMs,
      }),
      ownerAttaching: false,
      observerControls: new Set(),
    };
  }

  /** Registers a pending lease and arms host-side deadline enforcement so unreadied leases cannot pin capacity. */
  track(leaseId: string, record: R): AcquireResult {
    this.leases.set(leaseId, record);
    this.activeCount += 1;
    const snap = record.machine.snapshot();
    record.deadlineTimer = setTimeout(
      () => {
        record.deadlineTimer = undefined;
        void this.expire(leaseId, record);
      },
      Math.max(1, snap.deadlineMs - snap.createdAtMs),
    );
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

  /** Transitions to `ready` and issues the owner token bound to the rebound generation. */
  issueReady(
    lease: PendingLease,
    record: R,
    generation: number,
    nowMs: number,
    receipt: ReadinessReceipt,
  ): ReadyResult {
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
    const readyLease: ReadyLease = attachInternalReadyToken(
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

  getLeaseStatus(leaseId: string): LeaseStatus | undefined {
    const record = this.leases.get(leaseId);
    if (!record) return undefined;
    const snap = record.machine.snapshot();
    const status: LeaseStatus = {
      leaseId: snap.leaseId,
      generation: snap.generation,
      state: snap.state,
      deadlineMs: snap.deadlineMs,
    };
    if ((snap.state === "ready" || snap.state === "leased") && record.readiness) {
      status.ready = {
        lease: {
          leaseId: snap.leaseId,
          requestId: record.requestId,
          principalId: record.spec.principalId,
          generation: snap.generation,
          state: snap.state,
          acquiredAtMs: snap.createdAtMs,
          readyAtMs: record.readiness.reboundAtMs,
          deadlineMs: snap.deadlineMs,
        },
        receipt: record.readiness,
      };
    }
    if (record.reapedReceipt) {
      status.retirement = sanitizeRetirementReceipt(record.reapedReceipt);
    }
    return status;
  }

  evictRetiredLeases(olderThanMs = 15 * 60_000, maxRetained = 2_048): number {
    const cutoff = Date.now() - Math.max(0, olderThanMs);
    const retired: Array<{ leaseId: string; reapedAtMs: number }> = [];
    for (const [leaseId, record] of this.leases) {
      if (record.machine.state === "reaped" && record.reapedReceipt) {
        retired.push({ leaseId, reapedAtMs: record.reapedReceipt.reapedAtMs });
      }
    }
    retired.sort((a, b) => a.reapedAtMs - b.reapedAtMs);
    let evicted = 0;
    for (const entry of retired) {
      if (entry.reapedAtMs < cutoff || retired.length - evicted > maxRetained) {
        this.leases.delete(entry.leaseId);
        evicted += 1;
      }
    }
    return evicted;
  }

  issueControlToken(
    leaseId: string,
    generation: number,
    options: IssueControlTokenOptions,
  ): ScopedControlToken {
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
    lease: ReadyLease,
    capability: ControlCapability,
    options: ControlAttachOptions,
    bind: (record: R) => SlotControlBinding,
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

  async end(leaseId: string, generation: number, reason: RetirementReason): Promise<RetirementReceipt> {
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
      reason === "deadline_expired"
        ? this.performEndUntilReaped(leaseId, record, generation, reason)
        : this.performEnd(leaseId, record, generation, reason);
    const ending: Promise<RetirementReceipt> = run.catch((error: unknown) => {
      if (record.endingPromise === ending) {
        record.endingPromise = undefined;
      }
      throw error;
    });
    record.endingPromise = ending;
    return ending;
  }

  /** Ends every unreaped lease for provider shutdown, collecting failures instead of short-circuiting. */
  endAll(reason: RetirementReason, errors: unknown[]): Promise<void>[] {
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
  private async expire(leaseId: string, record: R): Promise<void> {
    while (!this.closing && record.machine.state !== "reaped" && this.leases.get(leaseId) === record) {
      try {
        await this.end(leaseId, record.machine.generation, "deadline_expired");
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
    reason: RetirementReason,
  ): Promise<RetirementReceipt> {
    const settle = () => {
      const next = Promise.withResolvers<RetirementReceipt>();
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
    reason: RetirementReason,
  ): Promise<RetirementReceipt> {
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

    const outcome: TerminalOutcome =
      reason === "deadline_expired"
        ? "lease_expired"
        : reason === "egress_violation"
          ? "egress_refused"
          : (trace?.terminalOutcome ?? "ok");
    const receipt = record.machine.reap(generation, reason, outcome, reapedPid);
    clearTimeout(record.deadlineTimer);
    record.deadlineTimer = undefined;
    const fullReceipt: RetirementReceipt = {
      ...receipt,
      ...(trace ? { trace: { ...trace, endedAtMs: receipt.reapedAtMs, terminalOutcome: outcome } } : {}),
    };
    record.reapedReceipt = fullReceipt;
    return fullReceipt;
  }
}
