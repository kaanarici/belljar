// SPDX-License-Identifier: Apache-2.0
// Mid-session proxy rotation, pre-lease `/v1/fetch`, and `--ca-bundle` on the daemon, without Chrome.
// A synthetic provider stands in for the browser; rotation runs on a real HostEgressBroker, and fetches
// run through the real broker, a local authenticating CONNECT proxy, and a TLS target signed by a test CA.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  MemoryArtifactStore,
  type RemoteFetchReply,
  type RotateProxyReply,
  StaleGenerationError,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import { AuditService } from "@belljar/contracts/audit";
import { HostEgressBroker, UpstreamProxyPool } from "@belljar/engine";
import { EncryptedProfileStore, generateProfileMasterKey } from "@belljar/runtime";
import { parseDaemonCliArgs, runDaemonMain, startDaemon } from "../src/index.ts";
import { readCaBundle } from "../src/main.ts";
import { assertPublicProxyHosts, handleLeaseProxyRotate } from "../src/proxy-route.ts";

const KEY_A = "belljar_sk_proxyfetch_tenant_a_0123456789";
const KEY_B = "belljar_sk_proxyfetch_tenant_b_0123456789";
const KEY_CLOSED = "belljar_sk_proxyfetch_closed_0123456789ab";
const PROXY_USER = "corp-user";
const PROXY_PASS = "pr0xy-s3cret-pass";
const COOKIE_VALUE = "cookie-secret-value-123";
const enc = encodeURIComponent;

const API_KEYS = [
  { keyId: "a", key: KEY_A, principalId: "tenant-a", allowAnyLoopback: true },
  { keyId: "b", key: KEY_B, principalId: "tenant-b", allowAnyLoopback: true },
  { keyId: "closed", key: KEY_CLOSED, principalId: "tenant-closed", allowPublicInternet: false },
];

function generateTestCaAndLeaf(dir: string) {
  const run = (args: string[]) => {
    const res = spawnSync("openssl", args, { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`openssl failed: ${res.stderr || res.stdout}`);
  };
  const p = (name: string) => join(dir, name);
  writeFileSync(p("server.ext"), "basicConstraints=CA:FALSE\nsubjectAltName=IP:127.0.0.1\n");
  run(["genrsa", "-out", p("ca.key"), "2048"]);
  run(
    ["req", "-x509", "-new", "-nodes", "-key", p("ca.key"), "-sha256", "-days", "2"].concat([
      "-subj",
      "/CN=Belljar Daemon Test CA",
      "-out",
      p("ca.pem"),
    ]),
  );
  run(["genrsa", "-out", p("server.key"), "2048"]);
  run(["req", "-new", "-key", p("server.key"), "-subj", "/CN=127.0.0.1", "-out", p("server.csr")]);
  run(
    ["x509", "-req", "-in", p("server.csr"), "-CA", p("ca.pem"), "-CAkey", p("ca.key")].concat([
      "-CAcreateserial",
      "-out",
      p("server.pem"),
      "-days",
      "2",
      "-sha256",
      "-extfile",
      p("server.ext"),
    ]),
  );
  const read = (name: string) => readFileSync(p(name), "utf8");
  return { caPem: read("ca.pem"), key: read("server.key"), cert: read("server.pem") };
}

/** CONNECT-only proxy that requires Basic auth and counts tunnels. */
function startConnectProxy() {
  const expected = `Basic ${Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString("base64")}`;
  const stats = { connects: 0 };
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on("connect", (req, client, head) => {
    stats.connects += 1;
    if (req.headers["proxy-authorization"] !== expected) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const authority = req.url ?? "";
    const colon = authority.lastIndexOf(":");
    const upstream = net.connect({
      host: authority.slice(0, colon),
      port: Number(authority.slice(colon + 1)),
    });
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  return { server, stats };
}

/** Synthetic provider whose rotation drives a real HostEgressBroker. */
function syntheticBackend(broker: HostEgressBroker, rotations: (UpstreamProxyConfig | null)[]) {
  const nowMs = () => Date.now();
  return {
    capacity: () => ({
      nodeId: "node-pf",
      bootId: "boot-pf",
      sampledAtMs: nowMs(),
      state: "accepting",
      engineDigest: "fixture",
      isolation: "process_single_use",
      renderModes: ["headless-new"],
      warmSlots: 0,
      activeSlots: 0,
      maxActiveSlots: 8,
      freeMemoryMiB: 8192,
      freeCores: 8,
      coldCost: { memoryMiB: 1, cores: 0.01 },
      warmPromotionCost: { memoryMiB: 1, cores: 0.01 },
    }),
    status: () => undefined,
    stopRefill() {},
    async close() {},
    rotateLeaseProxy(
      leaseId: string,
      generation: number,
      next: UpstreamProxyConfig | null,
      options?: { closeActiveConnections?: boolean },
    ): RotateProxyReply {
      if (generation !== 1) throw new StaleGenerationError(leaseId, generation, 1);
      rotations.push(next);
      return broker.rotateProxy(next, options);
    },
    provider: {
      async acquire(spec: { principalId: string }, requestId: string, deadlineMs: number) {
        const lease = {
          leaseId: randomUUID(),
          requestId,
          principalId: spec.principalId,
          acquiredAtMs: nowMs(),
        };
        return { ok: true, ...lease, deadlineMs, generation: 1, state: "pending" };
      },
      async ready(pending: Record<string, unknown>) {
        return {
          lease: { ...pending, readyAtMs: nowMs() },
          receipt: {},
          controlToken: { token: randomUUID() },
        };
      },
      async openControl() {
        return { bytesByResourceType: () => ({}), networkReceipts: () => [], async close() {} };
      },
      async end(leaseId: string, generation: number, reason: string) {
        const t = nowMs();
        return {
          leaseId,
          generation,
          reason,
          outcome: "ok",
          revokedAtMs: t,
          reapedAtMs: t,
          idempotentReplay: false,
        };
      },
    },
  };
}

const call = (origin: string, path: string, token: string | undefined, init: RequestInit = {}) =>
  fetch(`${origin}${path}`, {
    ...init,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
  });

async function openLease(daemon: ReturnType<typeof startDaemon>, key: string) {
  const { origin } = daemon;
  const res = await call(origin, "/v1/leases?waitMs=2000", key, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ ttlMs: 60_000 }),
  });
  expect(res.status).toBe(201);
  const created = (await res.json()) as CreateReply;
  let status: LeaseStatus = created.status;
  for (let i = 0; i < 15 && !(status.ready && status.owner); i++) {
    const poll = await call(origin, `/v1/leases/${enc(created.handle)}?waitMs=2000&include=owner`, key);
    status = (await poll.json()) as LeaseStatus;
  }
  if (!status.owner) throw new Error(`lease not ready: ${JSON.stringify(status)}`);
  const attach = await call(origin, `/v1/leases/${enc(created.handle)}/control`, status.owner.token, {
    method: "POST",
    headers: { "if-match": formatGenerationEtag(status.generation), "content-type": "application/json" },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  expect(attach.status).toBe(200);
  const full = ((await attach.json()) as ControlAttachReply).grant.token;
  const read = daemon.auth.issueGrant({
    leaseId: created.handle,
    generation: status.generation,
    principalId: "tenant-a",
    scope: "session",
    capability: "read",
    expiresAtMs: Date.now() + 60_000,
    creatorKeyId: "a",
    creatorKeyVersion: 1,
  }).token;
  return { id: created.handle, generation: status.generation, full, read };
}

describe("daemon proxy rotation, /v1/fetch, and --ca-bundle (no Chrome)", () => {
  const dir = mkdtempSync(join(tmpdir(), "belljar-daemon-pf-"));
  const certs = generateTestCaAndLeaf(dir);
  const artifacts = new MemoryArtifactStore();
  const profileStore = new EncryptedProfileStore({
    masterKey: generateProfileMasterKey(),
    artifactStore: artifacts,
  });
  const service = new AuditService({ nodeId: "node-pf" });
  const rotations: (UpstreamProxyConfig | null)[] = [];
  const proxy = startConnectProxy();
  const servers: { close(): Promise<void> }[] = [];
  let broker: HostEgressBroker;
  let target: https.Server;
  let targetOrigin = "";
  let proxyUrl = "";
  const seen: { cookie?: string } = {};
  const lastCookie = () => seen.cookie;
  let strict: ReturnType<typeof startDaemon>;
  let open: ReturnType<typeof startDaemon>;
  let fetcher: ReturnType<typeof startDaemon>;
  let noLoopback: ReturnType<typeof startDaemon>;
  let noCa: ReturnType<typeof startDaemon>;
  const pool = new UpstreamProxyPool([
    { url: "http://pool-user:pool-pass@127.0.0.1:9", tier: "residential", label: "resi-a" },
  ]);

  beforeAll(async () => {
    target = https.createServer({ key: certs.key, cert: certs.cert }, (req, res) => {
      seen.cookie = req.headers.cookie;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Corp</title></head><body><p>corporate ok</p></body></html>");
    });
    for (const srv of [target, proxy.server]) {
      srv.listen(0, "127.0.0.1");
      await once(srv, "listening");
    }
    targetOrigin = `https://127.0.0.1:${(target.address() as AddressInfo).port}`;
    proxyUrl = `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${(proxy.server.address() as AddressInfo).port}`;
    broker = await HostEgressBroker.start();
    const base = { hostname: "127.0.0.1", port: 0, apiKeys: API_KEYS, auditService: service };
    const backend = () => syntheticBackend(broker, rotations) as never;
    strict = startDaemon({ ...base, customBackend: backend() });
    open = startDaemon({ ...base, customBackend: backend(), allowLoopbackProxy: true, proxyPool: pool });
    fetcher = startDaemon({
      ...base,
      customBackend: backend(),
      profileStore,
      allowLoopbackFetch: true,
      caBundlePem: certs.caPem,
      localProviderOptions: { upstreamProxy: { url: proxyUrl, tier: "isp", label: "corp-isp" } },
    });
    noLoopback = startDaemon({ ...base, customBackend: backend(), caBundlePem: certs.caPem });
    noCa = startDaemon({ ...base, customBackend: backend(), allowLoopbackFetch: true });
    servers.push(strict, open, fetcher, noLoopback, noCa);
  });

  afterAll(async () => {
    for (const s of servers) await s.close();
    await broker.close();
    for (const srv of [target, proxy.server]) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const rotate = (origin: string, lease: { id: string }, token: string | undefined, body: unknown, gen = 1) =>
    call(origin, HTTP_V1_ROUTES.leaseProxy(lease.id), token, {
      method: "POST",
      headers: { "content-type": "application/json", "if-match": formatGenerationEtag(gen) },
      body: JSON.stringify(body),
    });
  const reason = async (res: Response) => ((await res.json()) as { error: { reason: string } }).error.reason;

  test("POST /v1/leases/:id/proxy refuses weak grants, stale generations, bad bodies, and private hosts", async () => {
    const lease = await openLease(strict, KEY_A);
    const http1 = { proxy: { url: "http://203.0.113.10:3128" } };
    expect((await rotate(strict.origin, lease, "", http1)).status).toBe(401);
    expect((await rotate(strict.origin, lease, lease.read, http1)).status).toBe(403);
    expect((await rotate(strict.origin, lease, KEY_A, http1)).status).toBe(401);
    const stale = await rotate(strict.origin, lease, lease.full, http1, 7);
    expect(stale.status).toBe(409);
    expect(await reason(stale)).toBe("generation_mismatch");
    const empty = await rotate(strict.origin, lease, lease.full, {});
    expect(empty.status).toBe(400);
    expect(await reason(empty)).toBe("proxy_or_poolNext_required");
    const forbidden = [
      { url: "http://169.254.169.254:80" },
      { url: "http://10.0.0.5:3128" },
      { url: "socks5://192.168.1.2:1080" },
      { url: "http://203.0.113.10:3128", fallbackProxies: [{ url: "http://172.16.0.9:3128" }] },
      {
        url: "http://203.0.113.10:3128",
        routes: [{ domainPattern: "*.corp.test", proxy: { url: "http://[fd00::1]:8080" } }],
      },
      { url: "http://127.0.0.1:3128" },
      { url: "socks5h://localhost:1080" },
      { url: "http://[::1]:3128" },
    ];
    for (const config of forbidden) {
      const res = await rotate(strict.origin, lease, lease.full, { proxy: config });
      expect([res.status, await reason(res)]).toEqual([403, "proxy_host_forbidden"]);
    }
    const unresolved = await rotate(strict.origin, lease, lease.full, {
      proxy: { url: "http://proxy.belljar.invalid:3128" },
    });
    expect([unresolved.status, await reason(unresolved)]).toEqual([400, "proxy_resolution_failed"]);
    // Remote proxy DNS (socks5h / allowUpstreamHostnameResolution) is refused unless operator opts in.
    const remoteDns = await rotate(strict.origin, lease, lease.full, {
      proxy: { url: "socks5h://203.0.113.10:1080" },
    });
    expect([remoteDns.status, await reason(remoteDns)]).toEqual([403, "remote_proxy_dns_forbidden"]);
    const remoteDnsFlag = await rotate(strict.origin, lease, lease.full, {
      proxy: { url: "http://203.0.113.10:3128", allowUpstreamHostnameResolution: true },
    });
    expect([remoteDnsFlag.status, await reason(remoteDnsFlag)]).toEqual([403, "remote_proxy_dns_forbidden"]);
    // Malformed percent-encoding and port 0 return 400 (never 500).
    const badCred = await rotate(strict.origin, lease, lease.full, {
      proxy: { url: "socks5://bad%zz:pass@203.0.113.10:1080" },
    });
    expect(badCred.status).toBe(400);
    const badPort = await rotate(strict.origin, lease, lease.full, {
      proxy: { url: "http://203.0.113.10:0" },
    });
    expect(badPort.status).toBe(400);
    const noPool = await rotate(strict.origin, lease, lease.full, { poolNext: true });
    expect([noPool.status, await reason(noPool)]).toEqual([400, "proxy_pool_unavailable"]);
    expect(rotations).toHaveLength(0);
    // A public proxy host needs no opt-in.
    const publicExit = await rotate(strict.origin, lease, lease.full, {
      proxy: { url: "http://203.0.113.10:3128", label: "corp" },
    });
    expect([publicExit.status, ((await publicExit.json()) as RotateProxyReply).egressLabel]).toEqual([
      200,
      "corp",
    ]);
    expect(rotations).toHaveLength(1);
  });

  test("rotation succeeds for loopback SOCKS5/HTTP with opt-in, resets to direct, and draws from the pool", async () => {
    const lease = await openLease(open, KEY_A);
    const socks = await rotate(open.origin, lease, lease.full, {
      proxy: { url: `socks5://user:${PROXY_PASS}@127.0.0.1:1080`, tier: "residential", label: "resi-socks" },
    });
    expect(socks.status).toBe(200);
    expect(await socks.json()).toMatchObject({
      ok: true,
      tier: "residential",
      egressLabel: "resi-socks",
      hasUpstreamProxy: true,
    });
    const httpProxy = await rotate(open.origin, lease, lease.full, {
      proxy: { url: "http://127.0.0.1:3128", tier: "isp" },
      closeActiveConnections: false,
    });
    expect(((await httpProxy.json()) as RotateProxyReply).tier).toBe("isp");
    const direct = (await (
      await rotate(open.origin, lease, lease.full, { proxy: null })
    ).json()) as RotateProxyReply;
    expect(direct).toMatchObject({ ok: true, tier: "direct", hasUpstreamProxy: false });
    const fromPool = await rotate(open.origin, lease, lease.full, {
      poolNext: true,
      domain: "shop.example.com",
    });
    const pooled = (await fromPool.json()) as RotateProxyReply;
    expect([fromPool.status, pooled.tier, pooled.egressLabel]).toEqual([200, "residential", "resi-a"]);
    expect(pooled.rotationCount).toBeGreaterThan(direct.rotationCount);
    expect(rotations.at(-1)?.url).toContain("127.0.0.1:9");
    pool.recordFailure(0, "tunnel_error");
    const cooled = await rotate(open.origin, lease, lease.full, { poolNext: true });
    expect([cooled.status, await reason(cooled)]).toEqual([503, "no_healthy_proxy_exit"]);

    await service.flush();
    const { events } = await service.query({ event: "lease.proxy_rotated", limit: 1000 });
    const mine = events.filter((e) => e.leaseId === lease.id);
    expect(mine).toHaveLength(4);
    expect(mine[0]?.meta).toEqual({
      tier: "residential",
      egressLabel: "resi-socks",
      rotationCount: expect.any(Number),
    });
    const text = JSON.stringify(events);
    for (const secret of [PROXY_PASS, "pool-pass", "socks5://", "127.0.0.1", "user:"])
      expect(text).not.toContain(secret);
  });

  const fetchBody = (
    body: Record<string, unknown>,
    key: string | undefined = KEY_A,
    origin = fetcher.origin,
  ) =>
    call(origin, HTTP_V1_ROUTES.fetch, key, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("POST /v1/fetch enforces API keys, media type, body shape, and actor egress policy", async () => {
    const page = `${targetOrigin}/page`;
    const loop = { url: page, allowLoopbackOrigins: [targetOrigin] };
    expect((await fetchBody(loop, "")).status).toBe(401);
    expect((await fetchBody(loop, "belljar_sk_wrong_key_0123456789abcdef")).status).toBe(401);
    const textBody = await call(fetcher.origin, HTTP_V1_ROUTES.fetch, KEY_A, { method: "POST", body: "{}" });
    expect(textBody.status).toBe(415);
    expect((await fetchBody({ url: "ftp://x" })).status).toBe(400);
    const cases: [Record<string, unknown>, string | undefined, string, string][] = [
      [{ url: page }, KEY_A, fetcher.origin, "origin_not_allowed"],
      [
        { url: page, allowPublicInternet: true },
        KEY_CLOSED,
        fetcher.origin,
        "public_internet_forbidden_by_policy",
      ],
      [
        { url: page, allowedOrigins: ["https://example.com"] },
        KEY_CLOSED,
        fetcher.origin,
        "public_internet_forbidden_by_policy",
      ],
      [loop, KEY_CLOSED, fetcher.origin, "loopback_forbidden_by_policy"],
      [loop, KEY_A, noLoopback.origin, "loopback_origin_forbidden"],
      [
        { url: "http://169.254.169.254/latest/meta-data/", allowPublicInternet: true },
        KEY_A,
        fetcher.origin,
        "ssrf_blocked",
      ],
      [
        { url: "https://docs.python.org/3/", allowedOrigins: ["https://www.wikipedia.org"] },
        KEY_A,
        fetcher.origin,
        "origin_not_allowed",
      ],
      [{ url: page, allowedOrigins: ["https://www.wikipedia.org"] }, KEY_A, fetcher.origin, "ssrf_blocked"],
    ];
    for (const [body, key, origin, want] of cases) {
      const res = await fetchBody(body, key, origin);
      expect([res.status, await reason(res)]).toEqual([403, want]);
    }
  });

  test("POST /v1/fetch tunnels through the default upstream proxy and trusts the --ca-bundle roots", async () => {
    const before = proxy.stats.connects;
    const res = await fetchBody({
      url: `${targetOrigin}/page`,
      allowLoopbackOrigins: [targetOrigin],
      format: "text",
    });
    expect(res.status).toBe(200);
    const reply = (await res.json()) as RemoteFetchReply;
    expect(reply.content).toContain("corporate ok");
    expect(reply.title).toBe("Corp");
    expect(reply.egressMeteringStats).toMatchObject({ tier: "isp", egressLabel: "corp-isp" });
    expect(reply.egressMeteringStats?.totalBilledBytes).toBeGreaterThan(0);
    expect(proxy.stats.connects).toBeGreaterThan(before);
    // Same request on a daemon without the bundle: the private CA is untrusted, so the fetch fails.
    const untrusted = await fetchBody(
      { url: `${targetOrigin}/page`, allowLoopbackOrigins: [targetOrigin] },
      KEY_A,
      noCa.origin,
    );
    expect([untrusted.status, await reason(untrusted)]).toEqual([502, "fetch_failed"]);
  });

  test("POST /v1/fetch injects the caller's own profile cookies; foreign is 404 and revoked is 403", async () => {
    const savedAtMs = Date.now();
    const cookie = { name: "sid", value: COOKIE_VALUE, domain: "127.0.0.1", path: "/", httpOnly: true };
    for (const profileId of ["corp", "gone"]) {
      await profileStore.saveAsync({
        principalId: "tenant-a",
        profileId,
        allowedOrigins: [targetOrigin],
        data: { cookies: [cookie], origins: [], savedAtMs },
      });
    }
    await profileStore.revokeAsync("tenant-a", "gone");
    const base = { url: `${targetOrigin}/page`, allowLoopbackOrigins: [targetOrigin] };
    delete seen.cookie;
    const ok = await fetchBody({ ...base, profileId: "corp" });
    expect(ok.status).toBe(200);
    expect(lastCookie()).toBe(`sid=${COOKIE_VALUE}`);
    delete seen.cookie;
    const foreign = await fetchBody({ ...base, profileId: "corp" }, KEY_B);
    const missing = await fetchBody({ ...base, profileId: "nope" }, KEY_B);
    expect([foreign.status, await foreign.text()].join()).not.toContain(COOKIE_VALUE);
    expect([missing.status, foreign.status]).toEqual([404, 404]);
    expect(lastCookie()).toBeUndefined();
    const revoked = await fetchBody({ ...base, profileId: "gone" });
    expect([revoked.status, await reason(revoked)]).toEqual([403, "profile_profile_revoked"]);
    const noStore = await fetchBody({ ...base, profileId: "corp" }, KEY_A, noCa.origin);
    expect([noStore.status, await reason(noStore)]).toEqual([400, "profile_store_unavailable"]);

    await service.flush();
    const { events } = await service.query({ event: "fetch.executed", limit: 1000 });
    const outcomes = new Set(events.map((e) => e.outcome));
    expect(outcomes).toEqual(new Set(["ok", "denied", "error"]));
    const okEvent = events.find((e) => e.outcome === "ok" && e.principalId === "tenant-a");
    expect(okEvent).toMatchObject({ credentialId: "a", meta: { status: 200, format: expect.any(String) } });
    expect(okEvent?.meta?.bytes).toBeGreaterThan(0);
    const text = JSON.stringify((await service.query({ limit: 1000 })).events);
    for (const secret of [COOKIE_VALUE, PROXY_PASS, PROXY_USER]) expect(text).not.toContain(secret);
  });

  test("--ca-bundle parses from flag or env, and a missing or invalid bundle fails closed", async () => {
    const good = join(dir, "bundle.pem");
    writeFileSync(good, certs.caPem);
    const bad = join(dir, "bad.pem");
    writeFileSync(bad, "-----BEGIN CERTIFICATE-----\nnot-base64\n-----END CERTIFICATE-----\n");
    const flag = parseDaemonCliArgs(["--ca-bundle", good], {});
    expect(flag.ok && flag.config.caBundlePath).toBe(good);
    const env = parseDaemonCliArgs([], { BELLJAR_CA_BUNDLE: good });
    expect(env.ok && env.config.caBundlePath).toBe(good);
    expect(readCaBundle(good)).toEqual({ ok: true, pem: certs.caPem });
    expect(readCaBundle(bad).ok).toBe(false);
    expect(readCaBundle(join(dir, "missing.pem")).ok).toBe(false);
    expect(await runDaemonMain(["--ca-bundle", bad, "--port", "0"])).toBe(1);
    expect(await runDaemonMain(["--ca-bundle", join(dir, "missing.pem"), "--port", "0"])).toBe(1);
    expect(() =>
      startDaemon({ apiKeys: API_KEYS, customBackend: {} as never, caBundlePem: "nope" }),
    ).toThrow();
  });

  test("assertPublicProxyHosts returns pinned IPs and handleLeaseProxyRotate re-checks grant after async DNS", async () => {
    const pins = await assertPublicProxyHosts(
      { url: "http://rebind.proxy.test:8080", tier: "isp" },
      false,
      async () => [{ address: "203.0.113.55", family: 4 }],
    );
    expect(pins.get("rebind.proxy.test")).toEqual({ ip: "203.0.113.55", family: 4 });

    const lease = await openLease(strict, KEY_A);
    const beforeCount = rotations.length;
    const req = new Request(`${strict.origin}${HTTP_V1_ROUTES.leaseProxy(lease.id)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${lease.full}`,
        "if-match": formatGenerationEtag(lease.generation),
        "content-type": "application/json",
      },
      body: JSON.stringify({ proxy: { url: "http://mid-dns.proxy.test:8080", tier: "isp" } }),
    });
    await expect(
      handleLeaseProxyRotate(req, lease.id, strict.manager, "req-recheck", async () => {
        strict.auth.revokeLeaseGrants(lease.id);
        return [{ address: "203.0.113.56", family: 4 }];
      }),
    ).rejects.toThrow();
    expect(rotations.length).toBe(beforeCount);
  });
});
