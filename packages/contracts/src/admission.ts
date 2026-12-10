import { randomUUID } from "node:crypto";

/** `clone`: a live CoW fork of an active lease, sharing most of its source's guest memory pages. */
export type AdmissionSlotKind = "active" | "clone" | "warm" | "in_flight_refill";

export type AdmissionRejectionReason =
  | "host_memory_ceiling"
  | "host_cpu_ceiling"
  | "refill_cap_reached"
  | "max_active_slots_reached"
  | "warm_slot_not_found";

export interface HostAdmissionOptions {
  /** Total physical host RAM in MiB (default: 65536 = 64 GiB). */
  hostMemoryMiB?: number;
  /** Total physical host CPU cores (default: 8). */
  hostPhysicalCores?: number;
  /** Fraction of host RAM reserved for OS, page cache, and burst headroom (default: 0.2). */
  ramReserveFraction?: number;
  /** Fraction of physical CPU reserved for host/VMM/I/O overhead (default: 0.3). */
  cpuReserveFraction?: number;
  /** Maximum concurrent warm pool refills allowed in flight (default: 2). */
  maxConcurrentRefills?: number;
  /** Memory budget charged to each active lease slot in MiB (default: 1229 ≈ 1.2 GiB). */
  perLeaseActiveMemoryMiB?: number;
  /** Memory budget charged to each warm / in-flight refill slot in MiB (default: 461 ≈ 0.45 GiB). */
  perLeaseWarmMemoryMiB?: number;
  /** Physical core equivalent charged to each active lease slot (default: 0.45). */
  perLeaseActiveCores?: number;
  /** Physical core equivalent charged to each warm / in-flight refill slot (default: 0.01). */
  perLeaseWarmCores?: number;
  /**
   * Memory budget charged to each live CoW clone in MiB (default: 192). Clones share their source's pages
   * copy-on-write: 40 Chrome 159 clones measured 47.5 MiB PSS each on real `/dev/kvm`, so 192 is a 4x margin.
   */
  perLeaseCloneMemoryMiB?: number;
  /** Physical core equivalent charged to each live CoW clone (default: 0.10). */
  perLeaseCloneCores?: number;
  /** Optional explicit hard cap on active slots (e.g. provider maxConcurrent). */
  maxActiveSlots?: number;
}

export interface AdmissionDecision {
  admitted: boolean;
  slotId?: string;
  kind?: AdmissionSlotKind;
  reason?: AdmissionRejectionReason;
}

export interface HostAdmissionRejectionCounters {
  host_memory_ceiling: number;
  host_cpu_ceiling: number;
  refill_cap_reached: number;
  max_active_slots_reached: number;
  warm_slot_not_found: number;
}

export interface HostAdmissionSnapshot {
  config: {
    hostMemoryMiB: number;
    hostPhysicalCores: number;
    ramReserveFraction: number;
    cpuReserveFraction: number;
    usableMemoryMiB: number;
    usableCores: number;
    maxConcurrentRefills: number;
    perLeaseActiveMemoryMiB: number;
    perLeaseWarmMemoryMiB: number;
    perLeaseActiveCores: number;
    perLeaseWarmCores: number;
    perLeaseCloneMemoryMiB: number;
    perLeaseCloneCores: number;
    maxActiveSlots?: number;
  };
  slots: {
    /** Live leases, clones included. */
    active: number;
    /** Live CoW clones (a subset of `active`) charged at clone weight. */
    clones: number;
    warm: number;
    inFlight: number;
    total: number;
  };
  usage: {
    memoryMiB: number;
    availableMemoryMiB: number;
    cores: number;
    availableCores: number;
  };
  rejections: HostAdmissionRejectionCounters;
}

const FLOAT_EPSILON = 1e-9;

function clampFraction(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(0.99, Math.max(0, value));
}

function positiveNumber(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

export class HostAdmissionController {
  readonly hostMemoryMiB: number;
  readonly hostPhysicalCores: number;
  readonly ramReserveFraction: number;
  readonly cpuReserveFraction: number;
  readonly usableMemoryMiB: number;
  readonly usableCores: number;
  readonly maxConcurrentRefills: number;
  readonly perLeaseActiveMemoryMiB: number;
  readonly perLeaseWarmMemoryMiB: number;
  readonly perLeaseActiveCores: number;
  readonly perLeaseWarmCores: number;
  readonly perLeaseCloneMemoryMiB: number;
  readonly perLeaseCloneCores: number;
  readonly maxActiveSlots?: number;

  private readonly slots = new Map<string, AdmissionSlotKind>();
  private activeCount = 0;
  private cloneCount = 0;
  private warmCount = 0;
  private inFlightCount = 0;
  private readonly rejections: HostAdmissionRejectionCounters = {
    host_memory_ceiling: 0,
    host_cpu_ceiling: 0,
    refill_cap_reached: 0,
    max_active_slots_reached: 0,
    warm_slot_not_found: 0,
  };

  constructor(options: HostAdmissionOptions = {}) {
    this.hostMemoryMiB = positiveNumber(options.hostMemoryMiB, 65_536);
    this.hostPhysicalCores = positiveNumber(options.hostPhysicalCores, 8);
    this.ramReserveFraction = clampFraction(options.ramReserveFraction ?? 0.2, 0.2);
    this.cpuReserveFraction = clampFraction(options.cpuReserveFraction ?? 0.3, 0.3);
    this.usableMemoryMiB = this.hostMemoryMiB * (1 - this.ramReserveFraction);
    this.usableCores = this.hostPhysicalCores * (1 - this.cpuReserveFraction);
    this.maxConcurrentRefills = Math.max(0, Math.floor(nonNegativeNumber(options.maxConcurrentRefills, 2)));
    this.perLeaseActiveMemoryMiB = positiveNumber(options.perLeaseActiveMemoryMiB, 1_229);
    this.perLeaseWarmMemoryMiB = nonNegativeNumber(options.perLeaseWarmMemoryMiB, 461);
    this.perLeaseActiveCores = positiveNumber(options.perLeaseActiveCores, 0.45);
    this.perLeaseWarmCores = nonNegativeNumber(options.perLeaseWarmCores, 0.01);
    this.perLeaseCloneMemoryMiB = positiveNumber(options.perLeaseCloneMemoryMiB, 192);
    this.perLeaseCloneCores = positiveNumber(options.perLeaseCloneCores, 0.1);
    if (options.maxActiveSlots !== undefined && Number.isFinite(options.maxActiveSlots)) {
      this.maxActiveSlots = Math.max(1, Math.floor(options.maxActiveSlots));
    }
  }

  private get usedMemoryMiB(): number {
    return (
      this.activeCount * this.perLeaseActiveMemoryMiB +
      this.cloneCount * this.perLeaseCloneMemoryMiB +
      (this.warmCount + this.inFlightCount) * this.perLeaseWarmMemoryMiB
    );
  }

  private get usedCores(): number {
    return (
      this.activeCount * this.perLeaseActiveCores +
      this.cloneCount * this.perLeaseCloneCores +
      (this.warmCount + this.inFlightCount) * this.perLeaseWarmCores
    );
  }

  private reject(reason: AdmissionRejectionReason): AdmissionDecision {
    this.rejections[reason] += 1;
    return { admitted: false, reason };
  }

  private incrementKind(kind: AdmissionSlotKind): void {
    if (kind === "active") this.activeCount += 1;
    else if (kind === "clone") this.cloneCount += 1;
    else if (kind === "warm") this.warmCount += 1;
    else this.inFlightCount += 1;
  }

  private decrementKind(kind: AdmissionSlotKind): void {
    if (kind === "active") this.activeCount = Math.max(0, this.activeCount - 1);
    else if (kind === "clone") this.cloneCount = Math.max(0, this.cloneCount - 1);
    else if (kind === "warm") this.warmCount = Math.max(0, this.warmCount - 1);
    else this.inFlightCount = Math.max(0, this.inFlightCount - 1);
  }

  /**
   * Admit a cold/fresh active lease slot against combined active + warm + in-flight host usage.
   */
  tryAdmitActive(slotId?: string): AdmissionDecision {
    return this.admitLive("active", this.perLeaseActiveMemoryMiB, this.perLeaseActiveCores, slotId);
  }

  /**
   * Admit a live CoW clone (`forkLease`) at clone weight. Clones count toward `maxActiveSlots` like active
   * leases and are released with `releaseSlot`.
   */
  tryAdmitClone(slotId?: string): AdmissionDecision {
    return this.admitLive("clone", this.perLeaseCloneMemoryMiB, this.perLeaseCloneCores, slotId);
  }

  private admitLive(
    kind: "active" | "clone",
    memoryMiB: number,
    cores: number,
    slotId: string | undefined,
  ): AdmissionDecision {
    if (this.maxActiveSlots !== undefined && this.activeCount + this.cloneCount >= this.maxActiveSlots) {
      return this.reject("max_active_slots_reached");
    }
    if (this.usedMemoryMiB + memoryMiB > this.usableMemoryMiB + FLOAT_EPSILON) {
      return this.reject("host_memory_ceiling");
    }
    if (this.usedCores + cores > this.usableCores + FLOAT_EPSILON) {
      return this.reject("host_cpu_ceiling");
    }

    const id = slotId ?? `${kind}-${randomUUID()}`;
    if (this.slots.has(id)) {
      throw new Error(`Admission slot already tracked: ${id}`);
    }
    this.slots.set(id, kind);
    this.incrementKind(kind);
    return { admitted: true, slotId: id, kind };
  }

  /**
   * Admit an in-flight warm refill slot. Enforces maxConcurrentRefills and combined host memory/CPU ceilings.
   */
  tryAdmitWarmRefill(slotId?: string): AdmissionDecision {
    if (this.inFlightCount >= this.maxConcurrentRefills) {
      return this.reject("refill_cap_reached");
    }
    if (this.usedMemoryMiB + this.perLeaseWarmMemoryMiB > this.usableMemoryMiB + FLOAT_EPSILON) {
      return this.reject("host_memory_ceiling");
    }
    if (this.usedCores + this.perLeaseWarmCores > this.usableCores + FLOAT_EPSILON) {
      return this.reject("host_cpu_ceiling");
    }

    const id = slotId ?? `warm-${randomUUID()}`;
    if (this.slots.has(id)) {
      throw new Error(`Admission slot already tracked: ${id}`);
    }
    this.slots.set(id, "in_flight_refill");
    this.incrementKind("in_flight_refill");
    return { admitted: true, slotId: id, kind: "in_flight_refill" };
  }

  /**
   * Transition a completed in-flight warm refill slot into steady warm inventory.
   * Frees the in-flight refill concurrency token while keeping its warm memory/CPU reservation.
   */
  markWarmReady(slotId: string): boolean {
    const existing = this.slots.get(slotId);
    if (existing !== "in_flight_refill") return false;
    this.decrementKind("in_flight_refill");
    this.slots.set(slotId, "warm");
    this.incrementKind("warm");
    return true;
  }

  /**
   * Promote a warm (or in-flight warm) slot to an active slot, charging only the active-minus-warm delta
   * against host ceilings so warm inventory never causes false rejection or double-counting.
   */
  promoteWarmToActive(warmSlotId: string, activeSlotId?: string): AdmissionDecision {
    const existing = this.slots.get(warmSlotId);
    if (existing !== "warm" && existing !== "in_flight_refill") {
      return this.reject("warm_slot_not_found");
    }
    if (this.maxActiveSlots !== undefined && this.activeCount + this.cloneCount >= this.maxActiveSlots) {
      return this.reject("max_active_slots_reached");
    }

    const deltaMemoryMiB = this.perLeaseActiveMemoryMiB - this.perLeaseWarmMemoryMiB;
    const deltaCores = this.perLeaseActiveCores - this.perLeaseWarmCores;
    if (this.usedMemoryMiB + deltaMemoryMiB > this.usableMemoryMiB + FLOAT_EPSILON) {
      return this.reject("host_memory_ceiling");
    }
    if (this.usedCores + deltaCores > this.usableCores + FLOAT_EPSILON) {
      return this.reject("host_cpu_ceiling");
    }

    const finalId = activeSlotId ?? warmSlotId;
    if (finalId !== warmSlotId && this.slots.has(finalId)) {
      throw new Error(`Admission slot already tracked: ${finalId}`);
    }

    this.slots.delete(warmSlotId);
    this.decrementKind(existing);
    this.slots.set(finalId, "active");
    this.incrementKind("active");
    return { admitted: true, slotId: finalId, kind: "active" };
  }

  /**
   * Demote an active slot back to warm inventory (used for same-principal reusable slots).
   * Strictly preserves slot identity without double-counting.
   */
  demoteActiveToWarm(activeSlotId: string, warmSlotId?: string): AdmissionDecision {
    const existing = this.slots.get(activeSlotId);
    if (existing !== "active") {
      return { admitted: false, reason: "warm_slot_not_found" };
    }
    const deltaMemoryMiB = this.perLeaseWarmMemoryMiB - this.perLeaseActiveMemoryMiB;
    const deltaCores = this.perLeaseWarmCores - this.perLeaseActiveCores;
    if (this.usedMemoryMiB + deltaMemoryMiB > this.usableMemoryMiB + FLOAT_EPSILON) {
      return this.reject("host_memory_ceiling");
    }
    if (this.usedCores + deltaCores > this.usableCores + FLOAT_EPSILON) {
      return this.reject("host_cpu_ceiling");
    }

    const finalId = warmSlotId ?? activeSlotId;
    if (finalId !== activeSlotId && this.slots.has(finalId)) {
      throw new Error(`Admission slot already tracked: ${finalId}`);
    }

    this.slots.delete(activeSlotId);
    this.decrementKind("active");
    this.slots.set(finalId, "warm");
    this.incrementKind("warm");
    return { admitted: true, slotId: finalId, kind: "warm" };
  }

  /**
   * Idempotently release an admitted slot (active, warm, or in-flight refill).
   * Calling releaseSlot multiple times for the same slotId is a guaranteed no-op after the first release.
   */
  releaseSlot(slotId: string): boolean {
    const existing = this.slots.get(slotId);
    if (!existing) return false;
    this.slots.delete(slotId);
    this.decrementKind(existing);
    return true;
  }

  hasSlot(slotId: string): boolean {
    return this.slots.has(slotId);
  }

  getAdmissionSnapshot(): HostAdmissionSnapshot {
    const memoryMiB = Number(this.usedMemoryMiB.toFixed(3));
    const cores = Number(this.usedCores.toFixed(4));
    return {
      config: {
        hostMemoryMiB: this.hostMemoryMiB,
        hostPhysicalCores: this.hostPhysicalCores,
        ramReserveFraction: this.ramReserveFraction,
        cpuReserveFraction: this.cpuReserveFraction,
        usableMemoryMiB: Number(this.usableMemoryMiB.toFixed(3)),
        usableCores: Number(this.usableCores.toFixed(4)),
        maxConcurrentRefills: this.maxConcurrentRefills,
        perLeaseActiveMemoryMiB: this.perLeaseActiveMemoryMiB,
        perLeaseWarmMemoryMiB: this.perLeaseWarmMemoryMiB,
        perLeaseActiveCores: this.perLeaseActiveCores,
        perLeaseWarmCores: this.perLeaseWarmCores,
        perLeaseCloneMemoryMiB: this.perLeaseCloneMemoryMiB,
        perLeaseCloneCores: this.perLeaseCloneCores,
        ...(this.maxActiveSlots !== undefined ? { maxActiveSlots: this.maxActiveSlots } : {}),
      },
      slots: {
        active: this.activeCount + this.cloneCount,
        clones: this.cloneCount,
        warm: this.warmCount,
        inFlight: this.inFlightCount,
        total: this.activeCount + this.cloneCount + this.warmCount + this.inFlightCount,
      },
      usage: {
        memoryMiB,
        availableMemoryMiB: Number(Math.max(0, this.usableMemoryMiB - memoryMiB).toFixed(3)),
        cores,
        availableCores: Number(Math.max(0, this.usableCores - cores).toFixed(4)),
      },
      rejections: { ...this.rejections },
    };
  }
}
