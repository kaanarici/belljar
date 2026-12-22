// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome FleetRouter tests for `/v1/leases/:handle/traces*` live forwarding, header preservation,
// post-close ArtifactStore fallback (404/410/503/purged intent), cross-tenant isolation, and malformed IDs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  MemoryArtifactStore,
  ROUTER_PRINCIPAL_HEADER,
  verifyRouterPrincipalAssertion,
} from "@belljar/contracts";
import {
  type ArchivedTracesIndex,
  decodeTracePubKeyHeader,
  encodeTracePubKeyHeader,
  leaseTraceFileKey,
  leaseTraceIndexKey,
  TRACE_CONTENT_TYPE,
  TRACE_PUBKEY_HEADER,
  TRACE_SHA256_HEADER,
  traceFileResponse,
} from "@belljar/contracts/traces";
import {
  isLeaseArchivedRead,
  isLeaseTraceRead,
  serveArchivedLeaseArtifact,
  serveArchivedLeaseTraces,
} from "../src/artifact-routes.ts";
import { createFleetRouterServer } from "../src/router.ts";

const KEY_A = "belljar_sk_fleet_traces_a_0123456789";
const KEY_B = "belljar_sk_fleet_traces_b_0123456789";
const NODE_SERVICE_TOKEN = "fleet-traces-node-service-token-0123456789";
const GRANT_A = "belljar_g1_fleet_traces_live_grant_token";
const TRACE_ID = "trace-01";
const TRACE_BODY = '{"kind":"header","traceId":"trace-01"}\n{"kind":"exchange","seq":1}\n';
const TRACE_BYTES = new TextEncoder().encode(TRACE_BODY);
const TRACE_SHA = createHash("sha256").update(TRACE_BYTES).digest("hex");
const { publicKey } = generateKeyPairSync("ed25519");
const PUBLIC_KEY_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const ENCODED_PUBKEY = encodeTracePubKeyHeader(PUBLIC_KEY_PEM);

interface RecordedDaemonCall {
  method: string;
  path: string;
  ifMatch: string | null;
  authorization: string | null;
  principal: string | null;
  body: string;
}

describe("Phase 4A FleetRouter trace forwarding and post-close archive fallback (no Chrome)", () => {
  const store = new MemoryArtifactStore();
  const daemonCalls: RecordedDaemonCall[] = [];
  let live: ReturnType<typeof Bun.serve>;
  let deadPort = 0;
  let router: ReturnType<typeof createFleetRouterServer>;

  async function seedArchive(principalId: string, leaseId: string, traceId = TRACE_ID) {
    const index: ArchivedTracesIndex = {
      leaseId,
      traces: [
        {
          traceId,
          sha256: TRACE_SHA,
          bytes: TRACE_BYTES.byteLength,
          entryCount: 2,
          publicKeyPem: PUBLIC_KEY_PEM,
          droppedExchanges: 0,
          droppedEntries: 0,
          startedAtMs: 1_000,
          stoppedAtMs: 2_000,
          archivedAtMs: 2_001,
        },
      ],
    };
    await store.put(
      leaseTraceIndexKey(principalId, leaseId),
      new TextEncoder().encode(JSON.stringify(index)),
      { contentType: "application/json" },
    );
    await store.put(leaseTraceFileKey(principalId, leaseId, traceId), TRACE_BYTES, {
      contentType: TRACE_CONTENT_TYPE,
    });
  }

  beforeAll(async () => {
    live = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname;
        const body = req.method === "POST" ? await req.text() : "";
        const asserted = verifyRouterPrincipalAssertion(
          NODE_SERVICE_TOKEN,
          req.headers.get(ROUTER_PRINCIPAL_HEADER),
        );
        // The router checks capacity whenever it likes; only lease calls are under test.
        if (path.startsWith("/v1/leases/"))
          daemonCalls.push({
            method: req.method,
            path,
            ifMatch: req.headers.get("if-match"),
            authorization: req.headers.get("authorization"),
            principal: asserted?.principalId ?? null,
            body,
          });

        // Live lease owned by tenant-a (or authorized by GRANT_A).
        if (path.startsWith("/v1/leases/lease-live/traces")) {
          const authz = req.headers.get("authorization");
          const principal = asserted?.principalId ?? null;
          const isGrant = authz === `Bearer ${GRANT_A}`;
          if (!isGrant && principal !== "tenant-a") {
            return Response.json(
              { error: { code: "not_found", reason: "lease_not_found" } },
              { status: 404 },
            );
          }
          if (req.method === "POST" && path === "/v1/leases/lease-live/traces/start") {
            if (!isGrant) {
              return Response.json(
                { error: { code: "unauthorized", reason: "invalid_grant" } },
                { status: 401 },
              );
            }
            if (req.headers.get("if-match") !== '"3"') {
              return Response.json(
                { error: { code: "stale_generation", reason: "generation_mismatch" } },
                { status: 409 },
              );
            }
            const parsed = body
              ? (JSON.parse(body) as { traceId?: string; recordCredentialedGets?: boolean })
              : {};
            return Response.json(
              {
                traceId: parsed.traceId ?? TRACE_ID,
                active: true,
                startedAtMs: 1_000,
                recordCredentialedGets: Boolean(parsed.recordCredentialedGets),
              },
              { status: 201 },
            );
          }
          if (req.method === "POST" && path === "/v1/leases/lease-live/traces/stop") {
            if (req.headers.get("if-match") !== '"3"') {
              return Response.json(
                { error: { code: "stale_generation", reason: "generation_mismatch" } },
                { status: 409 },
              );
            }
            return Response.json({
              traceId: TRACE_ID,
              sha256: TRACE_SHA,
              bytes: TRACE_BYTES.byteLength,
              entryCount: 2,
              publicKeyPem: PUBLIC_KEY_PEM,
              droppedExchanges: 0,
              droppedEntries: 0,
              startedAtMs: 1_000,
              stoppedAtMs: 2_000,
              archived: false,
            });
          }
          if (req.method === "GET" && path === "/v1/leases/lease-live/traces") {
            return Response.json({
              traces: [
                {
                  traceId: TRACE_ID,
                  sha256: TRACE_SHA,
                  bytes: TRACE_BYTES.byteLength,
                  entryCount: 2,
                  publicKeyPem: PUBLIC_KEY_PEM,
                  droppedExchanges: 0,
                  droppedEntries: 0,
                  startedAtMs: 1_000,
                  stoppedAtMs: 2_000,
                  archived: false,
                },
              ],
            });
          }
          if (req.method === "GET" && path === `/v1/leases/lease-live/traces/${TRACE_ID}`) {
            return traceFileResponse(
              TRACE_BYTES,
              {
                traceId: TRACE_ID,
                bytes: TRACE_BYTES.byteLength,
                sha256: TRACE_SHA,
                publicKeyPem: PUBLIC_KEY_PEM,
              },
              "daemon-req-1",
            );
          }
          if (req.method === "GET" && path.startsWith("/v1/leases/lease-live/traces/")) {
            try {
              decodeURIComponent(path.slice("/v1/leases/lease-live/traces/".length));
            } catch {
              return Response.json(
                { error: { code: "bad_request", reason: "invalid_trace_id" } },
                { status: 400 },
              );
            }
            return Response.json(
              { error: { code: "not_found", reason: "trace_not_found" } },
              { status: 404 },
            );
          }
        }

        // Retired lease returning 410 Gone.
        if (path.startsWith("/v1/leases/lease-410/")) {
          return Response.json(
            { error: { code: "lease_expired", reason: "lease_expired" } },
            { status: 410 },
          );
        }

        // Daemon explicitly returning 503 Service Unavailable.
        if (path.startsWith("/v1/leases/lease-503/")) {
          return Response.json(
            { error: { code: "service_unavailable", reason: "daemon_draining" } },
            { status: 503 },
          );
        }

        // Everything else: lease no longer present on daemon (404 lease_not_found).
        return Response.json({ error: { code: "not_found", reason: "lease_not_found" } }, { status: 404 });
      },
    });

    const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    deadPort = dead.port ?? 0;
    dead.stop(true);

    router = createFleetRouterServer({
      nodes: [
        { nodeId: "node-live", origin: `http://127.0.0.1:${live.port}`, capacityKey: "cap" },
        { nodeId: "node-dead", origin: `http://127.0.0.1:${deadPort}`, capacityKey: "cap" },
      ],
      keyring: { activeKid: "k1", keys: { k1: "fleet-traces-route-signing-secret-material" } },
      intentsDbPath: ":memory:",
      intentStoreOptions: { intentTtlMs: 500, allowShortTestTtl: true },
      authTokens: [
        { key: KEY_A, tenantId: "tenant-a", keyId: "a" },
        { key: KEY_B, tenantId: "tenant-b", keyId: "b" },
      ],
      nodeServiceToken: NODE_SERVICE_TOKEN,
      pollIntervalMs: 60_000,
      artifactStore: store,
    });

    for (const leaseId of ["lease-closed", "lease-410", "lease-503", "lease-dead", "lease-purged"]) {
      await seedArchive("tenant-a", leaseId);
    }
  });

  afterAll(async () => {
    await router?.close();
    live?.stop(true);
  });

  const handle = (nodeId: string, leaseId: string) =>
    router.router.directoryHandle(nodeId, "boot-1", leaseId, Date.now() + 60_000);

  const reqRouter = (path: string, token: string | null, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (token !== null) headers.set("authorization", `Bearer ${token}`);
    return fetch(`${router.origin}${path}`, { ...init, headers });
  };

  test("route matchers and direct archived trace helpers handle downloads, traces, and malformed IDs", async () => {
    expect(isLeaseTraceRead("GET", "/traces")).toBe(true);
    expect(isLeaseTraceRead("GET", "/traces/trace-01")).toBe(true);
    expect(isLeaseTraceRead("POST", "/traces/start")).toBe(false);
    expect(isLeaseTraceRead("GET", "/traces/a/b")).toBe(false);
    expect(isLeaseArchivedRead("GET", "/downloads")).toBe(true);
    expect(isLeaseArchivedRead("GET", "/downloads/file.pdf")).toBe(true);
    expect(isLeaseArchivedRead("GET", "/traces")).toBe(true);
    expect(isLeaseArchivedRead("GET", "/traces/trace-01")).toBe(true);
    expect(isLeaseArchivedRead("POST", "/traces/stop")).toBe(false);

    const bad = await serveArchivedLeaseTraces(store, "tenant-a", "lease-closed", "/traces/%ZZ", "req-bad");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: "bad_request", reason: "invalid_trace_id" } });

    const viaArtifact = await serveArchivedLeaseArtifact(
      store,
      "tenant-a",
      "lease-closed",
      `/traces/${TRACE_ID}`,
      "req-art",
    );
    expect(viaArtifact.status).toBe(200);
    expect(viaArtifact.headers.get(TRACE_SHA256_HEADER)).toBe(TRACE_SHA);
    expect(viaArtifact.headers.get(TRACE_PUBKEY_HEADER)).toBe(ENCODED_PUBKEY);
    expect(await viaArtifact.text()).toBe(TRACE_BODY);
  });

  test("live lease forwards start, stop, list, and trace download preserving If-Match, auth, and trace headers", async () => {
    const id = handle("node-live", "lease-live");

    // POST /traces/start with If-Match + grant auth
    const startRes = await reqRouter(`/v1/leases/${id}/traces/start`, GRANT_A, {
      method: "POST",
      headers: { "content-type": "application/json", "if-match": '"3"' },
      body: JSON.stringify({ traceId: TRACE_ID, recordCredentialedGets: true }),
    });
    expect(startRes.status).toBe(201);
    expect(await startRes.json()).toEqual({
      traceId: TRACE_ID,
      active: true,
      startedAtMs: 1_000,
      recordCredentialedGets: true,
    });
    const startCall = daemonCalls.at(-1);
    expect(startCall).toMatchObject({
      method: "POST",
      path: "/v1/leases/lease-live/traces/start",
      ifMatch: '"3"',
      authorization: `Bearer ${GRANT_A}`,
      principal: null,
    });

    // POST /traces/start stale If-Match preserves 409 status
    const staleRes = await reqRouter(`/v1/leases/${id}/traces/start`, GRANT_A, {
      method: "POST",
      headers: { "content-type": "application/json", "if-match": '"1"' },
      body: JSON.stringify({}),
    });
    expect(staleRes.status).toBe(409);

    // POST /traces/stop with If-Match + grant auth
    const stopRes = await reqRouter(`/v1/leases/${id}/traces/stop`, GRANT_A, {
      method: "POST",
      headers: { "if-match": '"3"' },
    });
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toMatchObject({
      traceId: TRACE_ID,
      sha256: TRACE_SHA,
      archived: false,
    });
    expect(daemonCalls.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/leases/lease-live/traces/stop",
      ifMatch: '"3"',
      authorization: `Bearer ${GRANT_A}`,
    });

    // GET /traces with grant auth (forwarded raw)
    const listGrant = await reqRouter(`/v1/leases/${id}/traces`, GRANT_A);
    expect(listGrant.status).toBe(200);
    expect(await listGrant.json()).toMatchObject({ traces: [{ traceId: TRACE_ID, archived: false }] });
    expect(daemonCalls.at(-1)).toMatchObject({
      method: "GET",
      path: "/v1/leases/lease-live/traces",
      authorization: `Bearer ${GRANT_A}`,
      principal: null,
    });

    // GET /traces with API-key auth (forwarded with asserted principal)
    const listKey = await reqRouter(`/v1/leases/${id}/traces`, KEY_A);
    expect(listKey.status).toBe(200);
    expect(await listKey.json()).toMatchObject({ traces: [{ traceId: TRACE_ID, archived: false }] });
    expect(daemonCalls.at(-1)).toMatchObject({
      method: "GET",
      path: "/v1/leases/lease-live/traces",
      principal: "tenant-a",
    });

    // GET /traces/:traceId preserves trace headers, etag, cache-control, and content-disposition
    for (const token of [GRANT_A, KEY_A]) {
      const fileRes = await reqRouter(`/v1/leases/${id}/traces/${TRACE_ID}`, token);
      expect(fileRes.status).toBe(200);
      expect(fileRes.headers.get(TRACE_SHA256_HEADER)).toBe(TRACE_SHA);
      expect(fileRes.headers.get(TRACE_PUBKEY_HEADER)).toBe(ENCODED_PUBKEY);
      expect(decodeTracePubKeyHeader(fileRes.headers.get(TRACE_PUBKEY_HEADER))).toBe(PUBLIC_KEY_PEM);
      expect(fileRes.headers.get("etag")).toBe(`"${TRACE_SHA}"`);
      expect(fileRes.headers.get("cache-control")).toBe("no-store");
      expect(fileRes.headers.get("content-disposition")).toBe(
        `attachment; filename*=UTF-8''${encodeURIComponent(`${TRACE_ID}.belljartrace`)}`,
      );
      expect(fileRes.headers.get("content-type")).toBe(TRACE_CONTENT_TYPE);
      expect(await fileRes.text()).toBe(TRACE_BODY);
    }

    // Specific missing trace on a live lease returns daemon's 404 trace_not_found without falling back.
    const missing = await reqRouter(`/v1/leases/${id}/traces/does-not-exist`, KEY_A);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { reason: "trace_not_found" } });

    // Missing or invalid credentials on GET /traces are rejected at the router with 401.
    expect((await reqRouter(`/v1/leases/${id}/traces`, null)).status).toBe(401);
    expect((await reqRouter(`/v1/leases/${id}/traces`, "belljar_sk_wrong")).status).toBe(401);
  });

  for (const [label, nodeId, leaseId] of [
    ["daemon returns 404 lease_not_found", "node-live", "lease-closed"],
    ["daemon returns 410 lease_expired", "node-live", "lease-410"],
    ["daemon returns 503 service_unavailable", "node-live", "lease-503"],
    ["daemon is unreachable (503 owner_unreachable)", "node-dead", "lease-dead"],
  ] as const) {
    test(`post-close fallback serves archived traces and headers when ${label}`, async () => {
      const id = handle(nodeId, leaseId);

      const listRes = await reqRouter(`/v1/leases/${id}/traces`, KEY_A);
      expect(listRes.status).toBe(200);
      expect(await listRes.json()).toMatchObject({
        archived: true,
        traces: [{ traceId: TRACE_ID, sha256: TRACE_SHA, archived: true }],
      });

      const fileRes = await reqRouter(`/v1/leases/${id}/traces/${TRACE_ID}`, KEY_A);
      expect(fileRes.status).toBe(200);
      expect(fileRes.headers.get(TRACE_SHA256_HEADER)).toBe(TRACE_SHA);
      expect(fileRes.headers.get(TRACE_PUBKEY_HEADER)).toBe(ENCODED_PUBKEY);
      expect(decodeTracePubKeyHeader(fileRes.headers.get(TRACE_PUBKEY_HEADER))).toBe(PUBLIC_KEY_PEM);
      expect(fileRes.headers.get("etag")).toBe(`"${TRACE_SHA}"`);
      expect(fileRes.headers.get("cache-control")).toBe("no-store");
      expect(fileRes.headers.get("content-disposition")).toBe(
        `attachment; filename*=UTF-8''${encodeURIComponent(`${TRACE_ID}.belljartrace`)}`,
      );
      expect(fileRes.headers.get("content-type")).toBe(TRACE_CONTENT_TYPE);
      expect(await fileRes.text()).toBe(TRACE_BODY);

      // Grant bearers do not get post-close archive fallback.
      const grantRes = await reqRouter(`/v1/leases/${id}/traces`, GRANT_A);
      expect([404, 410, 503]).toContain(grantRes.status);
    });
  }

  test("post-close fallback works after intent store rows are purged/expired", async () => {
    const now = Date.now();
    const reserved = await router.router.intentStore.reserveOrGet({
      principalId: "tenant-a",
      credentialId: "a",
      idempotencyKey: "idem-purged-trace",
      bodyHash: "hash-purged",
      nowMs: now - 10_000,
    });
    expect(reserved.kind).toBe("reserved");
    if (reserved.kind === "reserved") {
      await router.router.intentStore.bindAttempt({
        principalId: "tenant-a",
        credentialId: "a",
        idempotencyKey: "idem-purged-trace",
        incarnationId: reserved.record.incarnationId,
        expectedAttemptSeq: 0,
        attempt: { nodeId: "node-live", bootId: "boot-1", attemptId: "att-1" },
        nowMs: now - 10_000,
      });
      await router.router.intentStore.markTerminalLost({
        principalId: "tenant-a",
        credentialId: "a",
        idempotencyKey: "idem-purged-trace",
        incarnationId: reserved.record.incarnationId,
        attemptId: "att-1",
        nowMs: now - 10_000,
      });
    }
    expect(await router.router.intentStore.count()).toBe(1);
    expect(await router.router.intentStore.compact(now + 10_000)).toBe(1);
    expect(await router.router.intentStore.count()).toBe(0);

    const id = handle("node-live", "lease-purged");
    const listRes = await reqRouter(`/v1/leases/${id}/traces`, KEY_A);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({ archived: true, traces: [{ traceId: TRACE_ID }] });

    const fileRes = await reqRouter(`/v1/leases/${id}/traces/${TRACE_ID}`, KEY_A);
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get(TRACE_SHA256_HEADER)).toBe(TRACE_SHA);
    expect(fileRes.headers.get(TRACE_PUBKEY_HEADER)).toBe(ENCODED_PUBKEY);
    expect(await fileRes.text()).toBe(TRACE_BODY);
  });

  test("cross-tenant isolation returns 404 on both live and archived trace reads", async () => {
    const liveId = handle("node-live", "lease-live");
    for (const sub of ["traces", `traces/${TRACE_ID}`]) {
      const res = await reqRouter(`/v1/leases/${liveId}/${sub}`, KEY_B);
      expect(res.status).toBe(404);
    }

    for (const [nodeId, leaseId] of [
      ["node-live", "lease-closed"],
      ["node-live", "lease-410"],
      ["node-live", "lease-503"],
      ["node-dead", "lease-dead"],
    ] as const) {
      const id = handle(nodeId, leaseId);
      for (const sub of ["traces", `traces/${TRACE_ID}`]) {
        const res = await reqRouter(`/v1/leases/${id}/${sub}`, KEY_B);
        expect(res.status).toBe(404);
      }
    }
  });

  test("malformed %ZZ traceId returns 400 invalid_trace_id on both live and archived routes", async () => {
    for (const [nodeId, leaseId] of [
      ["node-live", "lease-live"],
      ["node-live", "lease-closed"],
      ["node-live", "lease-410"],
      ["node-dead", "lease-dead"],
    ] as const) {
      const id = handle(nodeId, leaseId);
      const res = await reqRouter(`/v1/leases/${id}/traces/%ZZ`, KEY_A);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { code: "bad_request", reason: "invalid_trace_id" },
      });
    }
  });

  test("archived trace downloads emit trace.downloaded audit events on the router", async () => {
    const id = handle("node-dead", "lease-dead");
    const res = await reqRouter(`/v1/leases/${id}/traces/${TRACE_ID}`, KEY_A);
    expect(res.status).toBe(200);
    await router.auditService.flush();
    const events = await router.auditService.query({ leaseId: "lease-dead", limit: 50 });
    const match = events.events.find((e) => e.event === "trace.downloaded" && e.resourceId === TRACE_ID);
    expect(match).toMatchObject({
      event: "trace.downloaded",
      principalId: "tenant-a",
      leaseId: "lease-dead",
      resourceId: TRACE_ID,
      outcome: "ok",
      meta: { bytes: TRACE_BYTES.byteLength, archived: true },
    });
  });
});
