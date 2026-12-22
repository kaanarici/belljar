#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { startRouter } from "@belljar/fleet";

interface RouterConfig {
  readonly port: number;
  readonly routeSecret: string;
  readonly intentsDbPath: string;
  readonly apiKey: string;
  readonly nodeServiceToken: string;
  readonly nodes: readonly {
    readonly nodeId: string;
    readonly origin: string;
    readonly capacityKey: string;
  }[];
}

const rawCfg = process.env.BELLJAR_SUITE_ROUTER_CONFIG;
if (!rawCfg) {
  console.error("Missing BELLJAR_SUITE_ROUTER_CONFIG");
  process.exitCode = 1;
} else {
  const cfg = JSON.parse(rawCfg) as RouterConfig;
  const server = startRouter({
    port: cfg.port,
    nodes: cfg.nodes.map(({ nodeId, origin }) => ({ nodeId, origin })),
    capacityKey: cfg.nodes[0]?.capacityKey,
    routeSecret: cfg.routeSecret,
    intentsDb: cfg.intentsDbPath,
    apiKeys: [{ keyId: "suite-key", key: cfg.apiKey, principalId: "suite-tenant" }],
    nodeServiceToken: cfg.nodeServiceToken,
    reconcileIntervalMs: 1_000,
  });
  await server.ready;

  let shuttingDown = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } finally {
      resolveDone();
    }
  };

  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());

  const parsedOrigin = new URL(server.origin);
  console.log(
    JSON.stringify({
      event: "router_ready",
      port: Number(parsedOrigin.port),
      origin: server.origin,
      pid: process.pid,
    }),
  );

  await done;
}
