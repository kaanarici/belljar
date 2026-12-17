// SPDX-License-Identifier: Apache-2.0
import type {
  CatalogHandlers,
  SnapshotCatalogInput,
  SnapshotCatalogResult,
  SnapshotOptions,
  SnapshotProvenanceSummary,
  WatchCatalogInput,
  WatchCatalogResult,
} from "@belljar/contracts";
import type { RuntimeSession } from "./session.ts";
import { scanSnapshot } from "./snapshot.ts";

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
  const diff = args.search !== undefined ? false : (args.diff ?? args.diffOnly);
  return {
    ...(args.maxNodes !== undefined ? { maxNodes: args.maxNodes } : {}),
    ...(args.maxTextLength !== undefined ? { maxTextLength: args.maxTextLength } : {}),
    ...(args.includeText !== undefined ? { includeText: args.includeText } : {}),
    ...(args.interactive !== undefined ? { interactive: args.interactive } : {}),
    ...(diff !== undefined ? { diff } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.resetDiff !== undefined ? { resetDiff: args.resetDiff } : {}),
    ...(args.budgetTokens !== undefined ? { budgetTokens: args.budgetTokens } : {}),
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
          })
        : undefined;
    const provenance = args.includeProvenance === true ? buildProvenance(snap) : undefined;
    return {
      snapshotId: snap.snapshotId,
      url: snap.url,
      title: snap.title,
      tree: snap.tree,
      nodes: snap.nodes,
      nodeCount: snap.nodeCount,
      interactiveCount: snap.interactiveCount,
      diffMode: snap.diffMode,
      estimatedTokens: snap.estimatedTokens,
      savedTokens: snap.savedTokens,
      webMcpTools: snap.webMcpTools,
      snapshotMs: snap.snapshotMs,
      capturedAtMs: snap.capturedAtMs,
      cursor: ctx.runtime.watchCursor(),
      ...(searchMatch ? { searchMatch } : {}),
      ...(provenance ? { provenance } : {}),
    };
  },
  watch: (ctx: RuntimeCatalogContext, args: WatchCatalogInput): Promise<WatchCatalogResult> =>
    ctx.runtime.watchPoll(args),
} satisfies CatalogHandlers<RuntimeCatalogContext>;
