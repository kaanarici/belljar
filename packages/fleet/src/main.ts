#!/usr/bin/env bun
import { createBunPostgresQueryClient } from "./bun-postgres.ts";
import type { CreateIntentStore } from "./intent-rules.ts";
import { SqliteCreateIntentStore } from "./intents.ts";
import { PostgresCreateIntentStore, type PostgresQueryClient } from "./postgres-intents.ts";
import { createRouteKeyring } from "./route-token.ts";
import { createFleetRouterServer, type FleetRouterServer } from "./router.ts";

export interface RouterMainDeps {
  createPostgresClient?: (connectionUrl: string) => PostgresQueryClient;
  /** Optional lifecycle hook (used in tests to drive graceful shutdown deterministically). */
  onServerReady?: (server: FleetRouterServer, shutdown: () => Promise<void>) => void | Promise<void>;
}

export { routerUsage } from "./router-options.ts";

import {
  parseIntentStorage,
  parsePlacementOptions,
  parseRouterCredentials,
  readRouterFlags,
} from "./router-options.ts";

export { readSecretFromFileOrEnv } from "./router-options.ts";
export async function runRouterMain(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  deps: RouterMainDeps = {},
): Promise<number> {
  const flags = readRouterFlags(argv);
  if (typeof flags === "number") return flags;
  const placement = parsePlacementOptions(flags, env);
  if (typeof placement === "number") return placement;
  const storage = parseIntentStorage(flags, env);
  if (typeof storage === "number") return storage;

  const credentials = parseRouterCredentials(flags, env);
  if (typeof credentials === "number") return credentials;

  const {
    host,
    port,
    routerId,
    reconcileIntervalMs,
    maxIntents,
    maxIntentsPerTenant,
    nodes,
    allowInsecureNodeTransport,
  } = placement;
  const { intentDb, intentStoreKind, databaseUrl } = storage;
  const { routeSecret, authTokens, nodeServiceToken, adminToken } = credentials;
  const keyring = createRouteKeyring(routeSecret);
  let intentStore: CreateIntentStore;
  if (intentStoreKind === "postgres") {
    try {
      const pgClient = deps.createPostgresClient
        ? deps.createPostgresClient(databaseUrl)
        : createBunPostgresQueryClient(databaseUrl);
      const pgStore = new PostgresCreateIntentStore(pgClient, {
        ...(maxIntents !== undefined ? { maxEntries: maxIntents } : {}),
        ...(maxIntentsPerTenant !== undefined ? { maxEntriesPerTenant: maxIntentsPerTenant } : {}),
      });
      try {
        await pgStore.ensureSchema();
      } catch (schemaError) {
        await pgStore.close().catch(() => {});
        throw schemaError;
      }
      intentStore = pgStore;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  } else {
    try {
      intentStore = new SqliteCreateIntentStore(intentDb, {
        ...(maxIntents !== undefined ? { maxEntries: maxIntents } : {}),
        ...(maxIntentsPerTenant !== undefined ? { maxEntriesPerTenant: maxIntentsPerTenant } : {}),
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }

  const server = createFleetRouterServer({
    hostname: host,
    port,
    nodes,
    keyring,
    intentStore,
    routerId,
    ...(reconcileIntervalMs !== undefined ? { reconcileIntervalMs } : {}),
    authTokens,
    allowInsecureNodeTransport,
    ...(nodeServiceToken ? { nodeServiceToken } : {}),
    ...(adminToken ? { adminTokens: [adminToken] } : {}),
  });

  await server.router.pool.pollAllNow();

  console.log(
    JSON.stringify({
      event: "router_listening",
      url: server.origin,
      routerId: server.router.routerId,
      intentStore: intentStoreKind,
      nodes: nodes.map((n) => ({ nodeId: n.nodeId, origin: n.origin })),
      nodeServiceAuth: Boolean(nodeServiceToken),
      pid: process.pid,
    }),
  );

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = async (): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.off("SIGTERM", onSig);
      process.off("SIGINT", onSig);
      try {
        await server.close();
      } finally {
        await intentStore.close().catch(() => {});
        resolve();
      }
    };
    const onSig = () => {
      void shutdown();
    };
    process.once("SIGTERM", onSig);
    process.once("SIGINT", onSig);
    if (deps.onServerReady) {
      void Promise.resolve(deps.onServerReady(server, shutdown)).catch(() => {
        void shutdown();
      });
    }
  });
  return 0;
}

if (import.meta.main) {
  const code = await runRouterMain(process.argv.slice(2));
  process.exit(code);
}
