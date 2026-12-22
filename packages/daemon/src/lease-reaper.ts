// SPDX-License-Identifier: Apache-2.0
import {
  type RetirementReason,
  type RetirementReceipt,
  StaleGenerationError,
  UnconfirmedProcessExitError,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";
import { archiveLeaseDownloads } from "./lease-artifacts.ts";
import { cleanupStagedExtensions } from "./lease-extensions.ts";
import { removeLeaseFilesDir } from "./lease-files.ts";
import * as Lease from "./lease-model.ts";
import { finalizeAndArchiveLeaseTraces } from "./lease-trace-store.ts";
import { DaemonHttpError } from "./ops.ts";

export interface LeaseReaperLimits {
  readonly maxConcurrentReaps: number;
  readonly maxReapQueueDepth: number;
}

/** Races `promise` against an absolute wall-clock deadline without leaking the timer. */
export async function raceDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return { timedOut: true };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const queueFullError = () => new DaemonHttpError(503, "service_unavailable", "reap_queue_full", 250);

/**
 * Owns lease teardown: synchronous revoke + egress fence, then provider.end() either inline or on a
 * bounded background queue whose admission slots stay held until the retirement is confirmed.
 */
export class LeaseReaper {
  private readonly pending = new Set<Promise<void>>();
  private readonly queue: Array<() => void> = [];
  private active = 0;

  constructor(
    private readonly ctx: Lease.LeaseContext,
    private readonly limits: LeaseReaperLimits,
  ) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  isFull(): boolean {
    return (
      this.active >= this.limits.maxConcurrentReaps && this.queue.length >= this.limits.maxReapQueueDepth
    );
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (this.isFull()) {
      return Promise.reject(queueFullError());
    }
    const run = async (): Promise<T> => {
      if (this.active >= this.limits.maxConcurrentReaps) {
        if (this.queue.length >= this.limits.maxReapQueueDepth) {
          throw queueFullError();
        }
        await new Promise<void>((resolve) => {
          this.queue.push(resolve);
        });
      }
      this.active += 1;
      try {
        return await fn();
      } finally {
        this.active = Math.max(0, this.active - 1);
        this.queue.shift()?.();
      }
    };
    const promise = run();
    const tracker = promise.then(
      () => {},
      () => {},
    );
    this.pending.add(tracker);
    void tracker.finally(() => {
      this.pending.delete(tracker);
    });
    return promise;
  }

  private async revokeAndConfirmFence(
    managed: Lease.ManagedLease,
    generation: number,
  ): Promise<RuntimeSession | undefined> {
    this.ctx.auth.revokeLeaseGrants(managed.leaseId);
    Lease.closeCdpGateways(managed, WS_CLOSE_CODES.LEASE_ENDED, "lease_ended");
    managed.opLane.close();
    managed.runtime?.removeLiveViewers();
    // Disable fill/inject/register before the fence while keeping vault redaction active until trace
    // archival finishes; then wipe secrets unconditionally.
    const secrets = this.ctx.backend.leaseSecrets;
    if (secrets?.seal) secrets.seal(managed.leaseId);
    else if (!managed.runtime?.activeTraceRecording()) secrets?.clear(managed.leaseId);

    // Await kernel-level egress fence confirmation (if async) BEFORE clearing managed.runtime
    // so any seal failure preserves the runtime handle in custody for subsequent retries!
    await this.ctx.backend.provider.revokeLease?.(managed.leaseId, generation);

    const runtime = managed.runtime;
    this.ctx.retiredEgressBytes += Lease.sumLeaseEgressBytes(managed.control);
    managed.runtime = undefined;
    managed.control = undefined;
    // Fenced, so nothing new lands: copy completed downloads out before the files dir goes.
    // Archive completed downloads into the configured ArtifactStore within a bounded deadline so a degraded
    // remote store can never stall reap slots or keep browser processes alive indefinitely.
    // An active trace is stopped and signed here too: runtime.close() only runs later, in finishReap.
    const store = this.ctx.artifactStore;
    try {
      await raceDeadline(
        Promise.all([
          archiveLeaseDownloads(store, managed, runtime),
          finalizeAndArchiveLeaseTraces(store, managed, runtime),
        ]),
        Date.now() + 10_000,
      );
    } finally {
      secrets?.clear(managed.leaseId);
    }
    removeLeaseFilesDir(managed);
    cleanupStagedExtensions(managed);
    return runtime;
  }

  /**
   * Claims the lease's teardown synchronously (so concurrent DELETEs and drain() coalesce onto one
   * provider.end()), seals it, then runs `finishReap` inline (sync) or on the bounded reap queue
   * (background, which resolves `started` with a provisional receipt once queued).
   */
  startTeardown(
    managed: Lease.ManagedLease,
    generation: number,
    reason: RetirementReason,
    background: boolean,
  ): Lease.Teardown {
    const prior = managed.state;
    if (prior.kind !== "active" && prior.kind !== "reap_failed") {
      throw new Error(`startTeardown from ${prior.kind}`);
    }
    const startedSignal = Promise.withResolvers<RetirementReceipt>();
    const confirmedSignal = Promise.withResolvers<RetirementReceipt>();
    const confirmed = confirmedSignal.promise;
    const started = background ? Promise.race([startedSignal.promise, confirmed]) : confirmed;
    const teardown: Lease.Teardown = { started, confirmed };
    const run = async (): Promise<RetirementReceipt> => {
      let runtime: RuntimeSession | undefined;
      try {
        runtime = await this.revokeAndConfirmFence(managed, generation);
      } catch (error) {
        // Grants, CDP gateways, and opLane are already closed before revokeLease; keep state
        // as `reap_failed` (reported as revoked) so retries stay allowed without lying "active".
        managed.state = {
          kind: "reap_failed",
          error: error instanceof Error ? error.message : String(error),
        };
        throw error;
      }
      // The lease is now sealed and revoked: never fall back to "active" past this point.
      if (background && this.isFull()) {
        await runtime?.close().catch(() => {});
        managed.state = { kind: "reap_failed", error: "reap_queue_full" };
        managed.readySettled = true;
        Lease.wakeWaiters(managed);
        throw queueFullError();
      }
      const provisional = background
        ? Lease.provisionalReceipt(managed.leaseId, generation, reason)
        : undefined;
      managed.state = { kind: "reaping", teardown, provisional };
      managed.readySettled = true;
      Lease.wakeWaiters(managed);
      if (!provisional) return this.finishReap(managed, generation, reason, runtime);
      const queued = this.enqueue(() => this.finishReap(managed, generation, reason, runtime));
      startedSignal.resolve(provisional);
      return queued;
    };
    run().then(confirmedSignal.resolve, confirmedSignal.reject);
    // Nobody may be awaiting a background reap; callers that do still observe the rejection.
    confirmed.catch(() => {});
    started.catch(() => {});
    managed.state = { ...prior, teardown };
    return teardown;
  }

  /** provider.end → confirm → mark reaped → journal; failures map to the same HTTP errors on every path. */
  private async finishReap(
    managed: Lease.ManagedLease,
    generation: number,
    reason: RetirementReason,
    runtime: RuntimeSession | undefined,
  ): Promise<RetirementReceipt> {
    await runtime?.close().catch(() => {});
    let receipt: RetirementReceipt;
    try {
      receipt = await this.ctx.backend.provider.end(managed.leaseId, generation, reason);
    } catch (error) {
      managed.state = { kind: "reap_failed", error: error instanceof Error ? error.message : String(error) };
      if (error instanceof StaleGenerationError) {
        throw new DaemonHttpError(409, "stale_generation", "generation_advanced_during_delete");
      }
      const unconfirmed = error instanceof UnconfirmedProcessExitError;
      throw new DaemonHttpError(503, "service_unavailable", unconfirmed ? "reap_unconfirmed" : "reap_failed");
    }
    if (!Lease.isConfirmedRetirementReceipt(receipt)) {
      const error = `unconfirmed_reap_receipt: ok=${String((receipt as { ok?: unknown }).ok)} reaping=${String(receipt.reaping)}`;
      managed.state = { kind: "reap_failed", error };
      throw new DaemonHttpError(503, "service_unavailable", "reap_unconfirmed");
    }
    await managed.readyPromise?.catch(() => {});
    managed.readySettled = true;
    const confirmed = this.ctx.retire(managed, receipt);
    Lease.wakeWaiters(managed);
    return confirmed;
  }

  /**
   * Force-retires every unreaped lease with `pool_shutdown`, joining existing teardowns. Retries one
   * extra pass when a background reap was refused for a full queue. Returns true on deadline timeout.
   */
  async forceRetireAll(deadlineMs: number): Promise<boolean> {
    for (let pass = 0; pass < 2; pass++) {
      const tasks: Promise<unknown>[] = [];
      for (const managed of this.ctx.leases.values()) {
        if (managed.state.kind === "reaped") continue;
        Lease.closeCdpGateways(managed, WS_CLOSE_CODES.SHUTDOWN, "host_draining");
        this.ctx.auth.revokeLeaseGrants(managed.leaseId);
        managed.opLane.close();
        const task =
          Lease.teardownOf(managed.state)?.confirmed ??
          this.startTeardown(managed, this.ctx.generationOf(managed), "pool_shutdown", false).confirmed;
        tasks.push(task.catch(() => {}));
      }
      if (tasks.length === 0) return false;
      const step = await raceDeadline(Promise.allSettled(tasks), deadlineMs);
      if (step.timedOut) return true;
      const retryable = [...this.ctx.leases.values()].some(
        ({ state }) => state.kind === "reap_failed" && !state.teardown && state.error === "reap_queue_full",
      );
      if (!retryable) return false;
    }
    return false;
  }

  /** Joins every background reap still in flight. Returns true on deadline timeout. */
  async joinPending(deadlineMs: number): Promise<boolean> {
    while (this.pending.size > 0) {
      const step = await raceDeadline(Promise.allSettled([...this.pending]), deadlineMs);
      if (step.timedOut) return true;
    }
    return false;
  }
}
