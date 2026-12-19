// SPDX-License-Identifier: Apache-2.0
// GENERATED from packages/contracts/src/catalog.ts (v1.0). Do not edit.
import type {
  CatalogTransport,
  SnapshotCatalogInput,
  SnapshotCatalogResult,
  WatchCatalogInput,
  WatchCatalogResult,
} from "@belljar/contracts";

export const CATALOG_CLIENT_VERSION = "1.0" as const;

export interface SnapshotV10Input {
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
}

export interface WatchV10Input {
  after?: number;
  limit?: number;
  waitMs?: number;
  pollIntervalMs?: number;
  debounceMs?: number;
  query?: string;
  budgetTokens?: number;
}

export class CatalogClientV10 {
  constructor(private readonly transport: CatalogTransport) {}

  snapshot(args: SnapshotV10Input = {}): Promise<SnapshotCatalogResult> {
    return this.transport.invoke("snapshot", args as SnapshotCatalogInput, {
      clientVersion: CATALOG_CLIENT_VERSION,
    });
  }

  watch(args: WatchV10Input = {}): Promise<WatchCatalogResult> {
    return this.transport.invoke("watch", args as WatchCatalogInput, {
      clientVersion: CATALOG_CLIENT_VERSION,
    });
  }
}
