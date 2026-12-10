// SPDX-License-Identifier: Apache-2.0
import { type ForkMode, type ForkSessionOptions, READ_ONLY_EGRESS_BLOCKED } from "@belljar/contracts";
import { type BrowserSession, MAX_FORK_COUNT } from "./session.ts";

/** `blockedReason` on receipts for writes a speculative branch's read-only egress refused. */
export const SPECULATIVE_MUTATION_BLOCKED = READ_ONLY_EGRESS_BLOCKED;

export interface BranchContext {
  readonly index: number;
  /** Aborted on timeout, on the caller's `signal`, or when the branch loses a race. */
  readonly signal: AbortSignal;
  readonly forkMode: ForkMode;
}

export type BranchFn<T> = (session: BrowserSession, ctx: BranchContext) => Promise<T>;

export interface BranchOptions {
  /**
   * Forks clone the browser, not the server: by default every clone is forked with a `readOnly`
   * egress policy, armed before the clone loads anything, that refuses methods other than
   * GET/HEAD/OPTIONS and WebSockets from pages, iframes, and workers. Side-effecting GETs still go out.
   */
  readonly allowMutations?: boolean;
  /** Per-branch deadline; an overdue branch is aborted and its outcome rejected. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fork?: Omit<ForkSessionOptions, "count">;
}

interface OutcomeBase {
  readonly index: number;
  readonly durationMs: number;
  readonly forkMode: ForkMode;
  /** Requests the read-only guard blocked in this branch. */
  readonly blockedMutations: number;
}

export type BranchOutcome<T> =
  | (OutcomeBase & { readonly status: "fulfilled"; readonly value: T })
  | (OutcomeBase & { readonly status: "rejected"; readonly reason: unknown });

export interface RaceOptions<T> extends BranchOptions {
  /** A fulfilled branch wins only if this returns true (default: any fulfilled branch). */
  readonly accept?: (value: T) => boolean;
  /** Keep the winning clone open and return it; the caller must close it. */
  readonly keepWinner?: boolean;
}

export interface RaceResult<T> {
  readonly winnerIndex: number;
  readonly value: T;
  readonly branchCount: number;
  readonly forkMode: ForkMode;
  /** Winning branch's run time. */
  readonly durationMs: number;
  /** Requests the read-only guard blocked in the winning branch. */
  readonly blockedMutations: number;
}

export interface KeptRaceResult<T> extends RaceResult<T> {
  readonly winner: BrowserSession;
}

interface Lane<T> {
  readonly index: number;
  readonly session: BrowserSession;
  readonly forkMode: ForkMode;
  readonly controller: AbortController;
  readonly fn: BranchFn<T>;
}

const blockedMutations = (session: BrowserSession): number =>
  session.receipts().filter((r) => r.blockedReason === READ_ONLY_EGRESS_BLOCKED).length;

function abortError(message: string, name = "AbortError"): DOMException {
  return new DOMException(message, name);
}

async function closeSessions(sessions: readonly BrowserSession[]): Promise<void> {
  const failures = (await Promise.allSettled(sessions.map((s) => s.close("completed"))))
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => r.reason);
  if (failures.length > 0) {
    throw new AggregateError(failures, `failed to close ${failures.length} speculative branch session(s)`);
  }
}

/** Forks once (read-only unless `allowMutations`) and wires per-branch abort; returns a disposer for timers/listeners. */
async function forkLanes<T>(
  parent: BrowserSession,
  branches: readonly BranchFn<T>[],
  options: BranchOptions,
): Promise<{ lanes: Lane<T>[]; release: () => void }> {
  const count = branches.length;
  if (!Number.isInteger(count) || count < 1 || count > MAX_FORK_COUNT) {
    throw new RangeError(`branch count must be an integer in 1..${MAX_FORK_COUNT}`);
  }
  const { timeoutMs } = options;
  if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    throw new RangeError("timeoutMs must be a positive finite number");
  }
  options.signal?.throwIfAborted();

  const fork = options.fork ?? {};
  const clones = await parent.fork(
    count,
    options.allowMutations
      ? fork
      : { ...fork, egressPolicy: { ...(fork.egressPolicy ?? parent.egressPolicy), readOnly: true } },
  );
  const lanes: Lane<T>[] = [];
  try {
    for (const [index, fn] of branches.entries()) {
      const session = clones[index];
      if (!session) throw new Error(`fork returned ${clones.length} of ${count} sessions`);
      const forkMode = session.forkMetadata?.forkMode;
      if (!forkMode) throw new Error(`fork clone ${index} has no fork metadata`);
      lanes.push({ index, session, forkMode, controller: new AbortController(), fn });
    }
    // An abort that landed while forking would otherwise never reach the lanes.
    options.signal?.throwIfAborted();
  } catch (error) {
    await closeSessions(clones).catch(() => {});
    throw error;
  }

  const abortAll = (reason: unknown) => {
    for (const lane of lanes) lane.controller.abort(reason);
  };
  const onParentAbort = () => abortAll(options.signal?.reason);
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(
          () => abortAll(abortError(`branch timed out after ${timeoutMs}ms`, "TimeoutError")),
          timeoutMs,
        );
  return {
    lanes,
    release: () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onParentAbort);
    },
  };
}

/** Runs one lane to an outcome; never rejects, and settles as soon as the lane's signal aborts. */
async function runLane<T>(lane: Lane<T>): Promise<BranchOutcome<T>> {
  const { index, forkMode, session, controller } = lane;
  const { signal } = controller;
  const startedAt = performance.now();
  const base = () => ({
    index,
    forkMode,
    durationMs: performance.now() - startedAt,
    blockedMutations: blockedMutations(session),
  });
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const value = await Promise.race([lane.fn(session, { index, signal, forkMode }), aborted]);
    return { status: "fulfilled", value, ...base() };
  } catch (reason) {
    return { status: "rejected", reason, ...base() };
  }
}

/**
 * Forks `parent` once per branch and runs every branch concurrently on its own clone. Every clone is
 * closed before this returns; `parent` is never touched beyond the fork.
 */
export async function branchSession<T>(
  parent: BrowserSession,
  branches: readonly BranchFn<T>[],
  options: BranchOptions = {},
): Promise<BranchOutcome<T>[]> {
  const { lanes, release } = await forkLanes(parent, branches, options);
  try {
    return await Promise.all(lanes.map(runLane));
  } finally {
    release();
    for (const lane of lanes) lane.controller.abort(abortError("branch finished"));
    await closeSessions(lanes.map((lane) => lane.session));
  }
}

/**
 * Races branches on forked clones: the first to fulfill and pass `accept` wins, every loser is
 * aborted and closed. Throws `AggregateError` (all clones closed) when no branch wins.
 */
export function raceSession<T>(
  parent: BrowserSession,
  branches: readonly BranchFn<T>[],
  options: RaceOptions<T> & { readonly keepWinner: true },
): Promise<KeptRaceResult<T>>;
export function raceSession<T>(
  parent: BrowserSession,
  branches: readonly BranchFn<T>[],
  options?: RaceOptions<T>,
): Promise<RaceResult<T>>;
export async function raceSession<T>(
  parent: BrowserSession,
  branches: readonly BranchFn<T>[],
  options: RaceOptions<T> = {},
): Promise<RaceResult<T> | KeptRaceResult<T>> {
  const { lanes, release } = await forkLanes(parent, branches, options);
  const accept = options.accept ?? (() => true);
  const failures: unknown[] = [];
  let won: { lane: Lane<T>; value: T; durationMs: number; blockedMutations: number } | undefined;

  try {
    await new Promise<void>((resolve) => {
      let pending = lanes.length;
      for (const lane of lanes) {
        void runLane(lane).then((outcome) => {
          if (!won) {
            if (outcome.status === "rejected") {
              failures[lane.index] = outcome.reason;
            } else {
              try {
                if (accept(outcome.value))
                  won = {
                    lane,
                    value: outcome.value,
                    durationMs: outcome.durationMs,
                    blockedMutations: outcome.blockedMutations,
                  };
                else failures[lane.index] = new Error(`branch ${lane.index} result rejected by accept`);
              } catch (error) {
                failures[lane.index] = error;
              }
            }
          }
          pending -= 1;
          if (won || pending === 0) resolve();
        });
      }
    });
  } finally {
    release();
  }

  const winner = won;
  const losers = lanes.filter((lane) => lane !== winner?.lane);
  for (const lane of losers) lane.controller.abort(abortError("lost the race"));
  const keep = winner !== undefined && options.keepWinner === true;
  try {
    await closeSessions((keep ? losers : lanes).map((lane) => lane.session));
  } catch (error) {
    if (keep) await winner.lane.session.close("completed").catch(() => {});
    throw error;
  }

  if (!winner) {
    throw new AggregateError(
      failures,
      `all ${lanes.length} speculative branches failed or were not accepted`,
    );
  }
  const result: RaceResult<T> = {
    winnerIndex: winner.lane.index,
    value: winner.value,
    branchCount: lanes.length,
    forkMode: winner.lane.forkMode,
    durationMs: winner.durationMs,
    blockedMutations: winner.blockedMutations,
  };
  return keep ? { ...result, winner: winner.lane.session } : result;
}
