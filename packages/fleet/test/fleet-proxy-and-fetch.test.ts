// SPDX-License-Identifier: Apache-2.0
// Router-level `/v1/leases/:handle/proxy` and `/v1/fetch` against real daemons in child processes.
// Only the host backend is synthetic, so no Chrome runs; fetches hit a local HTTP target.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { resolve } from "node:path";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  type RemoteFetchReply,
  type RotateProxyReply,
} from "@belljar/contracts";
import { createFleetRouterServer, type FleetRouterServer } from "../src/router.ts";

const KEY_A = "belljar_sk_fleet_proxyfetch_a_0123456789";
const KEY_B = "belljar_sk_fleet_proxyfetch_b_0123456789";
const CAP_KEY = "belljar_cap_fleet_proxyfetch_0123456789";
const COOKIE = "fleet-cookie-secret-42";
const AUTH_TOKENS = [
  { key: KEY_A, tenantId: "tenant-a", keyId: "a" },
  { key: KEY_B, tenantId: "tenant-b", keyId: "b" },
];
const KEYRING = { activeKid: "rk1", keys: { rk1: "fleet-proxy-fetch-route-secret-material-v1" } };

/** Real daemon HTTP server on a synthetic backend with proxy rotation and a per-node profile store. */
const DAEMON_CHILD = `
const cfg = JSON.parse(process.env.PF_DAEMON_CFG);
const { startDaemon } = await import(cfg.daemon);
const { MemoryArtifactStore } = await import(cfg.contracts);
const { EncryptedProfileStore, generateProfileMasterKey } = await import(cfg.runtime);
const profileStore = new EncryptedProfileStore({ masterKey: generateProfileMasterKey(), artifactStore: new MemoryArtifactStore() });
await profileStore.saveAsync({ principalId: "tenant-a", profileId: "corp", allowedOrigins: [cfg.target],
  data: { cookies: [{ name: "sid", value: cfg.cookie, domain: "127.0.0.1", path: "/" }], origins: [], savedAtMs: Date.now() } });
const bootId = "boot-" + cfg.nodeId;
let rotations = 0;
const provider = {
  acquire: async ({ principalId, deadlineMs }, requestId) => ({ ok: true, leaseId: crypto.randomUUID(), principalId,
    deadlineMs, requestId, generation: 1, acquiredAtMs: Date.now(), state: "allocated" }),
  ready: async (lease) => ({ lease: { ...lease, state: "ready", readyAtMs: Date.now() },
    receipt: { leaseId: lease.leaseId, generation: 1 }, controlToken: { token: crypto.randomUUID() } }),
  openControl: async (lease) => ({ ...lease, role: "owner", capability: "full", bytesByResourceType: () => ({}),
    networkReceipts: () => [], close: async () => {} }),
  end: async (leaseId, generation, reason) => ({ leaseId, generation, reason, outcome: "ok",
    revokedAtMs: Date.now(), reapedAtMs: Date.now(), idempotentReplay: false }),
};
const capacity = () => ({ nodeId: cfg.nodeId, bootId, sampledAtMs: Date.now(), state: "accepting",
  engineDigest: "test", isolation: "process_single_use", renderModes: ["headless-new"], warmSlots: 0,
  activeSlots: 0, maxActiveSlots: 8, freeMemoryMiB: 8192, freeCores: 8,
  coldCost: { memoryMiB: 256, cores: 0.5 }, warmPromotionCost: { memoryMiB: 64, cores: 0.25 } });
const rotateLeaseProxy = (_leaseId, _generation, next) => ({ ok: true, tier: next ? next.tier : "direct",
  egressLabel: next?.label ?? "direct", hasUpstreamProxy: next !== null, rotationCount: ++rotations });
const server = startDaemon({ nodeId: cfg.nodeId, bootId, hostname: "127.0.0.1", port: 0,
  customBackend: { provider, capacity, rotateLeaseProxy, status: () => undefined, stopRefill() {}, async close() {} },
  apiKeys: cfg.apiKeys, capacityReaderKeys: [cfg.capKey], profileStore, allowLoopbackFetch: true, allowLoopbackProxy: true });
console.log(JSON.stringify({ origin: server.origin }));
`;

interface ChildDaemon {
  nodeId: string;
  origin: string;
  proc: ChildProcess;
}

async function spawnDaemon(nodeId: string, target: string): Promise<ChildDaemon> {
  const src = (pkg: string) => resolve(import.meta.dir, `../../${pkg}/src/index.ts`);
  const cfg = {
    daemon: src("daemon"),
    contracts: src("contracts"),
    runtime: src("runtime"),
    nodeId,
    target,
    cookie: COOKIE,
    capKey: CAP_KEY,
    apiKeys: AUTH_TOKENS.map((t) => ({
      keyId: t.keyId,
      key: t.key,
      principalId: t.tenantId,
      allowAnyLoopback: true,
    })),
  };
  const proc = spawn(process.execPath, ["-e", DAEMON_CHILD], {
    env: { ...process.env, PF_DAEMON_CFG: JSON.stringify(cfg) },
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

const fetchHits: string[] = [];
const cookies: (string | undefined)[] = [];
let fixture: http.Server;
let target = "";
let nodes: ChildDaemon[] = [];
let router: FleetRouterServer;

const call = (path: string, token: string, init: RequestInit = {}) =>
  fetch(`${router.origin}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
  });
const postJson = (path: string, token: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, token, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; reason: string } }).error;

beforeAll(async () => {
  fixture = http.createServer((req, res) => {
    cookies.push(req.headers.cookie);
    res
      .writeHead(200, { "content-type": "text/html" })
      .end("<html><head><title>Fleet</title></head><body>hi</body></html>");
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  target = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
  nodes = await Promise.all(["pf-node-1", "pf-node-2"].map((id) => spawnDaemon(id, target)));
  const recordingFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === HTTP_V1_ROUTES.fetch) fetchHits.push(url.origin);
    return fetch(input, init);
  }) as typeof fetch;
  router = createFleetRouterServer({
    nodes: nodes.map((d) => ({ nodeId: d.nodeId, origin: d.origin, capacityKey: CAP_KEY })),
    keyring: KEYRING,
    intentsDbPath: ":memory:",
    authTokens: AUTH_TOKENS,
    pollIntervalMs: 60_000,
    fetch: recordingFetch,
  });
  await router.router.pool.pollAllNow();
}, 30_000);

afterAll(async () => {
  await router?.close();
  await Promise.all(nodes.map(stopDaemon));
  await new Promise<void>((done) => fixture.close(() => done()));
});

describe("fleet router proxy rotation and /v1/fetch", () => {
  test("POST /v1/leases/:handle/proxy reaches the owning daemon with If-Match and the session grant", async () => {
    const create = await postJson(
      "/v1/leases?waitMs=2000",
      KEY_A,
      { ttlMs: 60_000 },
      { "idempotency-key": crypto.randomUUID() },
    );
    expect(create.status).toBe(201);
    const { handle } = (await create.json()) as CreateReply;
    let status = (await (
      await call(`${HTTP_V1_ROUTES.lease(handle)}?waitMs=2000&include=owner`, KEY_A)
    ).json()) as LeaseStatus;
    for (let i = 0; i < 10 && !status.owner; i++) {
      status = (await (
        await call(`${HTTP_V1_ROUTES.lease(handle)}?waitMs=2000&include=owner`, KEY_A)
      ).json()) as LeaseStatus;
    }
    if (!status.owner) throw new Error(`lease not ready: ${JSON.stringify(status)}`);
    const ifMatch = { "if-match": formatGenerationEtag(status.generation) };
    const attach = await postJson(
      `${HTTP_V1_ROUTES.lease(handle)}/control`,
      status.owner.token,
      { op: "attach", capability: "full" },
      ifMatch,
    );
    const grant = ((await attach.json()) as ControlAttachReply).grant.token;
    const body = { proxy: { url: "http://127.0.0.1:3128", tier: "isp", label: "corp-isp" } };
    const rotated = await postJson(HTTP_V1_ROUTES.leaseProxy(handle), grant, body, ifMatch);
    expect(rotated.status).toBe(200);
    expect((await rotated.json()) as RotateProxyReply).toEqual({
      ok: true,
      tier: "isp",
      egressLabel: "corp-isp",
      hasUpstreamProxy: true,
      rotationCount: 1,
    });
    const stale = await postJson(HTTP_V1_ROUTES.leaseProxy(handle), grant, body, {
      "if-match": formatGenerationEtag(9),
    });
    expect([stale.status, (await errorOf(stale)).code]).toEqual([409, "stale_generation"]);
    const apiKeyOnly = await postJson(HTTP_V1_ROUTES.leaseProxy(handle), KEY_A, body, ifMatch);
    expect(apiKeyOnly.status).toBe(401);
  });

  test("POST /v1/fetch round-robins healthy daemons and passes 4xx through unchanged", async () => {
    const fetchReq = { url: `${target}/page`, allowLoopbackOrigins: [target], format: "text" };
    fetchHits.length = 0;
    for (let i = 0; i < 4; i++) {
      const res = await postJson(HTTP_V1_ROUTES.fetch, KEY_A, fetchReq);
      expect(res.status).toBe(200);
      const reply = (await res.json()) as RemoteFetchReply;
      expect([reply.title, reply.status, reply.egressMeteringStats?.tier]).toEqual(["Fleet", 200, "direct"]);
    }
    expect(new Set(fetchHits)).toEqual(new Set(nodes.map((n) => n.origin)));
    const denied = await postJson(HTTP_V1_ROUTES.fetch, KEY_A, { url: `${target}/page` });
    expect([denied.status, (await errorOf(denied)).reason]).toEqual([403, "origin_not_allowed"]);
    const missing = await postJson(HTTP_V1_ROUTES.fetch, KEY_B, { ...fetchReq, profileId: "corp" });
    expect([missing.status, (await errorOf(missing)).reason]).toEqual([404, "profile_not_found"]);
    expect(
      (await postJson(HTTP_V1_ROUTES.fetch, "belljar_sk_unknown_key_0123456789ab", fetchReq)).status,
    ).toBe(401);
    const plain = await call(HTTP_V1_ROUTES.fetch, KEY_A, { method: "POST", body: "{}" });
    expect(plain.status).toBe(415);
    const crossOrigin = await postJson(HTTP_V1_ROUTES.fetch, KEY_A, fetchReq, {
      origin: "https://evil.example",
    });
    expect([crossOrigin.status, (await errorOf(crossOrigin)).reason]).toEqual([403, "origin_not_allowed"]);
  });

  test("POST /v1/fetch fails over from a dead daemon and serves the caller's profile cookies", async () => {
    const [dead, alive] = nodes as [ChildDaemon, ChildDaemon];
    await stopDaemon(dead);
    fetchHits.length = 0;
    cookies.length = 0;
    const fetchReq = { url: `${target}/page`, allowLoopbackOrigins: [target], profileId: "corp" };
    for (let i = 0; i < 2; i++) {
      const res = await postJson(HTTP_V1_ROUTES.fetch, KEY_A, fetchReq);
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain(COOKIE);
    }
    expect(fetchHits).toContain(dead.origin);
    expect(fetchHits.filter((o) => o === alive.origin)).toHaveLength(2);
    expect(cookies).toEqual([`sid=${COOKIE}`, `sid=${COOKIE}`]);
  });
});
