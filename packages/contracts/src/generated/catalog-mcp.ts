// SPDX-License-Identifier: Apache-2.0
// GENERATED from packages/contracts/src/catalog.ts. Do not edit.
import type { CatalogOpName } from "./catalog-types.ts";

export interface CatalogMcpPropertySchema {
  readonly type: "string" | "integer" | "boolean";
  readonly description: string;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface CatalogMcpToolSpec {
  readonly op: CatalogOpName;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly readOnlyHint: boolean;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Readonly<Record<string, CatalogMcpPropertySchema>>;
    readonly required: readonly string[];
    readonly additionalProperties: false;
  };
}

export const CATALOG_MCP_TOOLS: readonly CatalogMcpToolSpec[] = [
  {
    op: "snapshot",
    name: "browser_snapshot",
    title: "Snapshot page",
    description:
      "Return metadata JSON, then the page's accessibility tree (stable @eN refs) as a raw text block. With search, the second block holds only matching lines plus their ancestors (refs are not renumbered).",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Session id from browser_open" },
        maxNodes: {
          type: "integer",
          description: "Maximum DOM nodes to collect",
          minimum: 1,
          maximum: 10000,
        },
        interactive: {
          type: "boolean",
          description: "Only show controls and their ancestors. Omit to read status text.",
        },
        diffOnly: {
          type: "boolean",
          description: "Only lines changed since the previous snapshot",
        },
        search: { type: "string", description: "Case-insensitive text to find" },
        contextLines: {
          type: "integer",
          description: "Lines of context around each search match",
          minimum: 0,
          maximum: 20,
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    op: "watch",
    name: "browser_watch",
    title: "Watch page changes",
    description:
      "Observe bounded page changes from a cursor without mutating owner @eN refs or snapshotId. Pass after=0 for the initial snapshot and after=<cursor> for subsequent diffs.",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Session id from browser_open" },
        after: {
          type: "integer",
          description: "Watch cursor sequence number to resume from (0 for initial state)",
          minimum: 0,
          maximum: 1000000000,
        },
        limit: {
          type: "integer",
          description: "Maximum changed events to return in one call",
          minimum: 1,
          maximum: 100,
        },
        waitMs: {
          type: "integer",
          description: "Long-poll wait in ms for a page change when no new events are ready",
          minimum: 0,
          maximum: 30000,
        },
        pollIntervalMs: {
          type: "integer",
          description: "Internal observation interval in ms while waiting",
          minimum: 10,
          maximum: 10000,
        },
        debounceMs: {
          type: "integer",
          description: "Settle debounce window in ms before emitting a diff",
          minimum: 0,
          maximum: 5000,
        },
        query: {
          type: "string",
          description: "Filter observed tree to matching nodes and ancestors",
        },
        budgetTokens: {
          type: "integer",
          description: "Approximate token budget for each watch event",
          minimum: 1,
          maximum: 200000,
        },
        interactive: {
          type: "boolean",
          description: "Observe only interactive controls and their ancestors",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
];
