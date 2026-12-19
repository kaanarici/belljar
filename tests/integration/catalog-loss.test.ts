// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  type LeaseStatus,
  type OpReply,
  type WireErrorBody,
} from "@belljar/contracts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const HOST_PROC = resolve(REPO_ROOT, "bench/arch-suite/adapters/belljar-host-proc.ts");
const ROUTER_PROC = resolve(REPO_ROOT, "bench/arch-suite/adapters/belljar-router-proc.ts");
const MAX_ERROR_BYTES = 4096;

interface SpawnedProc {
  readonly proc: Bun.Subprocess;
  readonly ready: Record<string, unknown>;
}

async function readReadyLine(
  proc: Bun.Subprocess,
  label: string,
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const stdout = proc.stdout;
  if (!stdout || typeof stdout === "number") throw new Error(`${label}: missing stdout pipe`);
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(remaining).then(() => ({ done: true, value: undefined })),
      ]);
      if (next.value) {
        buf += decoder.decode(next.value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("{")) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.event === "string" && parsed.event.endsWith("_ready")) return parsed;
        }
      }
      if (next.done) break;
    }
    throw new Error(`${label}: timed out waiting for ready JSON`);
  } finally {
    reader.releaseLock();
  }
}

async function stopProc(proc: Bun.Subprocess | undefined): Promise<void> {
  if (!proc) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(4_000).then(() => false)]);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore already-exited
    }
    await Promise.race([proc.exited, Bun.sleep(2_000)]);
  }
}

function parseMetricCounter(metricsText: string, metricLine: string): number {
  for (const line of metricsText.split("\n")) {
    if (line.startsWith(`${metricLine} `)) {
      const val = Number(line.slice(metricLine.length + 1).trim());
      if (Number.isFinite(val)) return val;
    }
  }
  return 0;
}

async function createReadyLease(
  routerOrigin: string,
  apiKey: string,
  idempotencyKey: string,
  allowOrigin: string,
): Promise<{ status: number; handle: string; leaseId: string; generation: number; sessionToken: string }> {
  const res = await fetch(`${routerOrigin}/v1/leases?waitMs=15000`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify({
      ttlMs: 60_000,
      egress: { allowLoopbackOrigins: [allowOrigin] },
    }),
  });
  expect([201, 202]).toContain(res.status);
  const created = (await res.json()) as CreateReply;
  let leaseStatus: LeaseStatus = created.status;
  for (let i = 0; i < 20 && !(leaseStatus.ready && leaseStatus.owner); i++) {
    const poll = await fetch(
      `${routerOrigin}/v1/leases/${encodeURIComponent(created.handle)}?waitMs=2000&include=owner`,
      { headers: { authorization: `Bearer ${apiKey}` } },
    );
    expect(poll.ok).toBe(true);
    leaseStatus = (await poll.json()) as LeaseStatus;
  }
  if (!leaseStatus.ready || !leaseStatus.owner) {
    throw new Error(`lease never became ready: ${leaseStatus.state}`);
  }
  const attach = await fetch(`${routerOrigin}/v1/leases/${encodeURIComponent(created.handle)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${leaseStatus.owner.token}`,
      "if-match": formatGenerationEtag(leaseStatus.generation),
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  expect(attach.ok).toBe(true);
  const attached = (await attach.json()) as ControlAttachReply;
  return {
    status: res.status,
    handle: created.handle,
    leaseId: created.acquired.leaseId,
    generation: leaseStatus.generation,
    sessionToken: attached.grant.token,
  };
}

function isTypedUnavailable(
  status: number,
  headers: Headers,
  rawBytes: Uint8Array,
  body: Record<string, unknown> | null,
): boolean {
  if (status !== 503) return false;
  if (!(headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return false;
  if (rawBytes.byteLength === 0 || rawBytes.byteLength >= MAX_ERROR_BYTES) return false;
  const retryHeader = headers.get("retry-after");
  if (!retryHeader || !Number.isFinite(Number(retryHeader)) || Number(retryHeader) < 1) return false;
  const reqIdHeader = headers.get("x-request-id");
  const traceIdHeader = headers.get("x-trace-id");
  if (!reqIdHeader || !traceIdHeader) return false;
  const err = (body?.error ?? null) as WireErrorBody["error"] | null;
  if (!err || typeof err !== "object") return false;
  if (err.code !== "service_unavailable") return false;
  if (err.retryable !== true) return false;
  if (typeof err.retryAfterMs !== "number" || err.retryAfterMs <= 0) return false;
  if (typeof err.requestId !== "string" || err.requestId !== reqIdHeader) return false;
  if (typeof err.traceId !== "string" || err.traceId !== traceIdHeader) return false;
  const text = new TextDecoder().decode(rawBytes);
  if (/<!doctype html|<html/i.test(text)) return false;
  return true;
}

describe("I15 catalog loss: real router + daemon", () => {
  const workDir = mkdtempSync(join(tmpdir(), "belljar-i02-"));
  const procs: Bun.Subprocess[] = [];
  let fixtureServer: ReturnType<typeof Bun.serve> | undefined;

  afterAll(async () => {
    for (const p of procs.reverse()) await stopProc(p);
    fixtureServer?.stop(true);
    rmSync(workDir, { recursive: true, force: true });
  });

  test("30/30 typed 503 creates, bounded /readyz, /livez up, 10 live reads, stop, 0 allocations, 1 post-recovery incarnation", async () => {
    fixtureServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          "<!doctype html><html><head><title>I02 Fixture</title></head><body>ok</body></html>",
          {
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      },
    });
    const fixtureOrigin = `http://127.0.0.1:${fixtureServer.port}`;

    const apiKey = `belljar_sk_i02_${randomBytes(16).toString("hex")}`;
    const capacityKey = `belljar_cap_i02_${randomBytes(16).toString("hex")}`;
    const nodeServiceToken = `belljar_rsvc_i02_${randomBytes(16).toString("hex")}`;
    const routeSecret = randomBytes(32).toString("hex");
    const masterKeyHex = randomBytes(32).toString("hex");

    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: join(workDir, "home"),
      CODEX_HOME: join(workDir, "codex"),
      CLAUDE_CONFIG_DIR: join(workDir, "claude"),
      TMPDIR: join(workDir, "tmp"),
    };
    const { mkdirSync } = await import("node:fs");
    mkdirSync(childEnv.HOME as string, { recursive: true });
    mkdirSync(childEnv.CODEX_HOME as string, { recursive: true });
    mkdirSync(childEnv.CLAUDE_CONFIG_DIR as string, { recursive: true });
    mkdirSync(childEnv.TMPDIR as string, { recursive: true });

    const spawnHost = async (nodeId: string): Promise<SpawnedProc & { origin: string }> => {
      const proc = Bun.spawn([process.execPath, HOST_PROC], {
        env: {
          ...childEnv,
          BELLJAR_SUITE_HOST_CONFIG: JSON.stringify({
            nodeId,
            bootId: `boot-${nodeId}-${randomBytes(4).toString("hex")}`,
            port: 0,
            warmPoolSize: 0,
            maxConcurrent: 4,
            allowOrigins: [fixtureOrigin],
            apiKey,
            capacityKey,
            routerServiceToken: nodeServiceToken,
            journalDbPath: join(workDir, `${nodeId}.journal.sqlite`),
            profileDir: join(workDir, `${nodeId}-profiles`),
            profileMasterKeyHex: masterKeyHex,
          }),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      procs.push(proc);
      const ready = await readReadyLine(proc, nodeId);
      return { proc, ready, origin: String(ready.origin) };
    };

    const hostA = await spawnHost("node-a");
    const routerProc = Bun.spawn([process.execPath, ROUTER_PROC], {
      env: {
        ...childEnv,
        BELLJAR_SUITE_ROUTER_CONFIG: JSON.stringify({
          port: 0,
          routeSecret,
          intentsDbPath: join(workDir, "intents.sqlite"),
          apiKey,
          nodeServiceToken,
          nodes: [{ nodeId: "node-a", origin: hostA.origin, capacityKey }],
        }),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(routerProc);
    const routerReady = await readReadyLine(routerProc, "router");
    const routerOrigin = String(routerReady.origin);
    const routerAdmin = `http://127.0.0.1:${Number(routerReady.adminPort)}`;

    const setDbUnavailable = async (unavailable: boolean, methods?: string[]) => {
      const res = await fetch(`${routerAdmin}/admin/db-fault`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(methods ? { unavailable, methods } : { unavailable }),
      });
      expect(res.ok).toBe(true);
    };

    const getDaemonCreatesAccepted = async (): Promise<number> => {
      const text = await (await fetch(`${hostA.origin}/metrics`)).text();
      return parseMetricCounter(text, 'belljar_daemon_lease_creates_total{outcome="accepted"}');
    };

    // Baseline: livez/readyz healthy, create 2 live sessions (one to read 10x, one to stop during outage).
    expect((await fetch(`${routerOrigin}/livez`)).status).toBe(200);
    expect((await fetch(`${routerOrigin}/readyz`)).status).toBe(200);

    const liveSession = await createReadyLease(routerOrigin, apiKey, "i02-live-1", fixtureOrigin);
    const stoppableSession = await createReadyLease(routerOrigin, apiKey, "i02-stop-1", fixtureOrigin);
    const navRes = await fetch(`${routerOrigin}/v1/leases/${encodeURIComponent(liveSession.handle)}/ops`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${liveSession.sessionToken}`,
        "content-type": "application/json",
        "if-match": formatGenerationEtag(liveSession.generation),
      },
      body: JSON.stringify({ op: "goto", args: { url: fixtureOrigin } }),
    });
    expect(navRes.ok).toBe(true);

    const createsBeforeOutage = await getDaemonCreatesAccepted();
    const retryKey = "i02-retry-after-recovery";

    let typedCreateFailures = 0;
    const createStatuses = new Map<number, number>();
    let maxCreateBytes = 0;
    let firstCreateSample = "";
    let readyzStatus = 0;
    let readyzBytes = 0;
    let readyzTyped = false;
    let readyzSample = "";
    let livezStatus = 0;
    let readsSucceeded = 0;
    let stopSucceeded = false;
    let allocationsDuringOutage = 0;
    let unrelatedAuthStatus = 0;
    let unrelatedBadReqStatus = 0;
    let unrelatedNotFoundStatus = 0;
    let postRecoveryIncarnations = 0;

    await setDbUnavailable(true);
    try {
      // 1. /livez stays 200
      const livezRes = await fetch(`${routerOrigin}/livez`);
      livezStatus = livezRes.status;

      // 2. /readyz returns bounded typed JSON 503
      const readyzRes = await fetch(`${routerOrigin}/readyz`);
      readyzStatus = readyzRes.status;
      const readyzBuf = new Uint8Array(await readyzRes.arrayBuffer());
      readyzBytes = readyzBuf.byteLength;
      let readyzJson: Record<string, unknown> | null = null;
      try {
        readyzJson = JSON.parse(new TextDecoder().decode(readyzBuf)) as Record<string, unknown>;
      } catch {
        readyzJson = null;
      }
      readyzSample = new TextDecoder().decode(readyzBuf).slice(0, 240);
      readyzTyped =
        isTypedUnavailable(readyzStatus, readyzRes.headers, readyzBuf, readyzJson) &&
        readyzJson?.ok === false &&
        readyzJson?.state === "not_ready";

      // 3. 30 POST /v1/leases calls during outage
      for (let i = 0; i < 30; i++) {
        const key = i === 0 ? retryKey : `i02-outage-${i}`;
        const payload =
          i === 0 ? { ttlMs: 60_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } } : { ttlMs: 30_000 };
        const res = await fetch(`${routerOrigin}/v1/leases?waitMs=2000`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify(payload),
        });
        const buf = new Uint8Array(await res.arrayBuffer());
        maxCreateBytes = Math.max(maxCreateBytes, buf.byteLength);
        createStatuses.set(res.status, (createStatuses.get(res.status) ?? 0) + 1);
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(new TextDecoder().decode(buf)) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        if (i === 0) firstCreateSample = new TextDecoder().decode(buf).slice(0, 240);
        if (isTypedUnavailable(res.status, res.headers, buf, parsed)) {
          typedCreateFailures += 1;
        }
      }

      // 4. Unrelated statuses preserved
      unrelatedAuthStatus = (
        await fetch(`${routerOrigin}/v1/leases`, {
          method: "POST",
          headers: {
            authorization: "Bearer invalid_key",
            "content-type": "application/json",
            "idempotency-key": "i02-bad-auth",
          },
          body: JSON.stringify({ ttlMs: 30_000 }),
        })
      ).status;
      unrelatedBadReqStatus = (
        await fetch(`${routerOrigin}/v1/leases`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ttlMs: 30_000 }),
        })
      ).status;
      unrelatedNotFoundStatus = (await fetch(`${routerOrigin}/v1/does-not-exist`)).status;

      // 5. 10 working direct reads on established live session
      for (let i = 0; i < 10; i++) {
        const opRes = await fetch(`${routerOrigin}/v1/leases/${encodeURIComponent(liveSession.handle)}/ops`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${liveSession.sessionToken}`,
            "content-type": "application/json",
            "if-match": formatGenerationEtag(liveSession.generation),
          },
          body: JSON.stringify({ op: "controlQueryText", args: { selector: "body" } }),
        });
        if (opRes.ok) {
          const reply = (await opRes.json()) as OpReply<"controlQueryText">;
          if (reply.value?.trim() === "ok") readsSucceeded += 1;
        }
      }

      // 6. Stop of an established live session still works during outage
      const delRes = await fetch(
        `${routerOrigin}/v1/leases/${encodeURIComponent(stoppableSession.handle)}?reason=client_ended`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "if-match": formatGenerationEtag(stoppableSession.generation),
          },
        },
      );
      stopSucceeded = delRes.status === 200;

      // 7. Zero daemon allocations during outage
      allocationsDuringOutage = (await getDaemonCreatesAccepted()) - createsBeforeOutage;
    } finally {
      await setDbUnavailable(false);
    }

    // 8. Recovery: /readyz returns 200, retrying the exact same key yields 1 incarnation
    const readyAfter = await fetch(`${routerOrigin}/readyz`);
    const recovered1 = await createReadyLease(routerOrigin, apiKey, retryKey, fixtureOrigin);
    const recovered2 = await fetch(`${routerOrigin}/v1/leases?waitMs=5000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "idempotency-key": retryKey,
      },
      body: JSON.stringify({
        ttlMs: 60_000,
        egress: { allowLoopbackOrigins: [fixtureOrigin] },
      }),
    });
    const recovered2Body = (await recovered2.json()) as CreateReply;
    const createsAfterRecovery = await getDaemonCreatesAccepted();
    postRecoveryIncarnations = createsAfterRecovery - createsBeforeOutage;

    if (process.env.CATALOG_LOSS_REPORT === "1") {
      console.log(
        `CATALOG_LOSS_SUMMARY=${JSON.stringify({
          typedCreateFailures,
          createStatuses: Object.fromEntries(createStatuses),
          maxCreateBytes,
          firstCreateSample,
          readyzStatus,
          readyzBytes,
          readyzTyped,
          readyzSample,
          livezStatus,
          readsSucceeded,
          stopSucceeded,
          allocationsDuringOutage,
          unrelatedAuthStatus,
          unrelatedBadReqStatus,
          unrelatedNotFoundStatus,
          readyAfterStatus: readyAfter.status,
          recoveredLeaseId: recovered1.leaseId,
          replayMatchesLeaseId: recovered2Body.acquired?.leaseId === recovered1.leaseId,
          postRecoveryIncarnations,
        })}`,
      );
    }

    expect(livezStatus).toBe(200);
    expect(readyzStatus).toBe(503);
    expect(readyzBytes).toBeLessThan(MAX_ERROR_BYTES);
    expect(readyzTyped).toBe(true);
    expect(typedCreateFailures).toBe(30);
    expect(maxCreateBytes).toBeLessThan(MAX_ERROR_BYTES);
    expect(readsSucceeded).toBe(10);
    expect(stopSucceeded).toBe(true);
    expect(allocationsDuringOutage).toBe(0);
    expect(unrelatedAuthStatus).toBe(401);
    expect(unrelatedBadReqStatus).toBe(400);
    expect(unrelatedNotFoundStatus).toBe(404);
    expect(readyAfter.status).toBe(200);
    expect(recovered2Body.acquired.leaseId).toBe(recovered1.leaseId);
    expect(postRecoveryIncarnations).toBe(1);

    // 9. Post-node-contact catalog fault: isHealthy/reserveOrGet/bindAttempt succeed, node accepts
    //    the lease, then markAccepted throws SQLITE_BUSY. Router must NOT tell the caller to retry
    //    as intent_store_unavailable with Retry-After.
    const createsBeforePostContact = await getDaemonCreatesAccepted();
    const postContactKey = "i02-post-contact-fault";
    await setDbUnavailable(true, ["markAccepted"]);
    let postContactRes: Response;
    let postContactBody: WireErrorBody;
    try {
      postContactRes = await fetch(`${routerOrigin}/v1/leases?waitMs=15000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": postContactKey,
        },
        body: JSON.stringify({ ttlMs: 60_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } }),
      });
      postContactBody = (await postContactRes.json()) as WireErrorBody;
    } finally {
      await setDbUnavailable(false);
    }
    const createsAfterPostContact = await getDaemonCreatesAccepted();
    expect(createsAfterPostContact - createsBeforePostContact).toBe(1);
    expect(postContactRes.status).toBe(503);
    expect(postContactRes.headers.get("retry-after")).toBeNull();
    expect(postContactBody.error.code).toBe("placement_unknown");
    expect(postContactBody.error.reason).toBe("intent_store_unavailable_after_dispatch");
    expect(postContactBody.error.retryable).toBe(false);

    // Replaying the same idempotency key after recovery converges on the single accepted incarnation.
    const postContactRecovered = await createReadyLease(routerOrigin, apiKey, postContactKey, fixtureOrigin);
    expect(postContactRecovered.leaseId).toBeTruthy();
    expect((await getDaemonCreatesAccepted()) - createsBeforePostContact).toBe(1);
  }, 60_000);
});
