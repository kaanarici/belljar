// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { AuditCli } from "@belljar/contracts/audit";
import { ControlStoreCli } from "@belljar/contracts/control-store";
import { ROUTER_ARTIFACT_OPTIONS, ROUTER_ARTIFACT_SECRET_FLAGS } from "./artifact-routes.ts";
import { DEFAULT_INTENTS_DB_FILENAME } from "./intents.ts";
import type { FleetNodeConfig } from "./placement.ts";
import { MIN_ROUTE_SECRET_BYTES } from "./route-token.ts";
import { assertNodeTransportSecurity, type FleetAuthTokenConfig, generateDefaultRouterId } from "./router.ts";

const FORBIDDEN_SECRET_FLAGS = new Set([
  "--route-secret",
  "--api-keys",
  "--capacity-key",
  "--node-service-token",
  "--admin-token",
  "--database-url",
  ...ROUTER_ARTIFACT_SECRET_FLAGS,
]);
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
    "  --insecure-node-transport            Allow plaintext http:// to non-loopback nodes",
    "  --webhook-allow-hosts <csv>          Exact HTTPS hosts[:port] for all tenants (env: BELLJAR_FLEET_WEBHOOK_ALLOW_HOSTS)",
    "  --webhook-allow-loopback             Permit loopback webhooks for all tenants (env: BELLJAR_FLEET_WEBHOOK_ALLOW_LOOPBACK)",
    "  --artifact-store-dir <dir>           Serve workspaces and post-close downloads from a local dir shared",
    "                                       with the daemons (env: BELLJAR_ARTIFACT_STORE_DIR)",
    "  --artifact-store-s3-bucket <name>    ...or from a BYO S3/R2/MinIO bucket (env: BELLJAR_ARTIFACT_STORE_S3_BUCKET);",
    "                                       also -region, -endpoint, -prefix, -sse, -kms-key-id, -access-key-file",
    "                                       and -secret-key-file (or BELLJAR_ARTIFACT_STORE_S3_* env)",
    ...AuditCli.USAGE,
    ...ControlStoreCli.USAGE,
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

type RouterEnv = Record<string, string | undefined>;
export function readRouterFlags(argv: readonly string[]) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(routerUsage());
    return 0;
  }

  const auditSecretError = AuditCli.refuseSecretArgv(argv);
  if (auditSecretError) {
    console.error(auditSecretError);
    return 1;
  }

  const controlSecretError = ControlStoreCli.refuseSecretArgv(argv);
  if (controlSecretError) {
    console.error(controlSecretError);
    return 1;
  }

  for (const arg of argv) {
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (FORBIDDEN_SECRET_FLAGS.has(flagName)) {
      console.error(
        `Refusing secret on CLI argv (${flagName} is visible via ps). ` +
          `Use ${flagName}-file or the corresponding BELLJAR_FLEET_* / BELLJAR_ARTIFACT_STORE_* environment variable instead.`,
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
        "webhook-allow-hosts": { type: "string" },
        "webhook-allow-loopback": { type: "boolean" },
        "insecure-node-transport": { type: "boolean" },
        ...ROUTER_ARTIFACT_OPTIONS,
        ...AuditCli.OPTIONS,
        ...ControlStoreCli.OPTIONS,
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

  return { values, str };
}
type RouterFlags = Exclude<ReturnType<typeof readRouterFlags>, number>;
export function parseWebhookOptions({ values }: RouterFlags, env: RouterEnv) {
  const csv = values["webhook-allow-hosts"] ?? env.BELLJAR_FLEET_WEBHOOK_ALLOW_HOSTS ?? "";
  const allowLoopbackWebhooks =
    values["webhook-allow-loopback"] === true || isTruthyEnv(env.BELLJAR_FLEET_WEBHOOK_ALLOW_LOOPBACK);
  const allowedOrigins = new Set<string>();
  for (const item of String(csv).split(",")) {
    const host = item.trim();
    if (!host) continue;
    const url = URL.parse(`https://${host}`);
    if (
      !url ||
      !/^[a-z0-9.-]+(?::[0-9]+)?$/i.test(host) ||
      url.hostname !== host.split(":")[0]?.toLowerCase()
    ) {
      console.error("Invalid --webhook-allow-hosts entry (expected a host or host:port)");
      return 1;
    }
    allowedOrigins.add(url.origin);
  }
  if (!allowedOrigins.size && !allowLoopbackWebhooks) return {};
  const policy = { allowPublicInternet: false, allowedOrigins, allowAnyLoopback: allowLoopbackWebhooks };
  return { allowLoopbackWebhooks, webhookPolicy: () => policy };
}

export function parsePlacementOptions({ values, str }: RouterFlags, env: RouterEnv) {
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

  return {
    host,
    port,
    routerId,
    reconcileIntervalMs,
    maxIntents,
    maxIntentsPerTenant,
    nodes,
    allowInsecureNodeTransport,
  };
}
export function parseIntentStorage({ values, str }: RouterFlags, env: RouterEnv) {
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
  return { intentDb, intentStoreKind, databaseUrl };
}
export function parseRouterCredentials({ values, str }: RouterFlags, env: RouterEnv) {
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
  // Each node gives its own key this name, so such a tenant would share the logins its operator saves there.
  if (authTokens.some((token) => token.tenantId === "local-user")) {
    console.error('A tenant cannot be named "local-user": nodes keep their operator\'s own logins under it.');
    return 1;
  }
  return { routeSecret, authTokens, nodeServiceToken, adminToken };
}
