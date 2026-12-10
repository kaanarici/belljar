// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CreateReply,
  formatGenerationEtag,
  type HostBackend,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import {
  type BunSqlClientLike,
  createBunPostgresQueryClient,
  wrapBunSqlClient,
} from "../src/bun-postgres.ts";
import { createFleetRouterServer, runRouterMain } from "../src/index.ts";
import { type AcceptedIntentMeta, IDEMPOTENCY_TTL_MS } from "../src/intent-rules.ts";
import { SqliteCreateIntentStore, SqliteSingleWriterLockError } from "../src/intents.ts";
import {
  PostgresCreateIntentStore,
  PostgresLegacySchemaError,
  type PostgresQueryClient,
  PostgresSchemaMismatchError,
  REQUIRED_POSTGRES_INTENTS_V3_COLUMNS,
} from "../src/postgres-intents.ts";
import {
  createRouteKeyring,
  type RouteTokenKeyring,
  signRouteHandle,
  verifyRouteHandle,
} from "../src/route-token.ts";
import { assertNodeTransportSecurity, FleetRouter, isLoopbackNodeOrigin } from "../src/router.ts";
import { createInMemoryPostgresClient } from "./mock-postgres.ts";

interface MockHttpNode {
  nodeId: string;
  bootId: string;
  origin: string;
  getAcquireCount(): number;
  getActiveSlots(): number;
  close(): void;
}

function startMockHttpNode(nodeId: string, bootId: string): MockHttpNode {
  const activeLeases = new Map<string, LeaseStatus>();
  const byIdemKey = new Map<string, CreateReply>();
  let acquireCount = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === HTTP_V1_ROUTES.capacity) {
        const cap: ReturnType<HostBackend["capacity"]> = {
          nodeId,
          bootId,
          sampledAtMs: Date.now(),
          state: "accepting",
          engineDigest: "sha256:mock-engine",
          isolation: "process_single_use",
          renderModes: ["headless-new"],
          warmSlots: 2,
          activeSlots: activeLeases.size,
          maxActiveSlots: 8,
          freeMemoryMiB: 8192,
          freeCores: 8,
          coldCost: { memoryMiB: 256, cores: 0.5 },
          warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
        };
        return Response.json(cap);
      }
      if (req.method === "POST" && url.pathname === HTTP_V1_ROUTES.leases) {
        const idemKey = req.headers.get("idempotency-key") ?? randomUUID();
        const existing = byIdemKey.get(idemKey);
        if (existing) {
          return Response.json(existing, { status: 201 });
        }
        acquireCount += 1;
        const leaseId = `lease_${nodeId}_${acquireCount}_${randomUUID().slice(0, 6)}`;
        const now = Date.now();
        const deadlineMs = now + 30_000;
        const status: LeaseStatus = {
          leaseId,
          generation: 2,
          state: "ready",
          deadlineMs,
          ready: {
            lease: {
              leaseId,
              requestId: idemKey,
              principalId: "fleet-test",
              generation: 2,
              state: "ready",
              acquiredAtMs: now,
              readyAtMs: now,
              deadlineMs,
            },
            receipt: {
              leaseId,
              generation: 2,
              bootMode: "warm_pool",
              isolationClass: "process_single_use",
              engineVersion: "159.0.0.0",
              engineDigest: "sha256:mock-engine",
              reboundAtMs: now,
              phases: { queueMs: 0, allocateMs: 1, rebindMs: 1, contextMs: 1, totalReadyMs: 3 },
            },
          },
          owner: {
            grantId: "gr-1",
            token: "mock-native-token",
            generation: 2,
            scope: "owner_bootstrap",
            capability: "full",
            expiresAtMs: deadlineMs,
          },
        };
        const reply: CreateReply = {
          handle: leaseId,
          acquired: {
            ok: true,
            leaseId,
            requestId: idemKey,
            principalId: "fleet-test",
            generation: 1,
            state: "allocated",
            acquiredAtMs: now,
            deadlineMs,
          },
          status,
        };
        activeLeases.set(leaseId, status);
        byIdemKey.set(idemKey, reply);
        return Response.json(reply, { status: 201 });
      }
      if (url.pathname.startsWith(`${HTTP_V1_ROUTES.leases}/`)) {
        const leaseId = decodeURIComponent(url.pathname.slice(`${HTTP_V1_ROUTES.leases}/`.length));
        if (req.method === "GET") {
          const st = activeLeases.get(leaseId);
          if (!st) return Response.json({ error: { code: "not_found" } }, { status: 404 });
          return Response.json(st);
        }
        if (req.method === "DELETE") {
          const st = activeLeases.get(leaseId);
          activeLeases.delete(leaseId);
          const now = Date.now();
          return Response.json({
            leaseId,
            generation: st?.generation ?? 2,
            reason: "completed",
            outcome: "ok",
            revokedAtMs: now,
            reapedAtMs: now,
            idempotentReplay: !st,
          });
        }
      }
      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
  });

  return {
    nodeId,
    bootId,
    origin: `http://127.0.0.1:${server.port}`,
    getAcquireCount: () => acquireCount,
    getActiveSlots: () => activeLeases.size,
    close() {
      server.stop(true);
    },
  };
}

describe("packages/fleet unit tests: intent stores, keyring, WS limits, transport lockdown, and CAS fencing", () => {
  let workDir: string;
  const apiKey = "belljar_sk_fleet_unit_key_abcdef0123456789";
  const capKey = "belljar_cap_fleet_unit_reader_9876543210";
  const authTokens = [{ key: apiKey, tenantId: "fleet-test", keyId: "default" }];
  const keyring: RouteTokenKeyring = {
    activeKid: "rk1",
    keys: { rk1: "fleet-hmac-signing-secret-material-for-tests-v1" },
  };
  const unitKeyring = createRouteKeyring("test-route-signing-secret-0123456789abcdef");

  const sampleAcceptedMeta = (nowMs: number): AcceptedIntentMeta => ({
    nodeId: "pg-node-1",
    bootId: "boot-1",
    daemonLeaseId: "lease-sample-1",
    routeKeyId: "rk-1",
    acquired: {
      ok: true,
      leaseId: "lease-sample-1",
      requestId: "req-1",
      principalId: "tenant-fence",
      generation: 1,
      state: "allocated",
      acquiredAtMs: nowMs,
      deadlineMs: nowMs + 30_000,
    },
    statusSummary: {
      leaseId: "lease-sample-1",
      generation: 1,
      state: "ready",
      deadlineMs: nowMs + 30_000,
    },
  });

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-fleet-unit-"));
  });

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("fail-closed startup, no raw secrets on argv, constructor checks, and route keyring sign/verify", async () => {
    const nodeOrigin = "http://127.0.0.1:8790";
    expect(await runRouterMain(["--nodes", `node-1=${nodeOrigin}`], {})).toBe(1);
    expect(
      await runRouterMain(["--nodes", `node-1=${nodeOrigin}`, "--allow-ephemeral-intents"], {
        BELLJAR_FLEET_API_KEYS: apiKey,
      }),
    ).toBe(1);
    expect(
      await runRouterMain(["--nodes", `node-1=${nodeOrigin}`, "--allow-ephemeral-intents"], {
        BELLJAR_FLEET_ROUTE_SECRET: "too-short-secret",
        BELLJAR_FLEET_API_KEYS: apiKey,
      }),
    ).toBe(1);
    expect(
      await runRouterMain(
        ["--nodes", `node-1=${nodeOrigin}`, "--allow-ephemeral-intents", "--allow-ephemeral-secret"],
        {},
      ),
    ).toBe(1);
    // Rejects raw secret flags on argv (ps-visible)
    expect(
      await runRouterMain(
        ["--nodes", `node-1=${nodeOrigin}`, "--allow-ephemeral-intents", "--api-keys", apiKey],
        {},
      ),
    ).toBe(1);
    expect(
      await runRouterMain(
        [
          "--nodes",
          `node-1=${nodeOrigin}`,
          "--allow-ephemeral-intents",
          "--route-secret",
          "route-signing-secret-alpha-0123456789abcdef",
        ],
        { BELLJAR_FLEET_API_KEYS: apiKey },
      ),
    ).toBe(1);
    expect(
      await runRouterMain(
        ["--nodes", `node-1=${nodeOrigin}`, "--allow-ephemeral-intents", "--capacity-key", capKey],
        { BELLJAR_FLEET_API_KEYS: apiKey },
      ),
    ).toBe(1);

    const nodes = [{ nodeId: "node-1", origin: nodeOrigin, capacityKey: capKey }];
    expect(() => new FleetRouter({ nodes, keyring })).toThrow(/intentStore|intentsDbPath/);
    expect(() => new FleetRouter({ nodes, intentStore: new SqliteCreateIntentStore(":memory:") })).toThrow(
      /keyring|routeSecret/,
    );
    expect(
      () =>
        new FleetRouter({
          nodes,
          routeSecret: "short",
          intentStore: new SqliteCreateIntentStore(":memory:"),
        }),
    ).toThrow(/32 bytes/);
    expect(() =>
      createFleetRouterServer({
        nodes,
        keyring,
        intentStore: new SqliteCreateIntentStore(":memory:"),
      }),
    ).toThrow(/authTokens|apiKeyPrincipals|verifyToken/);

    const secretA = "route-signing-secret-alpha-0123456789abcdef";
    const secretB = "route-signing-secret-beta--fedcba9876543210";
    const krA = createRouteKeyring(secretA);
    const krB = createRouteKeyring(secretB);
    expect(krA.activeKid).not.toBe(krB.activeKid);

    const handleA = signRouteHandle(krA, {
      nodeId: "node-1",
      bootId: "boot-1",
      leaseId: "lease_test_1",
      exp: Date.now() + 60_000,
    });
    expect(verifyRouteHandle(krA, handleA)?.leaseId).toBe("lease_test_1");
    expect(verifyRouteHandle(krB, handleA)).toBeNull();
  });

  test("duplicate create across two router instances sharing PostgresCreateIntentStore allocates strictly 1 lease", async () => {
    const node1 = startMockHttpNode("node-1", "boot-1");
    const node2 = startMockHttpNode("node-2", "boot-2");
    const pgClient = createInMemoryPostgresClient();
    const storeA = new PostgresCreateIntentStore(pgClient);
    const storeB = new PostgresCreateIntentStore(pgClient);
    await storeA.ensureSchema();
    const nodes = [
      { nodeId: "node-1", origin: node1.origin, capacityKey: capKey },
      { nodeId: "node-2", origin: node2.origin, capacityKey: capKey },
    ];
    const routerA = createFleetRouterServer({
      nodes,
      keyring,
      intentStore: storeA,
      authTokens,
      pollIntervalMs: 60_000,
    });
    const routerB = createFleetRouterServer({
      nodes,
      keyring,
      intentStore: storeB,
      authTokens,
      pollIntervalMs: 60_000,
    });
    await Promise.all([routerA.router.pool.pollAllNow(), routerB.router.pool.pollAllNow()]);

    try {
      const payload = JSON.stringify({ ttlMs: 30_000 });
      const headers = {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "idempotency-key": "shared-dedup-key-42",
      };
      const [resA, resB] = await Promise.all([
        fetch(`${routerA.origin}/v1/leases?waitMs=1000`, { method: "POST", headers, body: payload }),
        fetch(`${routerB.origin}/v1/leases?waitMs=1000`, { method: "POST", headers, body: payload }),
      ]);
      expect([201, 202]).toContain(resA.status);
      expect([201, 202]).toContain(resB.status);
      const bodyA = (await resA.json()) as CreateReply;
      const bodyB = (await resB.json()) as CreateReply;
      expect(bodyA.acquired.leaseId).toBe(bodyB.acquired.leaseId);
      expect(bodyA.handle).toBe(bodyB.handle);
      expect(node1.getActiveSlots() + node2.getActiveSlots()).toBe(1);
    } finally {
      await Promise.all([routerA.close(), routerB.close()]);
      await Promise.all([storeA.close(), storeB.close()]);
      node1.close();
      node2.close();
    }
  });

  test("atomic CAS on markTerminalRefusal and markAccepted prevents stale replica 429 overwrite", async () => {
    const node1 = startMockHttpNode("node-1", "boot-cas-1");
    const pgClient = createInMemoryPostgresClient();
    const storeA = new PostgresCreateIntentStore(pgClient);
    const storeB = new PostgresCreateIntentStore(pgClient);
    await storeA.ensureSchema();
    const nodes = [{ nodeId: "node-1", origin: node1.origin, capacityKey: capKey }];

    const routerA = new FleetRouter({ nodes, keyring, intentStore: storeA, pollIntervalMs: 60_000 });
    const routerB = new FleetRouter({ nodes, keyring, intentStore: storeB, pollIntervalMs: 60_000 });
    await routerB.pool.pollAllNow();

    const actor = { principalId: "fleet-test", credentialId: "default" };
    const spec = { ttlMs: 30_000 };
    const idemKey = "cas-race-interleave";

    const origSelect = routerA.pool.selectCandidate.bind(routerA.pool);
    const origMarkRefusal = storeA.markTerminalRefusal.bind(storeA);
    let injectedRace = false;
    let replicaBPromise: Promise<Awaited<ReturnType<FleetRouter["place"]>>> | undefined;
    routerA.pool.selectCandidate = (s, excluded, nowMs) => {
      if (!injectedRace) {
        return null;
      }
      return origSelect(s, excluded, nowMs);
    };
    storeA.markTerminalRefusal = async (params) => {
      if (!injectedRace && params.idempotencyKey === idemKey) {
        injectedRace = true;
        const boundByB = await storeB.bindAttempt({
          principalId: actor.principalId,
          credentialId: actor.credentialId,
          idempotencyKey: idemKey,
          incarnationId: params.incarnationId,
          expectedAttemptSeq: 0,
          attempt: {
            nodeId: "node-1",
            bootId: node1.bootId,
            attemptId: "att_replica_b_winner",
          },
        });
        expect(boundByB).not.toBeNull();
        replicaBPromise = routerB.place(actor, idemKey, spec, { bearerToken: apiKey, waitMs: 1_000 });
      }
      return origMarkRefusal(params);
    };

    try {
      const resA = await routerA.place(actor, idemKey, spec, { bearerToken: apiKey, waitMs: 1_000 });
      const resB = await replicaBPromise!;

      expect(resA.ok).toBe(true);
      expect(resB.ok).toBe(true);
      if (resA.ok && resB.ok) {
        expect(resA.reply.acquired.leaseId).toBe(resB.reply.acquired.leaseId);
        const row = await storeA.get(actor.principalId, actor.credentialId, idemKey);
        expect(row?.state).toBe("accepted");
        expect(row?.attempt?.attemptId).toBe("att_replica_b_winner");

        const casRes = await storeA.reserveOrGet({
          principalId: "p-cas",
          credentialId: "c-cas",
          idempotencyKey: "refused-immutable",
          bodyHash: "hash1",
        });
        expect(casRes.kind).toBe("reserved");
        if (casRes.kind !== "reserved") throw new Error("expected reserved");
        expect(
          await storeA.markTerminalRefusal({
            principalId: "p-cas",
            credentialId: "c-cas",
            idempotencyKey: "refused-immutable",
            incarnationId: casRes.record.incarnationId,
            expectedAttemptSeq: 0,
            reason: "no_eligible_nodes",
          }),
        ).toBe(true);
        expect(
          await storeA.markAccepted({
            principalId: "p-cas",
            credentialId: "c-cas",
            idempotencyKey: "refused-immutable",
            incarnationId: casRes.record.incarnationId,
            attemptId: "att_bogus",
            status: 201,
            meta: {
              nodeId: "node-1",
              bootId: node1.bootId,
              daemonLeaseId: "l1",
              routeKeyId: "rk1",
              acquired: resA.reply.acquired,
              statusSummary: {
                leaseId: "l1",
                generation: 1,
                state: "ready",
                deadlineMs: Date.now() + 10_000,
              },
            },
          }),
        ).toBe(false);
        expect((await storeA.get("p-cas", "c-cas", "refused-immutable"))?.state).toBe("refused");

        await fetch(`${node1.origin}/v1/leases/${encodeURIComponent(resA.reply.acquired.leaseId)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${apiKey}`, "if-match": formatGenerationEtag(2) },
        });
      }
    } finally {
      await Promise.all([routerA.close(), routerB.close()]);
      await Promise.all([storeA.close(), storeB.close()]);
      node1.close();
    }
  });

  test("SqliteCreateIntentStore enforces per-tenant/global quota and TTL compaction", async () => {
    const dbPath = join(workDir, "quota-intents-v2.sqlite");
    const store = new SqliteCreateIntentStore(dbPath, {
      maxEntries: 3,
      maxEntriesPerTenant: 2,
      intentTtlMs: 2_000,
    });
    try {
      const t0 = 1_700_000_000_000;
      const qRes1 = await store.reserveOrGet({
        principalId: "t1",
        credentialId: "k1",
        idempotencyKey: "k1",
        bodyHash: "h1",
        nowMs: t0,
      });
      expect(qRes1.kind).toBe("reserved");
      const qRes2 = await store.reserveOrGet({
        principalId: "t1",
        credentialId: "k1",
        idempotencyKey: "k2",
        bodyHash: "h2",
        nowMs: t0,
      });
      expect(qRes2.kind).toBe("reserved");
      expect(
        (
          await store.reserveOrGet({
            principalId: "t1",
            credentialId: "k1",
            idempotencyKey: "k3",
            bodyHash: "h3",
            nowMs: t0 + 500,
          })
        ).kind,
      ).toBe("quota_exceeded");
      const qRes3 = await store.reserveOrGet({
        principalId: "t2",
        credentialId: "k1",
        idempotencyKey: "k1",
        bodyHash: "h4",
        nowMs: t0 + 500,
      });
      expect(qRes3.kind).toBe("reserved");
      expect(
        (
          await store.reserveOrGet({
            principalId: "t3",
            credentialId: "k1",
            idempotencyKey: "k1",
            bodyHash: "h5",
            nowMs: t0 + 500,
          })
        ).kind,
      ).toBe("quota_exceeded");
      expect(
        (
          await store.reserveOrGet({
            principalId: "t1",
            credentialId: "k1",
            idempotencyKey: "k4",
            bodyHash: "h6",
            nowMs: t0 + 3_000,
          })
        ).kind,
      ).toBe("quota_exceeded");
      if (qRes1.kind !== "reserved" || qRes2.kind !== "reserved" || qRes3.kind !== "reserved") {
        throw new Error("expected reserved records");
      }
      expect(
        await store.markTerminalRefusal({
          principalId: "t1",
          credentialId: "k1",
          idempotencyKey: "k1",
          incarnationId: qRes1.record.incarnationId,
          expectedAttemptSeq: 0,
          reason: "no_eligible_nodes",
          nowMs: t0,
        }),
      ).toBe(true);
      expect(
        await store.markTerminalRefusal({
          principalId: "t1",
          credentialId: "k1",
          idempotencyKey: "k2",
          incarnationId: qRes2.record.incarnationId,
          expectedAttemptSeq: 0,
          reason: "no_eligible_nodes",
          nowMs: t0,
        }),
      ).toBe(true);
      expect(
        await store.markTerminalRefusal({
          principalId: "t2",
          credentialId: "k1",
          idempotencyKey: "k1",
          incarnationId: qRes3.record.incarnationId,
          expectedAttemptSeq: 0,
          reason: "no_eligible_nodes",
          nowMs: t0 + 500,
        }),
      ).toBe(true);
      expect(
        (
          await store.reserveOrGet({
            principalId: "t1",
            credentialId: "k1",
            idempotencyKey: "k4",
            bodyHash: "h6",
            nowMs: t0 + 3_000,
          })
        ).kind,
      ).toBe("reserved");
      expect(await store.count()).toBe(1);
    } finally {
      await store.close();
    }
  });

  test("bounded pre-open WS byte-cap overflow closes cleanly with 1013 and post-open limit enforced", async () => {
    const stallSockets = new Set<net.Socket>();
    const stallingServer = await new Promise<{ server: net.Server; port: number }>((resolveSrv) => {
      const srv = (require("node:net") as typeof net).createServer((socket) => {
        stallSockets.add(socket);
        socket.on("close", () => stallSockets.delete(socket));
        socket.on("error", () => {});
      });
      srv.listen(0, "127.0.0.1", () => {
        resolveSrv({ server: srv, port: (srv.address() as net.AddressInfo).port });
      });
    });

    const stallOrigin = `http://127.0.0.1:${stallingServer.port}`;
    const router = createFleetRouterServer({
      nodes: [{ nodeId: "stall-node", origin: stallOrigin, capacityKey: capKey }],
      keyring,
      intentStore: new SqliteCreateIntentStore(":memory:"),
      authTokens,
      pollIntervalMs: 60_000,
      maxPreOpenFrames: 16,
      maxPreOpenBytes: 4 * 1024,
      maxWsMessageBytes: 8 * 1024,
      wsConnectTimeoutMs: 5_000,
    });

    try {
      const handle = signRouteHandle(keyring, {
        nodeId: "stall-node",
        bootId: "boot-stall",
        leaseId: "lease-stall-1",
        exp: Date.now() + 60_000,
      });

      const unauthWs = await fetch(`${router.origin}/v1/leases/${encodeURIComponent(handle)}/cdp/ws`, {
        headers: { upgrade: "websocket", connection: "Upgrade" },
      });
      expect(unauthWs.status).toBe(401);

      const wsUrl = `ws://127.0.0.1:${router.port}/v1/leases/${encodeURIComponent(handle)}/cdp/ws`;
      const client = new WebSocket(wsUrl, {
        headers: { authorization: "Bearer belljar_g1_gr_test_fakemac" },
      } as unknown as string[]);

      const closeEvt = await new Promise<{ code: number; reason: string }>((resolveClose, rejectClose) => {
        const t = setTimeout(() => rejectClose(new Error("WS pre-open overflow did not close")), 5_000);
        client.addEventListener(
          "open",
          () => {
            client.send("x".repeat(2048));
            client.send("y".repeat(2048));
            client.send("z".repeat(2048));
          },
          { once: true },
        );
        client.addEventListener(
          "close",
          (ev) => {
            clearTimeout(t);
            resolveClose({ code: ev.code, reason: ev.reason });
          },
          { once: true },
        );
      });
      expect(closeEvt.code).toBe(WS_CLOSE_CODES.BACKPRESSURE);

      const echoServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req)) return undefined;
          return new Response("ok");
        },
        websocket: {
          message(ws, msg) {
            ws.send(msg);
          },
        },
      });
      const router2 = createFleetRouterServer({
        nodes: [{ nodeId: "echo-node", origin: `http://127.0.0.1:${echoServer.port}`, capacityKey: capKey }],
        keyring,
        intentStore: new SqliteCreateIntentStore(":memory:"),
        authTokens,
        pollIntervalMs: 60_000,
        maxWsMessageBytes: 2048,
      });
      try {
        const h2 = signRouteHandle(keyring, {
          nodeId: "echo-node",
          bootId: "boot-echo",
          leaseId: "lease-echo-1",
          exp: Date.now() + 60_000,
        });
        const ws2 = new WebSocket(
          `ws://127.0.0.1:${router2.port}/v1/leases/${encodeURIComponent(h2)}/cdp/ws`,
          {
            headers: { authorization: "Bearer belljar_g1_gr_echo_fakemac" },
          } as unknown as string[],
        );
        const closed2 = await new Promise<{ code: number }>((resolveClose, rejectClose) => {
          const t = setTimeout(() => rejectClose(new Error("WS oversized message did not close")), 5_000);
          ws2.addEventListener(
            "open",
            () => {
              ws2.send("ping");
            },
            { once: true },
          );
          ws2.addEventListener("message", (ev) => {
            if (ev.data === "ping") {
              ws2.send("B".repeat(4096));
            }
          });
          ws2.addEventListener(
            "close",
            (ev) => {
              clearTimeout(t);
              resolveClose({ code: ev.code });
            },
            { once: true },
          );
        });
        expect([1009, WS_CLOSE_CODES.BACKPRESSURE]).toContain(closed2.code);
      } finally {
        await router2.close();
        echoServer.stop(true);
      }
    } finally {
      await router.close();
      for (const s of stallSockets) s.destroy();
      await new Promise<void>((r) => stallingServer.server.close(() => r()));
    }
  }, 20_000);

  test("accepted and pending intents are never evicted at 15m or under quota pressure inside 24h dedup horizon", async () => {
    const dbPath = join(workDir, "horizon-intents-v2.sqlite");
    const store = new SqliteCreateIntentStore(dbPath, {
      maxEntries: 2,
      maxEntriesPerTenant: 2,
    });
    const memStore = new SqliteCreateIntentStore(":memory:", {
      maxEntries: 2,
      maxEntriesPerTenant: 2,
    });

    try {
      const t0 = 1_750_000_000_000;
      for (const s of [store, memStore]) {
        const r1 = await s.reserveOrGet({
          principalId: "p-horizon",
          credentialId: "c1",
          idempotencyKey: "accepted-30m",
          bodyHash: "hash-accepted",
          nowMs: t0,
        });
        expect(r1.kind).toBe("reserved");
        if (r1.kind !== "reserved") throw new Error("expected reserved");
        const bound = await s.bindAttempt({
          principalId: "p-horizon",
          credentialId: "c1",
          idempotencyKey: "accepted-30m",
          incarnationId: r1.record.incarnationId,
          expectedAttemptSeq: 0,
          attempt: { nodeId: "node-1", bootId: "boot-1", attemptId: "att-1" },
          nowMs: t0,
        });
        expect(bound).not.toBeNull();
        expect(
          await s.markAccepted({
            principalId: "p-horizon",
            credentialId: "c1",
            idempotencyKey: "accepted-30m",
            incarnationId: r1.record.incarnationId,
            attemptId: "att-1",
            status: 201,
            meta: {
              nodeId: "node-1",
              bootId: "boot-1",
              daemonLeaseId: "lease-30m",
              routeKeyId: "rk1",
              acquired: {
                ok: true,
                leaseId: "lease-30m",
                requestId: "req-30m",
                principalId: "p-horizon",
                generation: 1,
                state: "allocated",
                acquiredAtMs: t0,
                deadlineMs: t0 + 30 * 60_000,
              },
              statusSummary: {
                leaseId: "lease-30m",
                generation: 1,
                state: "ready",
                deadlineMs: t0 + 30 * 60_000,
              },
            },
            nowMs: t0,
          }),
        ).toBe(true);

        const r2 = await s.reserveOrGet({
          principalId: "p-horizon",
          credentialId: "c1",
          idempotencyKey: "pending-unresolved",
          bodyHash: "hash-pending",
          nowMs: t0,
        });
        expect(r2.kind).toBe("reserved");

        for (const deltaMs of [15 * 60_000 + 1_000, 20 * 60_000, IDEMPOTENCY_TTL_MS - 1_000]) {
          expect(await s.compact(t0 + deltaMs)).toBe(0);
          expect(await s.count()).toBe(2);
          expect(
            (
              await s.reserveOrGet({
                principalId: "p-horizon",
                credentialId: "c1",
                idempotencyKey: `pressure-${deltaMs}`,
                bodyHash: "hash-pressure",
                nowMs: t0 + deltaMs,
              })
            ).kind,
          ).toBe("quota_exceeded");
          const replayAcc = await s.reserveOrGet({
            principalId: "p-horizon",
            credentialId: "c1",
            idempotencyKey: "accepted-30m",
            bodyHash: "hash-accepted",
            nowMs: t0 + deltaMs,
          });
          expect(replayAcc.kind).toBe("existing");
          if (replayAcc.kind === "existing") {
            expect(replayAcc.record.state).toBe("accepted");
            expect(replayAcc.record.attempt?.attemptId).toBe("att-1");
          }
          const replayPend = await s.reserveOrGet({
            principalId: "p-horizon",
            credentialId: "c1",
            idempotencyKey: "pending-unresolved",
            bodyHash: "hash-pending",
            nowMs: t0 + deltaMs,
          });
          expect(replayPend.kind).toBe("existing");
        }

        expect(await s.compact(t0 + IDEMPOTENCY_TTL_MS + 1)).toBe(2);
        expect(await s.count()).toBe(0);
      }
    } finally {
      await store.close();
      await memStore.close();
    }
  });

  test("opening SqliteCreateIntentStore in an existing 0o755 directory preserves 0o755 on dir while setting 0o600 on DB", async () => {
    const sharedDir = join(workDir, "existing-755-dir");
    mkdirSync(sharedDir, { recursive: true });
    chmodSync(sharedDir, 0o755);
    expect(statSync(sharedDir).mode & 0o777).toBe(0o755);

    const dbPath = join(sharedDir, "intents-v2.sqlite");
    const store = new SqliteCreateIntentStore(dbPath);
    try {
      expect(statSync(sharedDir).mode & 0o777).toBe(0o755);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      for (const suffix of ["-wal", "-shm"]) {
        const p = `${dbPath}${suffix}`;
        if (existsSync(p)) {
          expect(statSync(p).mode & 0o777).toBe(0o600);
        }
      }
    } finally {
      await store.close();
    }
  });

  test("enforces contractual 24h IDEMPOTENCY_TTL_MS floor by default and allows short TTL only with allowShortTestTtl:true", async () => {
    const t0 = 1_700_000_000_000;
    const clampedMem = new SqliteCreateIntentStore(":memory:", { intentTtlMs: 30 * 60_000 });
    const clampedSql = new SqliteCreateIntentStore(join(workDir, "floor-intents-v2.sqlite"), {
      intentTtlMs: 30 * 60_000,
    });
    const shortMem = new SqliteCreateIntentStore(":memory:", {
      intentTtlMs: 5_000,
      allowShortTestTtl: true,
    });

    try {
      for (const store of [clampedMem, clampedSql]) {
        const r = await store.reserveOrGet({
          principalId: "p-floor",
          credentialId: "k-floor",
          idempotencyKey: "idem-24h",
          bodyHash: "hash-24h",
          nowMs: t0,
        });
        expect(r.kind).toBe("reserved");
        if (r.kind !== "reserved") throw new Error("expected reserved");
        expect(
          await store.bindAttempt({
            principalId: "p-floor",
            credentialId: "k-floor",
            idempotencyKey: "idem-24h",
            incarnationId: r.record.incarnationId,
            expectedAttemptSeq: 0,
            attempt: { nodeId: "node-1", bootId: "b1", attemptId: "att-1" },
            nowMs: t0,
          }),
        ).not.toBeNull();
        expect(
          await store.markAccepted({
            principalId: "p-floor",
            credentialId: "k-floor",
            idempotencyKey: "idem-24h",
            incarnationId: r.record.incarnationId,
            attemptId: "att-1",
            status: 201,
            meta: {
              nodeId: "node-1",
              bootId: "b1",
              daemonLeaseId: "lease-24h",
              routeKeyId: "rk1",
              acquired: {
                ok: true,
                leaseId: "lease-24h",
                requestId: "req-24h",
                principalId: "p-floor",
                generation: 1,
                state: "allocated",
                acquiredAtMs: t0,
                deadlineMs: t0 + 60_000,
              },
              statusSummary: {
                leaseId: "lease-24h",
                generation: 1,
                state: "ready",
                deadlineMs: t0 + 60_000,
              },
            },
            nowMs: t0,
          }),
        ).toBe(true);

        expect(await store.compact(t0 + 60 * 60_000)).toBe(0);
        expect(await store.get("p-floor", "k-floor", "idem-24h")).not.toBeNull();

        expect(await store.compact(t0 + IDEMPOTENCY_TTL_MS - 60_000)).toBe(0);
        expect(await store.compact(t0 + IDEMPOTENCY_TTL_MS + 1)).toBe(1);
        expect(await store.get("p-floor", "k-floor", "idem-24h")).toBeNull();
      }

      const sr = await shortMem.reserveOrGet({
        principalId: "p-short",
        credentialId: "k-short",
        idempotencyKey: "idem-short",
        bodyHash: "hash-short",
        nowMs: t0,
      });
      expect(sr.kind).toBe("reserved");
      if (sr.kind !== "reserved") throw new Error("expected reserved");
      expect(
        await shortMem.bindAttempt({
          principalId: "p-short",
          credentialId: "k-short",
          idempotencyKey: "idem-short",
          incarnationId: sr.record.incarnationId,
          expectedAttemptSeq: 0,
          attempt: { nodeId: "node-1", bootId: "b1", attemptId: "att-s" },
          nowMs: t0,
        }),
      ).not.toBeNull();
      expect(
        await shortMem.markAccepted({
          principalId: "p-short",
          credentialId: "k-short",
          idempotencyKey: "idem-short",
          incarnationId: sr.record.incarnationId,
          attemptId: "att-s",
          status: 201,
          meta: {
            nodeId: "node-1",
            bootId: "b1",
            daemonLeaseId: "lease-short",
            routeKeyId: "rk1",
            acquired: {
              ok: true,
              leaseId: "lease-short",
              requestId: "req-short",
              principalId: "p-short",
              generation: 1,
              state: "allocated",
              acquiredAtMs: t0,
              deadlineMs: t0 + 1_000,
            },
            statusSummary: {
              leaseId: "lease-short",
              generation: 1,
              state: "ready",
              deadlineMs: t0 + 1_000,
            },
          },
          nowMs: t0,
        }),
      ).toBe(true);
      expect(await shortMem.compact(t0 + 6_000)).toBe(1);
    } finally {
      await clampedMem.close();
      await clampedSql.close();
      await shortMem.close();
    }
  });

  test("markAccepted failure returns winner ONLY on exact (incarnationId, attemptSeq, leaseId) match and reaps orphan on mismatch", async () => {
    const node1 = startMockHttpNode("node-1", "boot-p27");
    const pgClient = createInMemoryPostgresClient();
    const store = new PostgresCreateIntentStore(pgClient);
    await store.ensureSchema();

    const deletedPaths: string[] = [];
    const spyingFetch: typeof globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === "DELETE") {
        deletedPaths.push(new URL(url).pathname);
      }
      return globalThis.fetch(input, init);
    }) as typeof globalThis.fetch;

    const router = new FleetRouter({
      nodes: [{ nodeId: "node-1", origin: node1.origin, capacityKey: capKey }],
      keyring,
      intentStore: store,
      pollIntervalMs: 60_000,
      reconcileIntervalMs: 0,
      fetch: spyingFetch,
    });
    await router.pool.pollAllNow();

    const actor = { principalId: "fleet-test", credentialId: "default" };
    const origMarkAccepted = store.markAccepted.bind(store);

    try {
      const exactKey = "fleet-p27-exact-winner";
      let injectedExact = false;
      store.markAccepted = async (params) => {
        if (!injectedExact && params.idempotencyKey === exactKey) {
          injectedExact = true;
          expect(await origMarkAccepted(params)).toBe(true);
        }
        return origMarkAccepted(params);
      };

      const exactRes = await router.place(
        actor,
        exactKey,
        { ttlMs: 30_000 },
        { bearerToken: apiKey, waitMs: 1_000 },
      );
      expect(exactRes.ok).toBe(true);
      expect(deletedPaths).toEqual([]);

      const mismatchKey = "fleet-p27-lease-mismatch";
      let orphanLeaseId = "";
      let injectedMismatch = false;
      store.markAccepted = async (params) => {
        if (!injectedMismatch && params.idempotencyKey === mismatchKey) {
          injectedMismatch = true;
          orphanLeaseId = params.meta.daemonLeaseId;
          expect(
            await origMarkAccepted({
              ...params,
              meta: {
                ...params.meta,
                daemonLeaseId: "lease_other_winner",
                acquired: { ...params.meta.acquired, leaseId: "lease_other_winner" },
                statusSummary: { ...params.meta.statusSummary, leaseId: "lease_other_winner" },
              },
            }),
          ).toBe(true);
        }
        return origMarkAccepted(params);
      };

      deletedPaths.length = 0;
      const mismatchRes = await router.place(
        actor,
        mismatchKey,
        { ttlMs: 30_000 },
        { bearerToken: apiKey, waitMs: 1_000 },
      );
      expect(mismatchRes.ok).toBe(false);
      if (!mismatchRes.ok) {
        expect(mismatchRes.status).toBe(503);
        expect(mismatchRes.code).toBe("placement_unknown");
      }
      expect(orphanLeaseId.length).toBeGreaterThan(0);
      expect(deletedPaths).toContain(`/v1/leases/${encodeURIComponent(orphanLeaseId)}`);
    } finally {
      store.markAccepted = origMarkAccepted;
      await router.close();
      await store.close();
      node1.close();
    }
  });

  test("stale-pending reconciler resolves stale pending intents fail-closed without wasted node polls", async () => {
    const store = new PostgresCreateIntentStore(createInMemoryPostgresClient());
    await store.ensureSchema();
    let fetchCalls = 0;
    const router = new FleetRouter({
      nodes: [{ nodeId: "node-1", origin: "http://127.0.0.1:1", capacityKey: "cap" }],
      keyring: createRouteKeyring("x".repeat(64)),
      intentStore: store,
      reconcileIntervalMs: 0,
      fetch: (async () => {
        fetchCalls += 1;
        throw new Error("reconciler must not contact nodes");
      }) as unknown as typeof fetch,
    });
    try {
      const t0 = 1_000_000;
      const key = { principalId: "p", credentialId: "c" };
      const unbound = await store.reserveOrGet({
        ...key,
        idempotencyKey: "unbound",
        bodyHash: "h",
        nowMs: t0,
      });
      const bound = await store.reserveOrGet({ ...key, idempotencyKey: "bound", bodyHash: "h", nowMs: t0 });
      if (unbound.kind !== "reserved" || bound.kind !== "reserved") throw new Error("reserve failed");
      await store.bindAttempt({
        ...key,
        idempotencyKey: "bound",
        incarnationId: bound.record.incarnationId,
        expectedAttemptSeq: 0,
        attempt: { nodeId: "node-1", bootId: "boot-1", attemptId: "att_1" },
        nowMs: t0,
      });

      expect(await router.reconcileStalePendingOnce(t0 + 24 * 60 * 60_000)).toBe(2);
      expect((await store.get(key.principalId, key.credentialId, "unbound"))?.state).toBe("refused");
      expect((await store.get(key.principalId, key.credentialId, "bound"))?.state).toBe("lost");
      expect(fetchCalls).toBe(0);
    } finally {
      await router.close();
      await store.close();
    }
  });

  test("refuses plaintext non-loopback http:// nodes unless allowInsecureNodeTransport is explicitly enabled", async () => {
    expect(isLoopbackNodeOrigin("http://127.0.0.1:8790")).toBe(true);
    expect(isLoopbackNodeOrigin("http://localhost:8790")).toBe(true);
    expect(isLoopbackNodeOrigin("http://[::1]:8790")).toBe(true);
    expect(isLoopbackNodeOrigin("http://10.0.0.5:8790")).toBe(false);

    const insecureNodes = [{ nodeId: "node-remote", origin: "http://10.0.0.5:8790", capacityKey: "cap" }];
    expect(() => assertNodeTransportSecurity(insecureNodes, false)).toThrow(/plaintext non-loopback/);
    expect(
      () =>
        new FleetRouter({
          nodes: insecureNodes,
          keyring: unitKeyring,
          intentStore: new SqliteCreateIntentStore(":memory:"),
        }),
    ).toThrow(/plaintext non-loopback/);

    expect(() => assertNodeTransportSecurity(insecureNodes, true)).not.toThrow();

    expect(() =>
      assertNodeTransportSecurity(
        [
          { nodeId: "node-tls", origin: "https://10.0.0.5:8790", capacityKey: "cap" },
          { nodeId: "node-loop", origin: "http://127.0.0.1:8790", capacityKey: "cap" },
        ],
        false,
      ),
    ).not.toThrow();

    expect(
      await runRouterMain(
        [
          "--nodes",
          "node-remote=http://10.0.0.5:8790",
          "--allow-ephemeral-intents",
          "--allow-ephemeral-secret",
        ],
        { BELLJAR_FLEET_API_KEYS: "tenant-1:k1:secret-key" },
      ),
    ).toBe(1);
  });

  test("SqliteCreateIntentStore holds an OS-kernel exclusive lock across processes, creates zero .lock files, and recovers immediately after SIGKILL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-sqlite-lock-"));
    const dbPath = join(dir, "intents-v2.sqlite");
    const legacyLockPath = `${dbPath}.lock`;
    const intentsModuleUrl = new URL("../src/intents.ts", import.meta.url).href;

    try {
      const store1 = new SqliteCreateIntentStore(dbPath);
      expect(existsSync(legacyLockPath)).toBe(false);

      let sameProcErr: unknown = null;
      try {
        new SqliteCreateIntentStore(dbPath);
      } catch (err) {
        sameProcErr = err;
      }
      expect(sameProcErr).toBeInstanceOf(SqliteSingleWriterLockError);
      expect((sameProcErr as Error).message).toContain("PostgresCreateIntentStore");
      await store1.close();

      const holderScript = `
        import { SqliteCreateIntentStore } from ${JSON.stringify(intentsModuleUrl)};
        const store = new SqliteCreateIntentStore(${JSON.stringify(dbPath)});
        await store.reserveOrGet({
          principalId: "t-lock",
          credentialId: "c-lock",
          idempotencyKey: "k-lock",
          bodyHash: "h-lock",
        });
        console.log("LOCK_READY");
        setInterval(() => {}, 60_000);
      `;
      const holder = Bun.spawn(["bun", "-e", holderScript], {
        stdout: "pipe",
        stderr: "pipe",
      });

      const reader = holder.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (!buf.includes("LOCK_READY")) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
        }
        expect(buf).toContain("LOCK_READY");
        expect(existsSync(legacyLockPath)).toBe(false);

        const contenderScript = `
          import { SqliteCreateIntentStore, SqliteSingleWriterLockError } from ${JSON.stringify(intentsModuleUrl)};
          try {
            new SqliteCreateIntentStore(${JSON.stringify(dbPath)});
            console.log("UNEXPECTED_OPEN");
            process.exit(2);
          } catch (err) {
            if (err instanceof SqliteSingleWriterLockError) {
              console.log("LOCKED_ERR:" + err.code + ":" + err.message);
              process.exit(0);
            }
            console.error("WRONG_ERR:", err);
            process.exit(3);
          }
        `;
        const contender = Bun.spawnSync(["bun", "-e", contenderScript]);
        expect(contender.exitCode).toBe(0);
        const contenderOut = contender.stdout.toString();
        expect(contenderOut).toContain("LOCKED_ERR:SQLITE_SINGLE_WRITER_LOCKED:");
        expect(contenderOut).toContain("PostgresCreateIntentStore");

        expect(() => new SqliteCreateIntentStore(dbPath)).toThrow(SqliteSingleWriterLockError);

        holder.kill("SIGKILL");
        await holder.exited;
        expect(existsSync(legacyLockPath)).toBe(false);

        const recovered = new SqliteCreateIntentStore(dbPath);
        expect(await recovered.get("t-lock", "c-lock", "k-lock")).not.toBeNull();
        expect(existsSync(legacyLockPath)).toBe(false);
        await recovered.close();
      } finally {
        reader.releaseLock();
        try {
          holder.kill("SIGKILL");
        } catch {
          // already exited
        }
        await holder.exited.catch(() => {});
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("PostgresCreateIntentStore enforces (tenant_id, credential_hash, idempotency_key) PK, atomic advisory-locked quotas, durable fenced stale claims, CAS updates, and 1 downstream lease across 2 concurrent routers", async () => {
    const pgClient = createInMemoryPostgresClient();
    const storeA = new PostgresCreateIntentStore(pgClient);
    const storeB = new PostgresCreateIntentStore(pgClient);
    await storeA.ensureSchema();

    const mockNode = startMockHttpNode("pg-node-1", "boot-pg-1");
    const pgApiKey = "belljar_sk_pg_concurrency";
    const pgCapKey = "belljar_cap_pg_concurrency";
    const nodes = [{ nodeId: "pg-node-1", origin: mockNode.origin, capacityKey: pgCapKey }];
    const pgAuthTokens = [{ tenantId: "tenant-pg", keyId: "k1", key: pgApiKey }];
    const routerA = createFleetRouterServer({
      nodes,
      keyring: unitKeyring,
      intentStore: storeA,
      authTokens: pgAuthTokens,
      pollIntervalMs: 60_000,
    });
    const routerB = createFleetRouterServer({
      nodes,
      keyring: unitKeyring,
      intentStore: storeB,
      authTokens: pgAuthTokens,
      pollIntervalMs: 60_000,
    });
    await Promise.all([routerA.router.pool.pollAllNow(), routerB.router.pool.pollAllNow()]);

    try {
      const headers = {
        authorization: `Bearer ${pgApiKey}`,
        "content-type": "application/json",
        "idempotency-key": "pg-ha-race-key-1",
      };
      const body = JSON.stringify({ ttlMs: 30_000 });
      const responses = await Promise.all([
        fetch(`${routerA.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, { method: "POST", headers, body }),
        fetch(`${routerB.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, { method: "POST", headers, body }),
        fetch(`${routerA.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, { method: "POST", headers, body }),
        fetch(`${routerB.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, { method: "POST", headers, body }),
        fetch(`${routerA.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, { method: "POST", headers, body }),
        fetch(`${routerB.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, { method: "POST", headers, body }),
      ]);
      for (const res of responses) {
        expect([201, 202]).toContain(res.status);
      }
      const payloads = (await Promise.all(responses.map((r) => r.json()))) as CreateReply[];
      const uniqueLeaseIds = new Set(payloads.map((p) => p.acquired.leaseId));
      expect(uniqueLeaseIds.size).toBe(1);
      expect(mockNode.getAcquireCount()).toBe(1);

      expect(
        pgClient.queries.some((q) =>
          q.includes("ON CONFLICT (tenant_id, credential_hash, idempotency_key) DO NOTHING"),
        ),
      ).toBe(true);
      expect(pgClient.queries.some((q) => q === "SELECT pg_advisory_xact_lock($1)")).toBe(true);
      expect(
        pgClient.queries.some((q) => q.includes("WHERE tenant_id = $7") && q.includes("attempt_seq = $10")),
      ).toBe(true);
      const storedSerialized = JSON.stringify([...pgClient.rows.values()]);
      expect(storedSerialized).not.toContain("belljar_g1_");
      expect(storedSerialized).not.toContain("mock-native-token");

      const t0 = Date.now() + 1_000;
      const cred1Res = await storeA.reserveOrGet({
        principalId: "tenant-multi-cred",
        credentialId: "cred-alpha",
        idempotencyKey: "shared-key",
        bodyHash: "body-a",
        nowMs: t0 + 10_000,
      });
      const cred2Res = await storeB.reserveOrGet({
        principalId: "tenant-multi-cred",
        credentialId: "cred-beta",
        idempotencyKey: "shared-key",
        bodyHash: "body-b",
        nowMs: t0 + 10_000,
      });
      expect(cred1Res.kind).toBe("reserved");
      expect(cred2Res.kind).toBe("reserved");
      const cred1Conflict = await storeA.reserveOrGet({
        principalId: "tenant-multi-cred",
        credentialId: "cred-alpha",
        idempotencyKey: "shared-key",
        bodyHash: "body-different",
        nowMs: t0 + 10_000,
      });
      expect(cred1Conflict.kind).toBe("conflict");

      const sp1 = await storeA.reserveOrGet({
        principalId: "tenant-pg",
        credentialId: "k1",
        idempotencyKey: "stale-pending-1",
        bodyHash: "h1",
        nowMs: t0,
      });
      expect(sp1.kind).toBe("reserved");
      if (sp1.kind !== "reserved") throw new Error("expected reserved");
      await storeA.bindAttempt({
        principalId: "tenant-pg",
        credentialId: "k1",
        idempotencyKey: "stale-pending-1",
        incarnationId: sp1.record.incarnationId,
        expectedAttemptSeq: 0,
        attempt: { nodeId: "pg-node-1", bootId: "boot-pg-1", attemptId: "att-stale-1" },
        nowMs: t0,
      });
      const sp2 = await storeA.reserveOrGet({
        principalId: "tenant-pg",
        credentialId: "k1",
        idempotencyKey: "stale-pending-2",
        bodyHash: "h2",
        nowMs: t0 + 100,
      });
      expect(sp2.kind).toBe("reserved");
      if (sp2.kind !== "reserved") throw new Error("expected reserved");
      await storeA.bindAttempt({
        principalId: "tenant-pg",
        credentialId: "k1",
        idempotencyKey: "stale-pending-2",
        incarnationId: sp2.record.incarnationId,
        expectedAttemptSeq: 0,
        attempt: { nodeId: "pg-node-1", bootId: "boot-pg-1", attemptId: "att-stale-2" },
        nowMs: t0 + 100,
      });

      const batch1 = await storeA.claimStalePendingIntents({
        staleBeforeMs: t0 + 500,
        claimOwner: "router-a",
        claimTtlMs: 5_000,
        nowMs: t0 + 600,
        limit: 1,
      });
      expect(batch1.map((r) => r.idempotencyKey)).toEqual(["stale-pending-1"]);
      expect(batch1[0]!.claimOwner).toBe("router-a");
      expect(batch1[0]!.claimToken.length).toBeGreaterThan(0);
      expect(batch1[0]!.claimExpiresAtMs).toBe(t0 + 5_600);

      const batch2 = await storeB.claimStalePendingIntents({
        staleBeforeMs: t0 + 500,
        claimOwner: "router-b",
        claimTtlMs: 5_000,
        nowMs: t0 + 1_000,
        limit: 10,
      });
      expect(batch2.map((r) => r.idempotencyKey)).toEqual(["stale-pending-2"]);
      expect(batch2[0]!.claimOwner).toBe("router-b");

      const batch3 = await storeB.claimStalePendingIntents({
        staleBeforeMs: t0 + 500,
        claimOwner: "router-c",
        claimTtlMs: 5_000,
        nowMs: t0 + 2_000,
        limit: 10,
      });
      expect(batch3).toEqual([]);

      const batch4 = await storeB.claimStalePendingIntents({
        staleBeforeMs: t0 + 500,
        claimOwner: "router-c",
        claimTtlMs: 5_000,
        nowMs: t0 + 6_500,
        limit: 10,
      });
      expect(batch4.map((r) => r.idempotencyKey)).toEqual(["stale-pending-1", "stale-pending-2"]);
      expect(batch4.every((r) => r.claimOwner === "router-c")).toBe(true);
      expect(batch4[0]!.claimGeneration).toBe(batch1[0]!.claimGeneration + 1);
      expect(batch4[0]!.claimToken).not.toBe(batch1[0]!.claimToken);

      const staleAccepted = await storeA.markTerminalLost({
        principalId: "tenant-pg",
        credentialId: "k1",
        idempotencyKey: "stale-pending-1",
        incarnationId: batch1[0]!.incarnationId,
        attemptId: "att-stale-1",
        nowMs: t0 + 6_600,
        expectedClaim: {
          claimOwner: batch1[0]!.claimOwner,
          claimToken: batch1[0]!.claimToken,
          incarnationId: batch1[0]!.incarnationId,
          claimGeneration: batch1[0]!.claimGeneration,
        },
      });
      expect(staleAccepted).toBe(false);

      const currentAccepted = await storeB.markTerminalLost({
        principalId: "tenant-pg",
        credentialId: "k1",
        idempotencyKey: "stale-pending-1",
        incarnationId: batch4[0]!.incarnationId,
        attemptId: "att-stale-1",
        nowMs: t0 + 6_600,
        expectedClaim: {
          claimOwner: batch4[0]!.claimOwner,
          claimToken: batch4[0]!.claimToken,
          incarnationId: batch4[0]!.incarnationId,
          claimGeneration: batch4[0]!.claimGeneration,
        },
      });
      expect(currentAccepted).toBe(true);

      expect(
        () =>
          new PostgresCreateIntentStore({
            query: async () => ({ rows: [], rowCount: 0 }),
          } as unknown as PostgresQueryClient),
      ).toThrow(/connect\(\)/);

      expect(
        pgClient.queries.some(
          (q) =>
            q.includes(
              "UPDATE fleet_create_intents_v3 SET claim_owner = $1, claim_token = $2, claim_generation = claim_generation + 1, claim_expires_at = $3",
            ) &&
            q.includes("FOR UPDATE SKIP LOCKED") &&
            q.includes("RETURNING *"),
        ),
      ).toBe(true);

      expect(await storeA.compact(t0 + 60_000)).toBe(0);
      expect(await storeA.compact(t0 + IDEMPOTENCY_TTL_MS + 1_000)).toBeGreaterThanOrEqual(2);

      const quotaClient = createInMemoryPostgresClient();
      quotaClient.setQueryDelayMs(3);
      const quotaStore = new PostgresCreateIntentStore(quotaClient, {
        maxEntries: 3,
        maxEntriesPerTenant: 2,
      });
      await quotaStore.ensureSchema();
      const burstResults = await Promise.all([
        quotaStore.reserveOrGet({
          principalId: "t-a",
          credentialId: "c1",
          idempotencyKey: "a-1",
          bodyHash: "h",
        }),
        quotaStore.reserveOrGet({
          principalId: "t-a",
          credentialId: "c1",
          idempotencyKey: "a-2",
          bodyHash: "h",
        }),
        quotaStore.reserveOrGet({
          principalId: "t-a",
          credentialId: "c1",
          idempotencyKey: "a-3",
          bodyHash: "h",
        }),
        quotaStore.reserveOrGet({
          principalId: "t-a",
          credentialId: "c1",
          idempotencyKey: "a-4",
          bodyHash: "h",
        }),
        quotaStore.reserveOrGet({
          principalId: "t-b",
          credentialId: "c2",
          idempotencyKey: "b-1",
          bodyHash: "h",
        }),
        quotaStore.reserveOrGet({
          principalId: "t-b",
          credentialId: "c2",
          idempotencyKey: "b-2",
          bodyHash: "h",
        }),
      ]);
      const reservedByA = burstResults.slice(0, 4).filter((r) => r.kind === "reserved").length;
      const reservedByB = burstResults.slice(4, 6).filter((r) => r.kind === "reserved").length;
      const quotaExceeded = burstResults.filter((r) => r.kind === "quota_exceeded").length;
      expect(reservedByA).toBeLessThanOrEqual(2);
      expect(reservedByB).toBeLessThanOrEqual(2);
      expect(reservedByA + reservedByB).toBe(3);
      expect(quotaExceeded).toBe(3);
      expect(await quotaStore.count()).toBe(3);
      expect(quotaClient.queries.includes("BEGIN")).toBe(true);
      expect(quotaClient.queries.includes("SELECT pg_advisory_xact_lock($1)")).toBe(true);
      expect(quotaClient.queries.includes("COMMIT")).toBe(true);
      await quotaStore.close();
    } finally {
      await Promise.all([routerA.close(), routerB.close()]);
      await Promise.all([storeA.close(), storeB.close()]);
      mockNode.close();
    }
  });

  test("Bun.sql PostgreSQL adapter enforces URL validation, count/length rowCount, pinned reserve/release idempotency, and close", async () => {
    expect(() => createBunPostgresQueryClient("")).toThrow(/non-empty/);
    expect(() =>
      createBunPostgresQueryClient("http://secret-user:super-secret-pass@localhost:5432/db"),
    ).toThrow(/Unsupported PostgreSQL connection URL protocol/);
    try {
      createBunPostgresQueryClient("mysql://user:top-secret-password@localhost:3306/db");
    } catch (err) {
      expect((err as Error).message).not.toContain("top-secret-password");
    }

    const realClient = createBunPostgresQueryClient("postgres://belljar:pass@127.0.0.1:1/belljar", {
      max: 2,
      connectionTimeout: 1,
    });
    await realClient.end();
    await realClient.close();

    const calls: Array<{ target: string; sql: string; values?: unknown[] }> = [];
    let releaseCalls = 0;
    let closeCalls = 0;
    const stubSql: BunSqlClientLike = {
      async unsafe(sql, values) {
        calls.push({ target: "pool", sql, ...(values !== undefined ? { values } : {}) });
        if (sql.startsWith("DELETE")) {
          const out = Object.assign([], { count: 3, affectedRows: 3 });
          return out;
        }
        const out = Object.assign([{ ok: 1 }], { count: 1, affectedRows: 0 });
        return out;
      },
      async reserve() {
        return {
          async unsafe(sql, values) {
            calls.push({ target: "reserved", sql, ...(values !== undefined ? { values } : {}) });
            return Object.assign([{ tx: 1 }], { count: 1 });
          },
          async release() {
            releaseCalls += 1;
          },
        };
      },
      async close() {
        closeCalls += 1;
      },
    };

    const adapter = wrapBunSqlClient(stubSql);
    const selectRes = await adapter.query<{ ok: number }>("SELECT 1 AS ok");
    expect(selectRes).toEqual({ rows: [{ ok: 1 }], rowCount: 1 });
    expect(calls[0]!.values).toBeUndefined();

    const delRes = await adapter.query(
      "DELETE FROM fleet_create_intents_v3 WHERE retain_until_ms <= $1",
      [1234],
    );
    expect(delRes).toEqual({ rows: [], rowCount: 3 });
    expect(calls[1]!.values).toEqual([1234]);

    const conn = await adapter.connect();
    const txRes = await conn.query("BEGIN");
    expect(txRes).toEqual({ rows: [{ tx: 1 }], rowCount: 1 });
    expect(calls[2]!.target).toBe("reserved");
    await conn.release();
    await conn.release();
    expect(releaseCalls).toBe(1);
    await expect(conn.query("SELECT 1")).rejects.toThrow(/released/);

    await adapter.end();
    await adapter.end();
    await adapter.close();
    expect(closeCalls).toBe(1);
    await expect(adapter.query("SELECT 1")).rejects.toThrow(/closed/);
  });

  test("ordinary router writes are strictly rejected on claimed intents across all 5 transitions and never clear the active claim", async () => {
    const pgClient = createInMemoryPostgresClient();
    const store = new PostgresCreateIntentStore(pgClient);
    await store.ensureSchema();
    const t0 = 1_760_000_000_000;

    const unboundRes = await store.reserveOrGet({
      principalId: "tenant-fence",
      credentialId: "cred-1",
      idempotencyKey: "p2-1-unbound",
      bodyHash: "h-u",
      nowMs: t0,
    });
    expect(unboundRes.kind).toBe("reserved");
    if (unboundRes.kind !== "reserved") throw new Error("expected reserved");

    const claimedUnbound = await store.claimStalePendingIntents({
      staleBeforeMs: t0 + 100,
      claimOwner: "reconciler-a",
      claimTtlMs: 30_000,
      nowMs: t0 + 200,
      limit: 10,
    });
    expect(claimedUnbound).toHaveLength(1);
    const activeUnboundToken = claimedUnbound[0]!.claimToken;

    expect(
      await store.bindAttempt({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-unbound",
        incarnationId: unboundRes.record.incarnationId,
        expectedAttemptSeq: 0,
        attempt: { nodeId: "pg-node-1", bootId: "boot-1", attemptId: "att-late-bind" },
        nowMs: t0 + 300,
      }),
    ).toBeNull();

    expect(
      await store.markTerminalRefusal({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-unbound",
        incarnationId: unboundRes.record.incarnationId,
        expectedAttemptSeq: 0,
        reason: "no_eligible_nodes",
        nowMs: t0 + 300,
      }),
    ).toBe(false);

    const rawUnbound = pgClient.rows.get("tenant-fence\0cred-1\0p2-1-unbound")!;
    expect(rawUnbound.state).toBe("pending");
    expect(rawUnbound.claim_owner).toBe("reconciler-a");
    expect(rawUnbound.claim_token).toBe(activeUnboundToken);

    const boundRes = await store.reserveOrGet({
      principalId: "tenant-fence",
      credentialId: "cred-1",
      idempotencyKey: "p2-1-bound",
      bodyHash: "h-b",
      nowMs: t0,
    });
    expect(boundRes.kind).toBe("reserved");
    if (boundRes.kind !== "reserved") throw new Error("expected reserved");

    const bound = await store.bindAttempt({
      principalId: "tenant-fence",
      credentialId: "cred-1",
      idempotencyKey: "p2-1-bound",
      incarnationId: boundRes.record.incarnationId,
      expectedAttemptSeq: 0,
      attempt: { nodeId: "pg-node-1", bootId: "boot-1", attemptId: "att-bound-1" },
      nowMs: t0 + 50,
    });
    expect(bound).not.toBeNull();

    const claimedBound = await store.claimStalePendingIntents({
      staleBeforeMs: t0 + 100,
      claimOwner: "reconciler-b",
      claimTtlMs: 30_000,
      nowMs: t0 + 250,
      limit: 10,
    });
    expect(claimedBound).toHaveLength(1);
    const activeBoundToken = claimedBound[0]!.claimToken;

    expect(
      await store.advanceAttemptOnRefusal({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-bound",
        incarnationId: boundRes.record.incarnationId,
        refusedAttemptId: "att-bound-1",
        refusedNodeId: "pg-node-1",
        nextAttempt: { nodeId: "pg-node-2", bootId: "boot-2", attemptId: "att-bound-2" },
        nowMs: t0 + 300,
      }),
    ).toBeNull();

    expect(
      await store.markAccepted({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-bound",
        incarnationId: boundRes.record.incarnationId,
        attemptId: "att-bound-1",
        status: 201,
        meta: sampleAcceptedMeta(t0 + 300),
        nowMs: t0 + 300,
      }),
    ).toBe(false);

    expect(
      await store.markTerminalRefusal({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-bound",
        incarnationId: boundRes.record.incarnationId,
        attemptId: "att-bound-1",
        expectedAttemptSeq: 1,
        reason: "capacity_refused",
        nowMs: t0 + 300,
      }),
    ).toBe(false);
    expect(
      await store.markTerminalRefusal({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-bound",
        incarnationId: boundRes.record.incarnationId,
        attemptId: "att-bound-1",
        reason: "capacity_refused",
        nowMs: t0 + 300,
      }),
    ).toBe(false);

    expect(
      await store.markTerminalLost({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-bound",
        incarnationId: boundRes.record.incarnationId,
        attemptId: "att-bound-1",
        nowMs: t0 + 300,
      }),
    ).toBe(false);

    expect(
      await store.markTerminalLost({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-bound",
        incarnationId: boundRes.record.incarnationId,
        attemptId: "att-bound-1",
        nowMs: t0 + 300,
        expectedClaim: {
          claimOwner: "reconciler-b",
          claimToken: "wrong-token",
          incarnationId: boundRes.record.incarnationId,
        },
      }),
    ).toBe(false);

    const rawBound = pgClient.rows.get("tenant-fence\0cred-1\0p2-1-bound")!;
    expect(rawBound.state).toBe("pending");
    expect(rawBound.claim_owner).toBe("reconciler-b");
    expect(rawBound.claim_token).toBe(activeBoundToken);
    expect(rawBound.attempt_id).toBe("att-bound-1");

    expect(
      await store.markTerminalLost({
        principalId: "tenant-fence",
        credentialId: "cred-1",
        idempotencyKey: "p2-1-bound",
        incarnationId: boundRes.record.incarnationId,
        attemptId: "att-bound-1",
        nowMs: t0 + 350,
        expectedClaim: {
          claimOwner: "reconciler-b",
          claimToken: activeBoundToken,
          incarnationId: boundRes.record.incarnationId,
        },
      }),
    ).toBe(true);
    expect(pgClient.rows.get("tenant-fence\0cred-1\0p2-1-bound")!.state).toBe("lost");
    expect(pgClient.rows.get("tenant-fence\0cred-1\0p2-1-bound")!.claim_owner).toBeNull();
    expect(pgClient.rows.get("tenant-fence\0cred-1\0p2-1-bound")!.claim_token).toBeNull();

    const midRes = await store.reserveOrGet({
      principalId: "tenant-fence",
      credentialId: "cred-1",
      idempotencyKey: "p2-1-router-midflight",
      bodyHash: "ignored-here",
      nowMs: t0,
    });
    expect(midRes.kind).toBe("reserved");
    const mockNode = startMockHttpNode("fence-node-1", "boot-fence-1");
    const router = new FleetRouter({
      nodes: [{ nodeId: "fence-node-1", origin: mockNode.origin, capacityKey: "cap-fence" }],
      keyring: unitKeyring,
      intentStore: store,
      pollIntervalMs: 60_000,
      reconcileIntervalMs: 0,
    });
    await router.pool.pollAllNow();

    const origMarkAccepted = store.markAccepted.bind(store);
    let claimedMidflight = false;
    store.markAccepted = async (params) => {
      if (!claimedMidflight && params.idempotencyKey === "p2-1-router-claimed-before-accept") {
        claimedMidflight = true;
        const claims = await store.claimStalePendingIntents({
          staleBeforeMs: Date.now() + 60_000,
          claimOwner: "reconciler-midflight",
          claimTtlMs: 30_000,
          nowMs: Date.now(),
        });
        expect(claims.some((c) => c.idempotencyKey === "p2-1-router-claimed-before-accept")).toBe(true);
      }
      return origMarkAccepted(params);
    };
    try {
      const placeRes = await router.place(
        { principalId: "tenant-fence", credentialId: "cred-1" },
        "p2-1-router-claimed-before-accept",
        { ttlMs: 30_000 },
        { bearerToken: "belljar_sk_fence_mid", waitMs: 1_000 },
      );
      expect(placeRes.ok).toBe(false);
      if (!placeRes.ok) {
        expect(placeRes.status).toBe(503);
        expect(placeRes.reason).toBe("intent_claim_conflict");
      }
      const rowAfter = pgClient.rows.get("tenant-fence\0cred-1\0p2-1-router-claimed-before-accept")!;
      expect(rowAfter.state).toBe("pending");
      expect(rowAfter.claim_owner).toBe("reconciler-midflight");
      expect(rowAfter.claim_token).not.toBeNull();
      expect(mockNode.getActiveSlots()).toBe(0);
    } finally {
      store.markAccepted = origMarkAccepted;
      await router.close();
      mockNode.close();
    }
  });

  test("delete/expire and recreate with the exact same idempotencyKey + claimOwner strictly rejects old (incarnationId, claimToken) across every mutation", async () => {
    const pgClient = createInMemoryPostgresClient();
    const store = new PostgresCreateIntentStore(pgClient, {
      intentTtlMs: 5_000,
      allowShortTestTtl: true,
    });
    await store.ensureSchema();
    const t0 = 1_770_000_000_000;

    const inc1Res = await store.reserveOrGet({
      principalId: "tenant-aba",
      credentialId: "cred-aba",
      idempotencyKey: "aba-key",
      bodyHash: "h1",
      nowMs: t0,
    });
    if (inc1Res.kind !== "reserved") throw new Error("expected reserved");
    const inc1 = inc1Res.record.incarnationId;

    const claim1 = await store.claimStalePendingIntents({
      staleBeforeMs: t0 + 100,
      claimOwner: "same-router-owner",
      claimTtlMs: 30_000,
      nowMs: t0 + 200,
    });
    expect(claim1).toHaveLength(1);
    expect(claim1[0]!.claimGeneration).toBe(1);
    const oldFence = {
      claimOwner: claim1[0]!.claimOwner,
      claimToken: claim1[0]!.claimToken,
      incarnationId: inc1,
      claimGeneration: claim1[0]!.claimGeneration,
    };

    const deleted = await store.compact(t0 + 24 * 60 * 60_000);
    expect(deleted).toBe(1);

    const t1 = t0 + 25 * 60 * 60_000;
    const inc2Res = await store.reserveOrGet({
      principalId: "tenant-aba",
      credentialId: "cred-aba",
      idempotencyKey: "aba-key",
      bodyHash: "h2",
      nowMs: t1,
    });
    if (inc2Res.kind !== "reserved") throw new Error("expected reserved");
    const inc2 = inc2Res.record.incarnationId;
    expect(inc2).not.toBe(inc1);

    const claim2 = await store.claimStalePendingIntents({
      staleBeforeMs: t1 + 100,
      claimOwner: "same-router-owner",
      claimTtlMs: 30_000,
      nowMs: t1 + 200,
    });
    expect(claim2).toHaveLength(1);
    expect(claim2[0]!.claimGeneration).toBe(1);
    expect(claim2[0]!.claimToken).not.toBe(oldFence.claimToken);
    expect(claim2[0]!.incarnationId).toBe(inc2);

    expect(
      await store.markTerminalRefusal({
        principalId: "tenant-aba",
        credentialId: "cred-aba",
        idempotencyKey: "aba-key",
        incarnationId: inc1,
        expectedAttemptSeq: 0,
        reason: "stale_aba_refusal",
        nowMs: t1 + 250,
        expectedClaim: oldFence,
      }),
    ).toBe(false);
    expect(
      await store.bindAttempt({
        principalId: "tenant-aba",
        credentialId: "cred-aba",
        idempotencyKey: "aba-key",
        incarnationId: inc1,
        expectedAttemptSeq: 0,
        attempt: { nodeId: "pg-node-1", bootId: "boot-1", attemptId: "att-aba-old" },
        nowMs: t1 + 250,
        expectedClaim: oldFence,
      }),
    ).toBeNull();
    expect(
      await store.markTerminalRefusal({
        principalId: "tenant-aba",
        credentialId: "cred-aba",
        idempotencyKey: "aba-key",
        incarnationId: inc2,
        expectedAttemptSeq: 0,
        reason: "mixed_token_refusal",
        nowMs: t1 + 250,
        expectedClaim: {
          claimOwner: "same-router-owner",
          claimToken: oldFence.claimToken,
          incarnationId: inc2,
          claimGeneration: 1,
        },
      }),
    ).toBe(false);

    const boundInc2 = await store.bindAttempt({
      principalId: "tenant-aba",
      credentialId: "cred-aba",
      idempotencyKey: "aba-key",
      incarnationId: inc2,
      expectedAttemptSeq: 0,
      attempt: { nodeId: "pg-node-1", bootId: "boot-1", attemptId: "att-aba-live" },
      nowMs: t1 + 300,
      expectedClaim: {
        claimOwner: claim2[0]!.claimOwner,
        claimToken: claim2[0]!.claimToken,
        incarnationId: inc2,
        claimGeneration: claim2[0]!.claimGeneration,
      },
    });
    expect(boundInc2).not.toBeNull();

    const claim3 = await store.claimStalePendingIntents({
      staleBeforeMs: t1 + 400,
      claimOwner: "same-router-owner",
      claimTtlMs: 30_000,
      nowMs: t1 + 500,
    });
    expect(claim3).toHaveLength(1);
    expect(claim3[0]!.claimToken).not.toBe(claim2[0]!.claimToken);

    expect(
      await store.markAccepted({
        principalId: "tenant-aba",
        credentialId: "cred-aba",
        idempotencyKey: "aba-key",
        incarnationId: inc1,
        attemptId: "att-aba-live",
        status: 201,
        meta: sampleAcceptedMeta(t1 + 550),
        nowMs: t1 + 550,
        expectedClaim: oldFence,
      }),
    ).toBe(false);
    expect(
      await store.advanceAttemptOnRefusal({
        principalId: "tenant-aba",
        credentialId: "cred-aba",
        idempotencyKey: "aba-key",
        incarnationId: inc1,
        refusedAttemptId: "att-aba-live",
        refusedNodeId: "pg-node-1",
        nextAttempt: { nodeId: "pg-node-2", bootId: "boot-2", attemptId: "att-aba-2" },
        nowMs: t1 + 550,
        expectedClaim: oldFence,
      }),
    ).toBeNull();
    expect(
      await store.markTerminalLost({
        principalId: "tenant-aba",
        credentialId: "cred-aba",
        idempotencyKey: "aba-key",
        incarnationId: inc1,
        attemptId: "att-aba-live",
        nowMs: t1 + 550,
        expectedClaim: oldFence,
      }),
    ).toBe(false);

    expect(
      await store.markTerminalLost({
        principalId: "tenant-aba",
        credentialId: "cred-aba",
        idempotencyKey: "aba-key",
        incarnationId: inc2,
        attemptId: "att-aba-live",
        nowMs: t1 + 600,
        expectedClaim: {
          claimOwner: claim3[0]!.claimOwner,
          claimToken: claim3[0]!.claimToken,
          incarnationId: inc2,
          claimGeneration: claim3[0]!.claimGeneration,
        },
      }),
    ).toBe(true);

    const sqlite = new SqliteCreateIntentStore(":memory:", {
      intentTtlMs: 5_000,
      allowShortTestTtl: true,
    });
    try {
      const s1 = await sqlite.reserveOrGet({
        principalId: "t-sql",
        credentialId: "c-sql",
        idempotencyKey: "k-sql",
        bodyHash: "h1",
        nowMs: t0,
      });
      if (s1.kind !== "reserved") throw new Error("expected reserved");
      await sqlite.compact(t0 + 24 * 60 * 60_000);
      const s2 = await sqlite.reserveOrGet({
        principalId: "t-sql",
        credentialId: "c-sql",
        idempotencyKey: "k-sql",
        bodyHash: "h2",
        nowMs: t1,
      });
      if (s2.kind !== "reserved") throw new Error("expected reserved");
      expect(s2.record.incarnationId).not.toBe(s1.record.incarnationId);
      expect(
        await sqlite.markTerminalRefusal({
          principalId: "t-sql",
          credentialId: "c-sql",
          idempotencyKey: "k-sql",
          incarnationId: s1.record.incarnationId,
          expectedAttemptSeq: 0,
          reason: "stale",
          nowMs: t1 + 10,
        }),
      ).toBe(false);
    } finally {
      await sqlite.close();
    }
  });

  test("ensureSchema() fails closed when legacy fleet_create_intents / fleet_create_intents_v2 has unexpired rows, unless explicitly overridden or expired", async () => {
    const now = 1_780_000_000_000;

    const legacyV1Client = createInMemoryPostgresClient();
    legacyV1Client.seedLegacyTable("fleet_create_intents", [
      { idempotency_key: "active-1", retain_until_ms: now + 60_000 },
    ]);
    const legacyV1Store = new PostgresCreateIntentStore(legacyV1Client);
    let v1Err: unknown;
    try {
      await legacyV1Store.ensureSchema(now);
    } catch (err) {
      v1Err = err;
    }
    expect(v1Err).toBeInstanceOf(PostgresLegacySchemaError);
    expect((v1Err as PostgresLegacySchemaError).legacyTable).toBe("fleet_create_intents");
    expect((v1Err as PostgresLegacySchemaError).activeRowCount).toBe(1);
    expect((v1Err as Error).message).toContain("docs/DEPLOYMENT.md");
    expect(legacyV1Client.isV3TableCreated()).toBe(false);

    const legacyV2Client = createInMemoryPostgresClient();
    legacyV2Client.seedLegacyTable("fleet_create_intents_v2", [
      { idempotency_key: "active-2", expires_at_ms: now + 60_000 },
    ]);
    const legacyV2Store = new PostgresCreateIntentStore(legacyV2Client);
    await expect(legacyV2Store.ensureSchema(now)).rejects.toThrow(PostgresLegacySchemaError);
    expect(legacyV2Client.isV3TableCreated()).toBe(false);

    const overrideStore = new PostgresCreateIntentStore(legacyV2Client, {
      allowFreshTableWithLegacyData: true,
    });
    await overrideStore.ensureSchema(now);
    expect(legacyV2Client.isV3TableCreated()).toBe(true);

    const restartedStore = new PostgresCreateIntentStore(legacyV2Client);
    await expect(restartedStore.ensureSchema(now)).rejects.toThrow(PostgresLegacySchemaError);

    const expiredOnlyClient = createInMemoryPostgresClient();
    expiredOnlyClient.seedLegacyTable("fleet_create_intents", [
      { idempotency_key: "expired-1", retain_until_ms: now - 1_000 },
    ]);
    const expiredOnlyStore = new PostgresCreateIntentStore(expiredOnlyClient);
    await expiredOnlyStore.ensureSchema(now);
    expect(expiredOnlyClient.isV3TableCreated()).toBe(true);
  });

  test("ensureSchema() fails closed with PostgresSchemaMismatchError when existing fleet_create_intents_v3 is missing required columns", async () => {
    const legacyV3Cols = REQUIRED_POSTGRES_INTENTS_V3_COLUMNS.filter(
      (col) => col !== "incarnation_id" && col !== "claim_token",
    );
    const pgClient = createInMemoryPostgresClient();
    pgClient.seedExistingV3Table(legacyV3Cols);

    const store = new PostgresCreateIntentStore(pgClient);
    let caught: unknown;
    try {
      await store.ensureSchema();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PostgresSchemaMismatchError);
    const mismatch = caught as PostgresSchemaMismatchError;
    expect(mismatch.code).toBe("POSTGRES_SCHEMA_MISMATCH");
    expect(mismatch.tableName).toBe("fleet_create_intents_v3");
    expect(mismatch.missingColumns).toEqual(["incarnation_id", "claim_token"]);
    expect(mismatch.message).toContain("incarnation_id");
    expect(mismatch.message).toContain("claim_token");
    expect(pgClient.queries).toContain(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
    );
    expect(pgClient.queries[pgClient.queries.length - 1]).toBe("ROLLBACK");

    const dir = mkdtempSync(join(tmpdir(), "belljar-pg-mismatch-"));
    const dbUrlFile = join(dir, "database.url");
    const routeSecretFile = join(dir, "route.key");
    const apiKeysFile = join(dir, "api-keys.txt");
    writeFileSync(dbUrlFile, "postgres://belljar:secret@127.0.0.1:1/belljar_test\n", { mode: 0o600 });
    writeFileSync(routeSecretFile, "mismatch-test-route-signing-secret-0123456789ab\n", { mode: 0o600 });
    writeFileSync(apiKeysFile, "tenant-m:k1:belljar_sk_mismatch_test\n", { mode: 0o600 });
    let serverStarted = false;
    try {
      const code = await runRouterMain(
        [
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--nodes",
          "n1=http://127.0.0.1:8790",
          "--intent-store",
          "postgres",
          "--database-url-file",
          dbUrlFile,
          "--route-secret-file",
          routeSecretFile,
          "--api-keys-file",
          apiKeysFile,
        ],
        {},
        {
          createPostgresClient: () => pgClient,
          onServerReady: () => {
            serverStarted = true;
          },
        },
      );
      expect(code).toBe(1);
      expect(serverStarted).toBe(false);
      expect(pgClient.isClosed()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ensureSchema() runs legacy ledger guard unconditionally inside an advisory-locked transaction even when v3 already exists", async () => {
    const now = 1_785_000_000_000;
    const pgClient = createInMemoryPostgresClient();
    pgClient.seedExistingV3Table();
    pgClient.seedLegacyTable("fleet_create_intents", [
      { idempotency_key: "late-legacy-write", retain_until_ms: now + 60_000 },
    ]);

    const store = new PostgresCreateIntentStore(pgClient);
    let err: unknown;
    try {
      await store.ensureSchema(now);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PostgresLegacySchemaError);
    expect((err as PostgresLegacySchemaError).legacyTable).toBe("fleet_create_intents");
    expect((err as PostgresLegacySchemaError).activeRowCount).toBe(1);

    const beginIdx = pgClient.queries.indexOf("BEGIN");
    const lockIdx = pgClient.queries.indexOf("SELECT pg_advisory_xact_lock($1)");
    const regclassIdx = pgClient.queries.indexOf("SELECT to_regclass($1) AS table_name");
    const rollbackIdx = pgClient.queries.lastIndexOf("ROLLBACK");
    expect(beginIdx).toBeGreaterThanOrEqual(0);
    expect(lockIdx).toBe(beginIdx + 1);
    expect(regclassIdx).toBeGreaterThan(lockIdx);
    expect(rollbackIdx).toBeGreaterThan(regclassIdx);

    pgClient.queries.length = 0;
    await store.ensureSchema(now + 120_000);
    expect(pgClient.queries[0]).toBe("BEGIN");
    expect(pgClient.queries[1]).toBe("SELECT pg_advisory_xact_lock($1)");
    expect(pgClient.queries[pgClient.queries.length - 1]).toBe("COMMIT");
  });

  test("FleetRouter validates exact (incarnationId, attemptSeq, leaseId) on markAccepted failure, immediately reaps orphaned daemon leases, and never dispatches when bindAttempt fails", async () => {
    const pgClient = createInMemoryPostgresClient();
    const store = new PostgresCreateIntentStore(pgClient, {
      intentTtlMs: 5_000,
      allowShortTestTtl: true,
    });
    await store.ensureSchema();

    const p27ApiKey = "belljar_sk_p27_reap_test";
    const p27CapKey = "belljar_cap_p27_reap_test";
    const mockNode = startMockHttpNode("p27-node-1", "boot-p27-1");

    const observedRequests: Array<{ method: string; path: string }> = [];
    const spyingFetch: typeof globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      observedRequests.push({ method: init?.method ?? "GET", path: parsed.pathname });
      return globalThis.fetch(input, init);
    }) as typeof globalThis.fetch;

    const router = new FleetRouter({
      nodes: [{ nodeId: "p27-node-1", origin: mockNode.origin, capacityKey: p27CapKey }],
      keyring: unitKeyring,
      intentStore: store,
      pollIntervalMs: 60_000,
      reconcileIntervalMs: 0,
      fetch: spyingFetch,
    });
    await router.pool.pollAllNow();

    const actor = { principalId: "tenant-p27", credentialId: "cred-p27" };
    const origMarkAccepted = store.markAccepted.bind(store);
    const origBindAttempt = store.bindAttempt.bind(store);

    try {
      const keyIncarnation = "p27-new-incarnation-race";
      let capturedOrphanLeaseA = "";
      let injectedIncarnationSwap = false;
      store.markAccepted = async (params) => {
        if (!injectedIncarnationSwap && params.idempotencyKey === keyIncarnation) {
          injectedIncarnationSwap = true;
          capturedOrphanLeaseA = params.meta.daemonLeaseId;
          const futureNow = Date.now() + 24 * 60 * 60_000;
          await store.compact(futureNow);
          const inc2Res = await store.reserveOrGet({
            principalId: actor.principalId,
            credentialId: actor.credentialId,
            idempotencyKey: keyIncarnation,
            bodyHash: "different-incarnation-body",
            nowMs: futureNow + 100,
          });
          if (inc2Res.kind !== "reserved") throw new Error("expected inc2 reserved");
          const inc2Bound = await store.bindAttempt({
            principalId: actor.principalId,
            credentialId: actor.credentialId,
            idempotencyKey: keyIncarnation,
            incarnationId: inc2Res.record.incarnationId,
            expectedAttemptSeq: 0,
            attempt: { nodeId: "p27-node-1", bootId: "boot-p27-1", attemptId: "att-inc2-winner" },
            nowMs: futureNow + 150,
          });
          expect(inc2Bound).not.toBeNull();
          const inc2Accepted = await origMarkAccepted({
            principalId: actor.principalId,
            credentialId: actor.credentialId,
            idempotencyKey: keyIncarnation,
            incarnationId: inc2Res.record.incarnationId,
            attemptId: "att-inc2-winner",
            status: 201,
            meta: {
              ...params.meta,
              daemonLeaseId: "lease_inc2_winner",
              acquired: { ...params.meta.acquired, leaseId: "lease_inc2_winner" },
              statusSummary: { ...params.meta.statusSummary, leaseId: "lease_inc2_winner" },
            },
            nowMs: futureNow + 200,
          });
          expect(inc2Accepted).toBe(true);
        }
        return origMarkAccepted(params);
      };

      observedRequests.length = 0;
      const resA = await router.place(
        actor,
        keyIncarnation,
        { ttlMs: 30_000 },
        { bearerToken: p27ApiKey, waitMs: 1_000 },
      );
      expect(resA.ok).toBe(false);
      if (!resA.ok) {
        expect(resA.status).toBe(503);
        expect(resA.code).toBe("placement_unknown");
      }
      expect(capturedOrphanLeaseA.length).toBeGreaterThan(0);
      expect(
        observedRequests.some(
          (r) => r.method === "DELETE" && r.path === HTTP_V1_ROUTES.lease(capturedOrphanLeaseA),
        ),
      ).toBe(true);
      expect(mockNode.getActiveSlots()).toBe(0);
      const winnerRow = await store.get(actor.principalId, actor.credentialId, keyIncarnation);
      expect(winnerRow?.state).toBe("accepted");
      expect(winnerRow?.acceptedMeta?.daemonLeaseId).toBe("lease_inc2_winner");

      const keyLost = "p27-reconciler-lost-race";
      let capturedOrphanLeaseB = "";
      let injectedLost = false;
      store.markAccepted = async (params) => {
        if (!injectedLost && params.idempotencyKey === keyLost) {
          injectedLost = true;
          capturedOrphanLeaseB = params.meta.daemonLeaseId;
          const now = Date.now();
          const claims = await store.claimStalePendingIntents({
            staleBeforeMs: now + 60_000,
            claimOwner: "reconciler-p27",
            claimTtlMs: 30_000,
            nowMs: now,
          });
          const claimed = claims.find((c) => c.idempotencyKey === keyLost);
          expect(claimed).toBeDefined();
          const markedLost = await store.markTerminalLost({
            principalId: actor.principalId,
            credentialId: actor.credentialId,
            idempotencyKey: keyLost,
            incarnationId: claimed!.incarnationId,
            attemptId: claimed!.attempt!.attemptId,
            nowMs: now + 10,
            expectedClaim: {
              claimOwner: claimed!.claimOwner,
              claimToken: claimed!.claimToken,
              incarnationId: claimed!.incarnationId,
              claimGeneration: claimed!.claimGeneration,
            },
          });
          expect(markedLost).toBe(true);
        }
        return origMarkAccepted(params);
      };

      observedRequests.length = 0;
      const resB = await router.place(
        actor,
        keyLost,
        { ttlMs: 30_000 },
        { bearerToken: p27ApiKey, waitMs: 1_000 },
      );
      expect(resB.ok).toBe(false);
      if (!resB.ok) {
        expect(resB.status).toBe(503);
        expect(resB.code).toBe("placement_unknown");
      }
      expect(capturedOrphanLeaseB.length).toBeGreaterThan(0);
      expect(
        observedRequests.some(
          (r) => r.method === "DELETE" && r.path === HTTP_V1_ROUTES.lease(capturedOrphanLeaseB),
        ),
      ).toBe(true);
      expect(mockNode.getActiveSlots()).toBe(0);
      expect((await store.get(actor.principalId, actor.credentialId, keyLost))?.state).toBe("lost");

      store.markAccepted = origMarkAccepted;
      const keyBindFail = "p27-bind-claimed-no-dispatch";
      const acquiresBefore = mockNode.getAcquireCount();
      observedRequests.length = 0;
      store.bindAttempt = async (params) => {
        if (params.idempotencyKey === keyBindFail) {
          const now = Date.now();
          await store.claimStalePendingIntents({
            staleBeforeMs: now + 60_000,
            claimOwner: "reconciler-pre-bind",
            claimTtlMs: 30_000,
            nowMs: now,
          });
        }
        return origBindAttempt(params);
      };

      const resC = await router.place(
        actor,
        keyBindFail,
        { ttlMs: 30_000 },
        { bearerToken: p27ApiKey, waitMs: 1_000 },
      );
      expect(resC.ok).toBe(false);
      if (!resC.ok) {
        expect(resC.status).toBe(503);
        expect(resC.code).toBe("placement_unknown");
        expect(resC.reason).toBe("intent_reconciliation_in_progress");
      }
      expect(observedRequests.some((r) => r.method === "POST" && r.path === HTTP_V1_ROUTES.leases)).toBe(
        false,
      );
      expect(mockNode.getAcquireCount()).toBe(acquiresBefore);
    } finally {
      store.markAccepted = origMarkAccepted;
      store.bindAttempt = origBindAttempt;
      await router.close();
      await store.close();
      mockNode.close();
    }
  });

  test("Router CLI rejects --database-url on argv, supports --intent-store postgres + --database-url-file, fails closed on unreachable/legacy DB, and stops reconciler + Postgres pool on close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-pg-cli-"));
    const dbUrlFile = join(dir, "database.url");
    const routeSecretFile = join(dir, "route.key");
    const apiKeysFile = join(dir, "api-keys.txt");
    const capKeyFile = join(dir, "cap.key");
    writeFileSync(dbUrlFile, "postgres://belljar:secret@127.0.0.1:1/belljar_test\n", { mode: 0o600 });
    writeFileSync(routeSecretFile, "cli-test-route-signing-secret-0123456789abcdef\n", { mode: 0o600 });
    writeFileSync(apiKeysFile, "tenant-cli:k1:belljar_sk_cli_pg_test\n", { mode: 0o600 });
    writeFileSync(capKeyFile, "belljar_cap_cli_pg_test\n", { mode: 0o600 });

    const mockNode = startMockHttpNode("cli-pg-node-1", "boot-cli-pg-1");

    try {
      expect(
        await runRouterMain(
          ["--database-url", "postgres://u:p@127.0.0.1:5432/belljar", "--nodes", `n1=${mockNode.origin}`],
          {},
        ),
      ).toBe(1);
      expect(
        await runRouterMain(
          ["--database-url=postgres://u:p@127.0.0.1:5432/belljar", "--nodes", `n1=${mockNode.origin}`],
          {},
        ),
      ).toBe(1);

      expect(
        await runRouterMain(
          [
            "--nodes",
            `n1=${mockNode.origin}`,
            "--intent-store",
            "redis",
            "--route-secret-file",
            routeSecretFile,
            "--api-keys-file",
            apiKeysFile,
          ],
          {},
        ),
      ).toBe(1);
      expect(
        await runRouterMain(
          [
            "--nodes",
            `n1=${mockNode.origin}`,
            "--intent-store",
            "postgres",
            "--route-secret-file",
            routeSecretFile,
            "--api-keys-file",
            apiKeysFile,
          ],
          {},
        ),
      ).toBe(1);
      expect(
        await runRouterMain(
          [
            "--nodes",
            `n1=${mockNode.origin}`,
            "--intent-store",
            "postgres",
            "--database-url-file",
            dbUrlFile,
            "--reconcile-interval-ms=-5",
            "--route-secret-file",
            routeSecretFile,
            "--api-keys-file",
            apiKeysFile,
          ],
          {},
        ),
      ).toBe(1);

      let serverStartedOnUnreachable = false;
      expect(
        await runRouterMain(
          [
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--nodes",
            `cli-pg-node-1=${mockNode.origin}`,
            "--intent-store",
            "postgres",
            "--database-url-file",
            dbUrlFile,
            "--route-secret-file",
            routeSecretFile,
            "--api-keys-file",
            apiKeysFile,
            "--capacity-key-file",
            capKeyFile,
          ],
          {},
          {
            onServerReady: () => {
              serverStartedOnUnreachable = true;
            },
          },
        ),
      ).toBe(1);
      expect(serverStartedOnUnreachable).toBe(false);

      const legacyClient = createInMemoryPostgresClient();
      legacyClient.seedLegacyTable("fleet_create_intents", [
        { idempotency_key: "legacy-active", retain_until_ms: Date.now() + 60_000 },
      ]);
      let serverStartedOnLegacy = false;
      expect(
        await runRouterMain(
          [
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--nodes",
            `cli-pg-node-1=${mockNode.origin}`,
            "--intent-store",
            "postgres",
            "--database-url-file",
            dbUrlFile,
            "--route-secret-file",
            routeSecretFile,
            "--api-keys-file",
            apiKeysFile,
            "--capacity-key-file",
            capKeyFile,
          ],
          {},
          {
            createPostgresClient: () => legacyClient,
            onServerReady: () => {
              serverStartedOnLegacy = true;
            },
          },
        ),
      ).toBe(1);
      expect(serverStartedOnLegacy).toBe(false);
      expect(legacyClient.isClosed()).toBe(true);

      const pgClient = createInMemoryPostgresClient();
      let observedUrl = "";
      let observedRouterId = "";
      let createdStatus = 0;
      const exitCode = await runRouterMain(
        [
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--nodes",
          `cli-pg-node-1=${mockNode.origin}`,
          "--intent-store",
          "postgres",
          "--database-url-file",
          dbUrlFile,
          "--router-id",
          "router-ha-alpha",
          "--reconcile-interval-ms",
          "50",
          "--route-secret-file",
          routeSecretFile,
          "--api-keys-file",
          apiKeysFile,
          "--capacity-key-file",
          capKeyFile,
        ],
        {},
        {
          createPostgresClient: (url) => {
            observedUrl = url;
            return pgClient;
          },
          onServerReady: async (srv, shutdown) => {
            observedRouterId = srv.router.routerId;
            expect(pgClient.isV3TableCreated()).toBe(true);
            expect((await fetch(`${srv.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(200);
            const res = await fetch(`${srv.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
              method: "POST",
              headers: {
                authorization: "Bearer belljar_sk_cli_pg_test",
                "content-type": "application/json",
                "idempotency-key": "cli-pg-ha-create-1",
              },
              body: JSON.stringify({ ttlMs: 30_000 }),
            });
            createdStatus = res.status;
            await shutdown();
          },
        },
      );
      expect(exitCode).toBe(0);
      expect(observedUrl).toBe("postgres://belljar:secret@127.0.0.1:1/belljar_test");
      expect(observedRouterId).toBe("router-ha-alpha");
      expect(createdStatus).toBe(201);
      expect(pgClient.isClosed()).toBe(true);
    } finally {
      mockNode.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FleetRouter periodic stale-pending reconciler resolves stale unbound & bound intents with mandatory fence and stops deterministically on close()", async () => {
    const pgClient = createInMemoryPostgresClient();
    const store = new PostgresCreateIntentStore(pgClient);
    await store.ensureSchema();

    const recCapKey = "belljar_cap_reconciler_test";
    const mockNode = startMockHttpNode("rec-node-1", "boot-rec-new");

    const staleAt = Date.now() - 10_000;
    const unbound = await store.reserveOrGet({
      principalId: "tenant-rec",
      credentialId: "k1",
      idempotencyKey: "stale-unbound-rec",
      bodyHash: "h-u",
      nowMs: staleAt,
    });
    if (unbound.kind !== "reserved") throw new Error("expected reserved");

    const boundRes = await store.reserveOrGet({
      principalId: "tenant-rec",
      credentialId: "k1",
      idempotencyKey: "stale-bound-rec",
      bodyHash: "h-b",
      nowMs: staleAt,
    });
    if (boundRes.kind !== "reserved") throw new Error("expected reserved");
    await store.bindAttempt({
      principalId: "tenant-rec",
      credentialId: "k1",
      idempotencyKey: "stale-bound-rec",
      incarnationId: boundRes.record.incarnationId,
      expectedAttemptSeq: 0,
      attempt: { nodeId: "rec-node-1", bootId: "boot-rec-old", attemptId: "att-stale-bound" },
      nowMs: staleAt,
    });

    const router = new FleetRouter({
      nodes: [{ nodeId: "rec-node-1", origin: mockNode.origin, capacityKey: recCapKey }],
      keyring: unitKeyring,
      intentStore: store,
      routerId: "reconciler-replica-1",
      pollIntervalMs: 60_000,
      reconcileIntervalMs: 25,
      reconcileStaleAfterMs: 1_000,
      reconcileClaimTtlMs: 10_000,
    });

    try {
      router.start();

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const u = await store.get("tenant-rec", "k1", "stale-unbound-rec");
        const b = await store.get("tenant-rec", "k1", "stale-bound-rec");
        if (u?.state === "refused" && b?.state === "lost") break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const finalUnbound = await store.get("tenant-rec", "k1", "stale-unbound-rec");
      const finalBound = await store.get("tenant-rec", "k1", "stale-bound-rec");
      expect(finalUnbound?.state).toBe("refused");
      expect(finalUnbound?.refusalReason).toBe("stale_pending_unbound");
      expect(finalUnbound?.claimOwner).toBeUndefined();
      expect(finalBound?.state).toBe("lost");
      expect(finalBound?.claimOwner).toBeUndefined();

      expect(
        pgClient.queries.some(
          (q) =>
            q.startsWith("UPDATE fleet_create_intents_v3 SET state = 'lost'") &&
            q.includes("AND incarnation_id =") &&
            q.includes("AND claim_owner =") &&
            q.includes("AND claim_token ="),
        ),
      ).toBe(true);

      await router.close();
      const queriesAfterClose = pgClient.queries.filter((q) =>
        q.startsWith("UPDATE fleet_create_intents_v3 SET claim_owner = $1"),
      ).length;
      await new Promise((r) => setTimeout(r, 120));
      const queriesLater = pgClient.queries.filter((q) =>
        q.startsWith("UPDATE fleet_create_intents_v3 SET claim_owner = $1"),
      ).length;
      expect(queriesLater).toBe(queriesAfterClose);
    } finally {
      await router.close();
      await store.close();
      mockNode.close();
    }
  });

  test("configurable maxEntriesPerTenant supports 0 (unlimited) in SQLite & Postgres stores and --max-intents-per-tenant CLI/env wiring", async () => {
    const sqliteUnlimited = new SqliteCreateIntentStore(":memory:", {
      maxEntries: 0,
      maxEntriesPerTenant: 0,
    });
    try {
      for (let i = 0; i < 15; i++) {
        const res = await sqliteUnlimited.reserveOrGet({
          principalId: "tenant-unlimited",
          credentialId: "cred-1",
          idempotencyKey: `key-sql-${i}`,
          bodyHash: `h-${i}`,
        });
        expect(res.kind).toBe("reserved");
      }
    } finally {
      await sqliteUnlimited.close();
    }

    const pgClient = createInMemoryPostgresClient();
    const pgUnlimited = new PostgresCreateIntentStore(pgClient, {
      maxEntries: 0,
      maxEntriesPerTenant: 0,
    });
    await pgUnlimited.ensureSchema();
    try {
      for (let i = 0; i < 15; i++) {
        const res = await pgUnlimited.reserveOrGet({
          principalId: "tenant-unlimited",
          credentialId: "cred-1",
          idempotencyKey: `key-pg-${i}`,
          bodyHash: `h-${i}`,
        });
        expect(res.kind).toBe("reserved");
      }
    } finally {
      await pgUnlimited.close();
    }

    const dir = mkdtempSync(join(tmpdir(), "belljar-router-intent-cap-"));
    const routeSecretFile = join(dir, "route.key");
    const apiKeysFile = join(dir, "api-keys.txt");
    writeFileSync(routeSecretFile, "cap-test-route-signing-secret-0123456789abcdef\n", { mode: 0o600 });
    writeFileSync(apiKeysFile, "tenant-cap:k1:belljar_sk_cap_test\n", { mode: 0o600 });
    try {
      const invalidCode = await runRouterMain(
        [
          "--nodes",
          "n1=http://127.0.0.1:8790",
          "--allow-ephemeral-intents",
          "--route-secret-file",
          routeSecretFile,
          "--api-keys-file",
          apiKeysFile,
          "--max-intents-per-tenant",
          "not-a-number",
        ],
        {},
      );
      expect(invalidCode).toBe(1);

      let startedWithZero = false;
      const okCode = await runRouterMain(
        [
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--nodes",
          "n1=http://127.0.0.1:8790",
          "--allow-ephemeral-intents",
          "--route-secret-file",
          routeSecretFile,
          "--api-keys-file",
          apiKeysFile,
        ],
        { BELLJAR_FLEET_MAX_INTENTS_PER_TENANT: "0" },
        {
          onServerReady: async (_srv, shutdown) => {
            startedWithZero = true;
            await shutdown();
          },
        },
      );
      expect(okCode).toBe(0);
      expect(startedWithZero).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bun-postgres releases reserved connection if end() races with reserve() and rejects empty-host URLs without echoing credentials", async () => {
    for (const badUrl of ["postgres://", "postgresql://", "postgres://admin:super_secret_pw@/mydb"]) {
      let thrown: unknown;
      try {
        createBunPostgresQueryClient(badUrl);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      const msg = (thrown as Error).message;
      expect(msg).toMatch(/missing host|Invalid PostgreSQL/i);
      expect(msg).not.toContain("super_secret_pw");
    }

    let releaseCalled = 0;
    let resolveReserve!: (conn: { unsafe: () => Promise<unknown>; release: () => Promise<void> }) => void;
    const racingSql: BunSqlClientLike = {
      async unsafe() {
        return [];
      },
      reserve() {
        return new Promise((resolve) => {
          resolveReserve = resolve;
        });
      },
      async close() {},
    };

    const adapter = wrapBunSqlClient(racingSql);
    const connectPromise = adapter.connect();
    await adapter.end();
    resolveReserve({
      async unsafe() {
        return [];
      },
      async release() {
        releaseCalled += 1;
      },
    });
    await expect(connectPromise).rejects.toThrow(/closed/i);
    expect(releaseCalled).toBe(1);
  });
});
