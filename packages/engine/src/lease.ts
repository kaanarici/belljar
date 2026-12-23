// SPDX-License-Identifier: Apache-2.0
// A browser on loan, from the place found for it on the host to the confirmed end of its process.
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  clockSays,
  ignored,
  LeaseExpiredError,
  type Place,
  ReviewTooLongError,
  WIRE_LIMITS,
} from "@belljar/contracts";

import { QuietBrowserControl } from "./control.ts";
import type { HostEgressBroker, SecretVault } from "./egress.ts";
import type { ControlOptions } from "./targets.ts";

const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 30_000;
/** `BELLJAR_TEST_IDLE_MS` is for tests, which cannot wait that long, also for a daemon they start. */
const idleLimitMs = () => Number(process.env.BELLJAR_TEST_IDLE_MS) || WIRE_LIMITS.SESSION_IDLE_MS;

/** What somebody wants to borrow. */
export interface LeaseSpec {
  readonly principalId: string;
  readonly renderProfile: Contracts.RenderProfile;
  readonly egressPolicy: Contracts.EgressPolicy;
  readonly upstreamProxy?: Contracts.UpstreamProxyConfig;
  deadlineMs: number;
  /** What its session may do (default: everything). */
  readonly capability?: Contracts.ControlCapability;
  /** Folders of extensions that were checked and copied for this lease alone. */
  readonly stagedExtensionDirs?: readonly string[];
}

/** A machine that belongs to a lease now, and how its session reaches it. */
export interface Bound
  extends Pick<
    ControlOptions,
    "cdp" | "sessionId" | "broker" | "identity" | "preEnabled" | "initialMainFrameId" | "takeEarlyTargets"
  > {
  readonly engineVersion: string;
  readonly engineDigest: string;
  /** The part of binding that was spent on the machine's own side. */
  readonly rebindMs?: number;
}

/** A Chrome of its own: a process, or a virtual machine around one. It starts by itself. */
export interface Machine {
  readonly isolation: Contracts.IsolationClass;
  /** It was started before anybody asked for it. */
  readonly isWarm: boolean;
  /** It is up. Rejects if it will not be, and then it still has to be destroyed. */
  readonly up: Promise<unknown>;
  /** False once it died on its own. */
  readonly isAlive: boolean;
  /** The process that everything of it descends from, once there is one. */
  readonly pid?: number;
  /** Gives it to a lease, with the lease's rules and secrets. Before that it reaches nothing. */
  bind(lease: BrowserLease): Promise<Bound>;
  /** Cuts it off, at once, from the network and from whoever drives it. */
  cut(): void | Promise<void>;
  /** Takes it down, also while it starts. Throws as long as nobody can tell that it is gone. Then ask again. */
  destroy(): Promise<number | undefined>;
  /** Sends what the session asks for through another proxy from now on. Not every machine can. */
  readonly rotateProxy?: HostEgressBroker["rotateProxy"];
}

export interface ReadyBrowser {
  readonly lease: Contracts.ReadyLease;
  readonly receipt: Contracts.ReadinessReceipt;
  readonly control: QuietBrowserControl;
}

export class BrowserLease<M extends Machine = Machine> {
  readonly leaseId = randomUUID();
  readonly acquiredAtMs = Date.now();
  /** Goes up when the browser is bound to the lease, so that nobody acts on what it was before. */
  generation = 1;
  /** Settles once the browser can be used. If it never can, the lease ends. */
  readonly ready: Promise<ReadyBrowser>;
  /** Settles when its process is gone. */
  readonly gone: Promise<Contracts.RetirementReceipt>;
  retirement?: Contracts.RetirementReceipt;
  /** What happens when its time is up or nobody uses it, for owners who have more to do than to end it. */
  onExpire: (reason: Contracts.RetirementReason) => Promise<unknown> = (reason) => this.end(reason);
  /** The same for when it has to go because the machine runs out of memory. */
  onEvict: () => Promise<unknown> = () => this.end("host_memory_exhausted");
  readonly #gone = Promise.withResolvers<Contracts.RetirementReceipt>();
  #control?: QuietBrowserControl;
  #lease?: Contracts.ReadyLease;
  #reason?: Contracts.RetirementReason;
  #cutAtMs?: number;
  #ending?: Promise<Contracts.RetirementReceipt>;
  #failures = 0;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #idleMs = idleLimitMs();
  #users = 0;
  #usedAtMs = Date.now();

  constructor(
    readonly spec: LeaseSpec,
    readonly requestId: string,
    readonly machine: M,
    readonly place: Pick<Place, "queuedMs" | "startsInMs">,
    /** What its session can fill, and nobody else may see. Undefined where nothing would keep it from leaving. */
    readonly vault?: SecretVault,
    private readonly onExfilAttempt?: ControlOptions["onExfilAttempt"],
  ) {
    this.gone = this.#gone.promise;
    this.#watchClock();
    this.ready = this.#start();
    this.ready.catch(ignored("lease: start"));
  }

  /**
   * Somebody uses it until they call what this returns: a call, a driver, a viewer, a link a person may act with.
   * A lease without any is taken back, because its client may be gone and its place is wanted.
   */
  readonly use = (): (() => void) => {
    this.#users += 1;
    let isOver = false;
    return () => {
      if (isOver) return;
      isOver = true;
      this.#users -= 1;
      this.#usedAtMs = Date.now();
    };
  };

  /** Ends it when it is due, and otherwise looks again when it could be. */
  #watchClock(): void {
    const { deadlineMs } = this.spec;
    const now = Date.now();
    const idleAtMs = (this.#users ? now : this.#usedAtMs) + this.#idleMs;
    const dueMs = Math.min(deadlineMs, idleAtMs);
    if (dueMs > now) this.#timer = setTimeout(() => this.#watchClock(), dueMs - now);
    else
      this.onExpire(dueMs === deadlineMs ? "deadline_expired" : "idle_expired").catch(
        ignored("lease: clock"),
      );
  }

  /** Why it is over or ending, once it is. */
  get endedBy(): Contracts.RetirementReason | undefined {
    return this.#reason;
  }

  /**
   * Keeps it until `untilMs`, so that a person's review is not cut off. Throws when it would then last longer than
   * `maxTtlMs`, or than any session may because of a review.
   */
  extendForReview(untilMs: number, maxTtlMs: number = WIRE_LIMITS.MAX_TTL_MS): void {
    this.assertActive();
    if (!Number.isFinite(untilMs) || untilMs <= Date.now())
      throw new RangeError("ttlMs must be a positive finite number");
    if (untilMs <= this.spec.deadlineMs) return;
    const { MAX_TTL_MS, MAX_REVIEWED_SESSION_MS } = WIRE_LIMITS;
    const most = maxTtlMs < MAX_TTL_MS ? maxTtlMs : MAX_REVIEWED_SESSION_MS;
    const latest = this.acquiredAtMs + most;
    if (untilMs > latest) throw new ReviewTooLongError(most, latest - Date.now());
    for (const known of [this.spec, this.#control?.options, this.#lease])
      if (known) known.deadlineMs = untilMs;
    clearTimeout(this.#timer);
    this.#watchClock();
  }

  /** Throws once the lease is over. */
  readonly assertActive = (): void => {
    const { deadlineMs } = this.spec;
    if (this.#cutAtMs !== undefined || Date.now() > deadlineMs)
      throw new LeaseExpiredError(this.leaseId, deadlineMs);
  };

  async #start(): Promise<ReadyBrowser> {
    const { leaseId, requestId, acquiredAtMs, spec, machine, place, vault, onExfilAttempt } = this;
    const { principalId, deadlineMs, renderProfile, egressPolicy, capability = "full" } = spec;
    try {
      await machine.up;
      this.assertActive();
      const upAtMs = Date.now();
      const queueMs = machine.isWarm ? 0 : place.queuedMs();
      this.generation += 1;
      const { generation } = this;
      const { engineVersion, engineDigest, rebindMs = 0, ...bound } = await machine.bind(this);
      this.assertActive();
      const readyAtMs = Date.now();
      const receipt: Contracts.ReadinessReceipt = {
        leaseId,
        generation,
        engineVersion,
        engineDigest,
        reboundAtMs: readyAtMs,
        bootMode: machine.isWarm ? "warm_pool" : "cold_spawn",
        isolationClass: machine.isolation,
        phases: {
          queueMs,
          allocateMs: upAtMs - acquiredAtMs - queueMs,
          rebindMs,
          contextMs: readyAtMs - upAtMs - rebindMs,
          totalReadyMs: readyAtMs - acquiredAtMs,
        },
      };
      const control = await QuietBrowserControl.attach({
        ...bound,
        leaseId,
        principalId,
        generation,
        capability,
        deadlineMs,
        renderProfile,
        egressPolicy,
        readiness: receipt,
        secretVault: vault,
        onExfilAttempt,
        assertActive: this.assertActive,
        use: this.use,
        hasExtensions: Boolean(spec.stagedExtensionDirs?.length),
      });
      this.#control = control;
      this.assertActive();
      const times = { acquiredAtMs, readyAtMs, deadlineMs };
      const lease = { leaseId, requestId, principalId, generation, state: "leased", ...times } as const;
      this.#lease = lease;
      return { lease, receipt, control };
    } catch (error) {
      // Whoever ended it meanwhile may have missed the control.
      await this.#control?.close();
      await this.end("engine_crash").catch(ignored("lease: failed start"));
      throw error;
    }
  }

  /** From here on nothing its session does reaches the browser or the network. */
  async cut(): Promise<void> {
    this.#cutAtMs ??= Date.now();
    await this.machine.cut();
  }

  /**
   * Ends it, once however often it is asked for. Throws if its process does not go away. Then it is tried again
   * until it does, because whoever asked may never ask again.
   */
  async end(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt> {
    const isReplay = this.#reason !== undefined;
    this.#reason ??= reason;
    this.#ending ??= this.#takeDown(this.#reason).catch((error) => {
      this.#ending = undefined;
      const again = () => void this.end(reason).catch(ignored("lease: end"));
      this.#timer = setTimeout(again, Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.#failures++));
      this.#timer.unref();
      throw error;
    });
    const receipt = await this.#ending;
    return isReplay ? { ...receipt, idempotentReplay: true } : receipt;
  }

  async #takeDown(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt> {
    clearTimeout(this.#timer);
    this.#cutAtMs ??= Date.now();
    const trace = this.#control?.flightTrace();
    await this.#control?.close();
    const reapedPid = await this.machine.destroy();
    this.vault?.clear();
    const reapedAtMs = Date.now();
    const terminalOutcome = clockSays(reason) ? "lease_expired" : (trace?.terminalOutcome ?? "ok");
    this.retirement = {
      leaseId: this.leaseId,
      generation: this.generation,
      reason,
      outcome: terminalOutcome,
      revokedAtMs: this.#cutAtMs,
      reapedAtMs,
      reapedPid,
      idempotentReplay: false,
      trace: trace && { ...trace, endedAtMs: reapedAtMs, terminalOutcome },
    };
    this.#gone.resolve(this.retirement);
    return this.retirement;
  }
}
