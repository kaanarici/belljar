// SPDX-License-Identifier: Apache-2.0

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import {
  type AcquireResult,
  ActionUnknownAfterDispatchError,
  type CapacityV1,
  type ControlAttachReply,
  ControlAuthError,
  type ControlIssueReply,
  type CreateReply,
  formatGenerationEtag,
  HostAdmissionController,
  type HostBackend,
  LeaseExpiredError,
  type LeaseStatus,
  type OpReply,
  type PendingLease,
  type RetirementReceipt,
  StaleGenerationError,
  WIRE_LIMITS,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import { CdpConnectionClosedError, isProcessAlive, LocalLeaseProvider } from "@belljar/engine";
import { createLocalHostBackend, resolveHostAdmission } from "../src/factory.ts";
import { parseDaemonCliArgs, startDaemon } from "../src/index.ts";
import { DaemonJournal } from "../src/journal.ts";
import type { DaemonCapacity } from "../src/leases.ts";
import { LeaseOpLane, mapRuntimeErrorToHttp } from "../src/ops.ts";

describe("Daemon HTTP/WS Lease & Ops Plane", () => {
  let fixtureServer: http.Server;
  let fixtureOrigin: string;

  beforeAll(async () => {
    let clicks = 0;
    fixtureServer = http.createServer((req, res) => {
      if (req.url === "/api/items") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ items: [{ id: "i1", label: "Widget" }], clicks }));
        return;
      }
      if (req.url === "/api/click" && req.method === "POST") {
        clicks += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, clicks }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><html><head><title>Daemon Fixture</title></head><body>
        <h1 id="heading">Hello Daemon</h1>
        <input id="q" aria-label="Search" placeholder="Type here" />
        <button id="btn" type="button">Increment</button>
        <div id="status">count=0</div>
        <script>
          let n = 0;
          fetch('/api/items').catch(() => {});
          document.getElementById('btn').addEventListener('click', () => {
            n += 1;
            document.getElementById('status').textContent = 'count=' + n;
            fetch('/api/click', { method: 'POST' }).catch(() => {});
          });
        </script>
      </body></html>`);
    });
    fixtureServer.listen(0, "127.0.0.1");
    await once(fixtureServer, "listening");
    const port = (fixtureServer.address() as net.AddressInfo).port;
    fixtureOrigin = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
  });

  test("full HTTP/WS lifecycle, idempotent create & conflict, cross-tenant 404, stale gen 409, capacity 429, fenced CDP WS, graceful drain, and 0 leaked PIDs", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const trackedPids = new Set<number>();
    const backend = {
      provider,
      status: (id: string) => provider.getLeaseStatus(id),
      capacity: () => provider.getCapacity("node-test-1", "boot-test-1"),
      stopRefill: () => provider.stopRefill(),
      evictRetired: (older?: number, max?: number) => provider.evictRetiredLeases(older, max),
      close: () => provider.close(),
    };

    const apiKeyA = "belljar_sk_tenant_alpha_secret_123456";
    const apiKeyB = "belljar_sk_tenant_beta_secret_654321";
    const capKey = "belljar_cap_internal_reader_999999";

    const daemon = startDaemon({
      nodeId: "node-test-1",
      bootId: "boot-test-1",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: backend,
      apiKeys: [
        {
          keyId: "key-alpha",
          key: apiKeyA,
          principalId: "tenant-alpha",
          allowLoopbackOrigins: [fixtureOrigin],
        },
        {
          keyId: "key-beta",
          key: apiKeyB,
          principalId: "tenant-beta",
          allowLoopbackOrigins: [fixtureOrigin],
        },
      ],
      capacityReaderKeys: [capKey],
    });

    try {
      // 1. Unauthenticated /v1/health & separate /v1/capacity credential
      const healthRes = await fetch(`${daemon.origin}/v1/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ state: "accepting" });

      const capBad = await fetch(`${daemon.origin}/v1/capacity`, {
        headers: { authorization: `Bearer ${apiKeyA}` },
      });
      expect(capBad.status).toBe(401);

      const capOk = await fetch(`${daemon.origin}/v1/capacity`, {
        headers: { authorization: `Bearer ${capKey}` },
      });
      expect(capOk.status).toBe(200);
      const capBody = (await capOk.json()) as CapacityV1;
      expect(capBody.nodeId).toBe("node-test-1");
      expect(capBody.maxActiveSlots).toBe(1);
      expect(capBody.activeSlots).toBe(0);

      // 2. Create lease with idempotency key
      const createPayload = {
        ttlMs: 30_000,
        egress: { allowLoopbackOrigins: [fixtureOrigin] },
      };
      const createRes = await fetch(`${daemon.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKeyA}`,
          "content-type": "application/json",
          "idempotency-key": "idem-create-1",
        },
        body: JSON.stringify(createPayload),
      });
      expect([201, 202]).toContain(createRes.status);
      expect(createRes.headers.get("location")).toContain("/v1/leases/");
      expect(createRes.headers.get("cache-control")).toBe("no-store");
      const created = (await createRes.json()) as CreateReply;

      // 3. Idempotent replay returns exact same lease without second allocation!
      const replayRes = await fetch(`${daemon.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKeyA}`,
          "content-type": "application/json",
          "idempotency-key": "idem-create-1",
        },
        body: JSON.stringify(createPayload),
      });
      expect([201, 202]).toContain(replayRes.status);
      const replayed = (await replayRes.json()) as CreateReply;
      expect(replayed.handle).toBe(created.handle);

      // 4. Same idempotency key with different body => 409 idempotency_conflict
      const conflictRes = await fetch(`${daemon.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKeyA}`,
          "content-type": "application/json",
          "idempotency-key": "idem-create-1",
        },
        body: JSON.stringify({ ttlMs: 45_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } }),
      });
      expect(conflictRes.status).toBe(409);
      const conflictJson = (await conflictRes.json()) as { error: { code: string } };
      expect(conflictJson.error.code).toBe("idempotency_conflict");

      // 5. Capacity refusal (429 with Retry-After) for a second distinct lease while maxConcurrent=1
      const capRefusedRes = await fetch(`${daemon.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKeyB}`,
          "content-type": "application/json",
          "idempotency-key": "idem-beta-1",
        },
        body: JSON.stringify(createPayload),
      });
      expect(capRefusedRes.status).toBe(429);
      expect(Number(capRefusedRes.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      const capRefusedBody = (await capRefusedRes.json()) as { error: { code: string } };
      expect(capRefusedBody.error.code).toBe("capacity_refused");

      // 6. Wait for readiness via GET /v1/leases/:id?waitMs=2000&include=owner
      let statusObj: LeaseStatus = replayed.status;
      for (let i = 0; i < 10 && !statusObj.ready; i++) {
        const stRes = await fetch(
          `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}?waitMs=2000&include=owner`,
          { headers: { authorization: `Bearer ${apiKeyA}` } },
        );
        expect(stRes.status).toBe(200);
        statusObj = (await stRes.json()) as LeaseStatus;
      }
      expect(statusObj.ready).toBeDefined();
      expect(statusObj.owner).toBeDefined();
      for (const pid of provider.liveTrackedPids) trackedPids.add(pid);

      // 7. Cross-tenant GET and DELETE must return 404 (never leak existence!)
      const crossGet = await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}`, {
        headers: { authorization: `Bearer ${apiKeyB}` },
      });
      expect(crossGet.status).toBe(404);

      const crossDel = await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKeyB}`,
          "if-match": formatGenerationEtag(statusObj.generation),
        },
      });
      expect(crossDel.status).toBe(404);

      // 8. Missing If-Match => 428 precondition_required; stale generation => 409 stale_generation
      const missingPre = await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${apiKeyA}` },
      });
      expect(missingPre.status).toBe(428);

      const staleGenDel = await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${apiKeyA}`,
          "if-match": formatGenerationEtag(1),
        },
      });
      expect(staleGenDel.status).toBe(409);

      // 9. Attach owner control grant
      const attachRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${statusObj.owner!.token}`,
            "if-match": formatGenerationEtag(statusObj.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "attach", capability: "full" }),
        },
      );
      expect(attachRes.status).toBe(200);
      const attached = (await attachRes.json()) as ControlAttachReply;
      expect(attached.grant.scope).toBe("session");

      // Incompatible reattach capability => 409 owner_conflict
      const reattachConflict = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${statusObj.owner!.token}`,
            "if-match": formatGenerationEtag(statusObj.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "attach", capability: "read" }),
        },
      );
      expect(reattachConflict.status).toBe(409);

      // 10. Dispatch ops over 1-RTT /ops endpoint: goto -> snapshot -> act -> snapshot(diff) -> prepareReceipt
      const opHeaders = {
        authorization: `Bearer ${attached.grant.token}`,
        "if-match": formatGenerationEtag(statusObj.generation),
        "content-type": "application/json",
      };

      const gotoRes = await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/ops`, {
        method: "POST",
        headers: { ...opHeaders, "idempotency-key": "op-goto-1" },
        body: JSON.stringify({
          op: "goto",
          args: { url: `${fixtureOrigin}/`, options: { waitUntil: "load" } },
        }),
      });
      expect(gotoRes.status).toBe(200);
      const gotoReply = (await gotoRes.json()) as OpReply<"goto">;
      expect(gotoReply.value.receipt.outcome).toBe("ok");

      const snap1Res = await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/ops`, {
        method: "POST",
        headers: { ...opHeaders, "idempotency-key": "op-snap-1" },
        body: JSON.stringify({ op: "snapshot", args: { diff: false } }),
      });
      expect(snap1Res.status).toBe(200);
      const snap1 = (await snap1Res.json()) as OpReply<"snapshot">;
      expect(snap1.value.diffMode).toBe("full");
      expect(snap1.meta.latestSnapshotId).toBe(snap1.value.snapshotId);

      const actRes = await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/ops`, {
        method: "POST",
        headers: { ...opHeaders, "idempotency-key": "op-act-1" },
        body: JSON.stringify({
          op: "act",
          args: { step: { op: "click", target: "#btn" }, options: { snapshotId: snap1.value.snapshotId } },
        }),
      });
      expect(actRes.status).toBe(200);
      const actReply = (await actRes.json()) as OpReply<"act">;
      expect(actReply.value.ok).toBe(true);

      const snap2Res = await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/ops`, {
        method: "POST",
        headers: { ...opHeaders, "idempotency-key": "op-snap-2" },
        body: JSON.stringify({ op: "snapshot", args: { diff: true } }),
      });
      expect(snap2Res.status).toBe(200);
      const snap2 = (await snap2Res.json()) as OpReply<"snapshot">;
      expect(snap2.value.diffMode).toBe("diff");
      expect(snap2.value.tree).toContain("count=1");

      // 11. Issue CDP owner grant, inspect discovery, test fenced WS rejecting Runtime.enable, then revoke -> immediate close 4403!
      const issueCdpRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: { ...opHeaders, "idempotency-key": "issue-cdp-1" },
          body: JSON.stringify({ op: "issue", scope: "cdp_owner" }),
        },
      );
      expect(issueCdpRes.status).toBe(201);
      const issuedCdp = (await issueCdpRes.json()) as ControlIssueReply;
      expect(issuedCdp.grant.scope).toBe("cdp_owner");

      const verRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/cdp/json/version`,
        { headers: { authorization: `Bearer ${issuedCdp.grant.token}` } },
      );
      expect(verRes.status).toBe(200);
      const verJson = (await verRes.json()) as { webSocketDebuggerUrl: string };
      expect(verJson.webSocketDebuggerUrl).toContain("/cdp/ws");
      expect(verJson.webSocketDebuggerUrl).not.toContain(issuedCdp.grant.token);

      const ws = new WebSocket(verJson.webSocketDebuggerUrl, {
        headers: { authorization: `Bearer ${issuedCdp.grant.token}` },
      } as unknown as string[]);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", (e) => reject(e), { once: true });
      });

      const rpcReply = await new Promise<Record<string, unknown>>((resolve) => {
        ws.addEventListener(
          "message",
          (ev) => resolve(JSON.parse(String(ev.data)) as Record<string, unknown>),
          { once: true },
        );
        ws.send(JSON.stringify({ id: 1, method: "Runtime.enable" }));
      });
      expect(rpcReply.id).toBe(1);
      expect(rpcReply.error).toBeDefined();

      const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
      });
      const revokeRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({ op: "revoke", grantId: issuedCdp.grant.grantId }),
        },
      );
      expect(revokeRes.status).toBe(204);
      const closedEvt = await closePromise;
      expect(closedEvt.code).toBe(WS_CLOSE_CODES.SCOPE_OR_REVOKED);

      // 12. DELETE exact generation -> 200 RetirementReceipt, idempotent replay preserves reason
      const delRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}?reason=completed`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKeyA}`,
            "if-match": formatGenerationEtag(statusObj.generation),
          },
        },
      );
      expect(delRes.status).toBe(200);
      const receipt = (await delRes.json()) as RetirementReceipt;
      expect(receipt.reason).toBe("completed");
      expect(receipt.idempotentReplay).toBe(false);

      const delReplay = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}?reason=client_ended`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKeyA}`,
            "if-match": formatGenerationEtag(statusObj.generation),
          },
        },
      );
      expect(delReplay.status).toBe(200);
      const replayedReceipt = (await delReplay.json()) as RetirementReceipt;
      expect(replayedReceipt.idempotentReplay).toBe(true);
      expect(replayedReceipt.reason).toBe("completed");

      // Once the reaped lease ages out of memory, a same-key replay is answered from the journal and
      // still carries the live boot epoch.
      setSystemTime(new Date(Date.now() + 16 * 60_000));
      daemon.manager.compact();
      setSystemTime();
      const retiredReplay = await fetch(`${daemon.origin}/v1/leases?waitMs=0`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKeyA}`,
          "content-type": "application/json",
          "idempotency-key": "idem-create-1",
        },
        body: JSON.stringify(createPayload),
      });
      expect(retiredReplay.status).toBe(201);
      const retiredReply = (await retiredReplay.json()) as CreateReply;
      expect(retiredReply.status.state).toBe("reaped");
      expect([created.bootId, replayed.bootId, retiredReply.bootId]).toEqual([
        "boot-test-1",
        "boot-test-1",
        "boot-test-1",
      ]);

      // 13. Graceful drain: health -> 503 draining, new creates -> 429 host_draining
      const drainTask = daemon.drain(50);
      const healthDraining = await fetch(`${daemon.origin}/v1/health`).catch(() => null);
      if (healthDraining) {
        expect(healthDraining.status).toBe(503);
      }
      await drainTask;
    } finally {
      await daemon.close();
    }

    await new Promise((r) => setTimeout(r, 100));
    expect(provider.liveTrackedPids).toEqual([]);
    for (const pid of trackedPids) {
      expect(isProcessAlive(pid)).toBe(false);
    }
  }, 30_000);

  test("createLocalHostBackend drains cleanly when daemon rejects new creates under draining state", async () => {
    const backend = createLocalHostBackend("node-drain-2", "boot-drain-2", {
      warmPoolSize: 0,
      maxConcurrent: 1,
    });
    const daemon = startDaemon({
      nodeId: "node-drain-2",
      bootId: "boot-drain-2",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: backend,
      apiKeys: [{ keyId: "k1", key: "drain_secret_key", principalId: "p-drain" }],
    });
    try {
      daemon.manager.setHealthState("draining");
      const h = await fetch(`${daemon.origin}/v1/health`);
      expect(h.status).toBe(503);
      expect(await h.json()).toEqual({ state: "draining" });

      const createDuringDrain = await fetch(`${daemon.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: "Bearer drain_secret_key",
          "content-type": "application/json",
          "idempotency-key": "drain-idem-1",
        },
        body: JSON.stringify({ ttlMs: 10_000 }),
      });
      expect(createDuringDrain.status).toBe(429);
      const body = (await createDuringDrain.json()) as { error: { code: string; reason?: string } };
      expect(body.error.code).toBe("capacity_refused");
      expect(body.error.reason).toBe("host_draining");
    } finally {
      await daemon.close();
    }
  });

  test("DaemonJournal enforces 0o700/0o600 perms and daemon aborts chunked >1MiB upload with 413", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "belljar-daemon-hardening-"));
    const privateDir = join(tmpRoot, "journal-dir");
    const dbPath = join(privateDir, "daemon.sqlite");
    const backend = createLocalHostBackend("node-cap-1", "boot-cap-1", {
      warmPoolSize: 0,
      maxConcurrent: 1,
    });
    const apiKey = "belljar_sk_daemon_chunked_test_1234";
    const daemon = startDaemon({
      nodeId: "node-cap-1",
      bootId: "boot-cap-1",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: backend,
      journalDbPath: dbPath,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "p-chunk" }],
    });

    try {
      // Verify journal dir is 0o700 and db/wal/shm files are 0o600
      expect(statSync(privateDir).mode & 0o777).toBe(0o700);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      for (const suffix of ["", "-wal", "-shm"]) {
        const p = `${dbPath}${suffix}`;
        if (existsSync(p)) {
          expect(statSync(p).mode & 0o777).toBe(0o600);
        }
      }

      // Send chunked >1 MiB upload WITHOUT Content-Length header -> aborted immediately with 413!
      const chunkedRes = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: daemon.port,
            path: "/v1/leases",
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "content-type": "application/json",
              "idempotency-key": "daemon-chunked-413",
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
        const chunk = "Z".repeat(64 * 1024);
        for (let i = 0; i < 20; i++) {
          if (req.destroyed) break;
          req.write(chunk);
        }
        if (!req.destroyed) req.end('"}');
      });
      expect(chunkedRes.status).toBe(413);
      expect(chunkedRes.body).toContain("payload_too_large");
    } finally {
      await daemon.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 20_000);

  test("single-flight CdpGateway construction prevents dual-owner fencing bypass and revocation leaks", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const backend = {
      provider,
      status: (id: string) => provider.getLeaseStatus(id),
      capacity: () => provider.getCapacity("node-sf-1", "boot-sf-1"),
      stopRefill: () => provider.stopRefill(),
      evictRetired: (older?: number, max?: number) => provider.evictRetiredLeases(older, max),
      close: () => provider.close(),
    };
    const apiKey = "belljar_sk_single_flight_gw_test";
    const daemon = startDaemon({
      nodeId: "node-sf-1",
      bootId: "boot-sf-1",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: backend,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "p-sf", allowLoopbackOrigins: [fixtureOrigin] }],
    });

    try {
      const createRes = await fetch(`${daemon.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "sf-gw-create",
        },
        body: JSON.stringify({ ttlMs: 30_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } }),
      });
      const created = (await createRes.json()) as CreateReply;
      let st = created.status;
      for (let i = 0; i < 12 && (!st.ready || !st.owner); i++) {
        const r = await fetch(
          `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}?waitMs=2000&include=owner`,
          { headers: { authorization: `Bearer ${apiKey}` } },
        );
        st = (await r.json()) as LeaseStatus;
      }
      expect(st.owner).toBeDefined();

      const attachRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${st.owner!.token}`,
            "if-match": formatGenerationEtag(st.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "attach", capability: "full" }),
        },
      );
      const attached = (await attachRes.json()) as ControlAttachReply;

      const issueRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${attached.grant.token}`,
            "if-match": formatGenerationEtag(st.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "issue", scope: "cdp_owner" }),
        },
      );
      expect(issueRes.status).toBe(201);
      const issued = (await issueRes.json()) as ControlIssueReply;
      const cdpToken = issued.grant.token;

      // Fire simultaneous getOrCreateCdpGateway calls (simulating concurrent WS upgrades + discovery)
      // on a brand-new grant -> MUST return the EXACT SAME gateway instance!
      const [g1, g2, g3] = await Promise.all([
        daemon.manager.access.getOrCreateCdpGateway(created.handle, cdpToken),
        daemon.manager.access.getOrCreateCdpGateway(created.handle, cdpToken),
        daemon.manager.access.getOrCreateCdpGateway(created.handle, cdpToken),
      ]);
      expect(g1.gateway).toBe(g2.gateway);
      expect(g2.gateway).toBe(g3.gateway);

      // Now open TWO simultaneous WS connections with the same cdp_owner grant -> single-owner fencing
      // MUST reject/close one of them, and revoking the grant MUST close the remaining active owner!
      const wsUrl = `ws://127.0.0.1:${daemon.port}/v1/leases/${encodeURIComponent(created.handle)}/cdp/ws`;
      const ws1 = new WebSocket(wsUrl, {
        headers: { authorization: `Bearer ${cdpToken}` },
      } as unknown as string[]);
      const ws2 = new WebSocket(wsUrl, {
        headers: { authorization: `Bearer ${cdpToken}` },
      } as unknown as string[]);

      const closedCodes: number[] = [];
      const ws1Closed = new Promise<number>((r) =>
        ws1.addEventListener("close", (ev) => {
          closedCodes.push(ev.code);
          r(ev.code);
        }),
      );
      const ws2Closed = new Promise<number>((r) =>
        ws2.addEventListener("close", (ev) => {
          closedCodes.push(ev.code);
          r(ev.code);
        }),
      );

      // Wait until at least one socket is rejected by single-owner fencing (within 2s)
      const firstClose = await Promise.race([
        ws1Closed,
        ws2Closed,
        new Promise<number>((r) => setTimeout(() => r(-1), 2_000)),
      ]);
      expect(firstClose).not.toBe(-1);

      // Revoke the grant -> MUST immediately close the remaining owner socket too!
      const revokeRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${attached.grant.token}`,
            "if-match": formatGenerationEtag(st.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "revoke", grantId: issued.grant.grantId }),
        },
      );
      expect(revokeRes.status).toBe(204);

      const [c1, c2] = await Promise.all([ws1Closed, ws2Closed]);
      expect(c1).toBeGreaterThanOrEqual(1000);
      expect(c2).toBeGreaterThanOrEqual(1000);
      expect(closedCodes).toContain(WS_CLOSE_CODES.SCOPE_OR_REVOKED);
    } finally {
      await daemon.close();
    }
  }, 25_000);

  test("closing op lane wakes and rejects all 3 queued waiters promptly with zero hang", async () => {
    const lane = new LeaseOpLane({ maxQueued: 8 });
    let releaseActive!: () => void;
    const activeStarted = new Promise<void>((resolveStarted) => {
      // stub runtime whose goto blocks until releaseActive()
      const fakeRuntime = {
        latestSnapshotId: 0,
        humanInteractionSeq: 0,
        isNetworkDomainEnabled: false,
        handoff: () => ({ state: "idle" as const, events: () => [] }),
        goto: async () => {
          resolveStarted();
          await new Promise<void>((r) => {
            releaseActive = r;
          });
          return {
            finalUrl: "http://127.0.0.1/",
            status: 200,
            navMs: 1,
            receipt: { outcome: "ok" as const, url: "http://127.0.0.1/" },
          };
        },
      };

      // Dispatch 1 active op + 3 queued ops
      const activePromise = lane.dispatch({
        runtime: fakeRuntime as never,
        generation: 1,
        grantId: "gr1",
        capability: "full",
        request: { op: "goto", args: { url: "http://127.0.0.1/0" } },
        assertAuthorized: () => {},
      });

      void activeStarted.then(async () => {
        const queued = [1, 2, 3].map((i) =>
          lane.dispatch({
            runtime: fakeRuntime as never,
            generation: 1,
            grantId: "gr1",
            capability: "full",
            request: { op: "goto", args: { url: `http://127.0.0.1/${i}` } },
            assertAuthorized: () => {},
          }),
        );

        // Close lane while active op is still running -> ALL 3 queued ops MUST reject immediately!
        lane.close();

        const results = await Promise.allSettled(queued);
        expect(results.length).toBe(3);
        for (const r of results) {
          expect(r.status).toBe("rejected");
          if (r.status === "rejected") {
            expect(String(r.reason)).toContain("lease_closed");
          }
        }
        releaseActive();
        await activePromise.catch(() => {});
      });
    });

    // Wait for test body above to finish cleanly within 2s (verifying queued waiters unblock on close)
    await Promise.race([
      activeStarted.then(() => new Promise((r) => setTimeout(r, 150))),
      new Promise((_, rej) => setTimeout(() => rej(new Error("Queued waiters hung!")), 2_000)),
    ]);
  });

  test("drain() joins suspended provider.acquire, reconciles retirement, 0 closed-DB errors & 0 pending journal rows", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "belljar-drain-join-"));
    const dbPath = join(tmpRoot, "journal.sqlite");

    let resolveAcquire!: (res: AcquireResult) => void;
    let acquireEntered!: () => void;
    const acquireStarted = new Promise<void>((r) => {
      acquireEntered = r;
    });
    const endedLeases: Array<{ leaseId: string; reason: string }> = [];
    let backendClosed = false;

    const customBackend: HostBackend = {
      provider: {
        acquire: async () => {
          acquireEntered();
          return new Promise<AcquireResult>((resolve) => {
            resolveAcquire = resolve;
          });
        },
        ready: async () => {
          throw new Error("should not be called during drain");
        },
        openControl: async () => {
          throw new Error("should not be called during drain");
        },
        end: async (leaseId, generation, reason) => {
          endedLeases.push({ leaseId, reason });
          const now = Date.now();
          return {
            leaseId,
            generation,
            reason,
            outcome: "ok",
            revokedAtMs: now,
            reapedAtMs: now,
            idempotentReplay: false,
          };
        },
      },
      status: () => undefined,
      capacity: () => ({
        nodeId: "node-drain-join",
        bootId: "boot-drain-join",
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "sha256:test",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 0,
        activeSlots: 0,
        maxActiveSlots: 2,
        freeMemoryMiB: 2048,
        freeCores: 2,
        coldCost: { memoryMiB: 256, cores: 0.5 },
        warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
      }),
      stopRefill: () => {},
      close: async () => {
        backendClosed = true;
      },
    };

    const apiKey = "belljar_sk_drain_join_test";
    const daemon = startDaemon({
      nodeId: "node-drain-join",
      bootId: "boot-drain-join",
      hostname: "127.0.0.1",
      port: 0,
      customBackend,
      journalDbPath: dbPath,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "p-drain-join" }],
    });

    try {
      // Fire POST /v1/leases which suspends inside provider.acquire
      const createPromise = fetch(`${daemon.origin}/v1/leases?waitMs=100`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "drain-join-suspended-create",
        },
        body: JSON.stringify({ ttlMs: 15_000 }),
      });

      await acquireStarted;

      // Start drain(500) while acquire is suspended so it joins within grace!
      const drainPromise = daemon.drain(500);
      await new Promise((r) => setTimeout(r, 50));
      // Backend MUST NOT be closed yet while acquire is in flight!
      expect(backendClosed).toBe(false);

      // Now release acquire -> daemon must bindAccepted on open journal AND drain must retire it cleanly!
      const now = Date.now();
      const acquiredLease: PendingLease = {
        ok: true,
        leaseId: "lease_in_flight_reconcile_1",
        requestId: "req-drain-join",
        principalId: "p-drain-join",
        generation: 1,
        state: "allocated",
        acquiredAtMs: now,
        deadlineMs: now + 15_000,
      };
      resolveAcquire(acquiredLease);

      const createRes = await createPromise;
      // Should succeed (202) without any 500 closed-DB error!
      expect([201, 202]).toContain(createRes.status);

      await drainPromise;
      expect(backendClosed).toBe(true);
      expect(endedLeases).toEqual([{ leaseId: "lease_in_flight_reconcile_1", reason: "pool_shutdown" }]);

      // Reopen SQLite journal and verify 0 dangling 'pending' rows AND retirement recorded!
      const db = new Database(dbPath, { readonly: true });
      try {
        const pendingCnt = db
          .query("SELECT COUNT(*) AS cnt FROM create_intents WHERE status = 'pending'")
          .get() as { cnt: number };
        expect(pendingCnt.cnt).toBe(0);
        const leaseRow = db
          .query("SELECT state, retirement_json FROM lease_index WHERE lease_id = ?")
          .get("lease_in_flight_reconcile_1") as { state: string; retirement_json: string | null } | null;
        expect(leaseRow?.state).toBe("retired");
        expect(leaseRow?.retirement_json).toBeTruthy();
      } finally {
        db.close();
      }
    } finally {
      await daemon.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);

  test("transient backend end() failure clears deletingPromise so subsequent DELETE retry succeeds", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    let failNextEnd = true;
    const wrappedProvider = {
      acquire: provider.acquire.bind(provider),
      ready: provider.ready.bind(provider),
      openControl: provider.openControl.bind(provider),
      end: async (leaseId: string, generation: number, reason: Parameters<typeof provider.end>[2]) => {
        if (failNextEnd) {
          failNextEnd = false;
          throw new Error("transient_backend_end_error");
        }
        return provider.end(leaseId, generation, reason);
      },
    };
    const backend: HostBackend = {
      provider: wrappedProvider,
      status: (id: string) => provider.getLeaseStatus(id),
      capacity: () => provider.getCapacity("node-retry-delete", "boot-retry-delete"),
      stopRefill: () => provider.stopRefill(),
      evictRetired: (older?: number, max?: number) => provider.evictRetiredLeases(older, max),
      close: () => provider.close(),
    };
    const apiKey = "belljar_sk_retry_delete_test";
    const daemon = startDaemon({
      nodeId: "node-retry-delete",
      bootId: "boot-retry-delete",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: backend,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "p-retry-del" }],
    });

    try {
      const createRes = await fetch(`${daemon.origin}/v1/leases?waitMs=1000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "retry-delete-create",
        },
        body: JSON.stringify({ ttlMs: 30_000 }),
      });
      const created = (await createRes.json()) as CreateReply;
      let st = created.status;
      for (let i = 0; i < 12 && !st.ready; i++) {
        const r = await fetch(
          `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}?waitMs=2000`,
          {
            headers: { authorization: `Bearer ${apiKey}` },
          },
        );
        st = (await r.json()) as LeaseStatus;
      }
      expect(st.ready).toBeDefined();

      // First DELETE hits transient backend end() error -> 503
      const del1 = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}?reason=completed`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "if-match": formatGenerationEtag(st.generation),
          },
        },
      );
      expect(del1.status).toBe(503);

      // Second DELETE MUST retry backend.provider.end() (NOT replay the poisoned rejection!) and succeed 200!
      const del2 = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}?reason=completed`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "if-match": formatGenerationEtag(st.generation),
          },
        },
      );
      expect(del2.status).toBe(200);
      const receipt = (await del2.json()) as RetirementReceipt;
      expect(receipt.leaseId).toBe(created.acquired.leaseId);
      expect(receipt.reason).toBe("completed");
    } finally {
      await daemon.close();
    }
  }, 25_000);

  test("same-key replay arriving after drain() begins reconciles existing/in-flight reservation instead of returning 429", async () => {
    let resolveAcquire!: (res: AcquireResult) => void;
    let acquireEntered!: () => void;
    const acquireStarted = new Promise<void>((r) => {
      acquireEntered = r;
    });
    const leasesById = new Map<string, PendingLease>();

    const customBackend: HostBackend = {
      provider: {
        acquire: async () => {
          acquireEntered();
          return new Promise<AcquireResult>((resolve) => {
            resolveAcquire = resolve;
          });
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
      status: (id) => {
        const l = leasesById.get(id);
        if (!l) return undefined;
        return { leaseId: id, generation: l.generation, state: l.state, deadlineMs: l.deadlineMs };
      },
      capacity: () => ({
        nodeId: "node-drain-replay",
        bootId: "boot-drain-replay",
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "sha256:test",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 0,
        activeSlots: 0,
        maxActiveSlots: 2,
        freeMemoryMiB: 2048,
        freeCores: 2,
        coldCost: { memoryMiB: 256, cores: 0.5 },
        warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
      }),
      stopRefill: () => {},
      close: async () => {},
    };

    const apiKey = "belljar_sk_drain_replay_test";
    const daemon = startDaemon({
      nodeId: "node-drain-replay",
      bootId: "boot-drain-replay",
      hostname: "127.0.0.1",
      port: 0,
      customBackend,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "p-drain-replay" }],
    });

    try {
      const payload = JSON.stringify({ ttlMs: 15_000 });
      const firstCreate = fetch(`${daemon.origin}/v1/leases?waitMs=50`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "drain-replay-key",
        },
        body: payload,
      });

      await acquireStarted;

      // Start drain(1000) while firstCreate is in-flight
      const drainPromise = daemon.drain(1_000);

      // Brand-new unseen create during drain MUST still get 429 host_draining
      const unseenCreate = await fetch(`${daemon.origin}/v1/leases?waitMs=50`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "drain-replay-unseen-new-key",
        },
        body: payload,
      });
      expect(unseenCreate.status).toBe(429);

      // Same-key replay arriving AFTER drain() began MUST wait/reconcile and NEVER return 429!
      const replayDuringDrain = fetch(`${daemon.origin}/v1/leases?waitMs=50`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "drain-replay-key",
        },
        body: payload,
      });

      await new Promise((r) => setTimeout(r, 30));
      const now = Date.now();
      const acquiredLease: PendingLease = {
        ok: true,
        leaseId: "lease_drain_reconciled",
        requestId: "req-drain-replay",
        principalId: "p-drain-replay",
        generation: 1,
        state: "allocated",
        acquiredAtMs: now,
        deadlineMs: now + 15_000,
      };
      leasesById.set(acquiredLease.leaseId, acquiredLease);
      resolveAcquire(acquiredLease);

      const [res1, resReplay] = await Promise.all([firstCreate, replayDuringDrain]);
      expect([201, 202]).toContain(res1.status);
      expect([201, 202]).toContain(resReplay.status);
      expect(resReplay.status).not.toBe(429);
      const replayBody = (await resReplay.json()) as CreateReply;
      expect(replayBody.acquired.leaseId).toBe("lease_drain_reconciled");

      await drainPromise;
    } finally {
      await daemon.close();
    }
  }, 15_000);

  test("unexpected backend acquire() exception returns 503 (not 429) on initial call and replay", async () => {
    let calls = 0;
    const customBackend: HostBackend = {
      provider: {
        acquire: async () => {
          calls += 1;
          throw new Error("ambiguous_backend_crash_after_partial_alloc");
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
        nodeId: "node-uncertain-acquire",
        bootId: "boot-uncertain-acquire",
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "sha256:test",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 0,
        activeSlots: 0,
        maxActiveSlots: 2,
        freeMemoryMiB: 2048,
        freeCores: 2,
        coldCost: { memoryMiB: 256, cores: 0.5 },
        warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
      }),
      stopRefill: () => {},
      close: async () => {},
    };

    const apiKey = "belljar_sk_uncertain_acquire_test";
    const daemon = startDaemon({
      nodeId: "node-uncertain-acquire",
      bootId: "boot-uncertain-acquire",
      hostname: "127.0.0.1",
      port: 0,
      customBackend,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "p-uncertain" }],
    });

    try {
      const headers = {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "idempotency-key": "uncertain-acquire-key",
      };
      const r1 = await fetch(`${daemon.origin}/v1/leases?waitMs=50`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ttlMs: 15_000 }),
      });
      expect(r1.status).toBe(503);
      expect(calls).toBe(1);

      const r2 = await fetch(`${daemon.origin}/v1/leases?waitMs=50`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ttlMs: 15_000 }),
      });
      expect(r2.status).toBe(503);
      expect(calls).toBe(1);
    } finally {
      await daemon.close();
    }
  });

  test("DaemonJournal preserves 0o755 on an existing parent directory while enforcing 0o600 on DB", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "belljar-journal-perms-"));
    const sharedDir = join(tmpRoot, "shared-755");
    mkdirSync(sharedDir, { recursive: true });
    chmodSync(sharedDir, 0o755);
    expect(statSync(sharedDir).mode & 0o777).toBe(0o755);

    const dbPath = join(sharedDir, "daemon.sqlite");
    const journal = new DaemonJournal({ dbPath, bootId: "boot-journal-perms" });
    try {
      expect(statSync(sharedDir).mode & 0o777).toBe(0o755);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    } finally {
      journal.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("hung provider.acquire never blocks drain(100) beyond graceMs and late settlement produces zero unhandled rejections", async () => {
    let resolveHungAcquire!: (res: AcquireResult) => void;
    let acquireEntered!: () => void;
    const acquireStarted = new Promise<void>((r) => {
      acquireEntered = r;
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const customBackend: HostBackend = {
      provider: {
        acquire: async () => {
          acquireEntered();
          return new Promise<AcquireResult>((resolve) => {
            resolveHungAcquire = resolve;
          });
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
        nodeId: "node-bounded-drain",
        bootId: "boot-bounded-drain",
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "sha256:test",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 0,
        activeSlots: 0,
        maxActiveSlots: 2,
        freeMemoryMiB: 2048,
        freeCores: 2,
        coldCost: { memoryMiB: 256, cores: 0.5 },
        warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
      }),
      stopRefill: () => {},
      close: async () => {},
    };

    const apiKey = "belljar_sk_bounded_drain_test";
    const daemon = startDaemon({
      nodeId: "node-bounded-drain",
      bootId: "boot-bounded-drain",
      hostname: "127.0.0.1",
      port: 0,
      customBackend,
      apiKeys: [{ keyId: "k1", key: apiKey, principalId: "p-hung" }],
    });

    try {
      const hungReq = fetch(`${daemon.origin}/v1/leases?waitMs=50`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "bounded-drain-hung-key",
        },
        body: JSON.stringify({ ttlMs: 15_000 }),
      }).catch(() => undefined);

      await acquireStarted;

      const t0 = performance.now();
      await daemon.drain(100);
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(500);

      // Even if the hung acquire resolves AFTER drain() closed SQLite, zero unhandled rejections occur!
      const now = Date.now();
      resolveHungAcquire({
        ok: true,
        leaseId: "lease_late_after_drain",
        requestId: "req-late",
        principalId: "p-hung",
        generation: 1,
        state: "allocated",
        acquiredAtMs: now,
        deadlineMs: now + 15_000,
      });
      await hungReq;
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await daemon.close();
    }
  }, 15_000);

  test("interact-only token is rejected (403) from minting cdp_owner while full/eval-capable token succeeds", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    const backend: HostBackend = {
      provider,
      status: (id: string) => provider.getLeaseStatus(id),
      capacity: () => provider.getCapacity("node-cap-guard", "boot-cap-guard"),
      stopRefill: () => provider.stopRefill(),
      evictRetired: (older?: number, max?: number) => provider.evictRetiredLeases(older, max),
      close: () => provider.close(),
    };

    const interactApiKey = "belljar_sk_interact_ceiling_only";
    const fullApiKey = "belljar_sk_full_eval_capable";

    const daemon = startDaemon({
      nodeId: "node-cap-guard",
      bootId: "boot-cap-guard",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: backend,
      apiKeys: [
        {
          keyId: "key-interact",
          key: interactApiKey,
          principalId: "tenant-interact",
          capabilityCeiling: "interact",
          allowLoopbackOrigins: [fixtureOrigin],
        },
        {
          keyId: "key-full",
          key: fullApiKey,
          principalId: "tenant-full",
          capabilityCeiling: "full",
          allowLoopbackOrigins: [fixtureOrigin],
        },
      ],
    });

    try {
      const waitReady = async (
        handle: string,
        apiKey: string,
        initial: LeaseStatus,
      ): Promise<LeaseStatus> => {
        let st = initial;
        for (let i = 0; i < 15 && (!st.ready || !st.owner); i++) {
          const r = await fetch(
            `${daemon.origin}/v1/leases/${encodeURIComponent(handle)}?waitMs=2000&include=owner`,
            { headers: { authorization: `Bearer ${apiKey}` } },
          );
          st = (await r.json()) as LeaseStatus;
        }
        return st;
      };

      // 1. Lease created with interact-only API key -> cannot mint cdp_owner (403), CAN mint cdp_observer (201)
      const createInteract = await fetch(`${daemon.origin}/v1/leases?waitMs=2000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${interactApiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-cap-interact",
        },
        body: JSON.stringify({ ttlMs: 30_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } }),
      });
      expect([201, 202]).toContain(createInteract.status);
      const createdInteract = (await createInteract.json()) as CreateReply;
      const interactStatus = await waitReady(createdInteract.handle, interactApiKey, createdInteract.status);
      expect(interactStatus.ready).toBeDefined();
      expect(interactStatus.owner).toBeDefined();

      const attachInteract = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(createdInteract.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${interactStatus.owner!.token}`,
            "if-match": formatGenerationEtag(interactStatus.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "attach", capability: "interact" }),
        },
      );
      expect(attachInteract.status).toBe(200);
      const interactSession = (await attachInteract.json()) as ControlAttachReply;

      const issueOwnerDenied = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(createdInteract.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${interactSession.grant.token}`,
            "if-match": formatGenerationEtag(interactStatus.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "issue", scope: "cdp_owner" }),
        },
      );
      expect(issueOwnerDenied.status).toBe(403);
      const deniedBody = (await issueOwnerDenied.json()) as { error: { code: string; reason: string } };
      expect(deniedBody.error.code).toBe("forbidden");
      expect(deniedBody.error.reason).toBe("capability_requires_full");

      const issueObserverAllowed = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(createdInteract.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${interactSession.grant.token}`,
            "if-match": formatGenerationEtag(interactStatus.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "issue", scope: "cdp_observer" }),
        },
      );
      expect(issueObserverAllowed.status).toBe(201);

      // 2. Lease created with full (eval-capable) API key -> minting cdp_owner succeeds (201)
      const createFull = await fetch(`${daemon.origin}/v1/leases?waitMs=2000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fullApiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-cap-full",
        },
        body: JSON.stringify({ ttlMs: 30_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } }),
      });
      expect([201, 202]).toContain(createFull.status);
      const createdFull = (await createFull.json()) as CreateReply;
      const fullStatus = await waitReady(createdFull.handle, fullApiKey, createdFull.status);
      expect(fullStatus.ready).toBeDefined();
      expect(fullStatus.owner).toBeDefined();

      const attachFull = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(createdFull.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fullStatus.owner!.token}`,
            "if-match": formatGenerationEtag(fullStatus.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "attach", capability: "full" }),
        },
      );
      expect(attachFull.status).toBe(200);
      const fullSession = (await attachFull.json()) as ControlAttachReply;

      const issueOwnerAllowed = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(createdFull.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fullSession.grant.token}`,
            "if-match": formatGenerationEtag(fullStatus.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "issue", scope: "cdp_owner" }),
        },
      );
      expect(issueOwnerAllowed.status).toBe(201);
      const issuedOwner = (await issueOwnerAllowed.json()) as ControlIssueReply;
      expect(issuedOwner.grant.scope).toBe("cdp_owner");
      expect(issuedOwner.grant.capability).toBe("full");
    } finally {
      await daemon.close();
    }
  }, 30_000);

  test("parseDaemonCliArgs keeps loopback egress disabled by default even on --host 127.0.0.1 and requires explicit opt-in", () => {
    const defaultLocal = parseDaemonCliArgs(["--host", "127.0.0.1", "--port", "8790"], {});
    expect(defaultLocal.ok).toBe(true);
    if (defaultLocal.ok) {
      expect(defaultLocal.config.allowAnyLoopback).toBe(false);
    }

    const explicitFlag = parseDaemonCliArgs(["--host", "127.0.0.1", "--allow-loopback-egress"], {});
    expect(explicitFlag.ok).toBe(true);
    if (explicitFlag.ok) {
      expect(explicitFlag.config.allowAnyLoopback).toBe(true);
    }

    const explicitEnv = parseDaemonCliArgs(["--host", "127.0.0.1"], {
      BELLJAR_DAEMON_ALLOW_LOOPBACK_EGRESS: "1",
    });
    expect(explicitEnv.ok).toBe(true);
    if (explicitEnv.ok) {
      expect(explicitEnv.config.allowAnyLoopback).toBe(true);
    }
  });

  test("daemon main fails fast without an API key when stderr is not a TTY", () => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith("BELLJAR_")) env[k] = v;
    }
    const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/main.ts"), "--port", "0"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain(
      "Set BELLJAR_DAEMON_API_KEY, pass --api-key-file <path>, or pass --ephemeral-dev-key.",
    );
    const parsed = parseDaemonCliArgs(["--ephemeral-dev-key"], {});
    expect(parsed.ok && parsed.config.ephemeralDevKey).toBe(true);
  });

  test("mapRuntimeErrorToHttp classifies CdpConnectionClosedError via instanceof and never maps unrelated 'closed' errors to 410", () => {
    const cdpClosed = mapRuntimeErrorToHttp(new CdpConnectionClosedError("transport_closed"));
    expect(cdpClosed.status).toBe(410);
    expect(cdpClosed.code).toBe("lease_expired");
    expect(cdpClosed.reason).toBe("cdp_connection_closed");

    const leaseExpired = mapRuntimeErrorToHttp(new LeaseExpiredError("lease-1", Date.now()));
    expect(leaseExpired.status).toBe(410);
    expect(leaseExpired.code).toBe("lease_expired");

    const staleGen = mapRuntimeErrorToHttp(new StaleGenerationError("lease-1", 1, 2));
    expect(staleGen.status).toBe(409);
    expect(staleGen.code).toBe("stale_generation");

    const authErr = mapRuntimeErrorToHttp(new ControlAuthError("token_revoked", "lease-1"));
    expect(authErr.status).toBe(403);
    expect(authErr.code).toBe("forbidden");

    const unknownAfterDispatch = mapRuntimeErrorToHttp(
      new ActionUnknownAfterDispatchError("click", "act-1", "transport ended"),
    );
    expect(unknownAfterDispatch.status).toBe(503);
    expect(unknownAfterDispatch.code).toBe("action_unknown_after_dispatch");

    for (const msg of [
      "Modal dialog is closed",
      "Element is not active",
      "Invitation revoked by admin",
      "Cache entry reaped",
    ]) {
      const mapped = mapRuntimeErrorToHttp(new Error(msg));
      expect(mapped.status).toBe(500);
      expect(mapped.code).toBe("internal_error");
    }
  });

  test("daemon CDP WebSocket gives 2x frame headroom so oversized frames close cleanly with BACKPRESSURE", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const backend = {
      provider,
      status: (id: string) => provider.getLeaseStatus(id),
      capacity: () => provider.getCapacity("node-ws-cap", "boot-ws-cap"),
      stopRefill: () => provider.stopRefill(),
      evictRetired: (older?: number, max?: number) => provider.evictRetiredLeases(older, max),
      close: () => provider.close(),
    };

    const apiKey = "belljar_sk_ws_headroom_secret_123456";
    const daemon = startDaemon({
      nodeId: "node-ws-cap",
      bootId: "boot-ws-cap",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: backend,
      apiKeys: [
        {
          keyId: "key-ws-cap",
          key: apiKey,
          principalId: "tenant-ws-cap",
          allowLoopbackOrigins: [fixtureOrigin],
        },
      ],
    });

    try {
      const createRes = await fetch(`${daemon.origin}/v1/leases?waitMs=2000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "idem-ws-headroom",
        },
        body: JSON.stringify({ ttlMs: 30_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } }),
      });
      expect([201, 202]).toContain(createRes.status);
      const created = (await createRes.json()) as CreateReply;
      let st = created.status;
      for (let i = 0; i < 15 && (!st.ready || !st.owner); i++) {
        const r = await fetch(
          `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}?waitMs=2000&include=owner`,
          { headers: { authorization: `Bearer ${apiKey}` } },
        );
        st = (await r.json()) as LeaseStatus;
      }
      expect(st.owner).toBeDefined();

      const attachRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${st.owner!.token}`,
            "if-match": formatGenerationEtag(st.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "attach", capability: "full" }),
        },
      );
      expect(attachRes.status).toBe(200);
      const attached = (await attachRes.json()) as ControlAttachReply;

      const issueRes = await fetch(
        `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}/control`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${attached.grant.token}`,
            "if-match": formatGenerationEtag(st.generation),
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "issue", scope: "cdp_owner" }),
        },
      );
      expect(issueRes.status).toBe(201);
      const issued = (await issueRes.json()) as ControlIssueReply;

      const wsUrl = `ws://127.0.0.1:${daemon.port}/v1/leases/${encodeURIComponent(created.handle)}/cdp/ws`;
      const ws = new WebSocket(wsUrl, {
        headers: { authorization: `Bearer ${issued.grant.token}` },
      } as unknown as string[]);

      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", (err) => reject(err), { once: true });
      });

      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
      });

      // Exceeds the gateway's MAX_CDP_FRAME_BYTES while fitting inside Bun's 2x maxPayloadLength headroom.
      ws.send("x".repeat(WIRE_LIMITS.MAX_CDP_FRAME_BYTES + 1));
      const closeEvt = await closed;
      expect(closeEvt.code).toBe(WS_CLOSE_CODES.BACKPRESSURE);
      expect(closeEvt.reason).toBe("frame_too_large");
    } finally {
      await daemon.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  }, 30_000);

  test("host admission defaults to real os.totalmem()/cores, honors overrides, and refuses over-admission", async () => {
    const realMemoryMiB = Math.floor(totalmem() / (1024 * 1024));
    const realCores = Math.max(1, availableParallelism());

    expect(resolveHostAdmission({}, {})).toMatchObject({
      hostMemoryMiB: realMemoryMiB,
      hostPhysicalCores: realCores,
    });
    expect(
      resolveHostAdmission({}, { BELLJAR_DAEMON_HOST_MEMORY_MIB: "15360", BELLJAR_DAEMON_HOST_CORES: "8" }),
    ).toMatchObject({ hostMemoryMiB: 15_360, hostPhysicalCores: 8 });
    expect(
      resolveHostAdmission(
        { hostMemoryMiB: 4_096 },
        { BELLJAR_DAEMON_HOST_MEMORY_MIB: "15360", BELLJAR_DAEMON_HOST_CORES: "x" },
      ),
    ).toMatchObject({ hostMemoryMiB: 4_096, hostPhysicalCores: realCores });

    // 4 GiB host, 20% reserve, 1229 MiB per active lease: exactly 2 fit, the 3rd is refused on memory.
    const small = new HostAdmissionController(
      resolveHostAdmission({ hostMemoryMiB: 4_096, hostPhysicalCores: 64 }, {}),
    );
    expect(small.tryAdmitActive("a").admitted).toBe(true);
    expect(small.tryAdmitActive("b").admitted).toBe(true);
    expect(small.tryAdmitActive("c")).toMatchObject({ admitted: false, reason: "host_memory_ceiling" });

    const capKey = "belljar_cap_host_sizing_reader_123456";
    const readCapacity = async (origin: string): Promise<DaemonCapacity> => {
      const res = await fetch(`${origin}/v1/capacity`, { headers: { authorization: `Bearer ${capKey}` } });
      expect(res.status).toBe(200);
      return (await res.json()) as DaemonCapacity;
    };
    const common = {
      hostname: "127.0.0.1",
      port: 0,
      apiKeys: [{ keyId: "k", key: "belljar_sk_host_sizing_secret_123456", principalId: "tenant-host" }],
      capacityReaderKeys: [capKey],
    };

    const real = startDaemon({ ...common, localProviderOptions: { warmPoolSize: 0, maxConcurrent: 64 } });
    try {
      const cap = await readCapacity(real.origin);
      expect(cap.host).toMatchObject({ memoryMiB: realMemoryMiB, physicalCores: realCores });
      expect(cap.host?.usableMemoryMiB).toBe(Math.floor(realMemoryMiB * 0.8));
      expect(cap.freeMemoryMiB).toBeLessThanOrEqual(realMemoryMiB);
    } finally {
      await real.close();
    }

    const pinned = startDaemon({
      ...common,
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 64 },
      admission: { hostMemoryMiB: 4_096, hostPhysicalCores: 2 },
    });
    try {
      const cap = await readCapacity(pinned.origin);
      expect(cap.host).toEqual({
        memoryMiB: 4_096,
        physicalCores: 2,
        usableMemoryMiB: 3_276,
        usableCores: 1.4,
      });
      expect(cap.freeMemoryMiB).toBeCloseTo(3_276.8, 1);
    } finally {
      await pinned.close();
    }
  });
});
