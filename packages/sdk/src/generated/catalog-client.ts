// SPDX-License-Identifier: Apache-2.0
// GENERATED from packages/contracts/src/catalog.ts (v1.1). Do not edit.
import type {
  CatalogTransport,
  SnapshotCatalogInput,
  SnapshotCatalogResult,
  WatchCatalogInput,
  WatchCatalogResult,
} from "@belljar/contracts";

export const CATALOG_CLIENT_VERSION = "1.1" as const;

export class CatalogClient {
  constructor(private readonly transport: CatalogTransport) {}

  snapshot(args: SnapshotCatalogInput = {}): Promise<SnapshotCatalogResult> {
    return this.transport.invoke("snapshot", args as SnapshotCatalogInput, {
      clientVersion: CATALOG_CLIENT_VERSION,
    });
  }

  watch(args: WatchCatalogInput = {}): Promise<WatchCatalogResult> {
    return this.transport.invoke("watch", args as WatchCatalogInput, {
      clientVersion: CATALOG_CLIENT_VERSION,
    });
  }
}
