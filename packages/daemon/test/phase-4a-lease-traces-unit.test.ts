// SPDX-License-Identifier: Apache-2.0
// `/v1/leases/:id/traces*` on the daemon without Chrome: a synthetic provider hands out a fake control, while
// lease custody, the real RuntimeSession tracer, SecretVault redaction, audit, and ArtifactStore archival run.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  type LeaseStatus,
  MemoryArtifactStore,
  StaleGenerationError,
} from "@belljar/contracts";
import { AuditService } from "@belljar/contracts/audit";
import {
  decodeTracePubKeyHeader,
  type LeaseTraceSummary,
  type ListLeaseTracesReply,
  MAX_TRACES_PER_LEASE,
  TRACE_V1_ROUTES as R,
  type StartLeaseTraceReply,
  TRACE_PUBKEY_HEADER,
  TRACE_SHA256_HEADER,
} from "@belljar/contracts/traces";
import { SecretVault } from "@belljar/engine";
import { parseAndVerifyTrace } from "@belljar/runtime";
import { startDaemon } from "../src/index.ts";

for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
  delete process.env[name];
}

const KEY_A = "belljar_sk_leasetraces_tenant_a_0123456789";
const KEY_B = "belljar_sk_leasetraces_tenant_b_0123456789";
const SECRET = "tr4ce-Secret-Value-77";
const enc = encodeURIComponent;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function syntheticBackend(hooks?: {
  onSeal?: (leaseId: string) => void;
  onClear?: (leaseId: string) => void;
  onRevoke?: (leaseId: string) => void;
  onNavigate?: (leaseId: string, url: string) => Promise<void> | void;
}) {
  const vaults = new Map<string, SecretVault>();
  const now = () => Date.now();
  const vaultOf = (leaseId: string, generation: number) => {
    if (generation !== 1) throw new StaleGenerationError(leaseId, generation, 1);
    const vault = vaults.get(leaseId);
    if (!vault) throw new Error("no vault");
    return vault;
  };
  const leaseSecrets = {
    getVault: (leaseId: string) => vaults.get(leaseId),
    register(leaseId: string, generation: number, req: { name: string; value: string }, principalId: string) {
      const { name, value, ...scope } = req;
      return vaultOf(leaseId, generation).register(name, value, { ...scope, principalId } as never);
    },
    list: (leaseId: string, generation: number) => vaultOf(leaseId, generation).list(),
    delete: (leaseId: string, generation: number, name: string) => vaultOf(leaseId, generation).delete(name),
    seal: (leaseId: string) => {
      hooks?.onSeal?.(leaseId);
      vaults.get(leaseId)?.sealForTeardown();
    },
    clear: (leaseId: string) => {
      hooks?.onClear?.(leaseId);
      vaults.get(leaseId)?.clear();
    },
  };
  return {
    capacity: () => ({
      nodeId: "node-traces",
      bootId: "boot-traces",
      sampledAtMs: now(),
      state: "accepting",
      engineDigest: "fixture",
      isolation: "process_single_use",
      renderModes: ["headless-new"],
      warmSlots: 0,
      activeSlots: 0,
      maxActiveSlots: 64,
      freeMemoryMiB: 8192,
      freeCores: 8,
      coldCost: { memoryMiB: 1, cores: 0.01 },
      warmPromotionCost: { memoryMiB: 1, cores: 0.01 },
    }),
    status: () => undefined,
    stopRefill() {},
    async close() {},
    leaseSecrets,
    provider: {
      async acquire(spec: { principalId: string }, requestId: string, deadlineMs: number) {
        const leaseId = randomUUID();
        vaults.set(leaseId, new SecretVault());
        const lease = { leaseId, requestId, principalId: spec.principalId, acquiredAtMs: now() };
        return { ok: true, ...lease, deadlineMs, generation: 1, state: "pending" };
      },
      async ready(pending: Record<string, unknown>) {
        return {
          lease: { ...pending, readyAtMs: now() },
          receipt: {},
          controlToken: { token: randomUUID() },
        };
      },
      async openControl({ leaseId, generation }: { leaseId: string; generation: number }) {
        return {
          leaseId,
          generation,
          role: "owner",
          capability: "full",
          async navigate(url: string) {
            await hooks?.onNavigate?.(leaseId, url);
            return { url, finalUrl: url, status: 200, navMs: 1, receipt: { outcome: "success" } };
          },
          getLastMainDocumentStatus: () => 200,
          networkReceipts: () => [],
          bytesByResourceType: () => ({}),
          flightTrace: () => ({ leaseId, generation, principalId: "tenant-a", startedAtMs: 0, actions: [] }),
          async ensureSecretGuardsArmed() {},
          async close() {},
        };
      },
      async revokeLease(leaseId: string) {
        hooks?.onRevoke?.(leaseId);
      },
      async end(leaseId: string, generation: number, reason: string) {
        const t = now();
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
const reason = async (res: Response) => ((await res.json()) as { error: { reason: string } }).error.reason;
const ifMatch = (gen = 1) => ({ "if-match": formatGenerationEtag(gen) });
const json = { "content-type": "application/json" };

async function openLease(origin: string) {
  const res = await call(origin, "/v1/leases?waitMs=2000", KEY_A, {
    method: "POST",
    headers: { ...json, "idempotency-key": randomUUID() },
    body: JSON.stringify({ ttlMs: 60_000 }),
  });
  expect(res.status).toBe(201);
  const created = (await res.json()) as CreateReply;
  let status: LeaseStatus = created.status;
  for (let i = 0; i < 15 && !(status.ready && status.owner); i++) {
    const poll = await call(origin, `/v1/leases/${enc(created.handle)}?waitMs=2000&include=owner`, KEY_A);
    status = (await poll.json()) as LeaseStatus;
  }
  if (!status.owner) throw new Error(`lease not ready: ${JSON.stringify(status)}`);
  const attach = await call(origin, `/v1/leases/${enc(created.handle)}/control`, status.owner.token, {
    method: "POST",
    headers: { ...ifMatch(status.generation), ...json },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  expect(attach.status).toBe(200);
  return { id: created.handle, full: ((await attach.json()) as ControlAttachReply).grant.token };
}

describe("lease traces routes (no Chrome)", () => {
  const audit = new AuditService({ nodeId: "node-traces" });
  const store = new MemoryArtifactStore();
  const lifecycleEvents: Array<{ leaseId: string; kind: string }> = [];
  let navGate: { leaseId: string; promise: Promise<void> } | null = null;
  let daemon: ReturnType<typeof startDaemon>;
  let origin = "";

  beforeAll(() => {
    daemon = startDaemon({
      nodeId: "node-traces",
      bootId: `boot-traces-${randomUUID()}`,
      hostname: "127.0.0.1",
      port: 0,
      customBackend: syntheticBackend({
        onSeal: (leaseId) => lifecycleEvents.push({ leaseId, kind: "seal" }),
        onRevoke: (leaseId) => lifecycleEvents.push({ leaseId, kind: "revoke" }),
        onClear: (leaseId) => lifecycleEvents.push({ leaseId, kind: "clear" }),
        onNavigate: async (leaseId) => {
          if (navGate && navGate.leaseId === leaseId) await navGate.promise;
        },
      }) as never,
      apiKeys: [
        { keyId: "a", key: KEY_A, principalId: "tenant-a" },
        { keyId: "b", key: KEY_B, principalId: "tenant-b" },
      ],
      auditService: audit,
      artifactStore: store,
    });
    origin = daemon.origin;
  });
  afterAll(async () => {
    await daemon?.close();
    await audit.close();
  });

  const grant = (leaseId: string, capability: "read" | "interact" | "full", principalId = "tenant-a") =>
    daemon.auth.issueGrant({
      leaseId,
      generation: 1,
      principalId,
      scope: "session",
      capability,
      expiresAtMs: Date.now() + 60_000,
      creatorKeyId: "a",
      creatorKeyVersion: 1,
    }).token;
  const start = (id: string, token: string, body?: unknown, gen = 1) =>
    call(origin, R.leaseTraceStart(id), token, {
      method: "POST",
      headers: { ...ifMatch(gen), ...(body === undefined ? {} : json) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const stop = (id: string, token: string, gen = 1) =>
    call(origin, R.leaseTraceStop(id), token, { method: "POST", headers: ifMatch(gen) });
  const goto = (id: string, token: string, url: string) =>
    call(origin, `/v1/leases/${enc(id)}/ops`, token, {
      method: "POST",
      headers: { ...ifMatch(), ...json, "x-belljar-state": "none" },
      body: JSON.stringify({ op: "goto", args: { url } }),
    });

  test("start, record, stop, list, and download a signed trace with redacted secrets", async () => {
    const lease = await openLease(origin);
    const secret = await call(origin, `/v1/leases/${enc(lease.id)}/secrets`, lease.full, {
      method: "POST",
      headers: { ...ifMatch(), ...json },
      body: JSON.stringify({ name: "TOKEN", value: SECRET, allowedOrigins: ["https://shop.test"] }),
    });
    expect(secret.status).toBe(201);

    const started = await start(lease.id, lease.full, { traceId: "checkout-1" });
    expect(started.status).toBe(201);
    expect((await started.json()) as StartLeaseTraceReply).toMatchObject({
      traceId: "checkout-1",
      active: true,
      recordCredentialedGets: false,
    });
    expect(await reason(await start(lease.id, lease.full))).toBe("trace_already_active");
    const nav = await goto(lease.id, lease.full, `https://shop.test/cart?note=${SECRET}`);
    expect(nav.status).toBe(200);

    const live = (await (
      await call(origin, R.leaseTraces(lease.id), lease.full)
    ).json()) as ListLeaseTracesReply;
    expect(live.active?.traceId).toBe("checkout-1");

    const stopped = await stop(lease.id, lease.full);
    expect(stopped.status).toBe(200);
    const summary = (await stopped.json()) as LeaseTraceSummary;
    expect(summary).toMatchObject({ traceId: "checkout-1", archived: true });
    expect(await reason(await stop(lease.id, lease.full))).toBe("trace_not_active");
    expect(await reason(await start(lease.id, lease.full, { traceId: "checkout-1" }))).toBe(
      "trace_already_exists",
    );

    const listed = (await (
      await call(origin, R.leaseTraces(lease.id), KEY_A)
    ).json()) as ListLeaseTracesReply;
    expect(listed.active).toBeUndefined();
    expect(listed.traces.map((t) => t.traceId)).toEqual(["checkout-1"]);

    const file = await call(origin, R.leaseTrace(lease.id, "checkout-1"), grant(lease.id, "read"));
    expect(file.status).toBe(200);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ndjson = new TextDecoder().decode(bytes);
    expect(file.headers.get(TRACE_SHA256_HEADER)).toBe(sha(bytes));
    expect(summary.sha256).toBe(sha(bytes));
    const pem = decodeTracePubKeyHeader(file.headers.get(TRACE_PUBKEY_HEADER));
    expect(pem).toBe(summary.publicKeyPem);
    expect(() => parseAndVerifyTrace(ndjson, pem ?? undefined)).not.toThrow();
    expect(ndjson).toContain("shop.test/cart");
    expect(ndjson).not.toContain(SECRET);
    expect(ndjson).toContain("REDACTED");

    await audit.flush();
    const events = await audit.query({ leaseId: lease.id, limit: 100 });
    const kinds = events.events.map((e) => e.event);
    expect(kinds).toEqual(expect.arrayContaining(["trace.started", "trace.stopped", "trace.downloaded"]));
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  test("grants, tenants, generations, and the strict start body are enforced", async () => {
    const lease = await openLease(origin);
    for (const cap of ["read", "interact"] as const) {
      const token = grant(lease.id, cap);
      expect((await start(lease.id, token)).status).toBe(403);
      expect((await stop(lease.id, token)).status).toBe(403);
      expect((await call(origin, R.leaseTraces(lease.id), token)).status).toBe(200);
    }
    const foreign = grant(lease.id, "full", "tenant-b");
    expect((await start(lease.id, foreign)).status).toBe(404);
    expect((await call(origin, R.leaseTraces(lease.id), foreign)).status).toBe(404);
    expect((await call(origin, R.leaseTraces(lease.id), KEY_B)).status).toBe(404);
    expect((await start(lease.id, lease.full, {}, 2)).status).toBe(409);
    const noIfMatch = await call(origin, R.leaseTraceStart(lease.id), lease.full, { method: "POST" });
    expect(noIfMatch.status).toBe(428);
    for (const body of [
      { privateKeyPem: "-----BEGIN PRIVATE KEY-----" },
      { extra: 1 },
      { traceId: "../x" },
      { traceId: "start" },
      { traceId: "stop" },
    ]) {
      expect((await start(lease.id, lease.full, body)).status).toBe(400);
    }
    expect(await reason(await call(origin, R.leaseTrace(lease.id, "missing"), lease.full))).toBe(
      "trace_not_found",
    );
    expect((await call(origin, `${R.leaseTraces(lease.id)}/bad%20id`, lease.full)).status).toBe(400);
  });

  test(`refuses the ${MAX_TRACES_PER_LEASE + 1}th trace on a lease`, async () => {
    const lease = await openLease(origin);
    for (let i = 0; i < MAX_TRACES_PER_LEASE; i++) {
      expect((await start(lease.id, lease.full)).status).toBe(201);
      expect((await stop(lease.id, lease.full)).status).toBe(200);
    }
    const refused = await start(lease.id, lease.full);
    expect(refused.status).toBe(429);
    expect(await reason(refused)).toBe("trace_limit_exceeded");
  });

  test("teardown finalizes an active trace and archives it for the owner's API key only", async () => {
    const lease = await openLease(origin);
    expect((await start(lease.id, lease.full, { traceId: "at-close" })).status).toBe(201);
    expect((await goto(lease.id, lease.full, "https://docs.test/a")).status).toBe(200);
    const del = await call(origin, `/v1/leases/${enc(lease.id)}?sync=1`, KEY_A, {
      method: "DELETE",
      headers: ifMatch(),
    });
    expect(del.status).toBe(200);

    const listed = await call(origin, R.leaseTraces(lease.id), KEY_A);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as ListLeaseTracesReply;
    expect(body.archived).toBe(true);
    expect(body.traces).toMatchObject([{ traceId: "at-close", archived: true }]);

    const file = await call(origin, R.leaseTrace(lease.id, "at-close"), KEY_A);
    expect(file.status).toBe(200);
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect(file.headers.get(TRACE_SHA256_HEADER)).toBe(body.traces[0]?.sha256 ?? "");
    const pem = decodeTracePubKeyHeader(file.headers.get(TRACE_PUBKEY_HEADER)) ?? undefined;
    const verified = parseAndVerifyTrace(new TextDecoder().decode(bytes), pem);
    expect(verified).toBeDefined();
    expect(new TextDecoder().decode(bytes)).toContain("docs.test/a");

    for (const path of [R.leaseTraces(lease.id), R.leaseTrace(lease.id, "at-close")]) {
      expect((await call(origin, path, KEY_B)).status).toBe(404);
    }
    expect((await call(origin, R.leaseTraces(lease.id), lease.full)).status).toBe(403);
  });

  test("teardown seals secrets before revoke, redacts in-flight trace entries, then clears vault", async () => {
    const lease = await openLease(origin);
    const reg = await call(origin, `/v1/leases/${enc(lease.id)}/secrets`, lease.full, {
      method: "POST",
      headers: { ...ifMatch(), ...json },
      body: JSON.stringify({ name: "PIN", value: SECRET, allowedOrigins: ["https://vault.test"] }),
    });
    expect(reg.status).toBe(201);
    expect((await start(lease.id, lease.full, { traceId: "teardown-secret" })).status).toBe(201);

    const gate = Promise.withResolvers<void>();
    navGate = { leaseId: lease.id, promise: gate.promise };
    const inFlightNav = goto(lease.id, lease.full, `https://vault.test/done?echo=${SECRET}`);
    await Bun.sleep(15);

    const delPromise = call(origin, `/v1/leases/${enc(lease.id)}?sync=1`, KEY_A, {
      method: "DELETE",
      headers: ifMatch(),
    });
    await Bun.sleep(25);
    gate.resolve();
    navGate = null;
    await inFlightNav.catch(() => {});
    const del = await delPromise;
    expect(del.status).toBe(200);

    const order = lifecycleEvents.filter((e) => e.leaseId === lease.id).map((e) => e.kind);
    expect(order).toEqual(["seal", "revoke", "clear"]);

    const file = await call(origin, R.leaseTrace(lease.id, "teardown-secret"), KEY_A);
    expect(file.status).toBe(200);
    const ndjson = await file.text();
    expect(ndjson).toContain("vault.test/done");
    expect(ndjson).toContain("[REDACTED:PIN]");
    expect(ndjson).not.toContain(SECRET);
  });

  test("concurrent POST /traces/start and DELETE ?sync=1 serialize cleanly with an in-flight POST /traces/stop", async () => {
    const lease = await openLease(origin);
    expect((await start(lease.id, lease.full, { traceId: "race-1" })).status).toBe(201);

    const gate = Promise.withResolvers<void>();
    navGate = { leaseId: lease.id, promise: gate.promise };
    const inFlightNav = goto(lease.id, lease.full, "https://race.test/step");
    await Bun.sleep(15);

    // stopTrace blocks on runtime.withTurn behind inFlightNav; concurrent start must fail 409,
    // and DELETE ?sync=1 must wait for stop + archival before returning 200.
    const stopPromise = stop(lease.id, lease.full);
    await Bun.sleep(15);
    const racingStart = await start(lease.id, lease.full, { traceId: "race-1" });
    expect(racingStart.status).toBe(409);
    expect(await reason(racingStart)).toBe("trace_already_active");

    const delPromise = call(origin, `/v1/leases/${enc(lease.id)}?sync=1`, KEY_A, {
      method: "DELETE",
      headers: ifMatch(),
    });
    await Bun.sleep(15);
    gate.resolve();
    navGate = null;

    const [, stopRes, delRes] = await Promise.all([inFlightNav, stopPromise, delPromise]);
    expect(stopRes.status).toBe(200);
    expect(delRes.status).toBe(200);

    // Immediately after DELETE ?sync=1 returns, the archived trace must be readable.
    const archived = await call(origin, R.leaseTrace(lease.id, "race-1"), KEY_A);
    expect(archived.status).toBe(200);
    expect(await archived.text()).toContain("race.test/step");
  });
});
