// SPDX-License-Identifier: Apache-2.0
// `/v1/leases/:id/secrets` on the daemon and through the FleetRouter, without Chrome. A synthetic backend
// holds real SecretVaults per lease; the router runs as a child process in front of the daemon.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  type LeaseStatus,
  type SecretHandle,
  SecretVaultError,
  StaleGenerationError,
} from "@belljar/contracts";
import { AuditService } from "@belljar/contracts/audit";
import { MAX_SECRETS_PER_LEASE, type RegisterLeaseSecretRequest } from "@belljar/contracts/secrets";
import { SecretVault } from "@belljar/engine";
import { DaemonAudit } from "../src/audit-wiring.ts";
import { startDaemon } from "../src/index.ts";

const KEY_A = "belljar_sk_leasesecrets_tenant_a_0123456789";
const CAP_KEY = "belljar_cap_leasesecrets_0123456789abcdef";
const VALUE = "s3cr3t-Plaintext-Value-42";
const ROUTER_ENTRY = resolve(import.meta.dir, "../../fleet/src/main.ts");
const enc = encodeURIComponent;

/** Synthetic host backend: real per-lease SecretVaults, optional secrets support, observable guard arming. */
function syntheticBackend(withSecrets: boolean, nodeId: string) {
  const vaults = new Map<string, SecretVault>();
  const calls = {
    cleared: [] as string[],
    getVault: 0,
    armed: 0,
    failArm: false,
    onArm: undefined as (() => Promise<void>) | undefined,
  };
  const vaultOf = (leaseId: string, generation: number) => {
    if (generation !== 1) throw new StaleGenerationError(leaseId, generation, 1);
    const vault = vaults.get(leaseId);
    if (!vault) throw new SecretVaultError("tripwire_unavailable", "no lease vault");
    return vault;
  };
  const leaseSecrets = {
    getVault: (leaseId: string) => {
      calls.getVault += 1;
      return vaults.get(leaseId);
    },
    register(leaseId: string, generation: number, request: RegisterLeaseSecretRequest, principalId: string) {
      const tx = this.registerWithRestore(leaseId, generation, request, principalId);
      tx.commit();
      return tx.handle;
    },
    registerWithRestore(
      leaseId: string,
      generation: number,
      request: RegisterLeaseSecretRequest,
      principalId: string,
    ) {
      const vault = vaultOf(leaseId, generation);
      const replacing = vault.list().some((h) => h.name === request.name);
      if (!replacing && vault.size >= MAX_SECRETS_PER_LEASE) {
        throw new SecretVaultError("secret_limit_exceeded", "full");
      }
      const { name, value, ...scope } = request;
      return vault.registerWithRestore(name, value, { ...scope, principalId });
    },
    list: (leaseId: string, generation: number) => vaultOf(leaseId, generation).list(),
    delete: (leaseId: string, generation: number, name: string) => vaultOf(leaseId, generation).delete(name),
    clear(leaseId: string) {
      calls.cleared.push(leaseId);
      vaults.get(leaseId)?.clear();
    },
  };
  const now = () => Date.now();
  const backend = {
    capacity: () => ({
      nodeId,
      bootId: `boot-${nodeId}`,
      sampledAtMs: now(),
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
    ...(withSecrets ? { leaseSecrets } : {}),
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
      async openControl() {
        return {
          bytesByResourceType: () => ({}),
          networkReceipts: () => [],
          async close() {},
          async ensureSecretGuardsArmed() {
            calls.armed += 1;
            if (calls.onArm) await calls.onArm();
            if (calls.failArm) throw new Error("arm failed");
          },
        };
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
  return { backend, calls, vaults };
}

const call = (origin: string, path: string, token: string | undefined, init: RequestInit = {}) =>
  fetch(`${origin}${path}`, {
    ...init,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
const reason = async (res: Response) => ((await res.json()) as { error: { reason: string } }).error.reason;

interface OpenLease {
  id: string;
  full: string;
  secretsSupported: boolean | undefined;
}

async function openLease(origin: string): Promise<OpenLease> {
  const res = await call(origin, "/v1/leases?waitMs=2000", KEY_A, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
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
    headers: { "if-match": formatGenerationEtag(status.generation), "content-type": "application/json" },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  expect(attach.status).toBe(200);
  const reply = (await attach.json()) as ControlAttachReply;
  return { id: created.handle, full: reply.grant.token, secretsSupported: reply.secretsSupported };
}

const secretsPath = (lease: { id: string }, name?: string) =>
  `/v1/leases/${enc(lease.id)}/secrets${name === undefined ? "" : `/${name}`}`;
const register = (origin: string, lease: { id: string }, token: string, body: unknown, gen = 1) =>
  call(origin, secretsPath(lease), token, {
    method: "POST",
    headers: { "content-type": "application/json", "if-match": formatGenerationEtag(gen) },
    body: JSON.stringify(body),
  });
const remove = (origin: string, lease: { id: string }, token: string, name: string, gen = 1) =>
  call(origin, secretsPath(lease, name), token, {
    method: "DELETE",
    headers: { "if-match": formatGenerationEtag(gen) },
  });
const secretBody = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  value: VALUE,
  allowedOrigins: ["https://api.example.com"],
  ...extra,
});

describe("lease secrets routes (no Chrome)", () => {
  const dir = mkdtempSync(join(tmpdir(), "belljar-lease-secrets-"));
  const journal = join(dir, "journal.sqlite");
  const audit = new AuditService({ nodeId: "node-ls" });
  const withSecrets = syntheticBackend(true, "node-ls");
  const without = syntheticBackend(false, "node-plain");
  let daemon: ReturnType<typeof startDaemon>;
  let plain: ReturnType<typeof startDaemon>;
  let router: ChildProcess | undefined;
  let routerOrigin = "";
  const apiKeys = [{ keyId: "a", key: KEY_A, principalId: "tenant-a" }];

  beforeAll(async () => {
    const base = {
      hostname: "127.0.0.1",
      port: 0,
      apiKeys,
      capacityReaderKeys: [CAP_KEY],
      auditService: audit,
    };
    daemon = startDaemon({
      ...base,
      nodeId: "node-ls",
      bootId: "boot-node-ls",
      journalDbPath: journal,
      customBackend: withSecrets.backend as never,
    });
    plain = startDaemon({ ...base, nodeId: "node-plain", customBackend: without.backend as never });
    writeFileSync(join(dir, "keys"), `tenant-a:a:${KEY_A}\n`, { mode: 0o600 });
    writeFileSync(join(dir, "cap"), `${CAP_KEY}\n`, { mode: 0o600 });
    const args = ["--port", "0", "--nodes", `node-ls=${daemon.origin}`, "--api-keys-file", join(dir, "keys")];
    args.push(
      "--capacity-key-file",
      join(dir, "cap"),
      "--allow-ephemeral-intents",
      "--allow-ephemeral-secret",
    );
    const child = spawn(process.execPath, [ROUTER_ENTRY, ...args], {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, HOME: dir },
    });
    router = child;
    routerOrigin = await new Promise<string>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("router did not start")), 15_000);
      createInterface({ input: child.stdout }).on("line", (line) => {
        const parsed = JSON.parse(line) as { event?: string; url?: string };
        if (parsed.event === "router_listening" && parsed.url) {
          clearTimeout(timer);
          res(parsed.url);
        }
      });
    });
  }, 30_000);

  afterAll(async () => {
    router?.kill("SIGTERM");
    if (router && router.exitCode === null) await once(router, "exit");
    await daemon?.close();
    await plain?.close();
    await audit.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const grant = (lease: OpenLease, capability: "read" | "interact" | "full", principalId = "tenant-a") =>
    daemon.auth.issueGrant({
      leaseId: lease.id,
      generation: 1,
      principalId,
      scope: "session",
      capability,
      expiresAtMs: Date.now() + 60_000,
      creatorKeyId: "a",
      creatorKeyVersion: 1,
    }).token;

  test("register, list, and delete need the right grant, If-Match, and principal; values never echo", async () => {
    const lease = await openLease(daemon.origin);
    expect(lease.secretsSupported).toBe(true);
    const read = grant(lease, "read");
    const interact = grant(lease, "interact");
    const foreign = grant(lease, "full", "tenant-b");
    const armedBefore = withSecrets.calls.armed;
    const created = await register(
      daemon.origin,
      lease,
      lease.full,
      secretBody("API", {
        inject: {
          target: { kind: "header", name: "Authorization", prefix: "Bearer " },
        },
      }),
    );
    expect(created.status).toBe(201);
    const text = await created.text();
    expect(text).not.toContain(VALUE);
    expect(JSON.parse(text) as SecretHandle).toMatchObject({
      name: "API",
      blindOnly: true,
      principalId: "tenant-a",
    });
    expect(withSecrets.calls.armed).toBe(armedBefore + 1);
    expect(withSecrets.calls.getVault).toBeGreaterThan(0);

    expect((await register(daemon.origin, lease, read, secretBody("X"))).status).toBe(403);
    expect((await register(daemon.origin, lease, interact, secretBody("X"))).status).toBe(403);
    expect((await register(daemon.origin, lease, foreign, secretBody("X"))).status).toBe(404);
    const stale = await register(daemon.origin, lease, lease.full, secretBody("X"), 7);
    expect([stale.status, await reason(stale)]).toEqual([409, "generation_mismatch"]);
    const noIfMatch = await call(daemon.origin, secretsPath(lease), lease.full, {
      method: "POST",
      body: JSON.stringify(secretBody("X")),
    });
    expect(noIfMatch.status).toBe(428);

    for (const token of [read, interact, lease.full]) {
      const listed = await call(daemon.origin, secretsPath(lease), token);
      expect(listed.status).toBe(200);
      const body = await listed.text();
      expect(body).not.toContain(VALUE);
      expect((JSON.parse(body) as { secrets: SecretHandle[] }).secrets.map((h) => h.name)).toEqual(["API"]);
    }
    expect((await call(daemon.origin, secretsPath(lease), foreign)).status).toBe(404);

    expect((await remove(daemon.origin, lease, read, "API")).status).toBe(403);
    expect((await remove(daemon.origin, lease, lease.full, "API", 3)).status).toBe(409);
    const badName = await remove(daemon.origin, lease, lease.full, "a%2Fb");
    expect([badName.status, await reason(badName)]).toEqual([400, "invalid_secret_name"]);
    const deleted = await remove(daemon.origin, lease, lease.full, "API");
    expect([deleted.status, await deleted.json()]).toEqual([200, { deleted: true, name: "API" }]);
    const again = await remove(daemon.origin, lease, lease.full, "API");
    expect(await again.json()).toEqual({ deleted: false, name: "API" });
  });

  test("invalid payloads are 400 without the value; the cap is 429; replacing at the cap is allowed", async () => {
    const lease = await openLease(daemon.origin);
    const bad: Array<[unknown, string]> = [
      [{ name: "X", allowedOrigins: ["https://a.example.com"] }, "invalid_secret_value"],
      [secretBody("bad name"), "invalid_secret_name"],
      [secretBody("X", { allowedOrigins: ["https://*.example.com"] }), "invalid_allowedOrigins"],
      [secretBody("X", { extra: 1 }), ""],
      [secretBody("X", { type: "totp", inject: { target: { kind: "cookie", name: "sid" } } }), ""],
      [secretBody("X", { inject: { target: { kind: "header", name: "Host" } } }), "forbidden_inject_header"],
      [secretBody("X", { value: "abc" }), "invalid_secret"],
    ];
    for (const [body, why] of bad) {
      const res = await register(daemon.origin, lease, lease.full, body);
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(text).not.toContain(VALUE);
      if (why) expect(text).toContain(why);
    }
    for (let i = 0; i < MAX_SECRETS_PER_LEASE; i++) {
      expect((await register(daemon.origin, lease, lease.full, secretBody(`S${i}`))).status).toBe(201);
    }
    const full = await register(daemon.origin, lease, lease.full, secretBody("ONE_MORE"));
    expect([full.status, await reason(full)]).toEqual([429, "secret_limit_exceeded"]);
    expect((await register(daemon.origin, lease, lease.full, secretBody("S0"))).status).toBe(201);
  });

  test("a guard arming failure rolls back cleanly without deleting prior or concurrent secrets; lease delete wipes the vault", async () => {
    const lease = await openLease(daemon.origin);
    withSecrets.calls.failArm = true;
    const failed = await register(daemon.origin, lease, lease.full, secretBody("ARM"));
    withSecrets.calls.failArm = false;
    expect([failed.status, await reason(failed)]).toEqual([503, "secret_guards_unavailable"]);
    expect(withSecrets.vaults.get(lease.id)?.size).toBe(0);

    // Replacing an existing secret when guard arming fails restores the prior secret value.
    expect(
      (await register(daemon.origin, lease, lease.full, secretBody("KEEP", { value: "prior-value-111" })))
        .status,
    ).toBe(201);
    withSecrets.calls.failArm = true;
    const failedReplace = await register(
      daemon.origin,
      lease,
      lease.full,
      secretBody("KEEP", { value: "broken-value-222" }),
    );
    withSecrets.calls.failArm = false;
    expect(failedReplace.status).toBe(503);
    expect(
      withSecrets.vaults.get(lease.id)?.resolveForOrigin("KEEP", "https://api.example.com", "tenant-a"),
    ).toBe("prior-value-111");

    // Concurrent race: req1 stalls and fails arming after req2 commits a newer value -> req2 survives.
    let releaseFirstArm: (() => void) | undefined;
    const firstArmEntered = new Promise<void>((res) => {
      let count = 0;
      withSecrets.calls.onArm = async () => {
        count += 1;
        if (count === 1) {
          res();
          await new Promise<void>((r) => {
            releaseFirstArm = r;
          });
          throw new Error("slow arm failed");
        }
      };
    });
    const req1 = register(daemon.origin, lease, lease.full, secretBody("KEEP", { value: "stale-race-333" }));
    await firstArmEntered;
    const req2 = await register(
      daemon.origin,
      lease,
      lease.full,
      secretBody("KEEP", { value: "winner-race-444" }),
    );
    expect(req2.status).toBe(201);
    releaseFirstArm?.();
    const res1 = await req1;
    withSecrets.calls.onArm = undefined;
    expect(res1.status).toBe(503);
    expect(
      withSecrets.vaults.get(lease.id)?.resolveForOrigin("KEEP", "https://api.example.com", "tenant-a"),
    ).toBe("winner-race-444");

    const del = await call(daemon.origin, `/v1/leases/${enc(lease.id)}?sync=1`, KEY_A, {
      method: "DELETE",
      headers: { "if-match": formatGenerationEtag(1) },
    });
    expect(del.status).toBe(200);
    expect(withSecrets.calls.cleared).toContain(lease.id);
    expect(withSecrets.vaults.get(lease.id)?.size).toBe(0);
  });

  test("a backend without lease secrets fails closed and says so on attach", async () => {
    const lease = await openLease(plain.origin);
    expect(lease.secretsSupported).toBe(false);
    const res = await register(plain.origin, lease, lease.full, secretBody("X"));
    expect([res.status, await reason(res)]).toEqual([400, "tripwire_unavailable"]);
    const list = await call(plain.origin, secretsPath(lease), lease.full);
    expect([list.status, await reason(list)]).toEqual([400, "tripwire_unavailable"]);
    expect((await remove(plain.origin, lease, lease.full, "X")).status).toBe(400);
  });

  test("the FleetRouter forwards secrets routes transparently and keeps secretsSupported", async () => {
    const lease = await openLease(routerOrigin);
    expect(lease.secretsSupported).toBe(true);
    const created = await register(routerOrigin, lease, lease.full, secretBody("VIA_ROUTER"));
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    expect(await created.text()).not.toContain(VALUE);
    const stale = await register(routerOrigin, lease, lease.full, secretBody("STALE"), 9);
    expect(stale.status).toBe(409);
    const listed = await call(routerOrigin, secretsPath(lease), lease.full);
    expect(((await listed.json()) as { secrets: SecretHandle[] }).secrets.map((h) => h.name)).toEqual([
      "VIA_ROUTER",
    ]);
    const deleted = await remove(routerOrigin, lease, lease.full, "VIA_ROUTER");
    expect(await deleted.json()).toEqual({ deleted: true, name: "VIA_ROUTER" });
  });

  test("audit and journal record handles and names only, never the value", async () => {
    await audit.flush();
    const registered = await audit.query({ event: "secret.registered", limit: 1000 });
    const removed = await audit.query({ event: "secret.deleted", limit: 1000 });
    expect(registered.events.some((e) => e.resourceId === "API" && e.meta?.blindOnly === true)).toBe(true);
    expect(removed.events.some((e) => e.resourceId === "API")).toBe(true);
    expect(JSON.stringify([registered, removed])).not.toContain(VALUE);
    for (const file of [journal, `${journal}-wal`]) {
      if (existsSync(file)) expect(readFileSync(file).includes(Buffer.from(VALUE))).toBe(false);
    }
    expect(existsSync(journal)).toBe(true);
  });

  test("DaemonAudit.opSettled correlates per-step outcomes for multi-step run batches", async () => {
    const batchAuditSvc = new AuditService({ nodeId: "node-batch" });
    try {
      const daemonAudit = new DaemonAudit(batchAuditSvc);
      const lease = { leaseId: "l-batch", principalId: "tenant-a", credentialId: "a" };
      daemonAudit.opSettled(
        lease,
        {
          op: "run",
          args: {
            steps: [
              { op: "fill", target: "#pwd", secret: "sec_ok" },
              { op: "fill", target: "#otp", secret: "sec_refused" },
              { op: "fill", target: "#unused", secret: "sec_never_ran" },
            ],
          },
        } as never,
        {
          ok: true,
          value: {
            ok: false,
            outcome: "action_failed",
            steps: [
              { ok: true, outcome: "ok" },
              { ok: false, outcome: "action_failed", evidence: { reason: "secret_origin_refused" } },
            ],
          },
        } as never,
      );
      await batchAuditSvc.flush();
      const page = await batchAuditSvc.query({ event: "secret.filled", limit: 20 });
      expect(
        page.events.map((e) => ({ handle: e.resourceId, outcome: e.outcome, reason: e.reason })),
      ).toEqual([
        { handle: "sec_ok", outcome: "ok", reason: "ok" },
        { handle: "sec_refused", outcome: "denied", reason: "secret_origin_refused" },
      ]);
    } finally {
      await batchAuditSvc.close();
    }
  });
});
