// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { resolve } from "node:path";
import { type GraduatedReadPlan, HTTP_V1_ROUTES, sealGraduatedReadPlan } from "@belljar/contracts";
import { createFleetRouterServer, type FleetRouterServer } from "../src/router.ts";

const KEY_A = "belljar_sk_fleet_graduated_a_0123456789";
const KEY_B = "belljar_sk_fleet_graduated_b_0123456789";
const CAP_KEY = "belljar_cap_fleet_graduated_0123456789";
const AUTH_TOKENS = [
  { key: KEY_A, tenantId: "tenant-a", keyId: "a" },
  { key: KEY_B, tenantId: "tenant-b", keyId: "b" },
];
const KEYRING = { activeKid: "rk1", keys: { rk1: "fleet-graduated-read-route-secret-material-v1" } };

/**
 * Child daemon: the real daemon HTTP server on a backend that refuses every lease, so no Chrome
 * binary is ever resolved or run. Spawned by path like the SDK's test daemon.
 */
const DAEMON_CHILD = `
const cfg = JSON.parse(process.env.GR_DAEMON_CFG);
const { startDaemon } = await import(cfg.entry);
const refuse = async () => { throw new Error("graduated reads must not open a browser lease"); };
const capacity = () => ({
  nodeId: cfg.nodeId, bootId: "boot-" + cfg.nodeId, sampledAtMs: Date.now(), state: "accepting",
  engineDigest: "sha256:test", isolation: "process_single_use", renderModes: ["headless-new"],
  warmSlots: 0, activeSlots: 0, maxActiveSlots: 2, freeMemoryMiB: 4096, freeCores: 4,
  coldCost: { memoryMiB: 256, cores: 0.5 }, warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
});
const server = startDaemon({
  nodeId: cfg.nodeId, bootId: "boot-" + cfg.nodeId, hostname: "127.0.0.1", port: 0,
  customBackend: { provider: { acquire: refuse, ready: refuse, openControl: refuse, end: refuse },
    status: () => undefined, capacity, stopRefill: () => undefined, close: async () => undefined },
  apiKeys: cfg.apiKeys, capacityReaderKeys: [cfg.capKey], allowLoopbackGraduatedReads: true,
});
console.log(JSON.stringify({ origin: server.origin }));
`;

interface ChildDaemon {
  nodeId: string;
  origin: string;
  proc: ChildProcess;
}

async function spawnDaemon(nodeId: string): Promise<ChildDaemon> {
  const cfg = {
    entry: resolve(import.meta.dir, "../../daemon/src/index.ts"),
    nodeId,
    capKey: CAP_KEY,
    apiKeys: AUTH_TOKENS.map((t) => ({
      keyId: t.keyId,
      key: t.key,
      principalId: t.tenantId,
      allowAnyLoopback: true,
    })),
  };
  const proc = spawn(process.execPath, ["-e", DAEMON_CHILD], {
    env: { ...process.env, GR_DAEMON_CFG: JSON.stringify(cfg) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const [line] = (await Promise.race([
    once(proc.stdout as NodeJS.ReadableStream, "data"),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`daemon ${nodeId}: ${stderr}`)), 10_000)),
  ])) as [Buffer];
  return { nodeId, origin: (JSON.parse(line.toString("utf8")) as { origin: string }).origin, proc };
}

async function stopDaemon(daemon: ChildDaemon): Promise<void> {
  if (daemon.proc.exitCode !== null || daemon.proc.signalCode !== null) return;
  const exited = once(daemon.proc, "exit");
  daemon.proc.kill("SIGKILL");
  await exited;
}

let mode: "ok" | "drift" = "ok";
let upstreamRequests = 0;
let fixture: http.Server;
let upstream = "";
let d1: ChildDaemon;
let d2: ChildDaemon;
let router: FleetRouterServer;

function planFor(origin: string, planId = "fleet_search"): GraduatedReadPlan {
  return sealGraduatedReadPlan({
    version: 1,
    planId,
    traceId: "trace-fleet",
    createdAtIso: "2026-12-15T00:00:00.000Z",
    policy: {
      allowedOrigins: [],
      allowLoopbackOrigins: [origin],
      maxResponseBytes: 1024 * 1024,
      timeoutMs: 5_000,
      maxRedirects: 0,
    },
    steps: [
      {
        seq: 1,
        urlTemplate: `${origin}/api/search?q={{q}}`,
        origin,
        expectedStatus: 200,
        expectedSchema: {
          type: "object",
          properties: { ok: { type: "boolean" }, rows: { type: "array", items: { type: "unknown" } } },
        },
        predicate: { requiredKeys: ["ok"], nonEmptyArrayPath: "rows", equals: { ok: true } },
        paramNames: ["q"],
      },
    ],
  });
}

async function call(origin: string, method: string, path: string, key: string, body?: unknown) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function metric(origin: string, name: string): Promise<number> {
  const text = await (await fetch(`${origin}${HTTP_V1_ROUTES.metrics}`)).text();
  const line = text.split("\n").find((l) => l.startsWith(`${name} `));
  return Number(line?.split(" ")[1] ?? Number.NaN);
}

const okRuns = (daemon: ChildDaemon) =>
  metric(daemon.origin, 'belljar_daemon_graduated_reads_total{outcome="executed_ok"}');

function serveRouter(allowLoopbackGraduatedReads: boolean): FleetRouterServer {
  return createFleetRouterServer({
    nodes: [d1, d2].map((d) => ({ nodeId: d.nodeId, origin: d.origin, capacityKey: CAP_KEY })),
    keyring: KEYRING,
    intentsDbPath: ":memory:",
    authTokens: AUTH_TOKENS,
    pollIntervalMs: 60_000,
    allowLoopbackGraduatedReads,
  });
}

beforeAll(async () => {
  fixture = http.createServer((req, res) => {
    upstreamRequests++;
    const q = new URL(req.url ?? "/", "http://x").searchParams.get("q") ?? "";
    const rows = mode === "drift" ? { moved: true } : [{ driver: "Leclerc", q }];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rows }));
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  upstream = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
  [d1, d2] = await Promise.all([spawnDaemon("gr-node-1"), spawnDaemon("gr-node-2")]);
  router = serveRouter(true);
  await router.router.pool.pollAllNow();
}, 30_000);

afterAll(async () => {
  await router?.close();
  await Promise.all([d1, d2].filter(Boolean).map(stopDaemon));
  await new Promise<void>((done) => fixture.close(() => done()));
});

describe("fleet router pre-lease graduated reads", () => {
  test("register and execute through healthy daemons, round-robin", async () => {
    const plan = planFor(upstream);
    const reg = await call(router.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, {
      plan,
      auditEveryN: 3,
    });
    expect(reg.status).toBe(201);
    const route = HTTP_V1_ROUTES.graduatedReadExecute(plan.planId);
    const flags: unknown[] = [];
    for (const q of ["a", "b", "c"]) {
      const res = await call(router.origin, "POST", route, KEY_A, { params: { q } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, planDigest: plan.planDigest });
      flags.push(res.body.auditRequested);
    }
    expect(flags).toEqual([false, false, true]);
    expect((await okRuns(d1)) + (await okRuns(d2))).toBe(3);
    expect(await okRuns(d1)).toBeGreaterThan(0);
    expect(await okRuns(d2)).toBeGreaterThan(0);
    expect(await metric(d1.origin, "belljar_daemon_graduated_reads_plans")).toBe(0);
  });

  test("tenant isolation and fail-closed loopback default at the router", async () => {
    const route = HTTP_V1_ROUTES.graduatedReadExecute("fleet_search");
    const other = await call(router.origin, "POST", route, KEY_B, { params: { q: "x" } });
    expect(other.status).toBe(404);
    expect(other.body.error).toMatchObject({ code: "graduated_read_not_found" });
    expect((await call(router.origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_B)).body.plans).toEqual([]);
    const strict = serveRouter(false);
    try {
      const plan = planFor(upstream, "strict_plan");
      const res = await call(strict.origin, "POST", HTTP_V1_ROUTES.graduatedReads, KEY_A, { plan });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ reason: "loopback_origin_forbidden" });
    } finally {
      await strict.close();
    }
  });

  test("a dead daemon fails over to the next healthy one", async () => {
    await stopDaemon(d1);
    const route = HTTP_V1_ROUTES.graduatedReadExecute("fleet_search");
    const before = await okRuns(d2);
    for (const q of ["d", "e"]) {
      const res = await call(router.origin, "POST", route, KEY_A, { params: { q } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true });
    }
    expect(await okRuns(d2)).toBe(before + 2);
    expect(await metric(router.origin, 'belljar_router_graduated_reads_total{outcome="node_failover"}')).toBe(
      1,
    );
  });

  test("upstream drift quarantines fleet-wide; the next execute never reaches a daemon", async () => {
    const route = HTTP_V1_ROUTES.graduatedReadExecute("fleet_search");
    mode = "drift";
    const drift = await call(router.origin, "POST", route, KEY_A, { params: { q: "f" } });
    mode = "ok";
    expect(drift.status).toBe(409);
    expect(drift.body.error).toMatchObject({ code: "graduated_read_quarantined", reason: "schema_drift" });
    expect(drift.body.result).toMatchObject({ ok: false, quarantine: true, reason: "schema_drift" });

    const [upstreamBefore, d2Quarantined] = [
      upstreamRequests,
      await metric(d2.origin, 'belljar_daemon_graduated_reads_total{outcome="executed_quarantined"}'),
    ];
    const again = await call(router.origin, "POST", route, KEY_A, { params: { q: "g" } });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ reason: "plan_quarantined" });
    expect(upstreamRequests).toBe(upstreamBefore);
    expect(
      await metric(d2.origin, 'belljar_daemon_graduated_reads_total{outcome="executed_quarantined"}'),
    ).toBe(d2Quarantined);
    expect(await okRuns(d2)).toBe(3);
    const list = await call(router.origin, "GET", HTTP_V1_ROUTES.graduatedReads, KEY_A);
    expect(list.body.plans).toEqual([
      expect.objectContaining({
        planId: "fleet_search",
        quarantined: true,
        quarantineReason: "schema_drift",
        hits: 5,
      }),
    ]);
    const metricName = 'belljar_router_graduated_reads_total{outcome="refused_quarantined"}';
    expect(await metric(router.origin, metricName)).toBe(1);
  });

  test("delete is tenant-scoped and answers 404 afterwards", async () => {
    const path = HTTP_V1_ROUTES.graduatedRead("fleet_search");
    expect((await call(router.origin, "DELETE", path, KEY_B)).status).toBe(404);
    const del = await call(router.origin, "DELETE", path, KEY_A);
    expect(del).toEqual({ status: 200, body: { ok: true, deleted: true, planId: "fleet_search" } });
    expect((await call(router.origin, "DELETE", path, KEY_A)).status).toBe(404);
  });
});
