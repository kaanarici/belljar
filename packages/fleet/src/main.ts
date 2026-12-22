#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { encryptionKey, isLoopbackHost, OptionError, openArtifacts } from "@belljar/contracts";
import { MIN_ROUTE_SECRET_BYTES } from "./handles.ts";
import {
  parseApiKeys,
  parseHosts,
  parseNodes,
  parseRouterOptions,
  type RouterConfig,
  routerUsage,
} from "./options.ts";
import { type RouterOptions, startRouter } from "./router.ts";

function intentsLocation(config: RouterConfig): { store: "sqlite" | "postgres"; location: string } {
  const { "database-url": url, "intents-db": file } = config;
  const store = config["intent-store"] ?? (url && !file ? "postgres" : "sqlite");
  if (store === "postgres") {
    if (url) return { store, location: url };
    throw new OptionError(
      "Missing PostgreSQL connection URL for --intent-store postgres (--database-url-file, BELLJAR_FLEET_DATABASE_URL_FILE, or BELLJAR_FLEET_DATABASE_URL).",
    );
  }
  if (file && file !== ":memory:") return { store, location: file };
  if (config["allow-ephemeral-intents"]) return { store, location: ":memory:" };
  throw new OptionError(
    "Missing create-intent store (--intents-db /var/lib/belljar/intents.sqlite or BELLJAR_FLEET_INTENTS_DB, or --intent-store postgres with --database-url-file). Pass --allow-ephemeral-intents only for development.",
  );
}

function routeSecret(config: RouterConfig): string {
  const secret = config["route-secret"];
  if (secret && Buffer.byteLength(secret) >= MIN_ROUTE_SECRET_BYTES) return secret;
  if (!secret && config["allow-ephemeral-secret"]) return randomBytes(32).toString("base64url");
  throw new OptionError(
    `Missing route signing secret (--route-secret-file / BELLJAR_FLEET_ROUTE_SECRET, min ${MIN_ROUTE_SECRET_BYTES} bytes). Pass --allow-ephemeral-secret only for development.`,
  );
}

export async function runRouterMain(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(routerUsage());
    return 0;
  }
  const done = Promise.withResolvers<void>();
  try {
    const config = parseRouterOptions(argv);
    const { store, location } = intentsLocation(config);
    const admin = config["admin-token"];
    const options: RouterOptions = {
      hostname: config.host,
      port: config.port,
      nodes: parseNodes(
        config.nodes,
        (url) => isLoopbackHost(url.hostname) || config["insecure-node-transport"] === true,
      ),
      apiKeys: parseApiKeys(config["api-keys"]),
      routeSecret: routeSecret(config),
      intentsDb: location,
      auditDb: config["audit-db"],
      controlDb: config["control-db"],
      encryptionKey: encryptionKey(config),
      artifacts: openArtifacts(config),
      capacityKey: config["capacity-key"],
      nodeServiceToken: config["node-service-token"],
      adminTokens: admin ? [admin] : [],
      routerId: config["router-id"] ?? `${hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`,
      maxIntents: config["max-intents"],
      maxIntentsPerTenant: config["max-intents-per-tenant"],
      reconcileIntervalMs: config["reconcile-interval-ms"],
      webhookHosts: parseHosts(config["webhook-allow-hosts"]),
      allowLoopbackWebhooks: config["webhook-allow-loopback"],
    };
    const router = startRouter(options);
    await router.ready.catch(async (error: unknown) => {
      await router.close();
      throw error;
    });
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => void router.close().finally(done.resolve));
    const { origin: url, routerId } = router;
    const where = { url, routerId, intentStore: store, nodes: options.nodes, pid: process.pid };
    console.log(JSON.stringify({ event: "router_listening", ...where }));
  } catch (error) {
    console.error(
      error instanceof OptionError ? error.message : `belljar-router: ${(error as Error).message}`,
    );
    return 1;
  }
  await done.promise;
  return 0;
}

if (import.meta.main) process.exit(await runRouterMain(process.argv.slice(2)));
