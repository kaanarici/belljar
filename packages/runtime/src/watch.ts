import type { PageSnapshot, SnapshotOptions } from "@belljar/contracts";
import { applySnapshotTokenBudget, assertSnapshotBudget, estimateTokens } from "./snapshot-budget.ts";
import { lineDiffOps } from "./snapshot-diff.ts";

/** Anything that can take a snapshot: `RuntimeSession`, `BrowserSession`, or a test double. */
export interface WatchSnapshotSource {
  snapshot(options?: SnapshotOptions): Promise<PageSnapshot>;
  isClosed?(): boolean;
  /** Optional cheap revision token; unchanged tokens let idle watch polls skip full DOM snapshots. */
  watchRevision?(): Promise<string | null>;
}

export interface WatchOptions {
  readonly query?: string;
  readonly budgetTokens?: number;
  readonly debounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxEvents?: number;
  /** Force a full reconciliation snapshot every N idle polls even if `watchRevision` is unchanged. */
  readonly reconcileEveryPolls?: number;
  readonly signal?: AbortSignal;
}

export type WatchEvent =
  | {
      readonly kind: "initial";
      readonly seq: number;
      readonly timestampMs: number;
      readonly url: string;
      readonly snapshotId: number;
      readonly tree: string;
      readonly estimatedTokens: number;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "diff";
      readonly seq: number;
      readonly timestampMs: number;
      readonly url: string;
      readonly urlChanged: boolean;
      readonly snapshotId: number;
      readonly diff: string;
      readonly addedLines: number;
      readonly removedLines: number;
      readonly estimatedTokens: number;
      readonly truncated: boolean;
    };

interface Frame {
  readonly url: string;
  readonly snapshotId: number;
  readonly tree: string;
  readonly truncated: boolean;
}

const clamp = (value: number | undefined, fallback: number, min: number, max: number): number =>
  value === undefined || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, Math.floor(value)));

const MAX_SETTLE_ROUNDS = 8;
const DEFAULT_RECONCILE_EVERY_POLLS = 10;

async function readWatchRevision(source: WatchSnapshotSource): Promise<string | null> {
  if (!source.watchRevision) return null;
  try {
    return await source.watchRevision();
  } catch {
    return null;
  }
}

/** Zero-context unified diff (`@@ -a,b +c,d @@` hunks) between two rendered trees. */
export function unifiedLineDiff(
  prev: string,
  curr: string,
): { diff: string; addedLines: number; removedLines: number } {
  const out: string[] = [];
  let added = 0;
  let removed = 0;
  let oldLine = 1;
  let newLine = 1;
  let hunk: { oldStart: number; newStart: number; lines: string[]; del: number; ins: number } | null = null;
  const flush = () => {
    if (!hunk) return;
    const oldStart = hunk.del === 0 ? hunk.oldStart - 1 : hunk.oldStart;
    const newStart = hunk.ins === 0 ? hunk.newStart - 1 : hunk.newStart;
    out.push(`@@ -${oldStart},${hunk.del} +${newStart},${hunk.ins} @@`, ...hunk.lines);
    hunk = null;
  };
  for (const op of lineDiffOps(prev.split("\n"), curr.split("\n"))) {
    if (op.type === "equal") {
      flush();
      oldLine++;
      newLine++;
      continue;
    }
    hunk ??= { oldStart: oldLine, newStart: newLine, lines: [], del: 0, ins: 0 };
    if (op.type === "delete") {
      hunk.lines.push(`-${op.line}`);
      hunk.del++;
      removed++;
      oldLine++;
    } else {
      hunk.lines.push(`+${op.line}`);
      hunk.ins++;
      added++;
      newLine++;
    }
  }
  flush();
  return { diff: out.join("\n"), addedLines: added, removedLines: removed };
}

/**
 * Polls `source` and yields an `initial` frame, then a `diff` only when the URL or rendered tree changed.
 * Ends on abort, `maxEvents`, a closed source, or consumer `break`, leaving no timers behind.
 */
export async function* watchSession(
  source: WatchSnapshotSource,
  options: WatchOptions = {},
): AsyncGenerator<WatchEvent, void, void> {
  if (options.budgetTokens !== undefined) assertSnapshotBudget(options.budgetTokens);
  const debounceMs = clamp(options.debounceMs, 150, 0, 10_000);
  const pollIntervalMs = clamp(options.pollIntervalMs, 250, 10, 60_000);
  const maxEvents = clamp(options.maxEvents, Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
  const reconcileEveryPolls = clamp(options.reconcileEveryPolls, DEFAULT_RECONCILE_EVERY_POLLS, 1, 1_000);

  const stop = new AbortController();
  const onAbort = () => stop.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) stop.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const onStop = () => wake?.();
  stop.signal.addEventListener("abort", onStop);

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stop.signal.aborted) return resolve();
      wake = resolve;
      timer = setTimeout(() => {
        timer = undefined;
        resolve();
      }, ms);
    });
  const done = () => stop.signal.aborted || source.isClosed?.() === true;
  const capture = async (): Promise<Frame | null> => {
    try {
      const snap = await source.snapshot({
        diff: false,
        signal: stop.signal,
        ...(options.query ? { query: options.query } : {}),
      });
      if (options.budgetTokens === undefined) {
        return { url: snap.url, snapshotId: snap.snapshotId, tree: snap.tree, truncated: false };
      }
      const { snapshot, budget } = applySnapshotTokenBudget(snap, options.budgetTokens);
      return {
        url: snapshot.url,
        snapshotId: snapshot.snapshotId,
        tree: snapshot.tree,
        truncated: budget.truncated,
      };
    } catch (error) {
      if (done()) return null;
      throw error;
    }
  };
  const same = (a: Frame, b: Frame) => a.url === b.url && a.tree === b.tree;

  try {
    if (done()) return;
    let lastRev = source.watchRevision ? await readWatchRevision(source) : null;
    if (done()) return;
    let last = await capture();
    if (!last) return;
    let idlePolls = 0;
    let seq = 1;
    yield {
      kind: "initial",
      seq,
      timestampMs: Date.now(),
      url: last.url,
      snapshotId: last.snapshotId,
      tree: last.tree,
      estimatedTokens: estimateTokens(last.tree),
      truncated: last.truncated,
    };

    while (seq < maxEvents) {
      await sleep(pollIntervalMs);
      if (done()) return;
      if (source.watchRevision) {
        const rev = await readWatchRevision(source);
        if (done()) return;
        if (rev !== null && lastRev !== null && rev === lastRev && idlePolls + 1 < reconcileEveryPolls) {
          idlePolls++;
          continue;
        }
        idlePolls = 0;
        lastRev = rev;
      }
      let next = await capture();
      if (!next) return;
      if (same(next, last)) continue;
      let settledRev = lastRev;
      for (let round = 0; round < MAX_SETTLE_ROUNDS && debounceMs > 0; round++) {
        await sleep(debounceMs);
        if (done()) return;
        if (source.watchRevision) {
          settledRev = await readWatchRevision(source);
          if (done()) return;
        }
        const settled = await capture();
        if (!settled) return;
        const stable = same(settled, next);
        next = settled;
        if (stable) break;
      }
      lastRev = settledRev;
      if (same(next, last)) continue;
      const { diff, addedLines, removedLines } = unifiedLineDiff(last.tree, next.tree);
      seq++;
      yield {
        kind: "diff",
        seq,
        timestampMs: Date.now(),
        url: next.url,
        urlChanged: next.url !== last.url,
        snapshotId: next.snapshotId,
        diff,
        addedLines,
        removedLines,
        estimatedTokens: estimateTokens(diff),
        truncated: next.truncated,
      };
      last = next;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    stop.signal.removeEventListener("abort", onStop);
    options.signal?.removeEventListener("abort", onAbort);
    stop.abort();
  }
}
