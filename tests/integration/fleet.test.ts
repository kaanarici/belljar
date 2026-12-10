// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  type HostBackend,
  type LeaseStatus,
  type OpReply,
  type RetirementReceipt,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import { RemoteLeaseProvider } from "@belljar/sdk";

interface DaemonProc {
  nodeId: string;
  bootId: string;
  origin: string;
  port: number;
  pid: number;
  proc: ChildProcess;
  stop(signal?: NodeJS.Signals): Promise<void>;
}

async function spawnDaemonNode(opts: {
  nodeId: string;
  workDir: string;
  apiKey: string;
  capacityKey: string;
  port?: number;
  maxConcurrent?: number;
}): Promise<DaemonProc> {
  const keyFile = join(opts.workDir, `${opts.nodeId}.api.key`);
  const capFile = join(opts.workDir, `${opts.nodeId}.cap.key`);
  const locatorFile = join(opts.workDir, `${opts.nodeId}.locator.json`);
  const dbPath = join(opts.workDir, `${opts.nodeId}.journal.sqlite`);
  writeFileSync(keyFile, `${opts.apiKey}\n`, { mode: 0o600 });
  writeFileSync(capFile, `${opts.capacityKey}\n`, { mode: 0o600 });
  try {
    rmSync(locatorFile, { force: true });
  } catch {
    // ignore
  }

  const daemonEntry = resolve(import.meta.dir, "../../packages/daemon/src/main.ts");
  const proc = spawn(
    process.execPath,
    [
      daemonEntry,
      "--node-id",
      opts.nodeId,
      "--host",
      "127.0.0.1",
      "--port",
      String(opts.port ?? 0),
      "--backend",
      "local",
      "--max-concurrent",
      String(opts.maxConcurrent ?? 1),
      "--warm-pool",
      "0",
      "--allow-loopback-egress",
      "--api-key-file",
      keyFile,
      "--capacity-key-file",
      capFile,
      "--locator-file",
      locatorFile,
      "--journal-db",
      dbPath,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderr = "";
  proc.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const exited = new Promise<number | null>((resolveExit) => {
    proc.once("exit", (code) => resolveExit(code));
  });

  const deadline = Date.now() + 10_000;
  let origin = "";
  let bootId = "";
  while (Date.now() < deadline) {
    try {
      const raw = readFileSync(locatorFile, "utf8");
      const parsed = JSON.parse(raw) as { url?: string; bootId?: string };
      if (parsed.url && parsed.bootId) {
        const res = await fetch(`${parsed.url}/v1/health`).catch(() => null);
        if (res?.ok) {
          origin = parsed.url;
          bootId = parsed.bootId;
          break;
        }
      }
    } catch {
      // waiting for daemon
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!origin) {
    proc.kill("SIGKILL");
    throw new Error(`Daemon ${opts.nodeId} failed to start: ${stderr}`);
  }
  const port = Number(new URL(origin).port);

  return {
    nodeId: opts.nodeId,
    bootId,
    origin,
    port,
    pid: proc.pid!,
    proc,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      if (proc.exitCode === null) {
        proc.kill(signal);
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await exited;
        }
      }
    },
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForReady(
  origin: string,
  handle: string,
  apiKey: string,
  initial: LeaseStatus,
): Promise<LeaseStatus> {
  let st = initial;
  for (let i = 0; i < 12 && (!st.ready || !st.owner); i++) {
    const res = await fetch(`${origin}/v1/leases/${encodeURIComponent(handle)}?waitMs=2000&include=owner`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res.status).toBe(200);
    st = (await res.json()) as LeaseStatus;
  }
  expect(st.ready).toBeDefined();
  expect(st.owner).toBeDefined();
  return st;
}

describe("FleetRouter multi-daemon integration: placement, spillover, stateless restart, dead-epoch 410, and SDK rewrite", () => {
  let fixtureServer: http.Server;
  let fixtureOrigin: string;
  let workDir: string;
  let node1: DaemonProc;
  let node2: DaemonProc;
  const apiKey = "belljar_sk_fleet_test_key_abcdef0123456789";
  const capKey = "belljar_cap_fleet_reader_9876543210abcdef";
  const authTokens = [{ key: apiKey, tenantId: "fleet-test", keyId: "default" }];
  const keyring = {
    activeKid: "rk1",
    keys: { rk1: "fleet-hmac-signing-secret-material-for-tests-v1" },
  };

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-fleet-test-"));
    fixtureServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><html><head><title>Fleet Fixture</title></head><body>
        <h1 id="h">Fleet Page</h1>
        <button id="go" type="button">Bump</button>
        <div id="cnt">0</div>
        <script>
          let c = 0;
          document.getElementById('go').addEventListener('click', () => {
            c += 1;
            document.getElementById('cnt').textContent = String(c);
          });
        </script>
      </body></html>`);
    });
    fixtureServer.listen(0, "127.0.0.1");
    await once(fixtureServer, "listening");
    fixtureOrigin = `http://127.0.0.1:${(fixtureServer.address() as net.AddressInfo).port}`;

    [node1, node2] = await Promise.all([
      spawnDaemonNode({ nodeId: "node-1", workDir, apiKey, capacityKey: capKey, maxConcurrent: 1 }),
      spawnDaemonNode({ nodeId: "node-2", workDir, apiKey, capacityKey: capKey, maxConcurrent: 1 }),
    ]);
  }, 25_000);

  afterAll(async () => {
    await Promise.all([node1?.stop(), node2?.stop()]);
    await new Promise<void>((r) => fixtureServer?.close(() => r()));
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 80));
    if (node1?.pid) expect(isPidAlive(node1.pid)).toBe(false);
    if (node2?.pid) expect(isPidAlive(node2.pid)).toBe(false);
  });

  test("1) Best-of-K placement + end-to-end browse & 4) router restart mid-lease routes via stateless signed handle", async () => {
    const nodes = [
      { nodeId: "node-1", origin: node1.origin, capacityKey: capKey },
      { nodeId: "node-2", origin: node2.origin, capacityKey: capKey },
    ];
    const router1 = createFleetRouterServer({
      nodes,
      keyring,
      intentsDbPath: ":memory:",
      authTokens,
      pollIntervalMs: 60_000,
    });
    await router1.router.pool.pollAllNow();

    let handle = "";
    let generation = 0;
    let sessionToken = "";

    try {
      const health = await fetch(`${router1.origin}/v1/health`);
      expect(health.status).toBe(200);

      const createRes = await fetch(`${router1.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "fleet-e2e-1",
        },
        body: JSON.stringify({ ttlMs: 30_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } }),
      });
      expect([201, 202]).toContain(createRes.status);
      const created = (await createRes.json()) as CreateReply;
      handle = created.handle;
      expect(handle.startsWith("v1.rk1.")).toBe(true);

      const status = await waitForReady(router1.origin, handle, apiKey, created.status);
      generation = status.generation;

      const attachRes = await fetch(`${router1.origin}/v1/leases/${encodeURIComponent(handle)}/control`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${status.owner!.token}`,
          "if-match": formatGenerationEtag(generation),
          "content-type": "application/json",
        },
        body: JSON.stringify({ op: "attach", capability: "full" }),
      });
      expect(attachRes.status).toBe(200);
      const attached = (await attachRes.json()) as ControlAttachReply;
      sessionToken = attached.grant.token;

      const gotoRes = await fetch(`${router1.origin}/v1/leases/${encodeURIComponent(handle)}/ops`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${sessionToken}`,
          "if-match": formatGenerationEtag(generation),
          "content-type": "application/json",
          "idempotency-key": "fleet-goto-1",
        },
        body: JSON.stringify({
          op: "goto",
          args: { url: `${fixtureOrigin}/`, options: { waitUntil: "load" } },
        }),
      });
      expect(gotoRes.status).toBe(200);
    } finally {
      // Simulate complete router restart mid-lease!
      await router1.close();
    }

    // Start a brand-new router2 with ZERO active session table and fresh memory!
    const router2 = createFleetRouterServer({
      nodes,
      keyring,
      intentsDbPath: ":memory:",
      authTokens,
      pollIntervalMs: 60_000,
    });
    await router2.router.pool.pollAllNow();
    try {
      const snapRes = await fetch(`${router2.origin}/v1/leases/${encodeURIComponent(handle)}/ops`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${sessionToken}`,
          "if-match": formatGenerationEtag(generation),
          "content-type": "application/json",
          "idempotency-key": "fleet-snap-after-restart",
        },
        body: JSON.stringify({ op: "snapshot", args: { diff: false } }),
      });
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as OpReply<"snapshot">;
      expect(snap.value.title).toBe("Fleet Fixture");

      const actRes = await fetch(`${router2.origin}/v1/leases/${encodeURIComponent(handle)}/ops`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${sessionToken}`,
          "if-match": formatGenerationEtag(generation),
          "content-type": "application/json",
          "idempotency-key": "fleet-act-after-restart",
        },
        body: JSON.stringify({
          op: "act",
          args: { step: { op: "click", target: "#go" }, options: { snapshotId: snap.value.snapshotId } },
        }),
      });
      expect(actRes.status).toBe(200);
      expect(((await actRes.json()) as OpReply<"act">).value.ok).toBe(true);

      const delRes = await fetch(
        `${router2.origin}/v1/leases/${encodeURIComponent(handle)}?reason=completed`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "if-match": formatGenerationEtag(generation),
          },
        },
      );
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as RetirementReceipt).reason).toBe("completed");
    } finally {
      await router2.close();
    }
  }, 30_000);

  test("2) Full node-1 429 capacity_refused spills over automatically to node-2", async () => {
    const nodes = [
      { nodeId: "node-1", origin: node1.origin, capacityKey: capKey },
      { nodeId: "node-2", origin: node2.origin, capacityKey: capKey },
    ];
    const router = createFleetRouterServer({
      nodes,
      keyring,
      intentsDbPath: ":memory:",
      authTokens,
      pollIntervalMs: 60_000,
    });
    // Poll while both nodes have 0 active slots (so router thinks node-1 is free!).
    await router.router.pool.pollAllNow();

    // Occupy node-1's single slot directly so node-1 returns real 429 capacity_refused!
    const directRes = await fetch(`${node1.origin}/v1/leases?waitMs=1000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "idempotency-key": "direct-fill-node1",
      },
      body: JSON.stringify({ ttlMs: 30_000 }),
    });
    expect([201, 202]).toContain(directRes.status);
    const directCreated = (await directRes.json()) as CreateReply;
    const directStatus = await waitForReady(node1.origin, directCreated.handle, apiKey, directCreated.status);

    let spilledHandle = "";
    let spilledGen = 0;
    try {
      // Send create through router — even if node-1 is sampled first (and refuses with 429),
      // router must automatically spill over to node-2 and succeed!
      const createRes = await fetch(`${router.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "spillover-key-1",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect([201, 202]).toContain(createRes.status);
      const created = (await createRes.json()) as CreateReply;
      spilledHandle = created.handle;
      const routed = router.router.owner(spilledHandle);
      expect(routed?.nodeId).toBe("node-2");
      const st = await waitForReady(router.origin, spilledHandle, apiKey, created.status);
      spilledGen = st.generation;

      // Honest 429 on node-1 must NOT have tripped node-1's placement breaker!
      expect(router.router.pool.isPlacementBreakerOpen("node-1")).toBe(false);
    } finally {
      if (spilledHandle && spilledGen > 0) {
        await fetch(`${router.origin}/v1/leases/${encodeURIComponent(spilledHandle)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${apiKey}`, "if-match": formatGenerationEtag(spilledGen) },
        });
      }
      await fetch(`${node1.origin}/v1/leases/${encodeURIComponent(directCreated.handle)}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "if-match": formatGenerationEtag(directStatus.generation),
        },
      });
      await router.close();
    }
  }, 30_000);

  test("5) Dead boot epoch after node restart returns 410 lease_lost", async () => {
    const nodes = [{ nodeId: "node-1", origin: node1.origin, capacityKey: capKey }];
    const router = createFleetRouterServer({
      nodes,
      keyring,
      intentsDbPath: ":memory:",
      authTokens,
      pollIntervalMs: 60_000,
    });
    await router.router.pool.pollAllNow();

    try {
      const createRes = await fetch(`${router.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "dead-epoch-lease-1",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect([201, 202]).toContain(createRes.status);
      const created = (await createRes.json()) as CreateReply;
      await waitForReady(router.origin, created.handle, apiKey, created.status);

      // Crash-kill node-1 and restart it on the EXACT same port (new bootId)!
      const samePort = node1.port;
      await node1.stop("SIGKILL");
      node1 = await spawnDaemonNode({
        nodeId: "node-1",
        workDir,
        apiKey,
        capacityKey: capKey,
        port: samePort,
        maxConcurrent: 1,
      });

      await router.router.pool.pollAllNow();

      const deadGet = await fetch(`${router.origin}/v1/leases/${encodeURIComponent(created.handle)}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(deadGet.status).toBe(410);
      const deadBody = (await deadGet.json()) as { error: { code: string } };
      expect(deadBody.error.code).toBe("lease_lost");
    } finally {
      await router.close();
    }
  }, 30_000);

  test("key-ID rotation rejects old handles and re-signs replayed intents with new active key", async () => {
    const nodes = [{ nodeId: "node-1", origin: node1.origin, capacityKey: capKey }];
    const secretA = "route-signing-secret-alpha-0123456789abcdef";
    const secretB = "route-signing-secret-beta--fedcba9876543210";
    const sharedDb = join(workDir, "rotated-intents-v2.sqlite");

    const router1 = createFleetRouterServer({
      nodes,
      routeSecret: secretA,
      intentsDbPath: sharedDb,
      authTokens,
      pollIntervalMs: 60_000,
    });
    await router1.router.pool.pollAllNow();

    let createdHandle1 = "";
    let createdLeaseId = "";
    let kidA = "";
    try {
      const res1 = await fetch(`${router1.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "rotate-key-1",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect([201, 202]).toContain(res1.status);
      const body1 = (await res1.json()) as CreateReply;
      createdHandle1 = body1.handle;
      createdLeaseId = body1.acquired.leaseId;
      kidA = createdHandle1.split(".")[1] ?? "";
      expect(createdHandle1.startsWith(`v1.${kidA}.`)).toBe(true);
    } finally {
      await router1.close();
    }

    // Start router2 with rotated secretB after router1 closed its single-writer lock
    const router2 = createFleetRouterServer({
      nodes,
      routeSecret: secretB,
      intentsDbPath: sharedDb,
      authTokens,
      pollIntervalMs: 60_000,
    });
    await router2.router.pool.pollAllNow();
    try {
      const oldHandleRes = await fetch(`${router2.origin}/v1/leases/${encodeURIComponent(createdHandle1)}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(oldHandleRes.status).toBe(404);

      const replayRes = await fetch(`${router2.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "rotate-key-1",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect([201, 202]).toContain(replayRes.status);
      const replayBody = (await replayRes.json()) as CreateReply;
      expect(replayBody.acquired.leaseId).toBe(createdLeaseId);
      expect(replayBody.handle).not.toBe(createdHandle1);
      const kidB = replayBody.handle.split(".")[1] ?? "";
      expect(kidB).not.toBe(kidA);
      expect(router2.router.owner(replayBody.handle)?.leaseId).toBe(createdLeaseId);

      const st = await waitForReady(router2.origin, replayBody.handle, apiKey, replayBody.status);
      await fetch(`${router2.origin}/v1/leases/${encodeURIComponent(replayBody.handle)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${apiKey}`, "if-match": formatGenerationEtag(st.generation) },
      });
    } finally {
      await router2.close();
    }
  }, 30_000);

  test("zero plaintext owner.token on disk in SQLite DB/WAL/SHM and strict 0o600/0o700 permissions", async () => {
    const privateDir = join(workDir, "private-intents");
    const dbPath = join(privateDir, "intents-v2.sqlite");
    const nodes = [{ nodeId: "node-1", origin: node1.origin, capacityKey: capKey }];
    const router = createFleetRouterServer({
      nodes,
      keyring,
      intentsDbPath: dbPath,
      authTokens,
      pollIntervalMs: 60_000,
    });
    await router.router.pool.pollAllNow();

    try {
      const createRes = await fetch(`${router.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "no-token-on-disk",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect([201, 202]).toContain(createRes.status);
      const created = (await createRes.json()) as CreateReply;
      const readyStatus = await waitForReady(router.origin, created.handle, apiKey, created.status);
      const ownerToken = readyStatus.owner!.token;
      expect(ownerToken.startsWith("belljar_g1_")).toBe(true);

      const replayRes = await fetch(`${router.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "no-token-on-disk",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      expect(replayRes.status).toBe(201);
      const replayed = (await replayRes.json()) as CreateReply;
      expect(replayed.status.owner?.token).toBe(ownerToken);

      expect(statSync(privateDir).mode & 0o777).toBe(0o700);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      for (const suffix of ["", "-wal", "-shm"]) {
        const p = `${dbPath}${suffix}`;
        if (existsSync(p)) {
          expect(statSync(p).mode & 0o777).toBe(0o600);
          const raw = readFileSync(p);
          expect(raw.includes(Buffer.from(ownerToken, "utf8"))).toBe(false);
          expect(raw.includes(Buffer.from("belljar_g1_", "utf8"))).toBe(false);
        }
      }

      await fetch(`${router.origin}/v1/leases/${encodeURIComponent(created.handle)}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "if-match": formatGenerationEtag(readyStatus.generation),
        },
      });
    } finally {
      await router.close();
    }
  }, 30_000);

  test("ingress auth rejects invalid bearer with 0 intent rows and chunked >1MiB 413 abort", async () => {
    const dbPath = join(workDir, "ingress-intents-v2.sqlite");
    const nodes = [{ nodeId: "node-1", origin: node1.origin, capacityKey: capKey }];
    const router = createFleetRouterServer({
      nodes,
      keyring,
      intentsDbPath: dbPath,
      authTokens,
      pollIntervalMs: 60_000,
    });
    await router.router.pool.pollAllNow();

    try {
      const badAuthRes = await fetch(`${router.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: "Bearer invalid_random_attacker_token_xyz",
          "content-type": "application/json",
          "idempotency-key": "attacker-key-1",
        },
        body: JSON.stringify({ ttlMs: 10_000 }),
      });
      expect(badAuthRes.status).toBe(401);
      expect(await router.router.intentStore.count()).toBe(0);

      const chunkedResult = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: router.port,
            path: "/v1/leases",
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "content-type": "application/json",
              "idempotency-key": "chunked-oversize-fleet",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            let data = "";
            res.on("data", (d: Buffer) => {
              data += d.toString("utf8");
            });
            res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: data }));
          },
        );
        req.on("error", (err) => {
          if (
            (err as NodeJS.ErrnoException).code !== "EPIPE" &&
            (err as NodeJS.ErrnoException).code !== "ECONNRESET"
          ) {
            rejectReq(err);
          }
        });
        req.write('{"ttlMs":10000,"pad":"');
        const chunk = "A".repeat(64 * 1024);
        for (let i = 0; i < 20; i++) {
          if (req.destroyed) break;
          req.write(chunk);
        }
        if (!req.destroyed) req.end('"}');
      });
      expect(chunkedResult.status).toBe(413);
      expect(chunkedResult.body).toContain("payload_too_large");
    } finally {
      await router.close();
    }
  }, 20_000);

  test("RemoteLeaseProvider -> FleetRouter issueControlGrant rewrites discoveryPath & wsPath to signed route handle", async () => {
    const nodes = [
      { nodeId: "node-1", origin: node1.origin, capacityKey: capKey },
      { nodeId: "node-2", origin: node2.origin, capacityKey: capKey },
    ];
    const router = createFleetRouterServer({
      nodes,
      keyring,
      intentsDbPath: ":memory:",
      authTokens,
      pollIntervalMs: 60_000,
    });
    await router.router.pool.pollAllNow();

    const provider = new RemoteLeaseProvider({
      endpoint: router.origin,
      apiKey,
    });

    const deadlineMs = Date.now() + 30_000;
    let leaseId = "";
    let generation = 0;
    try {
      const pending = await provider.acquire(
        {
          principalId: "fleet-test",
          engineDigest: "external",
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
          egressPolicy: { allowLoopbackOrigins: [fixtureOrigin] },
          deadlineMs,
        },
        "control-rewrite-e2e",
        deadlineMs,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      leaseId = pending.leaseId;

      const { lease, controlToken } = await provider.ready(pending);
      generation = lease.generation;
      const handle = provider.getHandleForLease(leaseId)!;
      expect(handle).toBeDefined();
      expect(handle).not.toBe(leaseId);

      const control = await provider.openControl(lease, "full", { token: controlToken.token });
      const issued = await control.issueControlGrant({ op: "issue", scope: "cdp_owner" });
      expect(issued.endpoint.scope).toBe("cdp_owner");
      if (issued.endpoint.scope !== "cdp_owner") return;

      expect(issued.endpoint.discoveryPath).toContain(encodeURIComponent(handle));
      expect(issued.endpoint.wsPath).toContain(encodeURIComponent(handle));
      expect(issued.endpoint.discoveryPath).not.toContain(encodeURIComponent(leaseId));
      expect(issued.endpoint.wsPath).not.toContain(encodeURIComponent(leaseId));

      const discRes = await fetch(`${router.origin}${issued.endpoint.discoveryPath}`, {
        headers: { authorization: `Bearer ${issued.grant.token}` },
      });
      expect(discRes.status).toBe(200);
      const discJson = (await discRes.json()) as { webSocketDebuggerUrl: string };
      expect(discJson.webSocketDebuggerUrl).toContain(encodeURIComponent(handle));

      const wsUrl = `ws://127.0.0.1:${router.port}${issued.endpoint.wsPath}`;
      const ws = new WebSocket(wsUrl, {
        headers: { authorization: `Bearer ${issued.grant.token}` },
      } as unknown as string[]);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", (e) => rejectOpen(e), { once: true });
      });
      const versionReply = await new Promise<Record<string, unknown>>((resolveMsg) => {
        ws.addEventListener(
          "message",
          (ev) => resolveMsg(JSON.parse(String(ev.data)) as Record<string, unknown>),
          { once: true },
        );
        ws.send(JSON.stringify({ id: 7, method: "Browser.getVersion" }));
      });
      expect(versionReply.id).toBe(7);
      expect(versionReply.result).toBeDefined();
      ws.close();
      await control.close();
    } finally {
      if (leaseId && generation > 0) {
        await provider.end(leaseId, generation, "completed").catch(() => {});
      }
      await router.close();
    }
  }, 30_000);

  test("unexpected acquire exception on node-1 returns 503 and FleetRouter does not spill over or double-allocate on node-2", async () => {
    let node1AcquireCalls = 0;
    let node2AcquireCalls = 0;

    const throwingBackend: HostBackend = {
      provider: {
        acquire: async () => {
          node1AcquireCalls += 1;
          throw new Error("partial_allocation_unexpected_crash");
        },
        ready: async () => {
          throw new Error("unused");
        },
        openControl: async () => {
          throw new Error("unused");
        },
        end: async () => {
          throw new Error("unused");
        },
      },
      status: () => undefined,
      capacity: () => ({
        nodeId: "throw-node-1",
        bootId: "boot-throw-1",
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "sha256:test",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 2,
        activeSlots: 0,
        maxActiveSlots: 4,
        freeMemoryMiB: 8192,
        freeCores: 8,
        coldCost: { memoryMiB: 256, cores: 0.5 },
        warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
      }),
      stopRefill: () => {},
      close: async () => {},
    };

    const healthyBackend: HostBackend = {
      provider: {
        acquire: async (spec, requestId, deadlineMs) => {
          node2AcquireCalls += 1;
          const now = Date.now();
          return {
            ok: true,
            leaseId: `lease_node2_${node2AcquireCalls}`,
            requestId,
            principalId: spec.principalId,
            generation: 1,
            state: "allocated",
            acquiredAtMs: now,
            deadlineMs,
          };
        },
        ready: async () => {
          throw new Error("unused");
        },
        openControl: async () => {
          throw new Error("unused");
        },
        end: async (leaseId, generation, reason) => ({
          leaseId,
          generation,
          reason,
          outcome: "ok",
          revokedAtMs: Date.now(),
          reapedAtMs: Date.now(),
          idempotentReplay: false,
        }),
      },
      status: () => undefined,
      capacity: () => ({
        nodeId: "healthy-node-2",
        bootId: "boot-healthy-2",
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "sha256:test",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 0,
        activeSlots: 0,
        maxActiveSlots: 4,
        freeMemoryMiB: 2048,
        freeCores: 2,
        coldCost: { memoryMiB: 256, cores: 0.5 },
        warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
      }),
      stopRefill: () => {},
      close: async () => {},
    };

    const d1 = startDaemon({
      nodeId: "throw-node-1",
      bootId: "boot-throw-1",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: throwingBackend,
      apiKeys: [{ keyId: "default", key: apiKey, principalId: "fleet-test" }],
      capacityReaderKeys: [capKey],
    });
    const d2 = startDaemon({
      nodeId: "healthy-node-2",
      bootId: "boot-healthy-2",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: healthyBackend,
      apiKeys: [{ keyId: "default", key: apiKey, principalId: "fleet-test" }],
      capacityReaderKeys: [capKey],
    });

    const router = createFleetRouterServer({
      nodes: [
        { nodeId: "throw-node-1", origin: d1.origin, capacityKey: capKey },
        { nodeId: "healthy-node-2", origin: d2.origin, capacityKey: capKey },
      ],
      keyring,
      intentsDbPath: ":memory:",
      authTokens,
      pollIntervalMs: 60_000,
    });

    try {
      await router.router.pool.pollAllNow();

      const res1 = await fetch(`${router.origin}/v1/leases?waitMs=100`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "no-spillover-uncertain",
        },
        body: JSON.stringify({ ttlMs: 15_000 }),
      });
      expect(res1.status).toBe(503);
      expect(node1AcquireCalls).toBe(1);
      expect(node2AcquireCalls).toBe(0);

      const res2 = await fetch(`${router.origin}/v1/leases?waitMs=100`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "no-spillover-uncertain",
        },
        body: JSON.stringify({ ttlMs: 15_000 }),
      });
      expect(res2.status).toBe(503);
      expect(node1AcquireCalls).toBe(1);
      expect(node2AcquireCalls).toBe(0);
    } finally {
      await router.close();
      await Promise.all([d1.close(), d2.close()]);
    }
  }, 20_000);
});
