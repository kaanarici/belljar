// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { MAX_SNAPSHOT_NODES } from "@belljar/contracts";
import { formatSnapshotTree, scanSnapshot } from "@belljar/runtime";

export interface SearchSnapshotOptions {
  snapshot?: Contracts.PageSnapshot;
  contextLines?: number;
  snapshotOptions?: Contracts.SnapshotOptions;
}

export interface SnapshotSearchMatch {
  snapshotId: number;
  matchText: string;
  totalLines: number;
  matchedLines: number;
  /** The page went on past the node limit, so a missing match may still be on it. */
  truncated: boolean;
}

type Snapshotter = (
  options?: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput,
) => Promise<Contracts.PageSnapshot>;

/** A string pattern without a given snapshot is searched daemon-side; otherwise the tree is scanned here. */
export async function searchSnapshot(
  snapshotOf: Snapshotter,
  pattern: string | RegExp,
  options: SearchSnapshotOptions = {},
): Promise<SnapshotSearchMatch> {
  const context = options.contextLines !== undefined ? { contextLines: options.contextLines } : {};
  if (!options.snapshot && typeof pattern === "string") {
    const snapshot = await snapshotOf({
      diff: false,
      ...options.snapshotOptions,
      search: pattern,
      ...context,
    });
    if (snapshot.searchMatch) return { snapshotId: snapshot.snapshotId, ...snapshot.searchMatch };
    return {
      snapshotId: snapshot.snapshotId,
      ...scanSnapshot(formatSnapshotTree(snapshot), pattern, context),
    };
  }
  const snapshot =
    options.snapshot ??
    (await snapshotOf({ diff: false, maxNodes: MAX_SNAPSHOT_NODES, ...options.snapshotOptions }));
  return { snapshotId: snapshot.snapshotId, ...scanSnapshot(formatSnapshotTree(snapshot), pattern, context) };
}
