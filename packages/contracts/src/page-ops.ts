import { bool, type Check, int, object, text } from "./shape.ts";

export interface PageOpField {
  readonly type: "integer" | "boolean" | "string";
  readonly min?: number;
  /** Largest integer, or longest string. */
  readonly max?: number;
  readonly description: string;
  /** Offered as an MCP argument. */
  readonly mcp?: boolean;
}

/** What one snapshot reads of a page. A `query` or a `search` reads as far as anything may. */
export const SNAPSHOT_NODES = 500;
/** A page that is hardly longer than that is read to its end: the rest costs less than another look at it. */
export const WHOLE_PAGE_NODES = 750;
export const MAX_SNAPSHOT_NODES = 10_000;
/** The longest piece of text that is not cut. */
export const MAX_SNAPSHOT_TEXT = 100_000;
/** The longest answer to a `query` or a `search`. */
export const MAX_SEARCH_TOKENS = 25_000;
const SNAPSHOT_FIELDS = {
  maxNodes: {
    type: "integer",
    min: 1,
    max: MAX_SNAPSHOT_NODES,
    mcp: true,
    description:
      "Maximum lines and controls to read (default 500, or the whole page up to 750). What is on the screen is read first.",
  },
  maxTextLength: {
    type: "integer",
    min: 1,
    max: MAX_SNAPSHOT_TEXT,
    mcp: true,
    description: "Maximum characters of one piece of text (default 3000). What is cut is counted.",
  },
  includeText: { type: "boolean", description: "Include non-interactive text nodes" },
  interactive: {
    type: "boolean",
    mcp: true,
    description: "Only show controls and their ancestors. Omit to read status text.",
  },
  diff: { type: "boolean", description: "Only lines changed since the previous snapshot" },
  diffOnly: { type: "boolean", mcp: true, description: "Only lines changed since the previous snapshot" },
  query: { type: "string", max: 500, description: "Filter snapshot to matching nodes and ancestors" },
  resetDiff: { type: "boolean", description: "Reset snapshot diff baseline" },
  budgetTokens: {
    type: "integer",
    min: 1,
    max: 200_000,
    description: "Approximate token budget for the rendered tree",
  },
  readOnly: {
    type: "boolean",
    description: "Observe without mutating owner snapshot id or diff baseline",
  },
  search: { type: "string", max: 500, mcp: true, description: "Case-insensitive text to find" },
  contextLines: {
    type: "integer",
    min: 0,
    max: 20,
    mcp: true,
    description: "Lines of context around each search match",
  },
  includeProvenance: {
    type: "boolean",
    description: "Include source locator provenance summary in snapshot reply",
  },
} as const satisfies Record<string, PageOpField>;

const WATCH_FIELDS = {
  after: {
    type: "integer",
    min: 0,
    max: 1_000_000_000,
    mcp: true,
    description: "Watch cursor sequence number to resume from (0 for initial state)",
  },
  limit: {
    type: "integer",
    min: 1,
    max: 100,
    mcp: true,
    description: "Maximum changed events to return in one call",
  },
  waitMs: {
    type: "integer",
    min: 0,
    max: 30_000,
    mcp: true,
    description: "Long-poll wait in ms for a page change when no new events are ready",
  },
  pollIntervalMs: {
    type: "integer",
    min: 10,
    max: 10_000,
    mcp: true,
    description: "Internal observation interval in ms while waiting",
  },
  debounceMs: {
    type: "integer",
    min: 0,
    max: 5_000,
    mcp: true,
    description: "Settle debounce window in ms before emitting a diff",
  },
  query: {
    type: "string",
    max: 500,
    mcp: true,
    description: "Filter observed tree to matching nodes and ancestors",
  },
  budgetTokens: {
    type: "integer",
    min: 1,
    max: 200_000,
    mcp: true,
    description: "Approximate token budget for each watch event",
  },
  interactive: {
    type: "boolean",
    mcp: true,
    description: "Observe only interactive controls and their ancestors",
  },
} as const satisfies Record<string, PageOpField>;

export const PAGE_OPS = {
  snapshot: {
    fields: SNAPSHOT_FIELDS,
    title: "Snapshot page",
    description:
      "Return metadata JSON, then the page as text in reading order, as a raw text block. A control in a sentence is [its words @eN address]; other text holds no refs. Open popups come first. With search, the second block holds only matching lines plus their ancestors, from the whole page (refs are not renumbered).",
  },
  watch: {
    fields: WATCH_FIELDS,
    title: "Watch page changes",
    description:
      "Observe bounded page changes from a cursor without mutating owner @eN refs or snapshotId. Pass after=0 for the initial snapshot and after=<cursor> for subsequent diffs.",
  },
} as const satisfies Record<
  string,
  { fields: Record<string, PageOpField>; title: string; description: string }
>;

export type PageOp = keyof typeof PAGE_OPS;
export const PAGE_OP_NAMES = Object.keys(PAGE_OPS) as readonly PageOp[];

interface FieldTypes {
  integer: number;
  boolean: boolean;
  string: string;
}
type InputOf<F extends Record<string, PageOpField>> = { -readonly [K in keyof F]?: FieldTypes[F[K]["type"]] };
export type SnapshotCatalogInput = InputOf<typeof SNAPSHOT_FIELDS>;
export type WatchCatalogInput = InputOf<typeof WATCH_FIELDS>;

function checkField({ type, min = 0, max = 0 }: PageOpField): Check<unknown> {
  if (type === "boolean") return bool;
  return type === "integer" ? int(min, max) : text(max, undefined, 0);
}
const checkInput = <T extends object>(fields: Record<string, PageOpField>) =>
  object(
    Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, checkField(field)])),
  ) as Check<T>;

export const snapshotInput = checkInput<SnapshotCatalogInput>(SNAPSHOT_FIELDS);
export const watchInput = checkInput<WatchCatalogInput>(WATCH_FIELDS);

interface WatchEventBase {
  readonly seq: number;
  readonly timestampMs: number;
  readonly url: string;
  readonly snapshotId: number;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
}
export type WatchEvent =
  | (WatchEventBase & { readonly kind: "initial"; readonly tree: string })
  | (WatchEventBase & {
      readonly kind: "diff";
      readonly urlChanged: boolean;
      readonly diff: string;
      readonly addedLines: number;
      readonly removedLines: number;
    });

export type WatchResetReason = "stream_evicted" | "cursor_out_of_range";

export interface WatchCatalogResult {
  readonly cursor: number;
  readonly events: readonly WatchEvent[];
  readonly hasMore: boolean;
  readonly truncated: boolean;
  readonly droppedBefore: number;
  /** True when the requested cursor fell behind kept history and the stream restarted from a fresh page. */
  readonly reset?: boolean;
  readonly resetReason?: WatchResetReason;
}

export interface WatchOptions {
  readonly query?: string;
  readonly budgetTokens?: number;
  readonly debounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxEvents?: number;
  readonly interactive?: boolean;
  readonly signal?: AbortSignal;
}

/** Yields page changes by polling `watch` from the last cursor until `maxEvents` or `signal`. */
export async function* streamWatch(
  watch: (args: WatchCatalogInput) => Promise<WatchCatalogResult>,
  {
    signal,
    maxEvents = Number.POSITIVE_INFINITY,
    pollIntervalMs = 100,
    debounceMs = 50,
    ...options
  }: WatchOptions = {},
): AsyncGenerator<WatchEvent, void, void> {
  const args = { ...options, pollIntervalMs, debounceMs };
  // Short waits: a waiting poll holds the session's operation slot.
  const waitMs = Math.min(2_000, Math.max(200, pollIntervalMs * 2));
  const aborted = Promise.withResolvers<undefined>();
  const stop = () => aborted.resolve(undefined);
  signal?.addEventListener("abort", stop, { once: true });
  let cursor = 0;
  let left = Math.max(1, Math.floor(maxEvents));
  try {
    while (left > 0 && !signal?.aborted) {
      const poll = watch({ ...args, after: cursor, limit: Math.min(100, left), waitMs: cursor ? waitMs : 0 });
      const reply = await Promise.race([poll, aborted.promise]);
      if (!reply || signal?.aborted) return;
      cursor = reply.cursor;
      for (const event of reply.events) {
        yield event;
        if (--left === 0 || signal?.aborted) return;
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
