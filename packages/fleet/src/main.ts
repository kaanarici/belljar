#!/usr/bin/env bun
import { debuglog } from "node:util";
import { ControlStoreCli } from "@belljar/contracts/control-store";
import { openRouterArtifactStore } from "./artifact-routes.ts";
import { openRouterAuditService } from "./audit-routes.ts";
import { createBunPostgresQueryClient } from "./bun-postgres.ts";
import type { CreateIntentStore } from "./intent-rules.ts";
import { SqliteCreateIntentStore } from "./intents.ts";
import { PostgresCreateIntentStore, type PostgresQueryClient } from "./postgres-intents.ts";
import { createRouteKeyring } from "./route-token.ts";
import { createFleetRouterServer, type FleetRouterServer } from "./router.ts";

const log = debuglog("belljar");

export interface RouterMainDeps {
  createPostgresClient?: (connectionUrl: string) => PostgresQueryClient;
  /** Optional lifecycle hook (used in tests to drive graceful shutdown deterministically). */
  onServerReady?: (server: FleetRouterServer, shutdown: () => Promise<void>) => void | Promise<void>;
}

export { routerUsage } from "./router-options.ts";

import * as RouterOptions from "./router-options.ts";

export { readSecretFromFileOrEnv } from "./router-options.ts";

async function openIntentStore(
  storage: { intentDb: string; intentStoreKind: "sqlite" | "postgres"; databaseUrl: string },
  limits: { maxEntries?: number; maxEntriesPerTenant?: number },
  deps: RouterMainDeps,
): Promise<{ intentStore: CreateIntentStore; pgClient?: PostgresQueryClient }> {
  if (storage.intentStoreKind !== "postgres") {
    return { intentStore: new SqliteCreateIntentStore(storage.intentDb, limits) };
  }
  const pgClient = (deps.createPostgresClient ?? createBunPostgresQueryClient)(storage.databaseUrl);
  const pgStore = new PostgresCreateIntentStore(pgClient, limits);
  try {
    await pgStore.ensureSchema();
  } catch (schemaError) {
    await pgStore.close().catch((e: unknown) => log(`router: pg close failed: ${String(e)}`));
    throw schemaError;
  }
  return { intentStore: pgStore, pgClient };
}

export async function runRouterMain(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  deps: RouterMainDeps = {},
): Promise<number> {
  const flags = RouterOptions.readRouterFlags(argv);
  if (typeof flags === "number") return flags;
  const placement = RouterOptions.parsePlacementOptions(flags, env);
  if (typeof placement === "number") return placement;
  const webhooks = RouterOptions.parseWebhookOptions(flags, env);
  if (typeof webhooks === "number") return webhooks;
  const storage = RouterOptions.parseIntentStorage(flags, env);
  if (typeof storage === "number") return storage;

  const credentials = RouterOptions.parseRouterCredentials(flags, env);
  if (typeof credentials === "number") return credentials;
  const artifacts = openRouterArtifactStore(flags.values, env);
  if (!artifacts.ok) {
    console.error(artifacts.error);
    return 1;
  }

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
  const { intentStoreKind } = storage;
  const { routeSecret, authTokens, nodeServiceToken, adminToken } = credentials;
  const keyring = createRouteKeyring(routeSecret);
  const limits = { maxEntries: maxIntents, maxEntriesPerTenant: maxIntentsPerTenant };
  let intentStore: CreateIntentStore;
  let pgClient: PostgresQueryClient | undefined;
  try {
    ({ intentStore, pgClient } = await openIntentStore(storage, limits, deps));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const audit = await openRouterAuditService(flags.values, env, {
    nodeId: routerId,
    ...(artifacts.store ? { artifactStore: artifacts.store } : {}),
    allowLoopbackWebhooks: webhooks.allowLoopbackWebhooks === true,
    ...(pgClient ? { postgresClient: pgClient } : {}),
  });
  if (!audit.ok) {
    console.error(audit.error);
    await intentStore.close().catch((e: unknown) => log(`router: intent store close failed: ${String(e)}`));
    return 1;
  }

  const control = await ControlStoreCli.openStore(ControlStoreCli.readSettings(flags.values, env), env, {
    ...(pgClient ? { postgresClient: pgClient } : {}),
  });
  if (!control.ok) {
    console.error(control.error);
    await audit.service.close().catch((e: unknown) => log(`router: audit close failed: ${String(e)}`));
    await intentStore.close().catch((e: unknown) => log(`router: intent store close failed: ${String(e)}`));
    return 1;
  }
  const controlStore = control.store;
  const ownsControlStore = Boolean(controlStore && controlStore.kind !== "postgres");

  const server = createFleetRouterServer({
    ...webhooks,
    hostname: host,
    port,
    nodes,
    keyring,
    intentStore,
    routerId,
    reconcileIntervalMs,
    authTokens,
    allowInsecureNodeTransport,
    nodeServiceToken,
    auditService: audit.service,
    ...(controlStore ? { controlStore } : {}),
    ...(adminToken ? { adminTokens: [adminToken] } : {}),
    ...(artifacts.store ? { artifactStore: artifacts.store } : {}),
  });

  await server.router.pool.pollAllNow();
  await server.router.ready();

  console.log(
    JSON.stringify({
      event: "router_listening",
      url: server.origin,
      routerId: server.router.routerId,
      intentStore: intentStoreKind,
      nodes: nodes.map((n) => ({ nodeId: n.nodeId, origin: n.origin })),
      nodeServiceAuth: Boolean(nodeServiceToken),
      artifactStore: artifacts.store?.kind ?? null,
      auditStore: audit.service.store.kind,
      controlStore: controlStore?.kind ?? null,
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
        await audit.service.close().catch((e: unknown) => log(`router: audit close failed: ${String(e)}`));
        if (ownsControlStore && controlStore) {
          await controlStore
            .close()
            .catch((e: unknown) => log(`router: control store close failed: ${String(e)}`));
        }
        await intentStore
          .close()
          .catch((e: unknown) => log(`router: intent store close failed: ${String(e)}`));
        resolve();
      }
    };
    const onSig = () => {
      void shutdown();
    };
    process.once("SIGTERM", onSig);
    process.once("SIGINT", onSig);
    if (deps.onServerReady) {
      void Promise.resolve(deps.onServerReady(server, shutdown)).catch((error: unknown) => {
        log(`router: onServerReady failed: ${String(error)}`);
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
