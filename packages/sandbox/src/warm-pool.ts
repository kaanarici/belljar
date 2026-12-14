// SPDX-License-Identifier: Apache-2.0
import type { HostAdmissionController } from "@belljar/contracts";
import { guestUserAgent } from "./lease-binding.ts";
import type { SignedCohortManifest } from "./manifest.ts";
import type { MicroVmHost, MicroVmSlot, OrphanedVmCleanup } from "./microvm.ts";
import { type PrewarmAssetsOptions, type PrewarmAssetsResult, prewarmSandboxAssets } from "./prewarm.ts";
import { type FirecrackerBootStrategy, settle } from "./provider-types.ts";

const DEFAULT_EMPTY_REFILL_QUIET_MS = 100;
const DEFAULT_PARTIAL_REFILL_QUIET_MS = 500;

export interface WarmPoolDeps {
  readonly vms: MicroVmHost;
  readonly admission: HostAdmissionController;
  readonly manifest: SignedCohortManifest;
  readonly bootStrategy: FirecrackerBootStrategy;
  readonly size: number;
  readonly autoRefill: boolean;
  readonly prewarmPageCache: boolean;
  readonly prewarmOptions?: PrewarmAssetsOptions;
  /** Quiet delay before a background refill boots VMs (adaptive default: 100 ms when empty, 500 ms when partially stocked). */
  readonly refillQuietMs?: number;
  readonly verifyCohort: () => void;
  readonly isClosing: () => boolean;
}

/** Sealed, unbound microVMs booted ahead of demand, plus the single-flight refill that keeps them topped up. */
export class WarmPool {
  readonly size: number;
  private readonly slots: MicroVmSlot[] = [];
  private readonly inFlightWarmups = new Set<Promise<void>>();
  private inFlightWarmBootCount = 0;
  private refillInFlight: Promise<void> | null = null;
  private refillPending = false;
  private pageCachePrewarmPromise: Promise<PrewarmAssetsResult> | null = null;
  private disabled = false;
  private wakeQuiet: (() => void) | undefined;
  private accelerateQuiet: (() => void) | undefined;

  constructor(private readonly deps: WarmPoolDeps) {
    this.size = deps.size;
  }

  /** Every non-cold boot strategy keeps warm VMs. */
  get enabled(): boolean {
    return this.deps.bootStrategy !== "cold_vm";
  }

  get count(): number {
    return this.slots.length;
  }

  peek(): MicroVmSlot | undefined {
    return this.enabled ? this.slots[0] : undefined;
  }

  take(): MicroVmSlot | undefined {
    if (!this.enabled) return undefined;
    const slot = this.slots.shift();
    if (slot && this.slots.length === 0) {
      this.accelerateQuiet?.();
    }
    return slot;
  }

  /** Puts an untouched warm VM back at the front of the pool. */
  restore(slot: MicroVmSlot): void {
    this.slots.unshift(slot);
  }

  stop(): void {
    this.disabled = true;
    this.refillPending = false;
    this.accelerateQuiet = undefined;
    this.wakeQuiet?.();
  }

  private quietDelayMs(): number {
    if (this.deps.refillQuietMs !== undefined) {
      return this.deps.refillQuietMs;
    }
    return this.slots.length === 0 ? DEFAULT_EMPTY_REFILL_QUIET_MS : DEFAULT_PARTIAL_REFILL_QUIET_MS;
  }

  /** Waits out the refill quiet delay; `stop()` cuts it short and empty-pool pressure accelerates adaptive waits. */
  private quiet(): Promise<void> {
    const ms = this.quietDelayMs();
    if (ms <= 0) return Promise.resolve();
    const adaptiveLongWindow = this.deps.refillQuietMs === undefined && ms > DEFAULT_EMPTY_REFILL_QUIET_MS;
    const startedAt = performance.now();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const wake = () => {
        clearTimeout(timer);
        if (this.wakeQuiet === wake) this.wakeQuiet = undefined;
        if (this.accelerateQuiet === accelerate) this.accelerateQuiet = undefined;
        resolve();
      };
      const accelerate = () => {
        if (this.accelerateQuiet !== accelerate) return;
        this.accelerateQuiet = undefined;
        clearTimeout(timer);
        const remaining = DEFAULT_EMPTY_REFILL_QUIET_MS - (performance.now() - startedAt);
        if (remaining <= 0) {
          wake();
          return;
        }
        timer = setTimeout(wake, remaining);
        timer.unref?.();
      };
      timer = setTimeout(wake, ms);
      timer.unref?.();
      this.wakeQuiet = wake;
      if (adaptiveLongWindow) {
        this.accelerateQuiet = accelerate;
      }
    });
  }

  /** Warmups and refills still running. */
  pending(): Promise<unknown>[] {
    return [...this.inFlightWarmups, ...(this.refillInFlight ? [this.refillInFlight] : [])];
  }

  /** Destroys every warm VM; a VM whose teardown fails stays pooled and its error lands in `errors`. */
  destroyAll(errors: unknown[]): Promise<void>[] {
    return [...this.slots].map((warm) =>
      this.deps.vms.destroySlot(warm).then(
        () => {
          const idx = this.slots.indexOf(warm);
          if (idx !== -1) this.slots.splice(idx, 1);
          if (warm.admissionSlotId) this.deps.admission.releaseSlot(warm.admissionSlotId);
        },
        (err) => {
          errors.push(err);
        },
      ),
    );
  }

  /**
   * Prewarms cohort artifacts (`vmlinux`, `rootfs.ext4`, optional snapshot files) into
   * the host OS page cache using `MADV_POPULATE_READ` (via `prewarm-cache` when available)
   * or bounded chunked JS reads as fallback.
   */
  async prewarm(options?: PrewarmAssetsOptions): Promise<PrewarmAssetsResult> {
    const { kernelPath, rootfsPath, snapshotStatePath, snapshotMemPath } = this.deps.manifest.payload;
    const paths = [kernelPath, rootfsPath, snapshotStatePath, snapshotMemPath].filter(
      (path): path is string => Boolean(path),
    );
    return prewarmSandboxAssets(paths, { ...this.deps.prewarmOptions, ...options });
  }

  ensurePageCachePrewarmed(): Promise<PrewarmAssetsResult> {
    if (!this.pageCachePrewarmPromise) {
      this.pageCachePrewarmPromise = this.prewarm().catch((err) => {
        this.pageCachePrewarmPromise = null;
        throw err;
      });
    }
    return this.pageCachePrewarmPromise;
  }

  /** Closing or `stop()`ped: no new warm VMs are booted. */
  get stopped(): boolean {
    return this.disabled || this.deps.isClosing();
  }

  /**
   * Single-flight background warm-pool replenishment.
   * Coalesces concurrent triggers and exits immediately when stopRefill() or close() is called.
   */
  scheduleRefill(): void {
    if (!this.deps.autoRefill || this.stopped || !this.enabled || this.size <= 0) {
      return;
    }
    if (this.slots.length + this.inFlightWarmBootCount >= this.size) {
      return;
    }
    if (this.refillInFlight) {
      this.refillPending = true;
      return;
    }
    let run: Promise<void> | undefined;
    run = (async () => {
      try {
        do {
          this.refillPending = false;
          await this.quiet();
          if (this.stopped) break;
          await this.warmup(this.size);
        } while (this.refillPending && !this.stopped && this.slots.length < this.size);
      } catch {
        // Background refill errors are non-fatal; next acquire/end or cold fallback will recover.
      } finally {
        if (this.refillInFlight === run) {
          this.refillInFlight = null;
        }
      }
    })();
    this.refillInFlight = run;
  }

  async warmup(count = this.size): Promise<void> {
    if (this.stopped || count <= 0) return;
    this.deps.verifyCohort();
    const task = (async () => {
      if (this.deps.prewarmPageCache) {
        await this.ensurePageCachePrewarmed();
      }
      if (this.stopped) return;
      const needed = Math.max(0, count - (this.slots.length + this.inFlightWarmBootCount));
      if (needed <= 0) return;
      const lanes = Math.max(1, Math.min(needed, this.deps.admission.maxConcurrentRefills || 1));
      let firstError: unknown;
      let hasError = false;
      const runLane = async (): Promise<void> => {
        while (!hasError && !this.stopped && this.slots.length + this.inFlightWarmBootCount < count) {
          const adm = this.deps.admission.tryAdmitWarmRefill();
          if (!adm.admitted || !adm.slotId) {
            break;
          }
          try {
            await this.bootWarmSlot(adm.slotId);
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
            }
            break;
          }
        }
      };
      await Promise.all(Array.from({ length: lanes }, () => runLane()));
      if (hasError) {
        throw firstError;
      }
    })();
    this.inFlightWarmups.add(task);
    try {
      await task;
    } finally {
      this.inFlightWarmups.delete(task);
    }
  }

  private async bootWarmSlot(admissionSlotId: string): Promise<void> {
    this.inFlightWarmBootCount += 1;
    let retainedOrphan: OrphanedVmCleanup | undefined;
    try {
      const slot = await this.deps.vms.boot(this.deps.bootStrategy, Date.now() + 15_000, {
        admissionSlotId,
        warmPool: true,
        onUnreaped: (cleanup) => {
          retainedOrphan = cleanup;
          this.deps.vms.unreapedCleanups.add(cleanup);
        },
      });
      slot.admissionSlotId = admissionSlotId;
      const prewarm = await settle(this.prewarmPoolVm(slot));
      if (this.stopped || !prewarm.ok) {
        try {
          await this.deps.vms.destroySlot(slot);
        } catch (destroyError) {
          retainedOrphan = this.deps.vms.retainSlot(slot, admissionSlotId);
          throw destroyError;
        }
        if (!prewarm.ok) throw prewarm.error;
        this.deps.admission.releaseSlot(admissionSlotId);
        return;
      }
      this.deps.admission.markWarmReady(admissionSlotId);
      this.slots.push(slot);
    } catch (error) {
      if (!retainedOrphan) {
        this.deps.admission.releaseSlot(admissionSlotId);
      }
      throw error;
    } finally {
      this.inFlightWarmBootCount = Math.max(0, this.inFlightWarmBootCount - 1);
    }
  }

  /** Base-snapshot pool VMs get a fresh, sealed Chrome after a proven CRNG reseed (guests that support it). */
  private async prewarmPoolVm(slot: MicroVmSlot): Promise<void> {
    if (slot.bootStrategy !== "base_snapshot" || !slot.controlSession.ready.prewarmCapable) return;
    const userAgent = guestUserAgent(this.deps.manifest);
    slot.prewarmed = await slot.controlSession.prewarm({ userAgent, timeoutMs: 15_000 });
  }
}
