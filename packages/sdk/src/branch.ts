// SPDX-License-Identifier: Apache-2.0
import { type ForkSessionOptions, ignored, READ_ONLY_EGRESS_BLOCKED } from "@belljar/contracts";
import type { BrowserSession } from "./session.ts";

export interface BranchContext {
  readonly index: number;
  /** Aborted on timeout, on the caller's `signal`, or when the branch loses a race. */
  readonly signal: AbortSignal;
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
  readonly stop: AbortController;
  readonly fn: BranchFn<T>;
}

/** Stops and closes copies. None may stay open without anybody knowing. */
async function end(lanes: readonly Lane<unknown>[], why: string): Promise<void> {
  for (const { stop } of lanes) stop.abort(new DOMException(why, "AbortError"));
  const closed = await Promise.allSettled(lanes.map(({ session }) => session.close("completed")));
  const failures = closed.flatMap((one) => (one.status === "rejected" ? [one.reason] : []));
  if (failures.length)
    throw new AggregateError(failures, `failed to close ${failures.length} speculative branch session(s)`);
}

/** One copy for each branch. `release` ends the time limit and lets go of the caller's signal. */
async function forkLanes<T>(
  parent: BrowserSession,
  branches: readonly BranchFn<T>[],
  { allowMutations, timeoutMs, signal, fork = {} }: BranchOptions,
): Promise<{ lanes: Lane<T>[]; release: () => void }> {
  if (timeoutMs !== undefined && !(timeoutMs > 0 && Number.isFinite(timeoutMs)))
    throw new RangeError("timeoutMs must be a positive finite number");
  signal?.throwIfAborted();
  const readOnly = { ...(fork.egressPolicy ?? parent.egressPolicy), readOnly: true };
  const clones = await parent.fork(
    branches.length,
    allowMutations ? fork : { ...fork, egressPolicy: readOnly },
  );
  const lanes = clones.flatMap((session, index) => {
    const fn = branches[index];
    return fn ? [{ index, session, stop: new AbortController(), fn }] : [];
  });
  if (signal?.aborted) {
    await end(lanes, "aborted").catch(ignored("branch: close"));
    throw signal.reason;
  }
  const stopAll = (reason: unknown) => {
    for (const { stop } of lanes) stop.abort(reason);
  };
  const onAbort = () => stopAll(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const isLate = () => stopAll(new DOMException(`branch timed out after ${timeoutMs}ms`, "TimeoutError"));
  const timer = timeoutMs && setTimeout(isLate, timeoutMs);
  const release = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };
  return { lanes, release };
}

/** Runs one branch to its outcome. It never fails, and is over as soon as its signal aborts. */
async function runLane<T>({ index, session, stop: { signal }, fn }: Lane<T>): Promise<BranchOutcome<T>> {
  const startedAt = performance.now();
  const base = () => ({
    index,
    durationMs: performance.now() - startedAt,
    blockedMutations: session
      .receipts()
      .filter(({ blockedReason }) => blockedReason === READ_ONLY_EGRESS_BLOCKED).length,
  });
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const value = await Promise.race([fn(session, { index, signal }), aborted]);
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
    await end(lanes, "branch finished");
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
  { accept = () => true, keepWinner = false, ...options }: RaceOptions<T> = {},
): Promise<RaceResult<T> | KeptRaceResult<T>> {
  const { lanes, release } = await forkLanes(parent, branches, options);
  const attempts = lanes.map(async (lane) => {
    const outcome = await runLane(lane);
    if (outcome.status === "rejected") throw outcome.reason;
    if (!accept(outcome.value)) throw new Error(`branch ${lane.index} result rejected by accept`);
    return { ...outcome, lane };
  });
  const won = await Promise.any(attempts).catch((error: AggregateError) => error);
  release();
  const winner = won instanceof AggregateError ? undefined : won.lane;
  let isKept = false;
  try {
    const losers = lanes.filter((lane) => lane !== winner);
    await end(losers, "lost the race");
    isKept = keepWinner;
  } finally {
    if (!isKept) await winner?.session.close("completed");
  }
  if (won instanceof AggregateError)
    throw new AggregateError(
      won.errors,
      `all ${lanes.length} speculative branches failed or were not accepted`,
    );
  const { index: winnerIndex, value, durationMs, blockedMutations } = won;
  const result = { winnerIndex, value, branchCount: lanes.length, durationMs, blockedMutations };
  return isKept ? { ...result, winner: won.lane.session } : result;
}
