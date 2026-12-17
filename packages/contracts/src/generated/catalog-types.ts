// SPDX-License-Identifier: Apache-2.0
// GENERATED from packages/contracts/src/catalog.ts. Do not edit.
import type { SnapshotCatalogResult, WatchCatalogResult } from "../catalog.ts";

export const GENERATED_CATALOG_VERSION = "1.1" as const;
export const GENERATED_CATALOG_MIN_CLIENT = "1.0" as const;

export type CatalogOpName = "snapshot" | "watch";

export const CATALOG_OP_NAMES: readonly CatalogOpName[] = ["snapshot", "watch"];

export function isCatalogOpName(value: string): value is CatalogOpName {
  return value === "snapshot" || value === "watch";
}

export interface SnapshotCatalogInput {
  maxNodes?: number;
  maxTextLength?: number;
  includeText?: boolean;
  interactive?: boolean;
  diff?: boolean;
  diffOnly?: boolean;
  query?: string;
  resetDiff?: boolean;
  budgetTokens?: number;
  readOnly?: boolean;
  search?: string;
  contextLines?: number;
  includeProvenance?: boolean;
}

export interface WatchCatalogInput {
  after?: number;
  limit?: number;
  waitMs?: number;
  pollIntervalMs?: number;
  debounceMs?: number;
  query?: string;
  budgetTokens?: number;
  interactive?: boolean;
}

export interface CatalogInputMap {
  snapshot: SnapshotCatalogInput;
  watch: WatchCatalogInput;
}

export interface CatalogOutputMap {
  snapshot: SnapshotCatalogResult;
  watch: WatchCatalogResult;
}

export type CatalogHandlers<TCtx> = {
  snapshot: (ctx: TCtx, args: CatalogInputMap["snapshot"]) => Promise<CatalogOutputMap["snapshot"]>;
  watch: (ctx: TCtx, args: CatalogInputMap["watch"]) => Promise<CatalogOutputMap["watch"]>;
};

export interface CatalogTransport {
  readonly transportKind: "local" | "remote";
  invoke<K extends CatalogOpName>(
    op: K,
    args: CatalogInputMap[K],
    options?: { clientVersion?: string },
  ): Promise<CatalogOutputMap[K]>;
}
