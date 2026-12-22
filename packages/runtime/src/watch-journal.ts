// SPDX-License-Identifier: Apache-2.0
// What changed on a page, as numbered events. Whoever reads them says which one it had last.
import type {
  PageSnapshot,
  SnapshotOptions,
  WatchCatalogInput,
  WatchCatalogResult,
  WatchEvent,
} from "@belljar/contracts";
import { SnapshotTracker } from "./snapshot.ts";
import { assertSnapshotBudget, estimateTokens, trimTree } from "./snapshot-budget.ts";
import { unifiedLineDiff } from "./snapshot-diff.ts";
import { REF } from "./snapshot-lines.ts";
import { pause } from "./waiting.ts";

const MAX_STREAMS = 8;
const MAX_EVENTS = 128;
const MAX_BYTES = 512 * 1024;
const MAX_AGE_MS = 60_000;
const MAX_REPLY_BYTES = 256 * 1024;
const MAX_SETTLE_ROUNDS = 4;

interface Frame {
  readonly url: string;
  readonly snapshotId: number;
  readonly tree: string;
  readonly truncated: boolean;
}

const isSame = (a: Frame, b: Frame) => a.url === b.url && a.tree === b.tree;
const initial = (frame: Frame, seq: number): WatchEvent => {
  const estimatedTokens = estimateTokens(frame.tree);
  return { kind: "initial", seq, timestampMs: Date.now(), ...frame, estimatedTokens };
};

export interface WatchJournalSource {
  captureReadOnlySnapshot(tracker: SnapshotTracker, options: SnapshotOptions): Promise<PageSnapshot>;
  isClosed(): boolean;
}

/** One way to look at the page, and what it has seen. */
class WatchStream {
  readonly #tracker = new SnapshotTracker();
  readonly #events: { readonly event: WatchEvent; readonly bytes: number }[] = [];
  #bytes = 0;
  #frame?: Frame;
  #droppedBefore: number;
  seq: number;

  constructor(
    private readonly source: WatchJournalSource,
    /** Numbers up to this one belong to streams that are gone. */
    private readonly start: number,
  ) {
    this.seq = start;
    this.#droppedBefore = start;
  }

  async #look({ query, interactive, budgetTokens }: WatchCatalogInput): Promise<Frame | undefined> {
    if (this.source.isClosed()) return undefined;
    const wanted = { diff: false, readOnly: true, query, interactive };
    const page = await this.source.captureReadOnlySnapshot(this.#tracker, wanted);
    // Refs of another kind: nobody can click what was only watched.
    const all = page.tree.replace(REF, (ref) => ref.replace("e", "w")).split("\n");
    const { lines, kept } =
      budgetTokens === undefined ? { lines: all, kept: all.length } : trimTree(all, page.nodes, budgetTokens);
    const { url, snapshotId } = page;
    return { url, snapshotId, tree: lines.join("\n"), truncated: kept < all.length };
  }

  /** Looks for a change, and waits a little for the end of one. */
  async #sample(args: WatchCatalogInput): Promise<void> {
    const { debounceMs = 50 } = args;
    let frame = await this.#look(args);
    const isNew = () => frame && !(this.#frame && isSame(frame, this.#frame));
    const rounds = debounceMs > 0 && this.#frame && isNew() ? MAX_SETTLE_ROUNDS : 0;
    for (let round = 0; frame && round < rounds; round++) {
      await pause(debounceMs);
      const before = frame;
      frame = await this.#look(args);
      if (frame && isSame(frame, before)) break;
    }
    if (!frame || !isNew()) return;
    const before = this.#frame;
    this.#frame = frame;
    this.seq++;
    const { tree, ...seen } = frame;
    const { diff, ...counts } = unifiedLineDiff(before?.tree ?? "", tree);
    const event: WatchEvent = before
      ? {
          kind: "diff",
          seq: this.seq,
          timestampMs: Date.now(),
          ...seen,
          urlChanged: frame.url !== before.url,
          diff,
          ...counts,
          estimatedTokens: estimateTokens(diff),
        }
      : initial(frame, this.seq);
    const bytes = Buffer.byteLength(JSON.stringify(event));
    this.#events.push({ event, bytes });
    this.#bytes += bytes;
  }

  #forget(): void {
    for (const { event, bytes } of [...this.#events]) {
      const { length } = this.#events;
      const isTooMuch = length > MAX_EVENTS || (length > 1 && this.#bytes > MAX_BYTES);
      if (!isTooMuch && Date.now() - event.timestampMs <= MAX_AGE_MS) return;
      this.#events.shift();
      this.#bytes -= bytes;
      this.#droppedBefore = event.seq;
    }
  }

  async poll(args: WatchCatalogInput): Promise<WatchCatalogResult> {
    const { after = 0, limit = 20, waitMs = 0, pollIntervalMs = 100 } = args;
    this.#forget();
    const isOfAnother = after > 0 && after <= this.start;
    const hasNews = () => (this.#events.at(-1)?.event.seq ?? 0) > after;
    let isLost = isOfAnother || after > this.seq || after < this.#droppedBefore;
    if (isLost || !after || !hasNews()) await this.#sample(args);
    const deadline = Date.now() + waitMs;
    for (let left = waitMs; left > 0 && !isLost && !hasNews(); left = deadline - Date.now()) {
      if (this.source.isClosed()) break;
      await pause(Math.min(pollIntervalMs, left));
      await this.#sample(args);
    }
    this.#forget();
    // What comes after the last one it had, or the first one if it had none, is no longer here.
    isLost ||= after < this.#droppedBefore;
    if (isLost)
      return {
        cursor: this.seq,
        events: this.#frame ? [initial(this.#frame, this.seq)] : [],
        hasMore: false,
        truncated: false,
        droppedBefore: this.#droppedBefore,
        ...(after > 0 && {
          reset: true,
          resetReason: isOfAnother ? "stream_evicted" : "cursor_out_of_range",
        }),
      };

    const news = this.#events.filter(({ event }) => event.seq > after);
    const events: WatchEvent[] = [];
    let left = MAX_REPLY_BYTES;
    for (const { event, bytes } of news.slice(0, limit)) {
      left -= bytes;
      if (left < 0 && events.length) break;
      events.push(event);
    }
    return {
      cursor: events.at(-1)?.seq ?? this.seq,
      events,
      hasMore: news.length > events.length,
      truncated: events.length < Math.min(limit, news.length),
      droppedBefore: this.#droppedBefore,
    };
  }
}

const keyOf = ({ query, budgetTokens, interactive }: WatchCatalogInput) =>
  JSON.stringify([query?.trim().toLowerCase() ?? "", budgetTokens, interactive === true]);

/** The watches of one session. Their refs and snapshot numbers have nothing to do with those of its owner. */
export class SessionWatchJournal {
  /** The last one is the one used last. */
  readonly #streams = new Map<string, WatchStream>();
  /** No number of a stream that is gone is higher, so what starts after it never looks like an old one. */
  #lastGone = 0;

  constructor(private readonly source: WatchJournalSource) {}

  currentCursor(args: WatchCatalogInput = {}): number {
    return this.#streams.get(keyOf(args))?.seq ?? 0;
  }

  async poll(args: WatchCatalogInput = {}): Promise<WatchCatalogResult> {
    if (args.budgetTokens !== undefined) assertSnapshotBudget(args.budgetTokens);
    const key = keyOf(args);
    const stream = this.#streams.get(key) ?? new WatchStream(this.source, this.#lastGone);
    this.#streams.delete(key);
    this.#streams.set(key, stream);
    const [oldest] = this.#streams;
    if (oldest && this.#streams.size > MAX_STREAMS) {
      this.#streams.delete(oldest[0]);
      this.#lastGone = Math.max(this.#lastGone, oldest[1].seq);
    }
    return stream.poll(args);
  }
}
