// SPDX-License-Identifier: Apache-2.0
// Lends out browsers: finds room for each on the host, starts some ahead of demand, and knows all that run.
import { randomUUID } from "node:crypto";
import {
  type CapacityV1,
  HostAdmission,
  type HostAdmissionOptions,
  IncompleteCloseError,
  ignored,
  LeaseRefusedError,
  type Place,
  type Refusal,
} from "@belljar/contracts";

import type { SecretVault } from "./egress.ts";
import { BrowserLease, type LeaseSpec, type Machine } from "./lease.ts";
import type { ControlOptions } from "./targets.ts";

/** What a machine has to know before it starts. Only one with the same key can stand in for it, and without a key none. */
export interface Kind {
  readonly key?: string;
}

/** Sessions keep coming when the last one came this soon after the one before it, and until this long after it. */
const KEEP_COMING_MS = 60_000;
/** Three sessions within this time are a rush. */
const RUSH_MS = 10_000;
const LOOK_MS = 1_000;
/** So many are ready ahead of demand, of all kinds together. */
const MOST_AHEAD = 2;

interface Running<M> extends Kind {
  readonly machine: M;
  readonly place: Place;
}

const refused = ({ reason, retryAfterMs }: Refusal) => new LeaseRefusedError(reason, retryAfterMs);

export interface LeaseProviderOptions {
  /** Has the machine decide how many there can be. Without it, or with `false`, only `maxConcurrent` counts. */
  readonly admission?: HostAdmissionOptions | false;
  /** Leases at the same time (default: 8, or with `admission` as many as there is room for). */
  readonly maxConcurrent?: number;
  /**
   * Browsers of each kind to have ready. With `demand` that is one while sessions of the kind keep coming and two in a
   * rush, never more than two of all kinds, and none that `admission` has no room to spare for.
   */
  readonly warmPoolSize: number | "demand";
}

export abstract class LeaseProvider<K extends Kind, M extends Machine> {
  #warmPoolSize: number;
  /** The kinds that were asked for, and when their last three sessions came, where that decides how many are ready. */
  #demand?: Map<string, { readonly kind: K; readonly came: readonly number[] }>;
  #look?: ReturnType<typeof setInterval>;
  /** Not lent out any more. */
  readonly #leaving = new Set<Running<M>>();
  readonly #admission: HostAdmission;
  readonly #leases = new Set<BrowserLease<M>>();
  readonly #running = new Set<Running<M>>();
  /** What starts ahead of demand, until it is ready or gone. */
  readonly #starting = new Map<Running<M>, Promise<void>>();
  #refill?: ReturnType<typeof setTimeout>;
  #isStopped = false;
  #isClosing = false;
  #closing?: Promise<void>;

  protected constructor({ admission = false, maxConcurrent, warmPoolSize }: LeaseProviderOptions) {
    if (warmPoolSize === "demand") this.#demand = new Map();
    this.#warmPoolSize = warmPoolSize === "demand" ? 0 : Math.max(0, warmPoolSize);
    this.#admission = new HostAdmission(
      admission,
      maxConcurrent === undefined ? undefined : Math.max(1, maxConcurrent),
    );
  }

  /** What kind of browsers these are. */
  abstract readonly about: Pick<CapacityV1, "engineDigest" | "isolation" | "renderModes">;
  /** What a lease needs. Throws when no machine here can do that. */
  protected abstract kindOf(spec: LeaseSpec): K;
  /** Starts a machine when it is its turn. It calls `onGone` once it is destroyed. */
  protected abstract start(kind: K, isWarm: boolean, onGone: () => void, turn: Promise<void>): M;
  /** Holds the secrets of one lease. Undefined where nothing would keep them from leaving. */
  protected newVault?(): SecretVault | undefined;
  protected readonly onExfilAttempt?: ControlOptions["onExfilAttempt"];
  /** How long to wait before starting the next one, so as not to slow down the lease that took one. */
  protected refillAfterMs(_left: number): number {
    return 0;
  }

  get machines(): M[] {
    return [...this.#running].map(({ machine }) => machine);
  }
  capacity(): Omit<CapacityV1, "nodeId" | "bootId"> {
    const state = this.#isStopped ? "draining" : "accepting";
    return { ...this.about, ...this.#admission.capacity(), state, sampledAtMs: Date.now() };
  }

  // Lending

  /** Lends a browser, which may still have to start. Throws `LeaseRefusedError` when there is none. */
  acquire(spec: LeaseSpec, requestId: string = randomUUID()): BrowserLease<M> {
    if (spec.deadlineMs <= Date.now()) throw new LeaseRefusedError("deadline_already_expired");
    const kind = this.kindOf(spec);
    const [warm] = this.#ready(kind);
    const refusal = warm?.place.lend();
    if (refusal) throw refused(refusal);
    const { machine, place } = warm ?? this.#launchFor(kind);
    place.customer = spec.principalId;
    this.#noteDemand(kind);
    const lease = new BrowserLease(spec, requestId, machine, place, this.newVault?.(), this.onExfilAttempt);
    this.#leases.add(lease);
    const refill = () => (this.#demand ? this.#tend() : this.#refillLater(kind));
    lease.ready.then(refill, refill);
    void lease.gone.then(() => this.#leases.delete(lease)).then(refill);
    return lease;
  }

  /** Whoever comes needs the memory more than those that only wait. */
  #launchFor(kind: K): Running<M> {
    try {
      return this.launch(kind, "active");
    } catch (error) {
      const isShort = error instanceof LeaseRefusedError && error.reason === "host_memory_ceiling";
      const spare = isShort && this.#demand ? this.#waiting() : [];
      for (const running of spare) void this.#giveUp(running);
      throw spare.length ? new LeaseRefusedError("host_memory_ceiling", LOOK_MS) : error;
    }
  }

  /** Starts a browser. Throws `LeaseRefusedError` when the host has no room for one. */
  protected launch(kind: K, use: "active" | "starting", isNeededToStart?: boolean): Running<M> {
    if (this.#isClosing) throw new LeaseRefusedError("provider_closed");
    const isSpare = use === "starting" && this.#demand !== undefined;
    const place = isSpare ? this.#admission.enterSpare() : this.#admission.enter(use, isNeededToStart);
    if ("reason" in place) throw refused(place);
    const onGone = () => {
      this.#running.delete(running);
      this.#leaving.delete(running);
      place.release();
    };
    const machine = this.start(kind, use !== "active", onGone, place.turn);
    place.pid = () => machine.pid;
    place.evict = () => {
      const lease = [...this.#leases].find((lease) => lease.machine === machine);
      return lease?.onEvict() ?? this.#giveUp(running);
    };
    machine.up.then(place.started, place.started);
    const running: Running<M> = { key: kind.key, machine, place };
    this.#running.add(running);
    return running;
  }

  // Ahead of demand

  #waiting(): Running<M>[] {
    return [...this.#running].filter(
      (running) => running.place.use === "warm" && !this.#leaving.has(running),
    );
  }
  /** Nobody gets it any more, from this moment on. */
  async #giveUp(running: Running<M>): Promise<void> {
    this.#leaving.add(running);
    await running.machine.destroy().catch(ignored("provider: browser that waited"));
  }
  /** Those of a kind that wait for a lease. */
  #ready({ key }: Kind): Running<M>[] {
    const waiting = this.#waiting();
    for (const running of waiting) if (!running.machine.isAlive) void this.#giveUp(running);
    return waiting.filter((running) => key !== undefined && running.key === key && running.machine.isAlive);
  }

  #noteDemand(kind: K): void {
    if (!this.#demand || kind.key === undefined) return;
    const { came = [] } = this.#demand.get(kind.key) ?? {};
    this.#demand.delete(kind.key);
    this.#demand.set(kind.key, { kind, came: [...came, Date.now()].slice(-3) });
    this.#look ??= setInterval(() => this.#tend(), LOOK_MS).unref();
  }
  /** Starts what is worth having ready, and gives up what is not any more. */
  #tend(): void {
    if (this.#isStopped) return;
    let left = MOST_AHEAD;
    // The kinds asked for last come first.
    for (const [key, { kind, came }] of [...(this.#demand ?? [])].reverse()) {
      const [last = 0, before = 0, first = 0] = came.toReversed();
      const isOver = Date.now() - last > KEEP_COMING_MS;
      const isRush = Date.now() - first < RUSH_MS;
      const worth = isOver || last - before > KEEP_COMING_MS ? 0 : isRush ? 2 : 1;
      const count = Math.min(worth, left);
      left -= count;
      // Starting one takes the time of the session that has just come. Its job may be over in a moment.
      const isJustIn = !isRush && this.#leases.size > 0 && Date.now() - last < LOOK_MS;
      if (count && !isJustIn) void this.fill(kind, count).catch(ignored("provider: ahead of demand"));
      for (const running of this.#ready(kind).slice(count)) void this.#giveUp(running);
      if (isOver) this.#demand?.delete(key);
    }
    if (this.#demand?.size) return;
    clearInterval(this.#look);
    this.#look = undefined;
  }

  /** So many of each kind are ready from now on, whether or not sessions keep coming. */
  protected keepReady(count: number): void {
    this.#warmPoolSize = Math.max(0, count);
    this.#demand = undefined;
    clearInterval(this.#look);
    this.#look = undefined;
  }

  /** Has `count` browsers of a kind ready, as far as the host has room. Throws what keeps one from starting. */
  protected async fill(kind: K, count = this.#warmPoolSize): Promise<void> {
    const starting = () => [...this.#starting].filter(([{ key }]) => key === kind.key);
    let failure: unknown;
    while (!failure && !this.#isStopped && this.#ready(kind).length + starting().length < count) {
      let running: Running<M>;
      try {
        running = this.launch(kind, "starting");
      } catch (error) {
        // Not a failure: there is no more room.
        if (error instanceof LeaseRefusedError) break;
        throw error;
      }
      const started = this.#raise(running)
        .catch((error) => {
          failure ??= error;
        })
        .finally(() => this.#starting.delete(running));
      this.#starting.set(running, started);
    }
    await Promise.all(starting().map(([, started]) => started));
    if (failure) throw failure;
  }

  async #raise({ machine, place }: Running<M>): Promise<void> {
    try {
      await machine.up;
      place.wait();
    } catch (error) {
      await machine.destroy();
      throw error;
    }
  }

  #refillLater(kind: K): void {
    if (this.#isStopped || !this.#warmPoolSize || kind.key === undefined) return;
    const refill = () => void this.fill(kind).catch(ignored("provider: refill"));
    const waitMs = this.refillAfterMs(this.#ready(kind).length);
    clearTimeout(this.#refill);
    if (waitMs) this.#refill = setTimeout(refill, waitMs).unref();
    else refill();
  }

  /** Starts no more ahead of demand. */
  stopRefill(): void {
    this.#isStopped = true;
    clearTimeout(this.#refill);
    clearInterval(this.#look);
  }

  /** Ends every lease and takes every browser down. Throws if one did not go. Then it can be called again. */
  close(): Promise<void> {
    this.#isClosing = true;
    this.stopRefill();
    this.#closing ??= this.#close().catch((error) => {
      this.#closing = undefined;
      throw error;
    });
    return this.#closing;
  }
  async #close(): Promise<void> {
    await Promise.allSettled([...this.#leases].map((lease) => lease.end("pool_shutdown")));
    // Those no lease has, and those that would not go.
    const ends = await Promise.allSettled(this.machines.map((machine) => machine.destroy()));
    const causes = ends.flatMap((end) => (end.status === "rejected" ? [end.reason] : []));
    if (causes.length) throw new IncompleteCloseError(causes);
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
