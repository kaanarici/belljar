// SPDX-License-Identifier: Apache-2.0
import type {
  PageSnapshot,
  SnapshotOptions,
  WatchCatalogInput,
  WatchCatalogResult,
  WatchEvent,
} from "@belljar/contracts";
import { SnapshotTracker } from "./snapshot.ts";
import { applySnapshotTokenBudget, assertSnapshotBudget, estimateTokens } from "./snapshot-budget.ts";
import { unifiedLineDiff } from "./watch.ts";

const MAX_WATCH_STREAMS = 8;
const MAX_RETAINED_EVENTS = 128;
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

interface WatchStreamState {
  readonly key: string;
  readonly tracker: SnapshotTracker;
  readonly events: WatchEvent[];
  lastFrame: WatchFrame | null;
  seq: number;
  droppedBefore: number;
  lastUsedAtMs: number;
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

/**
 * Owner-side bounded watch journal for the generated `watch` catalog operation.
 * Keeps read-only `@wN` ref tables completely separate from owner `@eN` refs and `latestSnapshotId`.
 */
export class SessionWatchJournal {
  private readonly streams = new Map<string, WatchStreamState>();

  constructor(private readonly source: WatchJournalSource) {}

  currentCursor(args: WatchCatalogInput = {}): number {
    return this.streams.get(streamKeyOf(args))?.seq ?? 0;
  }

  private getOrCreateStream(key: string): WatchStreamState {
    const existing = this.streams.get(key);
    if (existing) {
      existing.lastUsedAtMs = Date.now();
      return existing;
    }
    if (this.streams.size >= MAX_WATCH_STREAMS) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [k, st] of this.streams) {
        if (st.lastUsedAtMs < oldestAt) {
          oldestAt = st.lastUsedAtMs;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) this.streams.delete(oldestKey);
    }
    const created: WatchStreamState = {
      key,
      tracker: new SnapshotTracker(),
      events: [],
      lastFrame: null,
      seq: 0,
      droppedBefore: 0,
      lastUsedAtMs: Date.now(),
    };
    this.streams.set(key, created);
    return created;
  }

  private appendEvent(stream: WatchStreamState, event: WatchEvent): void {
    stream.events.push(event);
    if (stream.events.length > MAX_RETAINED_EVENTS) {
      const drop = stream.events.length - MAX_RETAINED_EVENTS;
      stream.events.splice(0, drop);
      const first = stream.events[0];
      if (first) stream.droppedBefore = first.seq - 1;
    }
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
      this.appendEvent(stream, {
        kind: "initial",
        seq: stream.seq,
        timestampMs: Date.now(),
        url: next.url,
        snapshotId: next.snapshotId,
        tree: next.tree,
        estimatedTokens: estimateTokens(next.tree),
        truncated: next.truncated,
      });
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

  private sliceBounded(stream: WatchStreamState, after: number, limit: number): WatchCatalogResult {
    const matching = stream.events.filter((ev) => ev.seq > after);
    const selected: WatchEvent[] = [];
    let bytes = 0;
    let truncated = false;
    for (const ev of matching) {
      if (selected.length >= limit) break;
      const evBytes = Buffer.byteLength(JSON.stringify(ev), "utf8");
      if (selected.length > 0 && bytes + evBytes > MAX_WATCH_REPLY_BYTES) {
        truncated = true;
        break;
      }
      selected.push(ev);
      bytes += evBytes;
    }
    const lastSelected = selected.at(-1);
    const cursor = lastSelected ? lastSelected.seq : Math.max(after, stream.seq);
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
    const stream = this.getOrCreateStream(streamKeyOf(args));

    const alreadyPending = stream.events.some((ev) => ev.seq > after);
    if (!alreadyPending || after === 0) {
      await this.sampleOnce(stream, args, debounceMs);
    }

    if (!stream.events.some((ev) => ev.seq > after) && waitMs > 0) {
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

    return this.sliceBounded(stream, after, limit);
  }
}
