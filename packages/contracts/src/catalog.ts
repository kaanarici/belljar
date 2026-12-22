// SPDX-License-Identifier: Apache-2.0
import type { SnapshotNode, SnapshotOptions } from "./runtime.ts";
import type { WebMcpToolDescriptor } from "./session-state.ts";

export const CATALOG_VERSION = "1.1" as const;
export const CATALOG_MIN_CLIENT_VERSION = "1.0" as const;
export const CATALOG_VERSION_HEADER = "x-belljar-catalog-version" as const;

export type CatalogFieldType = "string" | "integer" | "boolean";

export interface CatalogFieldSpec {
  readonly type: CatalogFieldType;
  readonly optional?: boolean;
  readonly since?: string;
  readonly min?: number;
  readonly max?: number;
  readonly maxLength?: number;
  readonly enum?: readonly string[];
  readonly cli?: string;
  readonly mcp?: boolean;
  readonly description: string;
}

export type CatalogRight = "session:read" | "session:write" | "session:control";
export type CatalogEffectClass = "read" | "write" | "control";

export interface CatalogErrorSpec {
  readonly status: number;
  readonly retryable: boolean;
}

export interface CatalogOpSpec {
  readonly since: string;
  readonly rights: readonly CatalogRight[];
  readonly effect: CatalogEffectClass;
  readonly mcp: boolean;
  readonly mcpName?: string;
  readonly mcpTitle?: string;
  readonly mcpDescription?: string;
  readonly cli: boolean;
  readonly cliName?: string;
  readonly cursorField?: string;
  readonly input: Readonly<Record<string, CatalogFieldSpec>>;
  readonly outputType: string;
}

export interface OperationCatalog {
  readonly version: string;
  readonly minClient: string;
  readonly errors: Readonly<Record<string, CatalogErrorSpec>>;
  readonly ops: Readonly<Record<string, CatalogOpSpec>>;
}

export const CATALOG_ERRORS = {
  unauthenticated: { status: 401, retryable: false },
  unauthorized: { status: 401, retryable: false },
  forbidden: { status: 403, retryable: false },
  not_found: { status: 404, retryable: false },
  unknown_op: { status: 404, retryable: false },
  invalid_argument: { status: 400, retryable: false },
  version_unsupported: { status: 426, retryable: false },
  stale_generation: { status: 409, retryable: false },
  lease_not_ready: { status: 409, retryable: true },
  lease_expired: { status: 410, retryable: false },
  operation_busy: { status: 429, retryable: true },
  payload_too_large: { status: 413, retryable: false },
  internal_error: { status: 500, retryable: true },
} as const satisfies Readonly<Record<string, CatalogErrorSpec>>;

export type CatalogErrorCode = keyof typeof CATALOG_ERRORS;

/** Nodes one snapshot reads unless asked for more; `query` and `search` read up to the maximum. */
export const DEFAULT_SNAPSHOT_NODES = 500;
export const MAX_SNAPSHOT_NODES = 10_000;

/** The longest answer to a `search` or `query`, unless the caller asked for less. */
export const MAX_SEARCH_ANSWER_TOKENS = 25_000;

/** Last line of a tree that stops before the end of the page. */
export const pageCutNotice = (maxNodes: number): string =>
  maxNodes < MAX_SNAPSHOT_NODES
    ? `... (page cut at ${maxNodes} nodes; search it, or raise maxNodes up to ${MAX_SNAPSHOT_NODES})`
    : `... (page cut at ${maxNodes} nodes, the most one snapshot reads)`;
export const isPageCutNotice = (line: string | undefined): boolean =>
  line?.startsWith("... (page cut at ") === true;

/**
 * Single source of truth for generated operation types, validators, TS clients, CLI flags, and MCP tools.
 * Run `bun scripts/catalog-gen.ts` after changing this file; breaking frozen 1.0 changes fail `--check`.
 */
export const OPERATION_CATALOG = {
  version: CATALOG_VERSION,
  minClient: CATALOG_MIN_CLIENT_VERSION,
  errors: CATALOG_ERRORS,
  ops: {
    snapshot: {
      since: "1.0",
      rights: ["session:read"],
      effect: "read",
      mcp: true,
      mcpName: "browser_snapshot",
      mcpTitle: "Snapshot page",
      mcpDescription:
        "Return metadata JSON, then the page's accessibility tree (stable @eN refs) as a raw text block. With search, the second block holds only matching lines plus their ancestors (refs are not renumbered).",
      cli: true,
      cliName: "snapshot",
      input: {
        maxNodes: {
          type: "integer",
          optional: true,
          min: 1,
          max: MAX_SNAPSHOT_NODES,
          cli: "max-nodes",
          mcp: true,
          description: "Maximum DOM nodes to collect",
        },
        maxTextLength: {
          type: "integer",
          optional: true,
          min: 1,
          max: 10_000,
          cli: "max-text-length",
          mcp: false,
          description: "Maximum text characters per node",
        },
        includeText: {
          type: "boolean",
          optional: true,
          cli: "include-text",
          mcp: false,
          description: "Include non-interactive text nodes",
        },
        interactive: {
          type: "boolean",
          optional: true,
          cli: "interactive",
          mcp: true,
          description: "Only show controls and their ancestors. Omit to read status text.",
        },
        diff: {
          type: "boolean",
          optional: true,
          cli: "diff",
          mcp: false,
          description: "Only lines changed since the previous snapshot",
        },
        diffOnly: {
          type: "boolean",
          optional: true,
          mcp: true,
          description: "Only lines changed since the previous snapshot",
        },
        query: {
          type: "string",
          optional: true,
          maxLength: 500,
          cli: "query",
          mcp: false,
          description: "Filter snapshot to matching nodes and ancestors",
        },
        resetDiff: {
          type: "boolean",
          optional: true,
          cli: "reset-diff",
          mcp: false,
          description: "Reset snapshot diff baseline",
        },
        budgetTokens: {
          type: "integer",
          optional: true,
          min: 1,
          max: 200_000,
          cli: "budget-tokens",
          mcp: false,
          description: "Approximate token budget for the rendered tree",
        },
        readOnly: {
          type: "boolean",
          optional: true,
          cli: "read-only",
          mcp: false,
          description: "Observe without mutating owner snapshot id or diff baseline",
        },
        search: {
          type: "string",
          optional: true,
          maxLength: 500,
          cli: "search",
          mcp: true,
          description: "Case-insensitive text to find",
        },
        contextLines: {
          type: "integer",
          optional: true,
          min: 0,
          max: 20,
          cli: "context-lines",
          mcp: true,
          description: "Lines of context around each search match",
        },
        includeProvenance: {
          type: "boolean",
          optional: true,
          since: "1.1",
          cli: "include-provenance",
          mcp: false,
          description: "Include source locator provenance summary in snapshot reply",
        },
      },
      outputType: "SnapshotCatalogResult",
    },
    watch: {
      since: "1.0",
      rights: ["session:read"],
      effect: "read",
      mcp: true,
      mcpName: "browser_watch",
      mcpTitle: "Watch page changes",
      mcpDescription:
        "Observe bounded page changes from a cursor without mutating owner @eN refs or snapshotId. Pass after=0 for the initial snapshot and after=<cursor> for subsequent diffs.",
      cli: true,
      cliName: "watch",
      cursorField: "after",
      input: {
        after: {
          type: "integer",
          optional: true,
          min: 0,
          max: 1_000_000_000,
          cli: "after",
          mcp: true,
          description: "Watch cursor sequence number to resume from (0 for initial state)",
        },
        limit: {
          type: "integer",
          optional: true,
          min: 1,
          max: 100,
          cli: "limit",
          mcp: true,
          description: "Maximum changed events to return in one call",
        },
        waitMs: {
          type: "integer",
          optional: true,
          min: 0,
          max: 30_000,
          cli: "wait-ms",
          mcp: true,
          description: "Long-poll wait in ms for a page change when no new events are ready",
        },
        pollIntervalMs: {
          type: "integer",
          optional: true,
          min: 10,
          max: 10_000,
          cli: "poll-interval-ms",
          mcp: true,
          description: "Internal observation interval in ms while waiting",
        },
        debounceMs: {
          type: "integer",
          optional: true,
          min: 0,
          max: 5_000,
          cli: "debounce-ms",
          mcp: true,
          description: "Settle debounce window in ms before emitting a diff",
        },
        query: {
          type: "string",
          optional: true,
          maxLength: 500,
          cli: "query",
          mcp: true,
          description: "Filter observed tree to matching nodes and ancestors",
        },
        budgetTokens: {
          type: "integer",
          optional: true,
          min: 1,
          max: 200_000,
          cli: "budget-tokens",
          mcp: true,
          description: "Approximate token budget for each watch event",
        },
        interactive: {
          type: "boolean",
          optional: true,
          since: "1.1",
          cli: "interactive",
          mcp: true,
          description: "Observe only interactive controls and their ancestors",
        },
      },
      outputType: "WatchCatalogResult",
    },
  },
} as const satisfies OperationCatalog;

export interface SnapshotSearchMatchWire {
  readonly matchText: string;
  readonly totalLines: number;
  readonly matchedLines: number;
  /** The page went on past the node limit, or not every match fits the answer; the last line says which. */
  readonly truncated: boolean;
}

export interface SnapshotProvenanceSummary {
  readonly origin: string;
  readonly frameCount: number;
  readonly linkCount: number;
  readonly refCount: number;
}

export interface SnapshotCatalogResult {
  snapshotId: number;
  url: string;
  title: string;
  tree: string;
  nodes: Record<string, SnapshotNode>;
  nodeCount: number;
  interactiveCount: number;
  diffMode: "full" | "diff";
  estimatedTokens: number;
  savedTokens: number;
  webMcpTools: WebMcpToolDescriptor[];
  snapshotMs: number;
  capturedAtMs: number;
  cursor?: number;
  /** The page or token limit left part of the page out. */
  truncated?: boolean;
  searchMatch?: SnapshotSearchMatchWire;
  provenance?: SnapshotProvenanceSummary;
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

export type WatchResetReason = "stream_evicted" | "cursor_out_of_range";

export interface WatchCatalogResult {
  readonly cursor: number;
  readonly events: readonly WatchEvent[];
  readonly hasMore: boolean;
  readonly truncated: boolean;
  readonly droppedBefore: number;
  /** True when the requested `after` cursor was evicted or fell behind retained history and the stream reset from a fresh initial snapshot. */
  readonly reset?: boolean;
  readonly resetReason?: WatchResetReason;
}

/** Strips non-serializable fields (such as `AbortSignal`) before sending snapshot input through the catalog. */
export function toWireSnapshotOptions(options: SnapshotOptions | undefined): Omit<SnapshotOptions, "signal"> {
  if (!options) return {};
  const { signal: _signal, ...rest } = options;
  return rest;
}

const SEMVER_MINOR_RE = /^(\d+)\.(\d+)$/;

export function parseCatalogVersion(raw: string): [number, number] | null {
  const m = SEMVER_MINOR_RE.exec(raw);
  if (!m?.[1] || !m[2]) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return [major, minor];
}

export function compareCatalogVersion(a: string, b: string): number {
  const pa = parseCatalogVersion(a);
  const pb = parseCatalogVersion(b);
  if (!pa || !pb) throw new Error(`Invalid catalog version comparison: "${a}" vs "${b}"`);
  return pa[0] - pb[0] || pa[1] - pb[1];
}

export function negotiateCatalogVersion(
  clientVersion: string | null | undefined,
  minClient = CATALOG_MIN_CLIENT_VERSION,
  maxServer = CATALOG_VERSION,
): { ok: true; version: string } | { ok: false; code: "version_unsupported"; reason: string } {
  const v = (clientVersion ?? "").trim();
  const parsed = parseCatalogVersion(v);
  if (!parsed) {
    return {
      ok: false,
      code: "version_unsupported",
      reason: `client_${v || "missing"}_unsupported_range_${minClient}_${maxServer}`,
    };
  }
  if (compareCatalogVersion(v, minClient) < 0 || compareCatalogVersion(v, maxServer) > 0) {
    return {
      ok: false,
      code: "version_unsupported",
      reason: `client_${v}_outside_${minClient}_${maxServer}`,
    };
  }
  return { ok: true, version: v };
}

export class CatalogOpError extends Error {
  readonly code: CatalogErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly reason?: string;

  constructor(code: CatalogErrorCode, reason?: string, message?: string) {
    const spec = CATALOG_ERRORS[code];
    super(message ?? (reason ? `${code}: ${reason}` : code));
    this.name = "CatalogOpError";
    this.code = code;
    this.status = spec.status;
    this.retryable = spec.retryable;
    this.reason = reason;
  }
}
