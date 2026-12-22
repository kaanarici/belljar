// SPDX-License-Identifier: Apache-2.0
import { OptionError, type OptionValues, readOptions, STORAGE_OPTIONS, usage } from "@belljar/contracts";

const MANY = Number.MAX_SAFE_INTEGER;
const OPTIONS = {
  host: { env: "BELLJAR_FLEET_HOST", value: "addr", default: "127.0.0.1", help: "Bind host" },
  port: { env: "BELLJAR_FLEET_PORT", value: "n", range: [0, 65_535], default: 8780, help: "Bind port" },
  nodes: { env: "BELLJAR_FLEET_NODES", value: "id=url,...", help: "The daemons behind this router" },
  "insecure-node-transport": {
    env: "BELLJAR_FLEET_INSECURE_NODE_TRANSPORT",
    help: "Accept daemons at http:// addresses other than this machine",
  },
  "router-id": { env: "BELLJAR_FLEET_ROUTER_ID", value: "id", help: "This router's name in the audit log" },
  "intent-store": {
    env: "BELLJAR_FLEET_INTENT_STORE",
    value: "sqlite|postgres",
    oneOf: ["sqlite", "postgres"],
    help: "Where create requests are kept (default: postgres with a database URL, else sqlite)",
  },
  "intents-db": { env: "BELLJAR_FLEET_INTENTS_DB", value: "path", help: "SQLite file of this one router" },
  "database-url": {
    env: "BELLJAR_FLEET_DATABASE_URL",
    value: "url",
    isSecret: true,
    help: "PostgreSQL database that replicas share",
  },
  "max-intents": {
    env: "BELLJAR_FLEET_MAX_INTENTS",
    value: "n",
    range: [0, MANY],
    default: 100_000,
    help: "Most create requests kept, each for at least a day; 0 = unlimited",
  },
  "max-intents-per-tenant": {
    env: "BELLJAR_FLEET_MAX_INTENTS_PER_TENANT",
    value: "n",
    range: [0, MANY],
    default: 10_000,
    help: "...and per tenant; 0 = unlimited",
  },
  "reconcile-interval-ms": {
    env: "BELLJAR_FLEET_RECONCILE_INTERVAL_MS",
    value: "ms",
    range: [0, MANY],
    help: "How often to close creates whose router went away (default: 15000 with postgres, else 0 = never)",
  },
  "route-secret": {
    env: "BELLJAR_FLEET_ROUTE_SECRET",
    value: "secret",
    isSecret: true,
    help: "At least 32 bytes that seal session handles; the same on every replica",
  },
  "api-keys": {
    env: "BELLJAR_FLEET_API_KEYS",
    value: "keys",
    isSecret: true,
    help: "Tenants' API keys as tenantId:keyId:key, one per line or separated by commas",
  },
  "capacity-key": {
    env: "BELLJAR_FLEET_CAPACITY_KEY",
    value: "key",
    isSecret: true,
    help: "Key that reads the daemons' /v1/capacity and /v1/lease-ends",
  },
  "node-service-token": {
    env: "BELLJAR_FLEET_NODE_SERVICE_TOKEN",
    value: "token",
    isSecret: true,
    help: "Token that lets this router speak for its tenants",
  },
  "admin-token": {
    env: "BELLJAR_FLEET_ADMIN_TOKEN",
    value: "token",
    isSecret: true,
    help: "Token for POST /v1/admin/drain",
  },
  "webhook-allow-hosts": {
    env: "BELLJAR_FLEET_WEBHOOK_ALLOW_HOSTS",
    value: "host,...",
    help: "HTTPS hosts that webhooks may go to, with a port unless it is 443",
  },
  "webhook-allow-loopback": {
    env: "BELLJAR_FLEET_WEBHOOK_ALLOW_LOOPBACK",
    help: "Let webhooks go to services on this machine",
  },
  ...STORAGE_OPTIONS,
  "allow-ephemeral-intents": {
    env: "BELLJAR_FLEET_ALLOW_EPHEMERAL_INTENTS",
    help: "Development only: keep create requests in memory",
  },
  "allow-ephemeral-secret": {
    env: "BELLJAR_FLEET_ALLOW_EPHEMERAL_SECRET",
    help: "Development only: make up a route secret for this run",
  },
} as const;

export type RouterConfig = OptionValues<typeof OPTIONS>;
export const routerUsage = (): string =>
  usage(["belljar router [options]", "", "One address in front of many daemons."], OPTIONS);
export const parseRouterOptions = (
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): RouterConfig => readOptions(OPTIONS, argv, env);

const items = (list = ""): string[] =>
  list
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter((item) => item && !item.startsWith("#"));

export function parseNodes(list: string | undefined, isLocalNetwork: (origin: URL) => boolean) {
  const nodes = items(list).map((item) => {
    const [, nodeId, origin] = /^([^=\s]+)=(\S+)$/.exec(item) ?? [];
    const url = URL.parse(origin ?? "");
    if (!nodeId || !url || !/^https?:$/.test(url.protocol))
      throw new OptionError(`Invalid --nodes entry: ${item} (expected nodeId=https://host:port)`);
    if (url.protocol === "http:" && !isLocalNetwork(url))
      throw new OptionError(
        `Refusing plaintext http:// to ${nodeId}: use https://, or pass --insecure-node-transport on a private network`,
      );
    return { nodeId, origin: url.origin };
  });
  if (!nodes.length)
    throw new OptionError("Missing fleet nodes (--nodes node-1=https://host:port or BELLJAR_FLEET_NODES)");
  if (new Set(nodes.map(({ nodeId }) => nodeId)).size < nodes.length)
    throw new OptionError("Two --nodes entries have the same nodeId");
  return nodes;
}

export function parseApiKeys(list: string | undefined) {
  const keys = items(list).map((item, i) => {
    // The key itself may contain colons.
    const [, principalId, keyId, key] = /^([^:]+):([^:]+):(.+)$/.exec(item) ?? [];
    if (!principalId || !keyId || !key)
      throw new OptionError(`Invalid API key on line ${i + 1} (expected tenantId:keyId:key)`);
    if (principalId === "local-user")
      throw new OptionError(
        'A tenant cannot be named "local-user": nodes keep their operator\'s own logins under it.',
      );
    return { principalId, keyId, key };
  });
  if (!keys.length)
    throw new OptionError(
      "Missing fleet ingress API keys (--api-keys-file / BELLJAR_FLEET_API_KEYS). Refusing unauthenticated ingress.",
    );
  return keys;
}
export const parseHosts = items;
