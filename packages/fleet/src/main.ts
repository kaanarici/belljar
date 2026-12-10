#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createBunPostgresQueryClient } from "./bun-postgres.ts";
import type { CreateIntentStore } from "./intent-rules.ts";
import { DEFAULT_INTENTS_DB_FILENAME, SqliteCreateIntentStore } from "./intents.ts";
import type { FleetNodeConfig } from "./placement.ts";
import { PostgresCreateIntentStore, type PostgresQueryClient } from "./postgres-intents.ts";
import { createRouteKeyring, MIN_ROUTE_SECRET_BYTES } from "./route-token.ts";
import {
  assertNodeTransportSecurity,
  createFleetRouterServer,
  type FleetAuthTokenConfig,
  type FleetRouterServer,
  generateDefaultRouterId,
} from "./router.ts";

const FORBIDDEN_SECRET_FLAGS = new Set([
  "--route-secret",
  "--api-keys",
  "--capacity-key",
  "--node-service-token",
  "--admin-token",
  "--database-url",
]);

export interface RouterMainDeps {
  createPostgresClient?: (connectionUrl: string) => PostgresQueryClient;
  /** Optional lifecycle hook (used in tests to drive graceful shutdown deterministically). */
  onServerReady?: (server: FleetRouterServer, shutdown: () => Promise<void>) => void | Promise<void>;
}

export function routerUsage(): string {
  return [
    "belljar router [options]",
    "",
    "Run the stateless-handle multi-node Belljar FleetRouter.",
    "",
    "Options:",
    "  --host <addr>                        Bind host (default: 127.0.0.1, env: BELLJAR_FLEET_HOST)",
    "  --port <n>                           Bind port (default: 8780, env: BELLJAR_FLEET_PORT)",
    "  --nodes <nodeId=url,...>             Comma-separated daemon nodes (env: BELLJAR_FLEET_NODES)",
    "  --router-id <id>                     Router replica identifier (env: BELLJAR_FLEET_ROUTER_ID)",
    "  --intent-store <sqlite|postgres>     Intent ledger backend (env: BELLJAR_FLEET_INTENT_STORE)",
    "  --intents-db <path>                  SQLite intent ledger path (env: BELLJAR_FLEET_INTENTS_DB)",
    "  --database-url-file <path>           PostgreSQL URL file (env: BELLJAR_FLEET_DATABASE_URL_FILE)",
    "  --max-intents <n>                    Max total active intents; 0 = unlimited (env: BELLJAR_FLEET_MAX_INTENTS)",
    "  --max-intents-per-tenant <n>         Max active intents per tenant; 0 = unlimited",
    "                                       (default: 10000, env: BELLJAR_FLEET_MAX_INTENTS_PER_TENANT)",
    "  --reconcile-interval-ms <ms>         Pending intent reconciliation interval (env: BELLJAR_FLEET_RECONCILE_INTERVAL_MS)",
    "  --route-secret-file <path>           Route handle HMAC secret file (env: BELLJAR_FLEET_ROUTE_SECRET_FILE)",
    "  --api-keys-file <path>               Tenant API keys file (env: BELLJAR_FLEET_API_KEYS_FILE)",
    "  --capacity-key-file <path>           Node capacity reader key file (env: BELLJAR_FLEET_CAPACITY_KEY_FILE)",
    "  --node-service-token-file <path>     Node service auth token file (env: BELLJAR_FLEET_NODE_SERVICE_TOKEN_FILE)",
    "  --admin-token-file <path>            Admin drain token file (env: BELLJAR_FLEET_ADMIN_TOKEN_FILE)",
    "  --allow-ephemeral-intents            Allow in-memory SQLite intents for single-replica dev/test",
    "  --allow-ephemeral-secret             Allow random route secret for single-replica dev/test",
    "  --allow-fresh-table-with-legacy-data Override fail-closed legacy Postgres table guard",
    "  --insecure-node-transport            Allow plaintext http:// to non-loopback nodes",
    "  -h, --help                           Show this help text and exit",
  ].join("\n");
}

function parseNodesArg(raw: string, defaultCapacityKey: string): FleetNodeConfig[] {
  const nodes: FleetNodeConfig[] = [];
  for (const part of raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq > 0 && !part.startsWith("http://") && !part.startsWith("https://")) {
      const nodeId = part.slice(0, eq).trim();
      const originRaw = part.slice(eq + 1).trim();
      const parsed = new URL(originRaw);
      nodes.push({ nodeId, origin: parsed.origin, capacityKey: defaultCapacityKey });
    } else {
      const parsed = new URL(part);
      nodes.push({
        nodeId: `node-${parsed.hostname}-${parsed.port || (parsed.protocol === "https:" ? "443" : "80")}`,
        origin: parsed.origin,
        capacityKey: defaultCapacityKey,
      });
    }
  }
  return nodes;
}

function parseAuthTokensRaw(raw: string): FleetAuthTokenConfig[] {
  const tokens: FleetAuthTokenConfig[] = [];
  const entries = raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const [i, entry] of entries.entries()) {
    const parts = entry.split(":");
    if (parts.length >= 3 && parts[0] && parts[1] && parts.slice(2).join(":")) {
      tokens.push({
        tenantId: parts[0].trim(),
        keyId: parts[1].trim(),
        key: parts.slice(2).join(":").trim(),
      });
      continue;
    }
    const eq = entry.indexOf("=");
    if (eq > 0 && eq < entry.length - 1) {
      tokens.push({
        tenantId: entry.slice(0, eq).trim(),
        keyId: `key-${i + 1}`,
        key: entry.slice(eq + 1).trim(),
      });
      continue;
    }
    tokens.push({
      tenantId: `tenant-${i + 1}`,
      keyId: `key-${i + 1}`,
      key: entry,
    });
  }
  return tokens;
}

function isTruthyEnv(val: string | undefined): boolean {
  const normalized = val?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function parseStrictNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function readSecretFromFileOrEnv(filePath: string | undefined, envValue: string | undefined): string {
  if (filePath && filePath.trim().length > 0) {
    return readFileSync(filePath.trim(), "utf8").trim();
  }
  return envValue?.trim() ?? "";
}

export async function runRouterMain(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  deps: RouterMainDeps = {},
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(routerUsage());
    return 0;
  }

  for (const arg of argv) {
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (FORBIDDEN_SECRET_FLAGS.has(flagName)) {
      console.error(
        `Refusing secret on CLI argv (${flagName} is visible via ps). ` +
          `Use ${flagName}-file or the corresponding BELLJAR_FLEET_* environment variable instead.`,
      );
      return 1;
    }
  }

  let values: Record<string, string | boolean | undefined>;
  try {
    const parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        host: { type: "string" },
        port: { type: "string" },
        nodes: { type: "string" },
        "intent-store": { type: "string" },
        "intents-db": { type: "string" },
        "database-url-file": { type: "string" },
        "max-intents": { type: "string" },
        "max-intents-per-tenant": { type: "string" },
        "router-id": { type: "string" },
        "reconcile-interval-ms": { type: "string" },
        "route-secret-file": { type: "string" },
        "api-keys-file": { type: "string" },
        "capacity-key-file": { type: "string" },
        "node-service-token-file": { type: "string" },
        "admin-token-file": { type: "string" },
        "allow-ephemeral-intents": { type: "boolean" },
        "allow-ephemeral-secret": { type: "boolean" },
        "allow-fresh-table-with-legacy-data": { type: "boolean" },
        "insecure-node-transport": { type: "boolean" },
      },
    });
    values = parsed.values;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const str = (key: string): string | undefined => {
    const val = values[key];
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  };

  const host = str("host") ?? env.BELLJAR_FLEET_HOST?.trim() ?? "127.0.0.1";
  const portRaw = str("port") ?? env.BELLJAR_FLEET_PORT?.trim() ?? "8780";
  const port = parseStrictNonNegativeInt(portRaw);
  if (port === null || port > 65535) {
    console.error(`Invalid --port: ${portRaw}`);
    return 1;
  }

  const routerId = str("router-id") ?? env.BELLJAR_FLEET_ROUTER_ID?.trim() ?? generateDefaultRouterId();

  const reconcileIntervalRaw =
    str("reconcile-interval-ms") ?? env.BELLJAR_FLEET_RECONCILE_INTERVAL_MS?.trim();
  let reconcileIntervalMs: number | undefined;
  if (reconcileIntervalRaw !== undefined && reconcileIntervalRaw.length > 0) {
    const parsedInterval = parseStrictNonNegativeInt(reconcileIntervalRaw);
    if (parsedInterval === null) {
      console.error(
        `Invalid --reconcile-interval-ms: ${reconcileIntervalRaw} (expected non-negative integer)`,
      );
      return 1;
    }
    reconcileIntervalMs = parsedInterval;
  }

  const maxIntentsRaw = str("max-intents") ?? env.BELLJAR_FLEET_MAX_INTENTS?.trim();
  let maxIntents: number | undefined;
  if (maxIntentsRaw !== undefined && maxIntentsRaw.length > 0) {
    const parsedMax = parseStrictNonNegativeInt(maxIntentsRaw);
    if (parsedMax === null) {
      console.error(`Invalid --max-intents: ${maxIntentsRaw} (expected non-negative integer; 0 = unlimited)`);
      return 1;
    }
    maxIntents = parsedMax;
  }

  const maxIntentsPerTenantRaw =
    str("max-intents-per-tenant") ?? env.BELLJAR_FLEET_MAX_INTENTS_PER_TENANT?.trim();
  let maxIntentsPerTenant: number | undefined;
  if (maxIntentsPerTenantRaw !== undefined && maxIntentsPerTenantRaw.length > 0) {
    const parsedMaxPerTenant = parseStrictNonNegativeInt(maxIntentsPerTenantRaw);
    if (parsedMaxPerTenant === null) {
      console.error(
        `Invalid --max-intents-per-tenant: ${maxIntentsPerTenantRaw} (expected non-negative integer; 0 = unlimited)`,
      );
      return 1;
    }
    maxIntentsPerTenant = parsedMaxPerTenant;
  }

  let capacityKey: string;
  try {
    capacityKey = readSecretFromFileOrEnv(
      str("capacity-key-file") ?? env.BELLJAR_FLEET_CAPACITY_KEY_FILE,
      env.BELLJAR_FLEET_CAPACITY_KEY,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const nodesRaw = str("nodes") ?? env.BELLJAR_FLEET_NODES ?? "";
  let nodes: FleetNodeConfig[];
  try {
    nodes = parseNodesArg(nodesRaw, capacityKey);
  } catch (error) {
    console.error(`Invalid --nodes: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (nodes.length === 0) {
    console.error("Missing --nodes (comma-separated nodeId=https://host:port or loopback http:// list)");
    return 1;
  }

  const allowInsecureNodeTransport =
    values["insecure-node-transport"] === true || isTruthyEnv(env.BELLJAR_FLEET_INSECURE_NODE_TRANSPORT);
  try {
    assertNodeTransportSecurity(nodes, allowInsecureNodeTransport);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const rawIntentDb = (str("intents-db") ?? env.BELLJAR_FLEET_INTENTS_DB ?? "").trim();
  const databaseUrlFile = str("database-url-file") ?? env.BELLJAR_FLEET_DATABASE_URL_FILE;
  const hasDatabaseUrlSource = Boolean(
    (databaseUrlFile && databaseUrlFile.trim().length > 0) ||
      (env.BELLJAR_FLEET_DATABASE_URL && env.BELLJAR_FLEET_DATABASE_URL.trim().length > 0),
  );
  const rawStoreKind = (str("intent-store") ?? env.BELLJAR_FLEET_INTENT_STORE ?? "").trim().toLowerCase();
  let intentStoreKind: "sqlite" | "postgres";
  if (rawStoreKind === "sqlite" || rawStoreKind === "postgres") {
    intentStoreKind = rawStoreKind;
  } else if (rawStoreKind.length > 0) {
    console.error(`Invalid --intent-store: "${rawStoreKind}" (expected "sqlite" or "postgres")`);
    return 1;
  } else if (hasDatabaseUrlSource && rawIntentDb.length === 0) {
    intentStoreKind = "postgres";
  } else {
    intentStoreKind = "sqlite";
  }

  let intentDb = rawIntentDb;
  let databaseUrl = "";
  if (intentStoreKind === "sqlite") {
    const allowEphemeralIntents =
      values["allow-ephemeral-intents"] === true || isTruthyEnv(env.BELLJAR_FLEET_ALLOW_EPHEMERAL_INTENTS);
    if (!intentDb || intentDb === ":memory:") {
      if (!allowEphemeralIntents) {
        console.error(
          `Missing create-intent store (--intents-db /var/lib/belljar/${DEFAULT_INTENTS_DB_FILENAME} or BELLJAR_FLEET_INTENTS_DB, or --intent-store postgres with --database-url-file / BELLJAR_FLEET_DATABASE_URL_FILE). ` +
            "Pass --allow-ephemeral-intents or BELLJAR_FLEET_ALLOW_EPHEMERAL_INTENTS=1 only for single-replica dev/test.",
        );
        return 1;
      }
      intentDb = ":memory:";
    }
  } else {
    try {
      databaseUrl = readSecretFromFileOrEnv(databaseUrlFile, env.BELLJAR_FLEET_DATABASE_URL);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
    if (!databaseUrl) {
      console.error(
        "Missing PostgreSQL connection URL for --intent-store postgres (--database-url-file, BELLJAR_FLEET_DATABASE_URL_FILE, or BELLJAR_FLEET_DATABASE_URL).",
      );
      return 1;
    }
  }

  const allowEphemeralSecret =
    values["allow-ephemeral-secret"] === true || isTruthyEnv(env.BELLJAR_FLEET_ALLOW_EPHEMERAL_SECRET);
  let routeSecret: string;
  try {
    routeSecret = readSecretFromFileOrEnv(
      str("route-secret-file") ?? env.BELLJAR_FLEET_ROUTE_SECRET_FILE,
      env.BELLJAR_FLEET_ROUTE_SECRET,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (!routeSecret) {
    if (!allowEphemeralSecret) {
      console.error(
        "Missing route signing secret (--route-secret-file / BELLJAR_FLEET_ROUTE_SECRET, min 32 bytes). " +
          "Pass --allow-ephemeral-secret or BELLJAR_FLEET_ALLOW_EPHEMERAL_SECRET=1 only for single-replica dev/test.",
      );
      return 1;
    }
    routeSecret = randomBytes(32).toString("base64url");
  } else if (Buffer.byteLength(routeSecret, "utf8") < MIN_ROUTE_SECRET_BYTES) {
    console.error(
      `Invalid route signing secret: must be at least ${MIN_ROUTE_SECRET_BYTES} bytes (received ${Buffer.byteLength(routeSecret, "utf8")}).`,
    );
    return 1;
  }

  let apiKeysRaw: string;
  let nodeServiceToken: string;
  let adminToken: string;
  try {
    apiKeysRaw = readSecretFromFileOrEnv(
      str("api-keys-file") ?? env.BELLJAR_FLEET_API_KEYS_FILE,
      env.BELLJAR_FLEET_API_KEYS,
    );
    nodeServiceToken = readSecretFromFileOrEnv(
      str("node-service-token-file") ?? env.BELLJAR_FLEET_NODE_SERVICE_TOKEN_FILE,
      env.BELLJAR_FLEET_NODE_SERVICE_TOKEN,
    );
    adminToken = readSecretFromFileOrEnv(
      str("admin-token-file") ?? env.BELLJAR_FLEET_ADMIN_TOKEN_FILE,
      env.BELLJAR_FLEET_ADMIN_TOKEN,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const authTokens = apiKeysRaw ? parseAuthTokensRaw(apiKeysRaw) : [];
  if (authTokens.length === 0) {
    console.error(
      "Missing fleet ingress API keys (--api-keys-file / BELLJAR_FLEET_API_KEYS). Refusing unauthenticated ingress.",
    );
    return 1;
  }

  const keyring = createRouteKeyring(routeSecret);
  let intentStore: CreateIntentStore;
  if (intentStoreKind === "postgres") {
    const allowFreshTableWithLegacyData =
      values["allow-fresh-table-with-legacy-data"] === true ||
      isTruthyEnv(env.BELLJAR_FLEET_ALLOW_FRESH_TABLE_WITH_LEGACY_DATA);
    try {
      const pgClient = deps.createPostgresClient
        ? deps.createPostgresClient(databaseUrl)
        : createBunPostgresQueryClient(databaseUrl);
      const pgStore = new PostgresCreateIntentStore(pgClient, {
        allowFreshTableWithLegacyData,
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
