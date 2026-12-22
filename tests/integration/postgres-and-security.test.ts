// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AcquireResult,
  type BrowserControl,
  type ControlAttachReply,
  type CreateReply,
  createEmptyResourceByteMap,
  formatGenerationEtag,
  type HostBackend,
  HTTP_V1_ROUTES,
  LeaseStateMachine,
  type PendingLease,
  type ReadyResult,
  type RetirementReceipt,
  ROUTER_PRINCIPAL_HEADER,
  type SessionSpec,
  signRouterPrincipalAssertion,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer, runRouterMain } from "@belljar/fleet";

function createFastMockBackend(nodeId: string, bootId: string) {
  const machines = new Map<string, LeaseStateMachine>();
  let acquireCount = 0;

  const backend: HostBackend = {
    provider: {
      async acquire(spec: SessionSpec, requestId: string, deadlineMs: number): Promise<AcquireResult> {
        acquireCount += 1;
        const leaseId = `lease_${nodeId}_${acquireCount}_${randomUUID().slice(0, 6)}`;
        const now = Date.now();
        const machine = new LeaseStateMachine({
          leaseId,
          principalId: spec.principalId,
          deadlineMs: Math.min(spec.deadlineMs, deadlineMs),
          nowMs: now,
        });
        machines.set(leaseId, machine);
        return {
          ok: true,
          leaseId,
          requestId,
          principalId: spec.principalId,
          generation: machine.generation,
          state: "pending",
          acquiredAtMs: now,
          deadlineMs: machine.deadlineMs,
        };
      },
      async ready(lease: PendingLease): Promise<ReadyResult> {
        const machine = machines.get(lease.leaseId)!;
        machine.transition("allocated", lease.generation);
        const gen = machine.transition("rebinding", lease.generation);
        machine.transition("ready", gen);
        const now = Date.now();
        return {
          lease: {
            leaseId: lease.leaseId,
            requestId: lease.requestId,
            principalId: lease.principalId,
            generation: gen,
            state: "ready",
            acquiredAtMs: lease.acquiredAtMs,
            readyAtMs: now,
            deadlineMs: lease.deadlineMs,
            controlTokenHash: "mock-hash",
          },
          receipt: {
            leaseId: lease.leaseId,
            generation: gen,
            bootMode: "warm_pool",
            isolationClass: "process_single_use",
            engineVersion: "159.0.0.0",
            engineDigest: "sha256:mock-engine",
            reboundAtMs: now,
            phases: { queueMs: 0, allocateMs: 1, rebindMs: 1, contextMs: 1, totalReadyMs: 3 },
          },
          controlToken: {
            tokenId: "tok-1",
            leaseId: lease.leaseId,
            generation: gen,
            principalId: lease.principalId,
            role: "owner",
            capability: "full",
            token: "mock-native-token",
            tokenHash: "mock-hash",
            issuedAtMs: now,
            expiresAtMs: lease.deadlineMs,
          },
        };
      },
      async openControl(lease, capability): Promise<BrowserControl> {
        const machine = machines.get(lease.leaseId)!;
        if (machine.state === "ready") machine.transition("leased", lease.generation);
        return {
          leaseId: lease.leaseId,
          generation: lease.generation,
          capability,
          role: "owner",
          async navigate(url) {
            return {
              receipt: {
                actionId: "a1",
                leaseId: lease.leaseId,
                generation: lease.generation,
                verb: "navigate",
                startedAtMs: Date.now(),
                durationMs: 1,
                outcome: "ok",
                url,
              },
              url,
              finalUrl: url,
              status: 200,
              navMs: 1,
            };
          },
          async evaluateIsolated<T>() {
            return null as T;
          },
          async waitForSelector() {
            return true;
          },
          async queryText() {
            return null;
          },
          async screenshot() {
            return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
          },
          networkReceipts: () => [],
          bytesByResourceType: () => ({ ...createEmptyResourceByteMap(), document: 4096 }),
          flightTrace: () => ({
            leaseId: lease.leaseId,
            generation: lease.generation,
            principalId: lease.principalId,
            startedAtMs: Date.now(),
            actions: [],
            network: [],
            bytesByResourceType: { ...createEmptyResourceByteMap(), document: 4096 },
            terminalOutcome: "ok",
          }),
          async close() {},
        };
      },
      async end(leaseId, generation, reason): Promise<RetirementReceipt> {
        const machine = machines.get(leaseId)!;
        return machine.reap(generation, reason, "ok", 9999);
      },
    },
    status(leaseId) {
      const m = machines.get(leaseId);
      if (!m) return undefined;
      return {
        leaseId,
        generation: m.generation,
        state: m.state,
        deadlineMs: m.deadlineMs,
      };
    },
    capacity() {
      let active = 0;
      for (const m of machines.values()) {
        if (m.state !== "reaped") active += 1;
      }
      return {
        nodeId,
        bootId,
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "sha256:mock-engine",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 2,
        activeSlots: active,
        maxActiveSlots: 8,
        freeMemoryMiB: 8192,
        freeCores: 8,
        coldCost: { memoryMiB: 256, cores: 0.5 },
        warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
      };
    },
    stopRefill() {},
    async close() {},
  };

  return {
    backend,
    getAcquireCount: () => acquireCount,
  };
}

describe("Fleet + Daemon security, service auth, and operability integration", () => {
  const routeSecret = "test-route-signing-secret-0123456789abcdef";

  test("router-to-daemon service token authenticates via HMAC-signed X-Belljar-Principal without fanning out client API keys", async () => {
    const svcToken = "belljar_svc_router_to_daemon_secret_token_0123456789";
    const capKey = "belljar_cap_service_auth_test";
    const clientKeyA = "belljar_sk_client_alpha_edge_only_111111";
    const clientKeyB = "belljar_sk_client_beta_edge_only_222222";

    const mock = createFastMockBackend("svc-node-1", "boot-svc-1");
    // Daemon holds no client API keys, only routerServiceTokens + capacity key.
    const daemon = startDaemon({
      nodeId: "svc-node-1",
      bootId: "boot-svc-1",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      apiKeys: [],
      routerServiceTokens: [{ tokenId: "router-1", token: svcToken, capabilityCeiling: "full" }],
      capacityReaderKeys: [capKey],
    });

    const router = createFleetRouterServer({
      nodes: [{ nodeId: "svc-node-1", origin: daemon.origin, capacityKey: capKey }],
      routeSecret,
      intentsDbPath: ":memory:",
      nodeServiceToken: svcToken,
      authTokens: [
        { tenantId: "tenant-alpha", keyId: "edge-key-a", key: clientKeyA },
        { tenantId: "tenant-beta", keyId: "edge-key-b", key: clientKeyB },
      ],
      pollIntervalMs: 60_000,
    });
    await router.router.pool.pollAllNow();

    try {
      // 1. Direct call to daemon with client API key fails (daemon does not hold client keys)
      const directClientRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${clientKeyA}`,
          "content-type": "application/json",
          "idempotency-key": "direct-fail",
        },
        body: JSON.stringify({ ttlMs: 15_000 }),
      });
      expect(directClientRes.status).toBe(401);

      // 2. Direct call with service token but NO X-Belljar-Principal header fails closed
      const svcNoPrincipal = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${svcToken}`,
          "content-type": "application/json",
          "idempotency-key": "svc-no-principal",
        },
        body: JSON.stringify({ ttlMs: 15_000 }),
      });
      expect(svcNoPrincipal.status).toBe(401);

      // 3. Direct call with service token and forged/expired X-Belljar-Principal fails closed
      const expiredHeader = signRouterPrincipalAssertion(svcToken, {
        principalId: "tenant-alpha",
        credentialId: "edge-key-a",
        nowMs: Date.now() - 120_000,
        ttlMs: 1_000,
      });
      const svcExpired = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${svcToken}`,
          [ROUTER_PRINCIPAL_HEADER]: expiredHeader,
          "content-type": "application/json",
          "idempotency-key": "svc-expired",
        },
        body: JSON.stringify({ ttlMs: 15_000 }),
      });
      expect(svcExpired.status).toBe(401);

      const forgedHeader = signRouterPrincipalAssertion("wrong-service-token", {
        principalId: "tenant-alpha",
        credentialId: "edge-key-a",
      });
      const svcForged = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.leases}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${svcToken}`,
          [ROUTER_PRINCIPAL_HEADER]: forgedHeader,
          "content-type": "application/json",
          "idempotency-key": "svc-forged",
        },
        body: JSON.stringify({ ttlMs: 15_000 }),
      });
      expect(svcForged.status).toBe(401);

      // 4. Full lifecycle through FleetRouter with clientKeyA succeeds cleanly
      const createRes = await fetch(`${router.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${clientKeyA}`,
          "content-type": "application/json",
          "idempotency-key": "svc-auth-e2e-1",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as CreateReply;
      expect(created.status.owner?.token).toBeDefined();

      // 5. Cross-tenant GET & DELETE via clientKeyB return 404 (tenant isolation preserved)
      const crossGet = await fetch(`${router.origin}${HTTP_V1_ROUTES.lease(created.handle)}`, {
        headers: { authorization: `Bearer ${clientKeyB}` },
      });
      expect(crossGet.status).toBe(404);

      const crossDel = await fetch(`${router.origin}${HTTP_V1_ROUTES.lease(created.handle)}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${clientKeyB}`,
          "if-match": formatGenerationEtag(created.status.generation),
        },
      });
      expect(crossDel.status).toBe(404);

      // 6. Attach control grant, verify live_view issues 201, and reject remote-unsupported handoff scope with 400
      const attachRes = await fetch(`${router.origin}${HTTP_V1_ROUTES.leaseControl(created.handle)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${created.status.owner!.token}`,
          "if-match": formatGenerationEtag(created.status.generation),
          "content-type": "application/json",
        },
        body: JSON.stringify({ op: "attach", capability: "full" }),
      });
      expect(attachRes.status).toBe(200);
      const attached = (await attachRes.json()) as ControlAttachReply;

      const liveIssue = await fetch(`${router.origin}${HTTP_V1_ROUTES.leaseControl(created.handle)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${attached.grant.token}`,
          "if-match": formatGenerationEtag(created.status.generation),
          "content-type": "application/json",
        },
        body: JSON.stringify({ op: "issue", scope: "live_view", mode: "watch" }),
      });
      expect(liveIssue.status).toBe(201);

      const deadIssue = await fetch(`${router.origin}${HTTP_V1_ROUTES.leaseControl(created.handle)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${attached.grant.token}`,
          "if-match": formatGenerationEtag(created.status.generation),
          "content-type": "application/json",
        },
        body: JSON.stringify({ op: "issue", scope: "handoff" }),
      });
      expect(deadIssue.status).toBe(400);
      const err = (await deadIssue.json()) as { error: { code: string; reason: string } };
      expect(err.error.code).toBe("bad_request");
      expect(err.error.reason).toBe("invalid_scope");

      // 7. Tenant A GET and DELETE succeed via router service token
      const getRes = await fetch(`${router.origin}${HTTP_V1_ROUTES.lease(created.handle)}`, {
        headers: { authorization: `Bearer ${clientKeyA}` },
      });
      expect(getRes.status).toBe(200);

      const delRes = await fetch(`${router.origin}${HTTP_V1_ROUTES.lease(created.handle)}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${clientKeyA}`,
          "if-match": formatGenerationEtag(created.status.generation),
        },
      });
      expect(delRes.status).toBe(200);
    } finally {
      await router.close();
      await daemon.close();
    }
  });

  test("operability pack: daemon & router /livez, /readyz, /metrics, /v1/admin/drain, and terminal shutting_down lifecycle", async () => {
    const apiKey = "belljar_sk_operability_test";
    const capKey = "belljar_cap_operability_test";
    const adminToken = "belljar_admin_operability_secret";

    const mock = createFastMockBackend("ops-node-1", "boot-ops-1");
    const daemon = startDaemon({
      nodeId: "ops-node-1",
      bootId: "boot-ops-1",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "tenant-ops" }],
      capacityReaderKeys: [capKey],
      adminTokens: [adminToken],
    });

    const router = createFleetRouterServer({
      nodes: [{ nodeId: "ops-node-1", origin: daemon.origin, capacityKey: capKey }],
      routeSecret,
      intentsDbPath: ":memory:",
      authTokens: [{ tenantId: "tenant-ops", keyId: "k1", key: apiKey }],
      adminTokens: [adminToken],
      pollIntervalMs: 60_000,
    });
    await router.router.pool.pollAllNow();

    try {
      // 1. Healthy probes on daemon & router
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.livez}`)).status).toBe(200);
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(200);
      expect((await fetch(`${router.origin}${HTTP_V1_ROUTES.livez}`)).status).toBe(200);
      expect((await fetch(`${router.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(200);

      // 2. not_ready flips /readyz to 503 while /livez stays 200, reversible back to healthy
      expect(daemon.manager.transitionNodeState("not_ready")).toBe(true);
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.livez}`)).status).toBe(200);
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(503);
      expect(daemon.manager.transitionNodeState("healthy")).toBe(true);
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(200);

      // 3. Create one lease to populate counters & egress bytes
      const createRes = await fetch(`${router.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "ops-metrics-lease-1",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(createRes.status).toBe(201);

      // 4. Verify Prometheus /metrics on daemon & router
      const daemonMetricsRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.metrics}`);
      expect(daemonMetricsRes.status).toBe(200);
      expect(daemonMetricsRes.headers.get("content-type")).toContain("text/plain; version=0.0.4");
      const daemonMetrics = await daemonMetricsRes.text();
      expect(daemonMetrics).toContain('belljar_daemon_node_state{state="healthy"} 1');
      expect(daemonMetrics).toContain('belljar_daemon_leases{state="active"} 1');
      expect(daemonMetrics).toContain('belljar_daemon_lease_creates_total{outcome="accepted"} 1');
      expect(daemonMetrics).toContain("belljar_daemon_egress_bytes_total 4096");
      expect(daemonMetrics).toContain("belljar_daemon_ws_connections_active 0");

      const routerMetricsRes = await fetch(`${router.origin}${HTTP_V1_ROUTES.metrics}`);
      expect(routerMetricsRes.status).toBe(200);
      expect(routerMetricsRes.headers.get("content-type")).toContain("text/plain; version=0.0.4");
      const routerMetrics = await routerMetricsRes.text();
      expect(routerMetrics).toContain("belljar_router_ready 1");
      expect(routerMetrics).toContain("belljar_router_intents_total 1");
      expect(routerMetrics).toContain('belljar_router_lease_creates_total{outcome="accepted"} 1');

      // 5. Unauthenticated & read-only capacity credentials MUST NEVER authorize POST /v1/admin/drain
      expect((await fetch(`${router.origin}${HTTP_V1_ROUTES.adminDrain}`, { method: "POST" })).status).toBe(
        401,
      );
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.adminDrain}`, { method: "POST" })).status).toBe(
        401,
      );
      expect(
        (
          await fetch(`${router.origin}${HTTP_V1_ROUTES.adminDrain}`, {
            method: "POST",
            headers: { authorization: `Bearer ${capKey}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${daemon.origin}${HTTP_V1_ROUTES.adminDrain}`, {
            method: "POST",
            headers: { authorization: `Bearer ${capKey}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${router.origin}${HTTP_V1_ROUTES.adminDrain}`, {
            method: "POST",
            headers: { authorization: `Bearer ${apiKey}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${daemon.origin}${HTTP_V1_ROUTES.adminDrain}`, {
            method: "POST",
            headers: { authorization: `Bearer ${apiKey}` },
          })
        ).status,
      ).toBe(401);

      // 6. Authenticated router POST /v1/admin/drain flips /readyz -> 503 while /livez stays 200
      const routerDrainRes = await fetch(`${router.origin}${HTTP_V1_ROUTES.adminDrain}`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(routerDrainRes.status).toBe(202);
      expect((await fetch(`${router.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(503);
      expect((await fetch(`${router.origin}${HTTP_V1_ROUTES.livez}`)).status).toBe(200);

      // 7. Authenticated daemon POST /v1/admin/drain transitions to draining -> terminal shutting_down
      const daemonDrainRes = await fetch(`${daemon.origin}${HTTP_V1_ROUTES.adminDrain}?graceMs=50`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(daemonDrainRes.status).toBe(202);
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(503);
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.livez}`)).status).toBe(200);

      await daemon.drain(50);
      expect(daemon.manager.getNodeState()).toBe("shutting_down");
      // Terminal: cannot transition back out of shutting_down
      expect(daemon.manager.transitionNodeState("healthy")).toBe(false);
      expect(daemon.manager.transitionNodeState("draining")).toBe(false);
      expect(daemon.manager.getNodeState()).toBe("shutting_down");
    } finally {
      await router.close();
      await daemon.close();
    }
  });

  test("POST /v1/admin/drain fails closed with 403 admin_drain_disabled when no adminTokens are configured (never falls back to capacity keys)", async () => {
    const apiKey = "belljar_sk_drain_disabled_test";
    const capKey = "belljar_cap_drain_disabled_test";
    const mock = createFastMockBackend("ops-node-no-admin", "boot-no-admin");

    const daemon = startDaemon({
      nodeId: "ops-node-no-admin",
      bootId: "boot-no-admin",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "tenant-ops" }],
      capacityReaderKeys: [capKey],
    });
    const router = createFleetRouterServer({
      nodes: [{ nodeId: "ops-node-no-admin", origin: daemon.origin, capacityKey: capKey }],
      routeSecret,
      intentsDbPath: ":memory:",
      authTokens: [{ tenantId: "tenant-ops", keyId: "k1", key: apiKey }],
      pollIntervalMs: 60_000,
    });

    try {
      for (const target of [daemon.origin, router.origin]) {
        const res = await fetch(`${target}${HTTP_V1_ROUTES.adminDrain}`, {
          method: "POST",
          headers: { authorization: `Bearer ${capKey}` },
        });
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: { code: string; reason: string } };
        expect(body.error.code).toBe("forbidden");
        expect(body.error.reason).toBe("admin_drain_disabled");
      }
      // Both services remain healthy and NOT draining
      await router.router.pool.pollAllNow();
      expect((await fetch(`${daemon.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(200);
      expect((await fetch(`${router.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(200);
    } finally {
      await router.close();
      await daemon.close();
    }
  });

  test("runRouterMain fails closed on unreachable Postgres DB before starting listener and routes cleanly to daemon via SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-router-daemon-cli-"));
    const dbUrlFile = join(dir, "database.url");
    const routeSecretFile = join(dir, "route.key");
    const apiKeysFile = join(dir, "api-keys.txt");
    const capKeyFile = join(dir, "cap.key");
    writeFileSync(dbUrlFile, "postgres://belljar:secret@127.0.0.1:1/belljar_test\n", { mode: 0o600 });
    writeFileSync(routeSecretFile, "cli-test-route-signing-secret-0123456789abcdef\n", { mode: 0o600 });
    writeFileSync(apiKeysFile, "tenant-cli:k1:belljar_sk_cli_daemon_test\n", { mode: 0o600 });
    writeFileSync(capKeyFile, "belljar_cap_cli_daemon_test\n", { mode: 0o600 });

    const mock = createFastMockBackend("cli-daemon-node-1", "boot-cli-daemon-1");
    const daemon = startDaemon({
      nodeId: "cli-daemon-node-1",
      bootId: "boot-cli-daemon-1",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: mock.backend,
      apiKeys: [{ keyId: "k1", key: "belljar_sk_cli_daemon_test", principalId: "tenant-cli" }],
      capacityReaderKeys: ["belljar_cap_cli_daemon_test"],
    });

    try {
      // Fail closed BEFORE starting HTTP listener when real Bun.sql cannot reach Postgres
      let serverStartedOnUnreachable = false;
      expect(
        await runRouterMain(
          [
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--nodes",
            `cli-daemon-node-1=${daemon.origin}`,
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

      // Healthy live router CLI startup against real daemon
      let createdStatus = 0;
      const exitCode = await runRouterMain(
        [
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--nodes",
          `cli-daemon-node-1=${daemon.origin}`,
          "--intents-db",
          join(dir, "intents.sqlite"),
          "--route-secret-file",
          routeSecretFile,
          "--api-keys-file",
          apiKeysFile,
          "--capacity-key-file",
          capKeyFile,
        ],
        {},
        {
          onServerReady: async (srv, shutdown) => {
            expect((await fetch(`${srv.origin}${HTTP_V1_ROUTES.readyz}`)).status).toBe(200);
            const res = await fetch(`${srv.origin}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
              method: "POST",
              headers: {
                authorization: "Bearer belljar_sk_cli_daemon_test",
                "content-type": "application/json",
                "idempotency-key": "cli-daemon-create-1",
              },
              body: JSON.stringify({ ttlMs: 30_000 }),
            });
            createdStatus = res.status;
            await shutdown();
          },
        },
      );
      expect(exitCode).toBe(0);
      expect(createdStatus).toBe(201);
    } finally {
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
