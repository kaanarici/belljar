// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type ControlAttachReply,
  type ControlStateView,
  type CreateReply,
  createEmptyResourceByteMap,
  type EgressMeteringStats,
  type HostBackend,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  type OpReply,
  type RecordingManifest,
  type RecordingVideoExport,
} from "@belljar/contracts";
import { createFleetRouterServer } from "../src/index.ts";
import { createRouteKeyring } from "../src/route-token.ts";

const API_KEY = "belljar_sk_fleet_recording_proxy_0123456789";
const CAP_KEY = "belljar_cap_fleet_recording_proxy_9876543210";
const MP4_CHUNK_1 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const MP4_CHUNK_2 = new Uint8Array([0x6d, 0x64, 0x61, 0x74, 0xde, 0xad, 0xbe, 0xef]);
const MP4_FULL = new Uint8Array([...MP4_CHUNK_1, ...MP4_CHUNK_2]);

interface DaemonState {
  bootId: string;
  readonly leases: Map<string, LeaseStatus>;
  readonly grants: Map<string, { leaseId: string; capability: "read" | "interact" | "full" }>;
  readonly calls: Array<{ method: string; path: string; search: string; bodyText: string }>;
  seq: number;
  opCount: number;
  recordingActive: boolean;
  releaseStream: (() => void) | null;
}

const MOCK_CAPACITY = (
  nodeId: string,
  bootId: string,
  activeSlots: number,
): ReturnType<HostBackend["capacity"]> => ({
  nodeId,
  bootId,
  sampledAtMs: Date.now(),
  state: "accepting",
  engineDigest: "sha256:mock-rec",
  isolation: "process_single_use",
  renderModes: ["headless-new"],
  warmSlots: 2,
  activeSlots,
  maxActiveSlots: 8,
  freeMemoryMiB: 4096,
  freeCores: 4,
  coldCost: { memoryMiB: 256, cores: 0.5 },
  warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
});

const bearer = (req: Request) =>
  req.headers
    .get("authorization")
    ?.match(/^Bearer\s+(.+)$/i)?.[1]
    ?.trim() ?? null;

const errJson = (status: number, code: string, reason: string): Response =>
  Response.json({ error: { code, reason, requestId: randomUUID() } }, { status });

const makeManifest = (active: boolean): RecordingManifest => ({
  recordingId: "rec-fleet-1",
  leaseId: "lease-1",
  generation: 2,
  format: "jpeg",
  headless: true,
  startedAtMs: 1_700_000_000_000,
  ...(active ? {} : { stoppedAtMs: 1_700_000_001_500 }),
  frameCount: 2,
  totalBytes: 2048,
  maxFrames: 500,
  maxBytes: 1024 * 1024,
  tempDir: "",
  manifestSha256: "sha256:mock-manifest",
  frames: [],
});

const makeMetering = (n: number): EgressMeteringStats => ({
  tier: "direct",
  egressLabel: "direct",
  costUsdPerGb: 0,
  ingressBytes: n * 1500,
  egressBytes: n * 250,
  totalBilledBytes: n * 1750,
  blockedRequests: 0,
  strippedRequests: 0,
  strippedBytesEstimate: 0,
  estimatedTrafficCostUsd: 0,
  estimatedSavedTrafficCostUsd: 0,
  bytesByResourceType: { ...createEmptyResourceByteMap(), document: n * 1500 },
  droppedReceipts: 0,
});

const makeMeta = (seq: number) => ({
  seq,
  latestSnapshotId: 0,
  humanInteractionSeq: 0,
  handoffState: "active" as const,
  networkEnabled: true,
});

const makeGrant = (
  grantId: string,
  token: string,
  scope: "owner_bootstrap" | "session",
  capability: "read" | "interact" | "full",
  expiresAtMs: number,
) => ({ grantId, token, generation: 2, scope, capability, expiresAtMs });

function createMockLease(nodeId: string, state: DaemonState, req: Request): Response {
  const leaseId = `lease_${nodeId}_${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const deadlineMs = now + 60_000;
  const ownerToken = `belljar_g1_owner_${randomUUID().slice(0, 8)}`;
  state.grants.set(ownerToken, { leaseId, capability: "full" });
  const reqId = req.headers.get("idempotency-key") ?? randomUUID();
  const common = { leaseId, requestId: reqId, principalId: "fleet-rec-test", deadlineMs };
  const status: LeaseStatus = {
    leaseId,
    generation: 2,
    state: "ready",
    deadlineMs,
    ready: {
      lease: { ...common, generation: 2, state: "ready", acquiredAtMs: now, readyAtMs: now },
      receipt: {
        leaseId,
        generation: 2,
        bootMode: "warm_pool",
        isolationClass: "process_single_use",
        engineVersion: "159.0.0.0",
        engineDigest: "sha256:mock-rec",
        reboundAtMs: now,
        phases: { queueMs: 0, allocateMs: 1, rebindMs: 1, contextMs: 1, totalReadyMs: 3 },
      },
    },
    owner: makeGrant("gr-owner", ownerToken, "owner_bootstrap", "full", deadlineMs),
  };
  state.leases.set(leaseId, status);
  const acquired = {
    ok: true as const,
    ...common,
    generation: 1,
    state: "allocated" as const,
    acquiredAtMs: now,
  };
  return Response.json({ handle: leaseId, bootId: state.bootId, acquired, status } satisfies CreateReply, {
    status: 201,
  });
}

async function handleMockOps(req: Request, leaseId: string, state: DaemonState): Promise<Response> {
  const token = bearer(req);
  const grant = token ? state.grants.get(token) : undefined;
  if (!grant || grant.leaseId !== leaseId) return errJson(401, "unauthorized", "unknown_grant");
  const body = (await req.json()) as { op: string; args?: Record<string, unknown> };
  state.seq += 1;
  state.opCount += 1;
  const metering = makeMetering(state.opCount);
  const bytes = { ...metering.bytesByResourceType };
  const flightTrace = {
    leaseId,
    generation: 2,
    principalId: "fleet-rec-test",
    startedAtMs: 1_700_000_000_000,
    actions: [],
    network: [],
    bytesByResourceType: bytes,
    terminalOutcome: "ok" as const,
  };
  const stateView: ControlStateView = {
    networkReceipts: [],
    bytesByResourceType: bytes,
    egressMeteringStats: metering,
    lastMainDocumentStatus: 200,
    flightTrace,
    apiExchanges: [],
  };
  const urlStr = String(body.args?.url ?? "https://example.test/");
  const base = {
    actionId: `act-${state.opCount}`,
    leaseId,
    generation: 2,
    durationMs: 10,
    outcome: "ok",
    url: urlStr,
  };
  const value =
    body.op === "goto"
      ? {
          receipt: { ...base, verb: "navigate", startedAtMs: Date.now(), httpStatus: 200 },
          url: urlStr,
          finalUrl: urlStr,
          status: 200,
          navMs: 10,
        }
      : {
          ...base,
          op: "click",
          target: "@e1",
          ok: true,
          effect: "confirmed",
          evidence: { domMutated: true },
          title: "Test",
        };
  return Response.json({ value, meta: makeMeta(state.seq), stateView });
}

async function handleMockRecording(
  req: Request,
  url: URL,
  leaseId: string,
  subPath: string,
  state: DaemonState,
): Promise<Response> {
  const bodyText = req.method === "POST" ? await req.text() : "";
  state.calls.push({ method: req.method, path: subPath, search: url.search, bodyText });
  const token = bearer(req);
  if (!token) return errJson(401, "unauthorized", "missing_grant");
  const grant = state.grants.get(token);
  if (!grant || grant.leaseId !== leaseId) return errJson(401, "unauthorized", "unknown_grant");

  if (req.method === "POST" && subPath === "/live/recording/start") {
    if (grant.capability !== "full") return errJson(403, "forbidden", "capability_requires_full");
    if (!(req.headers.get("content-type") ?? "").toLowerCase().includes("application/json"))
      return errJson(415, "unsupported_media_type", "expected_application_json");
    try {
      const parsed = JSON.parse(bodyText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return errJson(400, "bad_request", "invalid_recording_options");
    } catch {
      return errJson(400, "bad_request", "invalid_json");
    }
    state.recordingActive = true;
    return Response.json(makeManifest(true));
  }
  if (req.method === "POST" && subPath === "/live/recording/stop") {
    if (grant.capability !== "full") return errJson(403, "forbidden", "capability_requires_full");
    state.recordingActive = false;
    return Response.json(makeManifest(false));
  }
  if (req.method === "GET" && subPath === "/live/recording")
    return Response.json(makeManifest(state.recordingActive));
  if (req.method === "GET" && subPath === "/live/recording/export") {
    const tabId = url.searchParams.get("tab") ?? undefined;
    const meta: RecordingVideoExport = {
      recordingId: "rec-fleet-1",
      ...(tabId ? { tabId } : {}),
      path: "",
      codec: "h264",
      startOffsetMs: 0,
      endOffsetMs: 1_500,
      durationMs: 1_500,
      frameCount: 2,
      bytes: MP4_FULL.byteLength,
    };
    const headers = {
      "content-type": "video/mp4",
      "content-length": String(MP4_FULL.byteLength),
      "content-disposition": `attachment; filename="recording${tabId ? `-${tabId}` : ""}.mp4"`,
      "x-belljar-recording": JSON.stringify(meta),
      "cache-control": "no-store",
    };
    if (url.searchParams.get("hold") !== "1") return new Response(MP4_FULL, { status: 200, headers });
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(MP4_CHUNK_1);
        await new Promise<void>((r) => {
          state.releaseStream = r;
        });
        c.enqueue(MP4_CHUNK_2);
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers });
  }
  return errJson(405, "bad_request", "method_not_allowed");
}

function startMockRecordingDaemon(nodeId: string, initialBootId: string) {
  const state: DaemonState = {
    bootId: initialBootId,
    leases: new Map(),
    grants: new Map(),
    calls: [],
    seq: 0,
    opCount: 0,
    recordingActive: false,
    releaseStream: null,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === HTTP_V1_ROUTES.capacity)
        return Response.json(MOCK_CAPACITY(nodeId, state.bootId, state.leases.size));
      if (req.method === "POST" && url.pathname === HTTP_V1_ROUTES.leases)
        return createMockLease(nodeId, state, req);
      const match = url.pathname.match(/^\/v1\/leases\/([^/]+)(\/.*)?$/);
      if (!match?.[1]) return errJson(404, "not_found", "route_not_found");
      const leaseId = decodeURIComponent(match[1]);
      const subPath = match[2] ?? "";
      if (subPath === "" && req.method === "DELETE") {
        state.leases.delete(leaseId);
        const now = Date.now();
        return Response.json({
          leaseId,
          generation: 2,
          reason: "completed",
          outcome: "ok",
          revokedAtMs: now,
          reapedAtMs: now,
          idempotentReplay: false,
        });
      }
      if (subPath === "/control" && req.method === "POST") {
        const token = bearer(req);
        if (!token || !state.grants.has(token)) return errJson(401, "unauthorized", "unknown_grant");
        const cap =
          ((await req.json()) as { capability?: "read" | "interact" | "full" }).capability ?? "full";
        const sessionToken = `belljar_g1_${cap}_${randomUUID().slice(0, 8)}`;
        state.grants.set(sessionToken, { leaseId, capability: cap });
        const grant = makeGrant(
          `gr-${cap}-${randomUUID().slice(0, 6)}`,
          sessionToken,
          "session",
          cap,
          Date.now() + 60_000,
        );
        return Response.json({ grant, meta: makeMeta(state.seq) } satisfies ControlAttachReply);
      }
      if (subPath === "/ops" && req.method === "POST") return handleMockOps(req, leaseId, state);
      if (subPath === "/live/recording" || subPath.startsWith("/live/recording/"))
        return handleMockRecording(req, url, leaseId, subPath, state);
      return errJson(404, "not_found", "route_not_found");
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    calls: state.calls,
    releaseExportStream: () => state.releaseStream?.(),
    simulateReboot(nextBootId: string) {
      state.bootId = nextBootId;
      state.leases.clear();
      state.grants.clear();
    },
    close: () => server.stop(true),
  };
}

describe("FleetRouter /live/recording* proxy & remote metering", () => {
  let daemon: ReturnType<typeof startMockRecordingDaemon>;
  let routerServer: ReturnType<typeof createFleetRouterServer>;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  const createLease = async (idemKey: string): Promise<CreateReply> => {
    const res = await fetch(`${routerServer.origin}/v1/leases?waitMs=1000`, {
      method: "POST",
      headers: { ...auth(API_KEY), "content-type": "application/json", "idempotency-key": idemKey },
      body: JSON.stringify({ ttlMs: 60_000 }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as CreateReply;
  };

  beforeAll(async () => {
    daemon = startMockRecordingDaemon("node-rec-1", "boot-epoch-1");
    routerServer = createFleetRouterServer({
      nodes: [{ nodeId: "node-rec-1", origin: daemon.origin, capacityKey: CAP_KEY }],
      keyring: createRouteKeyring("fleet-recording-proxy-signing-secret-0123456789"),
      intentsDbPath: ":memory:",
      authTokens: [{ key: API_KEY, tenantId: "fleet-rec-test", keyId: "default" }],
      pollIntervalMs: 60_000,
    });
    await routerServer.router.pool.pollAllNow();
  });

  afterAll(async () => {
    await routerServer?.close();
    daemon?.close();
  });

  test("proxies start, status, stop, export headers, streaming, auth, and capabilities", async () => {
    const created = await createLease("rec-proxy-1");
    const ownerToken = created.status.owner?.token ?? "";
    const leaseUrl = `${routerServer.origin}/v1/leases/${encodeURIComponent(created.handle)}`;
    const attach = async (capability: "read" | "full") => {
      const res = await fetch(`${leaseUrl}/control`, {
        method: "POST",
        headers: { ...auth(ownerToken), "content-type": "application/json", "if-match": '"2"' },
        body: JSON.stringify({ op: "attach", capability }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as ControlAttachReply).grant.token;
    };
    const [fullToken, readToken] = [await attach("full"), await attach("read")];
    const base = `${leaseUrl}/live/recording`;
    const post = (p: string, t: string, body = "{}") =>
      fetch(`${base}${p}`, {
        method: "POST",
        headers: { ...auth(t), "content-type": "application/json" },
        body,
      });

    expect((await fetch(`${base}/export`)).status).toBe(401);
    expect((await fetch(`${base}/export`, { headers: auth("belljar_g1_invalid") })).status).toBe(401);
    const readStart = await post("/start", readToken);
    expect(readStart.status).toBe(403);
    expect(await readStart.json()).toMatchObject({ error: { reason: "capability_requires_full" } });
    expect((await post("/stop", readToken)).status).toBe(403);

    const started = (await (await post("/start", fullToken, "{}")).json()) as RecordingManifest;
    expect(started.stoppedAtMs).toBeUndefined();
    expect(daemon.calls.at(-1)?.bodyText).toBe("{}");
    const opts = JSON.stringify({ maxFrames: 500, maxBytes: 1024 * 1024 });
    expect((await post("/start", fullToken, opts)).status).toBe(200);
    expect(daemon.calls.at(-1)?.bodyText).toBe(opts);
    const statusRes = await fetch(base, { headers: auth(readToken) });
    expect(statusRes.status).toBe(200);
    expect(((await statusRes.json()) as RecordingManifest).stoppedAtMs).toBeUndefined();
    expect(((await (await post("/stop", fullToken)).json()) as RecordingManifest).stoppedAtMs).toBeNumber();
    expect((await fetch(`${base}/stop`, { method: "POST", headers: auth(fullToken) })).status).toBe(200);

    const fixed = await fetch(`${base}/export?tab=tab-2`, { headers: auth(readToken) });
    expect([
      fixed.status,
      fixed.headers.get("content-type"),
      fixed.headers.get("content-length"),
      fixed.headers.get("content-disposition"),
      fixed.headers.get("cache-control"),
    ]).toEqual([
      200,
      "video/mp4",
      String(MP4_FULL.byteLength),
      'attachment; filename="recording-tab-2.mp4"',
      "no-store",
    ]);
    expect(JSON.parse(fixed.headers.get("x-belljar-recording") ?? "{}")).toMatchObject({
      recordingId: "rec-fleet-1",
      tabId: "tab-2",
    });
    expect(new Uint8Array(await fixed.arrayBuffer())).toEqual(MP4_FULL);

    const streamed = await fetch(`${base}/export?tab=tab-2&hold=1`, { headers: auth(readToken) });
    expect(streamed.status).toBe(200);
    const reader = streamed.body?.getReader();
    if (!reader) throw new Error("Expected streamed response body");
    const first = await Promise.race([
      reader.read(),
      Bun.sleep(1_000).then(() => Promise.reject(new Error("export response was buffered"))),
    ]);
    expect(first.done).toBe(false);
    expect(new Uint8Array(first.value ?? [])).toEqual(MP4_CHUNK_1);
    daemon.releaseExportStream();
    const rest: Uint8Array[] = [];
    for (let next = await reader.read(); !next.done; next = await reader.read())
      if (next.value) rest.push(new Uint8Array(next.value));
    expect(new Uint8Array(rest.flatMap((c) => [...c]))).toEqual(MP4_CHUNK_2);
  });

  test("FleetRouter preserves live egressMeteringStats across proxied /ops replies", async () => {
    const created = await createLease("rec-proxy-metering");
    const ownerToken = created.status.owner?.token ?? "";
    const leaseUrl = `${routerServer.origin}/v1/leases/${encodeURIComponent(created.handle)}`;
    const attachRes = await fetch(`${leaseUrl}/control`, {
      method: "POST",
      headers: { ...auth(ownerToken), "content-type": "application/json", "if-match": '"2"' },
      body: JSON.stringify({ op: "attach", capability: "full" }),
    });
    expect(attachRes.status).toBe(200);
    const sessionToken = ((await attachRes.json()) as ControlAttachReply).grant.token;
    const callOp = async (op: string, args: Record<string, unknown>) => {
      const res = await fetch(`${leaseUrl}/ops`, {
        method: "POST",
        headers: { ...auth(sessionToken), "content-type": "application/json", "if-match": '"2"' },
        body: JSON.stringify({ op, args }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as OpReply;
    };
    const first = await callOp("goto", { url: "https://example.test/" });
    expect(first.stateView?.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);
    const second = await callOp("act", { step: { op: "click", target: "@e1" } });
    expect(second.stateView?.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(
      first.stateView?.egressMeteringStats?.totalBilledBytes ?? 0,
    );
  });

  test("dead-boot owner maps /live/recording* grant calls to 410 lease_lost while unauthenticated stays 401", async () => {
    const created = await createLease("rec-proxy-dead-boot");
    const ownerToken = created.status.owner?.token ?? "";
    const base = `${routerServer.origin}/v1/leases/${encodeURIComponent(created.handle)}/live/recording`;
    daemon.simulateReboot("boot-epoch-2");
    await routerServer.router.pool.pollAllNow();

    for (const [method, path] of [
      ["GET", "/export"],
      ["GET", ""],
      ["POST", "/start"],
      ["POST", "/stop"],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...auth(ownerToken),
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ error: { code: "lease_lost", reason: "owner_boot_lost" } });
    }
    expect((await fetch(`${base}/export`)).status).toBe(401);
  });
});
