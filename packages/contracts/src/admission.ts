// SPDX-License-Identifier: Apache-2.0
// How many browsers the host has room for.
import { availableParallelism, totalmem } from "node:os";

export interface HostAdmissionOptions {
  /** The host's RAM (default: what it has). */
  hostMemoryMiB?: number;
  /** The host's CPU cores (default: what it has). */
  hostPhysicalCores?: number;
  /** The part of the RAM kept for the system, its page cache and bursts (default: 0.2). */
  ramReserveFraction?: number;
  /** The part of the CPU kept for the host itself (default: 0.3). */
  cpuReserveFraction?: number;
  /** Browsers that may start ahead of demand at the same time (default: 2). */
  maxConcurrentRefills?: number;
  /** What a browser in use is counted with (default: 1229 MiB and 0.45 cores). */
  perLeaseActiveMemoryMiB?: number;
  perLeaseActiveCores?: number;
  /** What a browser that starts or waits ahead of demand is counted with (default: 461 MiB and 0.01 cores). */
  perLeaseWarmMemoryMiB?: number;
  perLeaseWarmCores?: number;
  /** Browsers in use at most, however much room there is. */
  maxActiveSlots?: number;
}

export type AdmissionRefusal =
  | "host_memory_ceiling"
  | "host_cpu_ceiling"
  | "refill_cap_reached"
  | "max_active_slots_reached";

/** `starting` and `warm` browsers are there ahead of demand. */
type Use = "active" | "warm" | "starting";

/** Room for one browser. */
export interface Place {
  readonly use: Use;
  /** Changes what it is used for, or says why the host cannot bear that. */
  turn(use: Use): AdmissionRefusal | undefined;
  release(): void;
}

/** Sums of fractions are a hair off. */
const EPSILON = 1e-9;

export class HostAdmission {
  readonly #limits: Required<HostAdmissionOptions>;
  readonly #places = new Set<Place>();

  constructor(options: HostAdmissionOptions = {}) {
    this.#limits = {
      hostMemoryMiB: Math.floor(totalmem() / 2 ** 20),
      hostPhysicalCores: availableParallelism(),
      ramReserveFraction: 0.2,
      cpuReserveFraction: 0.3,
      perLeaseActiveMemoryMiB: 1_229,
      perLeaseActiveCores: 0.45,
      maxConcurrentRefills: 2,
      perLeaseWarmMemoryMiB: 461,
      perLeaseWarmCores: 0.01,
      maxActiveSlots: Number.POSITIVE_INFINITY,
      ...options,
    };
    for (const [name, value] of Object.entries(this.#limits))
      if (!(value >= 0)) throw new RangeError(`admission.${name} must be a number from 0`);
  }

  #count(use: Use): number {
    return [...this.#places].filter((place) => place.use === use).length;
  }
  #cost(use: Use | undefined): [memoryMiB: number, cores: number] {
    const { perLeaseActiveMemoryMiB, perLeaseActiveCores, perLeaseWarmMemoryMiB, perLeaseWarmCores } =
      this.#limits;
    if (!use) return [0, 0];
    return use === "active"
      ? [perLeaseActiveMemoryMiB, perLeaseActiveCores]
      : [perLeaseWarmMemoryMiB, perLeaseWarmCores];
  }
  #usable(): [memoryMiB: number, cores: number] {
    const { hostMemoryMiB, hostPhysicalCores, ramReserveFraction, cpuReserveFraction } = this.#limits;
    return [hostMemoryMiB * (1 - ramReserveFraction), hostPhysicalCores * (1 - cpuReserveFraction)];
  }
  #free(): [memoryMiB: number, cores: number] {
    const [memory, cores] = this.#usable();
    const costs = [...this.#places].map(({ use }) => this.#cost(use));
    return [
      costs.reduce((left, [cost]) => left - cost, memory),
      costs.reduce((left, [, cost]) => left - cost, cores),
    ];
  }

  #refusal(use: Use, before?: Use): AdmissionRefusal | undefined {
    const { maxActiveSlots, maxConcurrentRefills } = this.#limits;
    if (use === "active" && this.#count(use) >= maxActiveSlots) return "max_active_slots_reached";
    if (use === "starting" && this.#count(use) >= maxConcurrentRefills) return "refill_cap_reached";
    const [memory, cores] = this.#cost(use);
    const [memoryBefore, coresBefore] = this.#cost(before);
    const [freeMemory, freeCores] = this.#free();
    if (memory - memoryBefore > freeMemory + EPSILON) return "host_memory_ceiling";
    if (cores - coresBefore > freeCores + EPSILON) return "host_cpu_ceiling";
    return undefined;
  }

  /** A place for a browser, or why there is none. */
  enter(use: Use): Place | AdmissionRefusal {
    const refusal = this.#refusal(use);
    if (refusal) return refusal;
    const place = {
      use,
      turn: (next: Use) => {
        const refusal = this.#refusal(next, place.use);
        if (!refusal) place.use = next;
        return refusal;
      },
      release: () => void this.#places.delete(place),
    };
    this.#places.add(place);
    return place;
  }

  /** What is used and what is left. */
  capacity() {
    const { hostMemoryMiB, hostPhysicalCores, maxActiveSlots } = this.#limits;
    const [usableMemoryMiB, usableCores] = this.#usable();
    const [freeMemoryMiB, freeCores] = this.#free();
    const rounded = (value: number) => Number(Math.max(0, value).toFixed(2));
    return {
      activeSlots: this.#count("active"),
      maxActiveSlots,
      warmSlots: this.#count("warm"),
      freeMemoryMiB: Math.floor(Math.max(0, freeMemoryMiB)),
      freeCores: rounded(freeCores),
      host: {
        memoryMiB: hostMemoryMiB,
        physicalCores: hostPhysicalCores,
        usableMemoryMiB: Math.floor(usableMemoryMiB),
        usableCores: rounded(usableCores),
      },
    };
  }
}
