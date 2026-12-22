// SPDX-License-Identifier: Apache-2.0
import {
  type CatalogHandlers,
  MAX_SNAPSHOT_NODES,
  type SnapshotCatalogInput,
  type SnapshotCatalogResult,
  type SnapshotOptions,
  type SnapshotProvenanceSummary,
  type WatchCatalogInput,
  type WatchCatalogResult,
} from "@belljar/contracts";
import type { RuntimeSession } from "./session.ts";
import { scanSnapshot, toSnapshotWire } from "./snapshot.ts";
import { visibleNodes } from "./snapshot-tree.ts";

export interface RuntimeCatalogContext {
  readonly runtime: RuntimeSession;
  readonly signal?: AbortSignal;
}

function buildProvenance(snap: {
  url: string;
  nodes: SnapshotCatalogResult["nodes"];
}): SnapshotProvenanceSummary {
  let origin = "";
  try {
    origin = new URL(snap.url).origin;
  } catch {
    origin = "";
  }
  const frames = new Set<string>();
  let linkCount = 0;
  const nodeList = Object.values(snap.nodes);
  for (const node of nodeList) {
    if (node.framePath && node.framePath.length > 0) {
      frames.add(node.framePath.join("/"));
    }
    if (node.href) linkCount += 1;
  }
  return {
    origin,
    frameCount: frames.size,
    linkCount,
    refCount: nodeList.length,
  };
}

function toSnapshotOptions(args: SnapshotCatalogInput, signal?: AbortSignal): SnapshotOptions {
  const searching = args.search !== undefined;
  const diff = searching ? false : (args.diff ?? args.diffOnly);
  const maxNodes = args.maxNodes ?? (searching ? MAX_SNAPSHOT_NODES : undefined);
  return {
    ...(maxNodes !== undefined ? { maxNodes } : {}),
    ...(args.maxTextLength !== undefined ? { maxTextLength: args.maxTextLength } : {}),
    ...(args.includeText !== undefined ? { includeText: args.includeText } : {}),
    ...(args.interactive !== undefined ? { interactive: args.interactive } : {}),
    ...(diff !== undefined ? { diff } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.resetDiff !== undefined ? { resetDiff: args.resetDiff } : {}),
    // A search looks through the whole page; its budget limits the answer instead.
    ...(args.budgetTokens !== undefined && !searching ? { budgetTokens: args.budgetTokens } : {}),
    ...(args.readOnly !== undefined ? { readOnly: args.readOnly } : {}),
    ...(signal ? { signal } : {}),
  };
}

/**
 * Single runtime catalog handler table checked against generated `CatalogHandlers`.
 * Removing any catalog op handler fails `tsc` at compile time and `CatalogDispatcher` at startup.
 */
export const runtimeCatalogHandlers = {
  snapshot: async (
    ctx: RuntimeCatalogContext,
    args: SnapshotCatalogInput,
  ): Promise<SnapshotCatalogResult> => {
    const snap = await ctx.runtime.snapshot(toSnapshotOptions(args, ctx.signal));
    const searchMatch =
      args.search !== undefined
        ? scanSnapshot(snap.tree, args.search, {
            ...(args.contextLines !== undefined ? { contextLines: args.contextLines } : {}),
            ...(args.budgetTokens !== undefined ? { budgetTokens: args.budgetTokens } : {}),
          })
        : undefined;
    const provenance = args.includeProvenance === true ? buildProvenance(snap) : undefined;
    return {
      ...toSnapshotWire(snap, ctx.runtime.watchCursor()),
      // Only the matching part travels: a whole long page can exceed the reply limit.
      ...(searchMatch
        ? {
            searchMatch,
            ...(searchMatch.truncated ? { truncated: true } : {}),
            tree: searchMatch.matchText,
            nodes: visibleNodes(searchMatch.matchText.split("\n"), snap.nodes),
          }
        : {}),
      ...(provenance ? { provenance } : {}),
    };
  },
  watch: (ctx: RuntimeCatalogContext, args: WatchCatalogInput): Promise<WatchCatalogResult> =>
    ctx.runtime.watchPoll(args),
} satisfies CatalogHandlers<RuntimeCatalogContext>;
