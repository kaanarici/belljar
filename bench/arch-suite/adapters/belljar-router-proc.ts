#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { createFleetRouterServer } from "@belljar/fleet";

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
  let dbUnavailable = false;
  let faultMethods: Set<string> | null = null;

  const server = createFleetRouterServer({
    hostname: "127.0.0.1",
    port: cfg.port,
    nodes: cfg.nodes.map((n) => ({
      nodeId: n.nodeId,
      origin: n.origin,
      capacityKey: n.capacityKey,
    })),
    routeSecret: cfg.routeSecret,
    intentsDbPath: cfg.intentsDbPath,
    authTokens: [
      {
        keyId: "suite-key",
        key: cfg.apiKey,
        principalId: "suite-tenant",
      },
    ],
    nodeServiceToken: cfg.nodeServiceToken,
    pollIntervalMs: 400,
    staleAfterMs: 3_500,
    probeTimeoutMs: 1_500,
    createTimeoutMs: 15_000,
    reconcileIntervalMs: 1_000,
  });

  // Wrap live intentStore methods to inject SQLITE_BUSY on demand for the db_unavailable scenario.
  const storeObj = server.router.intentStore as unknown as Record<string, unknown>;
  const proto = Object.getPrototypeOf(storeObj) as Record<string, unknown>;
  const methodNames = new Set([
    ...Object.getOwnPropertyNames(storeObj),
    ...Object.getOwnPropertyNames(proto),
  ]);
  for (const name of methodNames) {
    if (name === "constructor" || name === "close") continue;
    const orig = storeObj[name];
    if (typeof orig !== "function") continue;
    const bound = (orig as (...args: unknown[]) => unknown).bind(storeObj);
    storeObj[name] = (...args: unknown[]) => {
      if (dbUnavailable && (!faultMethods || faultMethods.has(name))) {
        const err = new Error("SQLITE_BUSY: database is locked (injected fault)") as Error & { code: string };
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return bound(...args);
    };
  }

  await server.router.pool.pollAllNow();

  const adminServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/admin/db-fault") {
        const body = (await req.json()) as { unavailable?: boolean; methods?: string[] };
        dbUnavailable = Boolean(body.unavailable);
        faultMethods =
          Array.isArray(body.methods) && body.methods.length > 0 ? new Set(body.methods.map(String)) : null;
        return Response.json({
          ok: true,
          dbUnavailable,
          methods: faultMethods ? [...faultMethods] : null,
        });
      }
      if (req.method === "POST" && url.pathname === "/admin/poll-now") {
        await server.router.pool.pollAllNow();
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
  });

  let shuttingDown = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    adminServer.stop(true);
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
      adminPort: adminServer.port,
      pid: process.pid,
    }),
  );

  await done;
}
