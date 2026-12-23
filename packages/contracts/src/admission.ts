// SPDX-License-Identifier: Apache-2.0
// How many browsers the host has room for, and when each may start.
import { availableParallelism } from "node:os";
import { type Host, type HostReading, PRESSURE_MS, ThisHost } from "./host.ts";
import type { AdmissionRefusal, CapacityV1 } from "./http-types.ts";
import { ignored } from "./process.ts";

export interface HostAdmissionOptions {
  /** Memory that all sessions may use together (default: what the machine or its container has). */
  maxMemoryMiB?: number;
  /** What every session is sure to come to need (default: what sessions here turn out to use). */
  sessionMemoryMiB?: number;
  /**
   * So many sessions are taken for light ones until they show what they need (default: only the first). More are let
   * in at once that way, and one may have to go when they turn out to be heavy.
   */
  lightSessions?: number;
  /** Tells about the machine (default: this one). */
  host?: Host;
}

export interface Refusal {
  readonly reason: AdmissionRefusal;
  /** When there may be room again, going by how long starts and sessions take here. */
  readonly retryAfterMs: number;
}

/** `starting` and `warm` browsers are there ahead of demand. */
type Use = "active" | "warm" | "starting";

/** Room for one browser. */
export interface Place {
  readonly use: Use;
  /** Settles when it is its turn to start. */
  readonly turn: Promise<void>;
  /** How long it waited for that, or has so far, and about how long it still has to. */
  queuedMs(): number;
  startsInMs(): number;
  /** The process whose memory, with that of all it started, is counted here. */
  pid?: () => number | undefined;
  /** Whose session it is. All that do not say are one customer's. */
  customer?: string;
  /** Ends it, for when the machine runs out of memory. */
  evict?: () => Promise<unknown>;
  /** It has started, or failed to: the next one may. */
  started(): void;
  /** Lends out one that waited, or says why not. */
  lend(): Refusal | undefined;
  /** It waits for whoever comes. */
  wait(): void;
  release(): void;
}

interface Counted extends Place {
  use: Use;
  readonly enteredAtMs: number;
  /** Since when somebody uses it. */
  activeAtMs?: number;
  startingAtMs?: number;
  isUp: boolean;
  upAtMs: number;
  usedMiB: number;
  peakMiB: number;
  growsMiBPerS: number;
  go(): void;
}

/** A light page takes about this much. Nobody is expected to need less. */
const LIGHT_SESSION_MIB = 256;
/** A heavy one takes this much within seconds. */
const HEAVY_SESSION_MIB = 1_200;
/** Once it has been up for this long, a session has shown its size. */
const SETTLED_MS = 5_000;
const MIN_RESERVE_MIB = 512;
/** Above this, sessions wait for a processor so often that one more slows down all of them. */
const MAX_CPU_PRESSURE = 0.5;
/** Above this there is no time to spare for a browser that nobody has asked for. */
const SPARE_CPU_PRESSURE = 0.2;
/** So many are let in, or one for each core where that is more, however busy the processors are. */
const SURE_SESSIONS = 8;
/** How many ended sessions are remembered. */
const PAST = 20;
const SAMPLE_MS = 250;
/** A page that takes this much a second is not just working. */
const FAST_MIB_PER_S = 100;
/** One that has to go gets this long before the next one has to, too. */
const EVICTION_MS = 5_000;

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const mean = (values: readonly number[]) => (values.length ? sum(values) / values.length : 0);

const isSettled = ({ isUp, upAtMs }: Counted) => isUp && Date.now() - upAtMs >= SETTLED_MS;

export class HostAdmission {
  private readonly options: HostAdmissionOptions;
  readonly #places = new Set<Counted>();
  readonly #past: { peakMiB: number; lifeMs: number }[] = [];
  readonly #startsAtOnce = Math.max(2, Math.floor(availableParallelism() / 2));
  readonly #host?: Host;
  #startMs = 1_000;
  #reading?: HostReading & { readonly atMs: number };
  readonly #dueAtMs = { machine: 0, sessions: 0 };
  #lossMiBPerS = 0;
  #sessionsAtMs = 0;
  #watch?: ReturnType<typeof setInterval>;
  #evicted?: Counted;
  #evictedAtMs = 0;

  /** With `false` the machine is not looked at, and only `maxSessions` counts. */
  constructor(
    limits: HostAdmissionOptions | false,
    private readonly maxSessions = limits ? Number.POSITIVE_INFINITY : 8,
  ) {
    this.options = limits || {};
    if (limits) this.#host = limits.host ?? new ThisHost();
    const { options } = this;
    for (const name of ["maxMemoryMiB", "sessionMemoryMiB"] as const) {
      const value = options[name];
      if (value !== undefined && !(value > 0)) throw new RangeError(`admission.${name} must be above 0`);
    }
  }

  #count(use: Use): number {
    return [...this.#places].filter((place) => place.use === use).length;
  }

  // Measuring

  /** What the machine says now, and what each session uses, which takes longer to find out. */
  #sample(): HostReading | undefined {
    const host = this.#host;
    if (!host) return undefined;
    this.#every("sessions", () => {
      const places = new Map([...this.#places].map((place) => [place.pid?.() ?? 0, place]));
      places.delete(0);
      const sinceMs = Date.now() - this.#sessionsAtMs;
      // Two looks right after each other say nothing of how fast something grows.
      const isLater = sinceMs >= SAMPLE_MS / 2;
      if (isLater) this.#sessionsAtMs = Date.now();
      for (const [pid, usedMiB] of host.memoryOf([...places.keys()])) {
        const place = places.get(pid);
        if (!place) continue;
        if (isLater) place.growsMiBPerS = (1_000 * (usedMiB - place.usedMiB)) / sinceMs;
        place.usedMiB = usedMiB;
        place.peakMiB = Math.max(place.peakMiB, usedMiB);
      }
    });
    this.#every("machine", () => {
      const reading = { ...host.read(), atMs: Date.now() };
      const { availableMiB, atMs } = this.#reading ?? reading;
      this.#lossMiBPerS = (1_000 * (availableMiB - reading.availableMiB)) / Math.max(1, reading.atMs - atMs);
      this.#reading = reading;
    });
    return this.#reading;
  }
  /** Less often where it takes long. When it fails, what was known before still counts. */
  #every(what: "machine" | "sessions", look: () => void): void {
    if (Date.now() < this.#dueAtMs[what]) return;
    const startedAt = performance.now();
    try {
      look();
    } catch (error) {
      ignored(`admission: ${what}`)(error);
    }
    this.#dueAtMs[what] = Date.now() + Math.max(SAMPLE_MS, 50 * (performance.now() - startedAt));
  }

  /**
   * What new sessions are expected to come to use, one after the other: what nine out of ten here stay below. Each
   * that has shown its size vouches for one new one. The others may be heavy, as far as anybody knows.
   */
  #expectedMiB(): (index: number) => number {
    const { sessionMemoryMiB, lightSessions = 0 } = this.options;
    if (sessionMemoryMiB) return () => sessionMemoryMiB;
    const areLight = this.#places.size < lightSessions;
    const known = [...this.#past, ...[...this.#places].filter(isSettled)].map(({ peakMiB }) => peakMiB);
    const usual = known.sort((a, b) => a - b)[Math.floor(known.length * 0.9)] ?? 0;
    return (index) =>
      Math.max(areLight || index < known.length ? LIGHT_SESSION_MIB : HEAVY_SESSION_MIB, usual);
  }

  #memory(reading: HostReading) {
    const { maxMemoryMiB = Number.POSITIVE_INFINITY } = this.options;
    const totalMiB = Math.min(reading.memoryMiB, maxMemoryMiB);
    const places = [...this.#places];
    const sessionsMiB = sum(places.map(({ usedMiB }) => usedMiB));
    const availableMiB = Math.min(reading.availableMiB, maxMemoryMiB - sessionsMiB);
    const expectedMiB = this.#expectedMiB();
    const isNew = (place: Counted) => this.options.sessionMemoryMiB || !isSettled(place);
    const fresh = places.filter(isNew);
    // One that has shown its size will need as much again as it did before.
    const growthMiB = sum([
      ...fresh.map(({ usedMiB }, index) => Math.max(0, expectedMiB(index) - usedMiB)),
      ...places.filter((place) => !isNew(place)).map(({ peakMiB, usedMiB }) => peakMiB - usedMiB),
    ]);
    const perSessionMiB = expectedMiB(fresh.length);
    const reserveMiB = Math.max(MIN_RESERVE_MIB, totalMiB / 10);
    return { totalMiB, availableMiB, reserveMiB, sessionsMiB, growthMiB, perSessionMiB };
  }

  /** How long until another session ends, if those here last as long as the last ones did. */
  #untilOneEndsMs(): number {
    const lifeMs = mean(this.#past.map((past) => past.lifeMs));
    return Math.round(Math.max(1_000, Math.min(lifeMs / Math.max(1, this.#places.size), 10_000)));
  }

  /** How long a browser has to wait for its turn, when it comes after these. */
  #startWaitMs(before: readonly Counted[]): number {
    const ahead = before.filter((place) => !place.isUp && place.use === "active").length;
    return Math.round(Math.floor(ahead / this.#startsAtOnce) * this.#startMs);
  }

  #refusal(use: Use): Refusal | undefined {
    const because = (reason: AdmissionRefusal, retryAfterMs = this.#untilOneEndsMs()) => ({
      reason,
      retryAfterMs,
    });
    if (use === "active" && this.#count("active") >= this.maxSessions)
      return because("max_active_slots_reached");
    const reading = this.#sample();
    // Nobody can say that there is room.
    if (this.#host && !reading) return because("host_memory_ceiling");
    // The first ones are always let in: something else may keep the machine busy.
    if (reading && use === "active" && this.#places.size >= Math.max(SURE_SESSIONS, reading.cores)) {
      if (reading.cpuPressure > MAX_CPU_PRESSURE) return because("host_cpu_ceiling");
      // How busy the last ones keep the processors has to show first.
      const ages = [...this.#places].flatMap(({ activeAtMs }) =>
        activeAtMs === undefined ? [] : Date.now() - activeAtMs,
      );
      const last = ages.sort((a, b) => a - b)[this.#startsAtOnce - 1] ?? PRESSURE_MS;
      if (last < PRESSURE_MS) return because("too_many_starting", PRESSURE_MS - last);
    }
    if (reading) {
      const { availableMiB, reserveMiB, growthMiB, perSessionMiB } = this.#memory(reading);
      // The first one only has to fit: a small or busy machine does not wait for proof that it can bear a heavy page.
      const isFirst = !this.#places.size && !this.options.sessionMemoryMiB;
      const isShort = isFirst
        ? availableMiB - reserveMiB / 2 < LIGHT_SESSION_MIB
        : availableMiB - reserveMiB - growthMiB < perSessionMiB;
      if (isShort) return because("host_memory_ceiling");
    }
    return undefined;
  }

  // Places

  /** A place for a browser, or why there is none. One that others need to start does not wait for its turn. */
  enter(use: "active" | "starting", isNeededToStart = false): Place | Refusal {
    const refusal = this.#refusal(use);
    if (refusal) return refusal;
    const place = this.#add(use);
    if (isNeededToStart) this.#start(place);
    return place;
  }
  /**
   * A place for a browser that nobody has asked for and that can be done without. There is one only when nobody waits
   * for a browser, the processors have time to spare and the memory is known to be enough.
   */
  enterSpare(): Place | Refusal {
    const isTaken = this.#places.size >= this.maxSessions;
    if (isTaken) return { reason: "max_active_slots_reached", retryAfterMs: this.#untilOneEndsMs() };
    const { cpuPressure = 1 } = this.#sample() ?? {};
    const isAwaited = [...this.#places].some(({ use, isUp }) => use === "active" && !isUp);
    if (isAwaited || cpuPressure > SPARE_CPU_PRESSURE)
      return { reason: "host_cpu_ceiling", retryAfterMs: this.#untilOneEndsMs() };
    return this.enter("starting");
  }
  /** A place for one that runs already. */
  adopt(): Place {
    return this.#add("active", true);
  }

  #add(use: Use, isUp = false): Counted {
    const { promise: turn, resolve: go } = Promise.withResolvers<void>();
    const place: Counted = {
      use,
      turn,
      go,
      enteredAtMs: Date.now(),
      activeAtMs: use === "active" ? Date.now() : undefined,
      isUp,
      upAtMs: Date.now(),
      usedMiB: 0,
      peakMiB: 0,
      growsMiBPerS: 0,
      queuedMs: () => (place.startingAtMs ?? Date.now()) - place.enteredAtMs,
      startsInMs: () => {
        const places = [...this.#places];
        return place.startingAtMs ? 0 : this.#startWaitMs(places.slice(0, places.indexOf(place)));
      },
      started: () => {
        if (place.isUp) return;
        place.isUp = true;
        place.upAtMs = Date.now();
        if (place.startingAtMs) this.#startMs += (Date.now() - place.startingAtMs - this.#startMs) / 4;
        this.#startNext();
      },
      lend: () => {
        if (this.#count("active") >= this.maxSessions)
          return { reason: "max_active_slots_reached", retryAfterMs: this.#untilOneEndsMs() };
        place.use = "active";
        place.activeAtMs = Date.now();
        return undefined;
      },
      wait: () => {
        place.use = "warm";
      },
      release: () => {
        if (!this.#places.delete(place)) return;
        if (this.#evicted === place) {
          // What it used is free again, which nobody has seen yet.
          this.#dueAtMs.machine = 0;
          this.#evicted = undefined;
        }
        if (place.peakMiB) {
          this.#past.push({ peakMiB: place.peakMiB, lifeMs: Date.now() - place.enteredAtMs });
          this.#past.splice(0, this.#past.length - PAST);
        }
        if (!this.#places.size) clearInterval(this.#watch);
        this.#startNext();
      },
    };
    if (!this.#places.size && this.#host) this.#watch = setInterval(() => this.#relieve(), SAMPLE_MS).unref();
    this.#places.add(place);
    this.#startNext();
    return place;
  }

  /** Those somebody waits for go first. */
  #startNext(): void {
    const starting = [...this.#places].filter(({ isUp }) => !isUp);
    const waiting = starting.filter((place) => !place.startingAtMs);
    const free = this.#startsAtOnce - (starting.length - waiting.length);
    const isWanted = ({ use }: Counted) => Number(use === "active");
    for (const place of waiting.sort((a, b) => isWanted(b) - isWanted(a)).slice(0, Math.max(0, free)))
      this.#start(place);
  }
  #start(place: Counted): void {
    place.startingAtMs ??= Date.now();
    place.go();
  }

  /**
   * Ends one that waits, or else the largest session of the customer that uses the most in total, before the kernel
   * ends whatever it likes: a session may grow to any size after it was let in. So nobody loses one while others use
   * more, in however many small ones. It is time when half of the reserve is used up, or when a very large one that
   * goes on growing would leave nothing in a second. Then it can only be such a one.
   */
  #relieve(): void {
    const reading = this.#sample();
    if (!reading || (this.#evicted && Date.now() - this.#evictedAtMs < EVICTION_MS)) return;
    const { availableMiB, reserveMiB } = this.#memory(reading);
    const isShort = availableMiB < reserveMiB / 2;
    // Whatever has grown beyond a heavy page may go on until nothing is left, which can take less than a second.
    if (!isShort && availableMiB > this.#lossMiBPerS) return;
    this.#dueAtMs.sessions = 0;
    this.#sample();
    const places = [...this.#places].filter((place) => place !== this.#evicted);
    const totals = new Map<string | undefined, number>();
    for (const { customer, usedMiB } of places) totals.set(customer, (totals.get(customer) ?? 0) + usedMiB);
    const totalOf = ({ customer }: Counted) => totals.get(customer) ?? 0;
    const waits = ({ use }: Counted) => Number(use === "warm");
    const isRunaway = ({ usedMiB, growsMiBPerS }: Counted) =>
      usedMiB >= HEAVY_SESSION_MIB && growsMiBPerS >= FAST_MIB_PER_S;
    const [next] = places
      .filter((place) => isShort || isRunaway(place))
      .sort((a, b) => waits(b) - waits(a) || totalOf(b) - totalOf(a) || b.usedMiB - a.usedMiB);
    if (!next) return;
    this.#evictedAtMs = Date.now();
    this.#evicted = next;
    next.evict?.().catch(ignored("admission: eviction"));
  }

  /** What is used, what is left, and why there is no more. */
  capacity(): Pick<
    CapacityV1,
    | "activeSlots"
    | "warmSlots"
    | "startingSlots"
    | "maxActiveSlots"
    | "refusing"
    | "retryAfterMs"
    | "memory"
    | "cpuPressure"
  > {
    const maxSessions = Math.min(this.maxSessions, Number.MAX_SAFE_INTEGER);
    const { reason, retryAfterMs } = this.#refusal("active") ?? {};
    const reading = this.#sample();
    const memory = reading && this.#memory(reading);
    const [activeSlots, warmSlots] = [this.#count("active"), this.#count("warm")];
    const more = memory
      ? (memory.availableMiB - memory.reserveMiB - memory.growthMiB) / memory.perSessionMiB
      : maxSessions;
    const room = reason ? 0 : Math.max(1, Math.floor(more));
    return {
      activeSlots,
      warmSlots,
      startingSlots: [...this.#places].filter(({ isUp }) => !isUp).length,
      maxActiveSlots: Math.min(maxSessions, activeSlots + warmSlots + room),
      refusing: reason,
      retryAfterMs,
      memory:
        memory &&
        (Object.fromEntries(
          Object.entries(memory).map(([name, value]) => [name, Math.round(value)]),
        ) as typeof memory),
      cpuPressure: reading && Number(reading.cpuPressure.toFixed(3)),
    };
  }
}
