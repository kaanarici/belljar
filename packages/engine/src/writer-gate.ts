// SPDX-License-Identifier: Apache-2.0
// The one place a lease decides who may write: SDK automation, a raw CDP driver or a person in a live view.
import { AsyncLocalStorage } from "node:async_hooks";
import { debuglog } from "node:util";
import {
  ActionRefusalError,
  type IntervalSummary,
  PAUSED,
  UNREVIEWED,
  type WriterKind,
} from "@belljar/contracts";

export type { IntervalSummary, WriterKind };
export interface Writer {
  readonly kind: WriterKind;
  /** `automation`, or the grant / handoff id whose channels share this writer's turn. */
  readonly id: string;
  /** The grant that issued this driver's grant; a fresh grant from it may pick up an interval a lost channel held. */
  readonly issuer?: string;
}
export const AUTOMATION: Writer = { kind: "automation", id: "automation" };

/** Raw control by a driver or a person: opaque, held until its owner closes it or the session takes it back. */
export interface WriteInterval {
  readonly writer: Writer;
  /** Mutating inputs dispatched in this interval; zero is the owner-local proof that nothing was sent. */
  writes: number;
  /** `held`: channels gone or revoked with writes and no outcome. `returned`: its owner closed it explicitly. */
  state: "open" | "held" | "returned";
}

export interface WriterTicket extends Disposable {
  readonly turn: number;
  /** False once stop, revocation or a return fenced this writer; checked before every write on the wire. */
  live(): boolean;
  /** Counts one mutating input that may now be on the wire. */
  wrote(): void;
  /**
   * Runs `fn` with this ticket bound to its async chain: every CDP frame `fn` sends, however many round trips
   * later, is refused before the pipe once the ticket is no longer live.
   */
  run<T>(fn: () => T): T;
}

const busy = (detail: string) => new ActionRefusalError("controller_busy", detail);
const DECLINED = "declined: the last review did not approve; start another review";
const boundTicket = new AsyncLocalStorage<() => boolean>();

/** Throws before a frame reaches the pipe when the write it belongs to was fenced (stop, revoke, take-back). */
export function assertBoundWriterLive(method: string): void {
  const live = boundTicket.getStore();
  if (live && !live()) throw busy(`Writer was fenced before ${method} reached the browser`);
}

/**
 * Exactly one writer per turn. A turn starts when automation writes, an interval opens, the session pauses or
 * takes control back, so a writer that carries the turn it observed loses to anyone who wrote since.
 * Revocation fences a writer before any of its channels close; channel closers may fail and be retried.
 */
export class WriterGate {
  #turn = 0;
  #paused = false;
  #stopped = false;
  /**
   * `open`: a person was shown the page and has not approved. Only their return, or `reviewed`, ends it.
   * `declined`: it ended in a no. Nobody writes until a new review starts or the session says `reviewed`.
   */
  #review: "none" | "open" | "approved" | "declined" = "none";
  /** Tickets issued before a no never come back to life. */
  #declines = 0;
  #interval: WriteInterval | null = null;
  #op: { writer: Writer; depth: number } | null = null;
  readonly #fenced = new Set<string>();
  readonly #closers = new Map<string, Set<() => void>>();
  readonly #listeners = new Set<() => void>();

  get turn(): number {
    return this.#turn;
  }

  get paused(): boolean {
    return this.#paused || this.#interval !== null || this.#stopped;
  }

  /** Stopped writers resume only through a reviewed `takeBack`. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** A driver wrote and is gone, and the session has not taken control back yet. */
  get isUnreviewed(): boolean {
    return this.#interval?.writer.kind === "driver" && this.#interval.state !== "open";
  }

  get interval(): Readonly<WriteInterval> | null {
    return this.#interval;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Registers a channel (socket, gesture) to close when `writerId` is fenced. */
  addChannel(writerId: string, close: () => void): () => void {
    const set = this.#closers.get(writerId) ?? new Set<() => void>();
    this.#closers.set(writerId, set);
    set.add(close);
    return () => set.delete(close);
  }

  /**
   * Claims the turn for one write. Automation claims a new turn per call; a driver or person opens an interval
   * on first write and keeps it across calls. Throws `ActionRefusalError` before anything reaches the wire.
   */
  enter(writer: Writer, expectedTurn?: number): WriterTicket {
    if (this.#stopped) throw busy("Session writers are stopped; return control to continue");
    if (this.#fenced.has(writer.id)) throw busy(`Writer ${writer.kind} was revoked`);
    if (this.#review === "declined") throw busy(DECLINED);
    let iv = this.#interval;
    if (iv && (this.#reconnects(iv, writer) || this.#takesOver(iv, writer))) {
      // The same driver on a new socket, or the next reviewer after one who left. The old grant's tickets die, and
      // the writes stay counted.
      iv = this.#interval = { writer, writes: iv.writes, state: "held" };
    }
    const own = iv?.writer.id === writer.id && iv.state !== "returned";
    if (expectedTurn !== undefined && expectedTurn !== this.#turn && !own) {
      throw new ActionRefusalError(
        "stale_turn",
        `Turn ${expectedTurn} is stale (current is ${this.#turn}); observe the page again`,
      );
    }
    if (iv && !own)
      throw busy(this.isUnreviewed ? UNREVIEWED : `A ${iv.writer.kind} holds control (${iv.state})`);
    if (this.#op && this.#op.writer.id !== writer.id)
      throw busy(`A ${this.#op.writer.kind} write is in flight`);
    if (!iv) {
      if (writer.kind === "automation") {
        if (this.#paused) throw busy(PAUSED);
      } else if (writer.kind === "driver" && this.#paused) {
        throw busy("Session is paused for a person");
      }
    }
    if (writer.kind !== "automation" && !iv) {
      this.#turn += 1;
      this.#interval = { writer, writes: 0, state: "open" };
    } else if (iv) {
      iv.state = "open";
    } else if (writer.kind === "automation" && !this.#op) {
      this.#turn += 1;
    }
    if (this.#op) this.#op.depth += 1;
    else this.#op = { writer, depth: 1 };
    const turn = this.#turn;
    const interval = this.#interval;
    const declines = this.#declines;
    let released = false;
    const live = () =>
      !this.#stopped &&
      this.#declines === declines &&
      !this.#fenced.has(writer.id) &&
      (writer.kind === "automation" ? this.#interval === null : this.#interval === interval);
    this.#emit();
    return {
      turn,
      live,
      wrote: () => {
        if (interval && this.#interval === interval) interval.writes += 1;
      },
      run: (fn) => boundTicket.run(live, fn),
      [Symbol.dispose]: () => {
        if (released) return;
        released = true;
        const op = this.#op;
        if (op && op.writer.id === writer.id && --op.depth === 0) this.#op = null;
        this.#emit();
      },
    };
  }

  /** Reserves the session for a person: automation and drivers stop at the next turn. */
  pause(): number {
    if (this.#op?.writer.kind === "automation") throw busy("Session input in progress");
    if (this.#interval?.writer.kind === "driver") throw busy("A driver holds control");
    if (!this.#paused) {
      this.#paused = true;
      this.#turn += 1;
      this.#emit();
    }
    return this.#turn;
  }

  /** From here on the pause is a review: it ends with `returnControl`, or a `takeBack` that says `reviewed`. */
  requireReview(): void {
    if (!this.#paused) throw busy("Only a paused session can be reviewed");
    this.#review = "open";
    this.#emit();
  }

  /**
   * The review ended without approval. Unlike `pause` this waits for nobody: it outranks a return the person
   * already gave and whoever went ahead on it. Input still in flight stops before the wire, for good.
   */
  declineReview(): void {
    this.#review = "declined";
    this.#paused = true;
    this.#declines += 1;
    this.#turn += 1;
    const writer = this.#interval?.writer;
    if (writer) this.fence(writer.id);
    // A person's writes stay counted for the next reviewer; a driver must not keep that reviewer out.
    if (writer?.kind === "driver") this.#interval = null;
    this.#emit();
    if (writer) this.#closeChannels(writer.id);
  }

  /** The person hands control back, whether or not they touched the page. */
  returnControl(writerId: string): IntervalSummary {
    if (this.#review === "none") return this.finish(writerId);
    if (this.#review === "declined") throw busy(DECLINED);
    if (this.#stopped || this.#fenced.has(writerId)) return this.finish(writerId);
    const iv = this.#interval;
    const person: Writer = { kind: "human", id: writerId };
    // Approving needs no live picture: a link that dropped after typing may still answer.
    const dropped = iv?.writer.id === writerId && iv.state === "held";
    if (iv && (dropped || this.#takesOver(iv, person)))
      this.#interval = { writer: person, writes: iv.writes, state: "open" };
    const summary: IntervalSummary = this.#interval
      ? this.finish(writerId)
      : { writer: "human", writes: 0, outcome: "returned" };
    this.#review = "approved";
    this.#emit();
    return summary;
  }

  /** A driver's or person's last channel went away: no writes closes cleanly, any write is held for review. */
  release(writerId: string): void {
    const iv = this.#interval;
    if (!iv || iv.writer.id !== writerId || this.#hasChannels(writerId)) return;
    if (iv.writes === 0) this.#interval = null;
    else if (iv.state === "open") iv.state = "held";
    this.#emit();
  }

  /**
   * The interval's owner closed it explicitly: its channels close and it cannot write again, and the session
   * takes control back without a review (the next `takeBack`). Only an open interval can be closed this way:
   * after stop, a revoke or a lost channel with writes, the outcome is the session's to review.
   */
  finish(writerId: string): IntervalSummary {
    const iv = this.#interval;
    if (!iv || iv.writer.id !== writerId || iv.state === "returned") {
      throw busy("This writer does not hold control");
    }
    if (this.#stopped) throw busy("Session writers are stopped; only a reviewed resume continues");
    if (this.#fenced.has(writerId) || iv.state !== "open") {
      throw busy(`interval_held: the ${iv.writer.kind}'s interval needs a reviewed resume`);
    }
    iv.state = "returned";
    this.#emit();
    this.#fenceAndClose(writerId);
    return { writer: iv.writer.kind, writes: iv.writes, outcome: "returned" };
  }

  /**
   * The session takes control back. A held interval or a stop needs `reviewed`: whatever the writer did is not
   * inferred from a closed socket. Fences the writer first, then closes its channels.
   */
  takeBack(options: { reviewed?: boolean } = {}): { turn: number; interval?: IntervalSummary } {
    const iv = this.#interval;
    if (this.#op && this.#op.writer.kind === "automation" && !iv) throw busy("Session input in progress");
    // Only the writer's own `finish` explains its writes; anything else is reviewed by the session first.
    const returned = iv?.state === "returned";
    const held = iv !== null && iv.writes > 0 && !returned;
    if (held && !options.reviewed) {
      throw new ActionRefusalError(
        "controller_busy",
        `interval_held: a ${iv.writer.kind} made ${iv.writes} write(s) and left without closing; review the page and return with reviewed`,
      );
    }
    if (!options.reviewed) this.#assertApproved();
    if (this.#stopped && !options.reviewed) {
      throw busy("stopped: every writer was stopped; review the page and return with reviewed");
    }
    const interval: IntervalSummary | undefined = iv
      ? {
          writer: iv.writer.kind,
          writes: iv.writes,
          outcome: returned ? "returned" : held ? "held" : "none",
        }
      : undefined;
    if (iv) this.#fenceAndClose(iv.writer.id);
    this.#interval = null;
    this.#paused = false;
    this.#stopped = false;
    this.#review = "none";
    this.#turn += 1;
    this.#emit();
    return { turn: this.#turn, ...(interval ? { interval } : {}) };
  }

  /** Ends a pause nobody used; one with writes stays held (no automatic resume after a person acted). */
  cancelPause(): void {
    this.#assertApproved();
    const iv = this.#interval;
    if (iv && iv.writes > 0 && iv.state !== "returned") {
      iv.state = "held";
    } else {
      if (iv) this.#fenceAndClose(iv.writer.id);
      this.#interval = null;
      this.#paused = false;
      this.#review = "none";
      this.#turn += 1;
    }
    this.#emit();
  }

  /**
   * Revokes one writer: fenced synchronously, so nothing more of its reaches the wire, then its channels close.
   * A closer failure propagates; the fence stays, automation stays paused and the call can be repeated.
   */
  revoke(writerId: string): void {
    this.fence(writerId);
    this.#closeChannels(writerId);
  }

  /**
   * Whoever lent control to this driver takes it back, to look at what it did: the next `takeBack` needs no other
   * review. Nothing a person holds, or another driver, is taken this way. False when this one has nothing to give.
   */
  handBack(writerId: string): boolean {
    const iv = this.#interval;
    const isIts =
      iv?.writer.id === writerId && iv.writer.kind === "driver" && iv.writes > 0 && !this.#stopped;
    if (isIts) {
      iv.state = "returned";
      // What it still waits for may be answered or not: nothing more of it is sent.
      if (this.#op?.writer.id === writerId) this.#op = null;
    }
    this.revoke(writerId);
    return isIts;
  }

  /** The synchronous half of `revoke`: from here on nothing of `writerId` passes the gate. */
  fence(writerId: string): void {
    this.#fenced.add(writerId);
    const iv = this.#interval;
    if (iv?.writer.id === writerId && iv.writes > 0) {
      if (iv.state === "open") iv.state = "held";
    } else if (iv?.writer.id === writerId) this.#interval = null;
    this.#emit();
  }

  /** Stop outranks pause: every writer is fenced at once, queued automation is refused, nothing resumes alone. */
  stop(): { turn: number } {
    this.#stopped = true;
    this.#turn += 1;
    const iv = this.#interval;
    if (iv && iv.writes > 0 && iv.state === "open") iv.state = "held";
    this.#emit();
    const errors: unknown[] = [];
    for (const id of [...this.#closers.keys()]) {
      try {
        this.#closeChannels(id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
    return { turn: this.#turn };
  }

  /**
   * A driver whose channels all went away mid-interval, unrevoked, may return on a fresh grant from the same
   * issuer. That issuer can already end the hold with a reviewed resume, so this grants it nothing new.
   */
  #reconnects(iv: WriteInterval, writer: Writer): boolean {
    return (
      writer.kind === "driver" &&
      writer.issuer !== undefined &&
      iv.writer.kind === "driver" &&
      iv.writer.id !== writer.id &&
      iv.writer.issuer === writer.issuer &&
      iv.state === "held" &&
      this.#op === null &&
      !this.#fenced.has(iv.writer.id) &&
      !this.#hasChannels(iv.writer.id)
    );
  }

  #assertApproved(): void {
    if (this.#review === "declined") throw busy(DECLINED);
    if (this.#review === "open")
      throw busy("not_approved: the person reviewing this page has not returned control");
  }

  /** During a review the next link continues where one that closed stopped; two links never drive at once. */
  #takesOver(iv: WriteInterval, writer: Writer): boolean {
    return (
      this.#review !== "none" &&
      writer.kind === "human" &&
      iv.writer.kind === "human" &&
      iv.writer.id !== writer.id &&
      iv.state !== "open" &&
      this.#op === null &&
      !this.#hasChannels(iv.writer.id)
    );
  }

  #hasChannels(writerId: string): boolean {
    return (this.#closers.get(writerId)?.size ?? 0) > 0;
  }

  #fenceAndClose(writerId: string): void {
    // Fenced until its channels are gone (a failed close keeps the fence); the same grant may later claim anew.
    const revoked = this.#fenced.has(writerId);
    this.#fenced.add(writerId);
    this.#closeChannels(writerId);
    if (!revoked) this.#fenced.delete(writerId);
  }

  #closeChannels(writerId: string): void {
    const set = this.#closers.get(writerId);
    if (!set) return;
    for (const close of [...set]) {
      close();
      set.delete(close);
    }
    if (set.size === 0) this.#closers.delete(writerId);
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch (error) {
        // Listeners never block a decision.
        debuglog("belljar")(`writer-gate: listener failed: ${String(error)}`);
      }
    }
  }
}
