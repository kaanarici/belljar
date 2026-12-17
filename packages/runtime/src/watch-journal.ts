// SPDX-License-Identifier: Apache-2.0
import type {
  PageSnapshot,
  SnapshotOptions,
  WatchCatalogInput,
  WatchCatalogResult,
  WatchEvent,
  WatchResetReason,
} from "@belljar/contracts";
import { SnapshotTracker } from "./snapshot.ts";
import { applySnapshotTokenBudget, assertSnapshotBudget, estimateTokens } from "./snapshot-budget.ts";
import { unifiedLineDiff } from "./watch.ts";

const MAX_WATCH_STREAMS = 8;
const MAX_EVICTED_KEYS = 256;
const MAX_RETAINED_EVENTS = 128;
const MAX_STREAM_RETAINED_BYTES = 512 * 1024;
const MAX_EVENT_AGE_MS = 60_000;
const MAX_WATCH_REPLY_BYTES = 256 * 1024;
const DEFAULT_WATCH_LIMIT = 20;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_DEBOUNCE_MS = 50;
const MAX_SETTLE_ROUNDS = 4;

interface WatchFrame {
  readonly url: string;
  readonly snapshotId: number;
  readonly tree: string;
  readonly truncated: boolean;
}

interface RetainedWatchEvent {
  readonly event: WatchEvent;
  readonly bytes: number;
}

interface WatchStreamState {
  readonly key: string;
  readonly tracker: SnapshotTracker;
  readonly events: RetainedWatchEvent[];
  retainedBytes: number;
  lastFrame: WatchFrame | null;
  seq: number;
  droppedBefore: number;
  lastUsedAtMs: number;
  recreatedAfterEviction: boolean;
}

export interface WatchJournalOptions {
  readonly maxStreams?: number;
  readonly maxRetainedEvents?: number;
  readonly maxStreamRetainedBytes?: number;
  readonly maxEventAgeMs?: number;
}

export interface WatchJournalSource {
  captureReadOnlySnapshot(tracker: SnapshotTracker, options: SnapshotOptions): Promise<PageSnapshot>;
  isClosed(): boolean;
}

function streamKeyOf(args: WatchCatalogInput): string {
  return JSON.stringify({
    query: args.query?.trim().toLowerCase() ?? "",
    budgetTokens: args.budgetTokens ?? null,
    interactive: args.interactive === true,
  });
}

function sameFrame(a: WatchFrame, b: WatchFrame): boolean {
  return a.url === b.url && a.tree === b.tree;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function initialEventFromFrame(frame: WatchFrame, seq: number, timestampMs: number): WatchEvent {
  return {
    kind: "initial",
    seq,
    timestampMs,
    url: frame.url,
    snapshotId: frame.snapshotId,
    tree: frame.tree,
    estimatedTokens: estimateTokens(frame.tree),
    truncated: frame.truncated,
  };
}

/**
 * Owner-side bounded watch journal for the generated `watch` catalog operation.
 * Keeps read-only `@wN` ref tables completely separate from owner `@eN` refs and `latestSnapshotId`.
 */
export class SessionWatchJournal {
  private readonly streams = new Map<string, WatchStreamState>();
  private readonly evictedKeys = new Set<string>();
  private readonly maxStreams: number;
  private readonly maxRetainedEvents: number;
  private readonly maxStreamRetainedBytes: number;
  private readonly maxEventAgeMs: number;

  constructor(
    private readonly source: WatchJournalSource,
    options: WatchJournalOptions = {},
  ) {
    this.maxStreams = Math.max(1, options.maxStreams ?? MAX_WATCH_STREAMS);
    this.maxRetainedEvents = Math.max(1, options.maxRetainedEvents ?? MAX_RETAINED_EVENTS);
    this.maxStreamRetainedBytes = Math.max(
      4 * 1024,
      options.maxStreamRetainedBytes ?? MAX_STREAM_RETAINED_BYTES,
    );
    this.maxEventAgeMs = Math.max(100, options.maxEventAgeMs ?? MAX_EVENT_AGE_MS);
  }

  currentCursor(args: WatchCatalogInput = {}): number {
    return this.streams.get(streamKeyOf(args))?.seq ?? 0;
  }

  private rememberEvicted(key: string): void {
    this.evictedKeys.delete(key);
    this.evictedKeys.add(key);
    if (this.evictedKeys.size > MAX_EVICTED_KEYS) {
      const oldest = this.evictedKeys.values().next().value;
      if (oldest !== undefined) this.evictedKeys.delete(oldest);
    }
  }

  private getOrCreateStream(key: string): { stream: WatchStreamState; justEvicted: boolean } {
    const existing = this.streams.get(key);
    if (existing) {
      existing.lastUsedAtMs = Date.now();
      return { stream: existing, justEvicted: false };
    }
    if (this.streams.size >= this.maxStreams) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [k, st] of this.streams) {
        if (st.lastUsedAtMs < oldestAt) {
          oldestAt = st.lastUsedAtMs;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) {
        this.streams.delete(oldestKey);
        this.rememberEvicted(oldestKey);
      }
    }
    const justEvicted = this.evictedKeys.delete(key);
    const created: WatchStreamState = {
      key,
      tracker: new SnapshotTracker(),
      events: [],
      retainedBytes: 0,
      lastFrame: null,
      seq: 0,
      droppedBefore: 0,
      lastUsedAtMs: Date.now(),
      recreatedAfterEviction: justEvicted,
    };
    this.streams.set(key, created);
    return { stream: created, justEvicted };
  }

  private pruneEvents(stream: WatchStreamState, nowMs: number): void {
    let droppedSeq = stream.droppedBefore;
    while (stream.events.length > 0) {
      const first = stream.events[0];
      if (!first) break;
      const overCount = stream.events.length > this.maxRetainedEvents;
      const overBytes = stream.events.length > 1 && stream.retainedBytes > this.maxStreamRetainedBytes;
      const overAge = nowMs - first.event.timestampMs > this.maxEventAgeMs;
      if (!overCount && !overBytes && !overAge) break;
      stream.events.shift();
      stream.retainedBytes = Math.max(0, stream.retainedBytes - first.bytes);
      droppedSeq = Math.max(droppedSeq, first.event.seq);
    }
    stream.droppedBefore = droppedSeq;
  }

  private appendEvent(stream: WatchStreamState, event: WatchEvent): void {
    const bytes = Buffer.byteLength(JSON.stringify(event), "utf8");
    stream.events.push({ event, bytes });
    stream.retainedBytes += bytes;
    this.pruneEvents(stream, event.timestampMs);
  }

  private async captureFrame(stream: WatchStreamState, args: WatchCatalogInput): Promise<WatchFrame | null> {
    if (this.source.isClosed()) return null;
    const snap = await this.source.captureReadOnlySnapshot(stream.tracker, {
      diff: false,
      readOnly: true,
      ...(args.query !== undefined ? { query: args.query } : {}),
      ...(args.interactive !== undefined ? { interactive: args.interactive } : {}),
    });
    const watchTree = snap.tree.replace(/@(f\d+)?e(\d+)/g, "@$1w$2");
    if (args.budgetTokens === undefined) {
      return { url: snap.url, snapshotId: snap.snapshotId, tree: watchTree, truncated: false };
    }
    const { snapshot, budget } = applySnapshotTokenBudget({ ...snap, tree: watchTree }, args.budgetTokens);
    return {
      url: snapshot.url,
      snapshotId: snapshot.snapshotId,
      tree: snapshot.tree,
      truncated: budget.truncated,
    };
  }

  private async sampleOnce(
    stream: WatchStreamState,
    args: WatchCatalogInput,
    debounceMs: number,
  ): Promise<boolean> {
    let next = await this.captureFrame(stream, args);
    if (!next) return false;
    if (!stream.lastFrame) {
      stream.seq += 1;
      stream.lastFrame = next;
      this.appendEvent(stream, initialEventFromFrame(next, stream.seq, Date.now()));
      return true;
    }
    if (sameFrame(next, stream.lastFrame)) return false;
    for (let round = 0; round < MAX_SETTLE_ROUNDS && debounceMs > 0; round++) {
      await sleep(debounceMs);
      const settled = await this.captureFrame(stream, args);
      if (!settled) return false;
      const stable = sameFrame(settled, next);
      next = settled;
      if (stable) break;
    }
    if (sameFrame(next, stream.lastFrame)) return false;
    const { diff, addedLines, removedLines } = unifiedLineDiff(stream.lastFrame.tree, next.tree);
    const urlChanged = next.url !== stream.lastFrame.url;
    stream.seq += 1;
    stream.lastFrame = next;
    this.appendEvent(stream, {
      kind: "diff",
      seq: stream.seq,
      timestampMs: Date.now(),
      url: next.url,
      urlChanged,
      snapshotId: next.snapshotId,
      diff,
      addedLines,
      removedLines,
      estimatedTokens: estimateTokens(diff),
      truncated: next.truncated,
    });
    return true;
  }

  private buildResetReply(stream: WatchStreamState, resetReason: WatchResetReason): WatchCatalogResult {
    const events: WatchEvent[] = stream.lastFrame
      ? [initialEventFromFrame(stream.lastFrame, stream.seq, Date.now())]
      : [];
    return {
      cursor: stream.seq,
      events,
      hasMore: false,
      truncated: false,
      droppedBefore: stream.droppedBefore,
      reset: true,
      resetReason,
    };
  }

  private sliceBounded(stream: WatchStreamState, after: number, limit: number): WatchCatalogResult {
    const matching = stream.events.filter((entry) => entry.event.seq > after);
    const selected: WatchEvent[] = [];
    let bytes = 0;
    let truncated = false;
    for (const entry of matching) {
      if (selected.length >= limit) break;
      if (selected.length > 0 && bytes + entry.bytes > MAX_WATCH_REPLY_BYTES) {
        truncated = true;
        break;
      }
      selected.push(entry.event);
      bytes += entry.bytes;
    }
    const lastSelected = selected.at(-1);
    const cursor = lastSelected ? lastSelected.seq : stream.seq;
    const hasMore = matching.length > selected.length;
    return {
      cursor,
      events: selected,
      hasMore,
      truncated,
      droppedBefore: stream.droppedBefore,
    };
  }

  async poll(args: WatchCatalogInput = {}): Promise<WatchCatalogResult> {
    if (args.budgetTokens !== undefined) assertSnapshotBudget(args.budgetTokens);
    const after = args.after ?? 0;
    const limit = args.limit ?? DEFAULT_WATCH_LIMIT;
    const waitMs = args.waitMs ?? 0;
    const pollIntervalMs = args.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const debounceMs = args.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    const { stream, justEvicted } = this.getOrCreateStream(streamKeyOf(args));
    this.pruneEvents(stream, Date.now());

    // Detect stale cursor from an evicted stream or compacted ring history before slicing.
    let resetReason: WatchResetReason | undefined;
    if (after > 0) {
      if (justEvicted) {
        resetReason = "stream_evicted";
      } else if (after > stream.seq) {
        resetReason = stream.recreatedAfterEviction ? "stream_evicted" : "cursor_out_of_range";
      } else if (after < stream.droppedBefore) {
        resetReason = "cursor_out_of_range";
      }
    }

    if (resetReason) {
      await this.sampleOnce(stream, args, debounceMs);
      this.pruneEvents(stream, Date.now());
      return this.buildResetReply(stream, resetReason);
    }

    const alreadyPending = stream.events.some((entry) => entry.event.seq > after);
    if (!alreadyPending || after === 0) {
      await this.sampleOnce(stream, args, debounceMs);
    }

    if (!stream.events.some((entry) => entry.event.seq > after) && waitMs > 0) {
      const deadline = Date.now() + waitMs;
      while (!this.source.isClosed() && Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(pollIntervalMs, remaining));
        if (this.source.isClosed()) break;
        const added = await this.sampleOnce(stream, args, debounceMs);
        if (added) break;
      }
    }

    this.pruneEvents(stream, Date.now());
    return this.sliceBounded(stream, after, limit);
  }
}
