// SPDX-License-Identifier: Apache-2.0
// Two real `belljar router` processes and two real `belljar daemon` processes (Chrome) sharing one real
// PostgreSQL 16. Covers duplicate creates across routers, router SIGKILL, and a database crash.
// Opt in with BELLJAR_TEST_POSTGRES16=1; needs Docker with `postgres:16-alpine` and a local Chrome.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CreateReply, formatGenerationEtag, HTTP_V1_ROUTES } from "@belljar/contracts";
import { SQL, type Subprocess } from "bun";

const enabled = process.env.BELLJAR_TEST_POSTGRES16 === "1";
const cli = join(import.meta.dir, "../../packages/cli/src/cli.ts");
const container = `belljar-pg16-${randomBytes(4).toString("hex")}`;
/** An outage must be answered well inside a client's own timeout, not after a driver default. */
const OUTAGE_ANSWER_MS = 5_000;
const RECOVERY_MS = 15_000;

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v !== undefined && !/^(https?|all)_proxy$/i.test(k) && !k.startsWith("BELLJAR_")) env[k] = v;
}

async function run(args: string[]): Promise<string> {
  const p = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}: ${err}`);
  return out.trim();
}
const pg = (command: string) =>
  run(["docker", "exec", "-u", "postgres", container, "sh", "-c", `export PGDATA=/tmp/pg; ${command}`]);
const pgStart = () => pg(`pg_ctl -w -o "-c listen_addresses=*" -l /tmp/pg.log start >/dev/null`);

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}

describe.skipIf(!enabled)("two routers on one real PostgreSQL 16", () => {
  const apiKey = `belljar_sk_pg16_${randomBytes(12).toString("hex")}`;
  const otherKey = `belljar_sk_pg16_other_${randomBytes(12).toString("hex")}`;
  const capKey = `belljar_cap_pg16_${randomBytes(12).toString("hex")}`;
  const svcToken = `belljar_svc_pg16_${randomBytes(16).toString("hex")}`;
  const procs = new Map<string, Subprocess>();
  const deliveries: { deliveryId: string; event: string; leaseId: string }[] = [];
  let dir = "";
  let sql: SQL;
  let hookServer: ReturnType<typeof Bun.serve>;
  let routers: { name: string; origin: string; args: string[] }[] = [];
  let daemons: { name: string; origin: string; args: string[] }[] = [];

  const spawn = (name: string, args: string[]) => {
    const p = Bun.spawn([process.execPath, cli, ...args], {
      env,
      stdout: Bun.file(join(dir, `${name}.out`)),
      stderr: Bun.file(join(dir, `${name}.err`)),
    });
    procs.set(name, p);
    return p;
  };
  const ready = (origin: string, ms = 20_000) =>
    until(`${origin} ready`, ms, async () => (await fetch(`${origin}${HTTP_V1_ROUTES.readyz}`)).ok);

  const create = async (origin: string, key: string, body: object = { ttlMs: 600_000 }) => {
    const started = performance.now();
    const res = await fetch(`${origin}${HTTP_V1_ROUTES.leases}?waitMs=10000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const json = (await res.json()) as CreateReply & {
      error?: { code: string; reason?: string; retryable?: boolean };
    };
    return { status: res.status, body: json, ms: performance.now() - started };
  };
  const auth = { authorization: `Bearer ${apiKey}` };
  const activeSlots = async () => {
    const counts = await Promise.all(
      daemons.map(async (d) => {
        const res = await fetch(`${d.origin}${HTTP_V1_ROUTES.capacity}`, {
          headers: { authorization: `Bearer ${capKey}` },
        });
        return ((await res.json()) as { activeSlots: number }).activeSlots;
      }),
    );
    return counts.reduce((a, b) => a + b, 0);
  };
  const auditCounts = async (): Promise<Record<string, number>> => {
    const rows = (await sql`SELECT event, COUNT(*)::int AS n FROM belljar_audit_events
      WHERE event LIKE 'lease.%' GROUP BY event`) as { event: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.event, r.n]));
  };
  /** Distinct deliveries per event: receivers are told to deduplicate by `deliveryId`. */
  const hookCounts = () => {
    const seen = new Map(deliveries.map((d) => [d.deliveryId, d.event]));
    const out: Record<string, number> = {};
    for (const event of seen.values()) out[event] = (out[event] ?? 0) + 1;
    return out;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "belljar-pg16-"));
    const pgPort = await freePort();
    await run([
      "docker",
      "run",
      "-d",
      "--rm",
      "--name",
      container,
      "-p",
      `127.0.0.1:${pgPort}:5432`,
      "--entrypoint",
      "sleep",
      "postgres:16-alpine",
      "infinity",
    ]);
    await pg(
      `initdb -U postgres -A trust >/dev/null 2>&1 && echo "host all all all trust" >> $PGDATA/pg_hba.conf`,
    );
    await pgStart();
    expect(await pg("psql -U postgres -Atc 'show server_version_num'")).toStartWith("16");
    const url = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;
    sql = new SQL(url, { max: 1 });

    hookServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        deliveries.push((await req.json()) as (typeof deliveries)[number]);
        return new Response("ok");
      },
    });

    const secret = (name: string, value: string) => {
      const path = join(dir, name);
      writeFileSync(path, `${value}\n`, { mode: 0o600 });
      return path;
    };
    const capFile = secret("cap", capKey);
    const svcFile = secret("svc", svcToken);
    daemons = await Promise.all(
      ["node-1", "node-2"].map(async (name) => {
        const port = await freePort();
        const args = [
          "daemon",
          "--port",
          String(port),
          "--node-id",
          name,
          "--max-concurrent",
          "2",
          "--journal-db",
          join(dir, `${name}.db`),
          "--capacity-key-file",
          capFile,
          "--router-service-token-file",
          svcFile,
        ];
        spawn(name, args);
        return { name, origin: `http://127.0.0.1:${port}`, args };
      }),
    );
    await Promise.all(
      daemons.map((d) =>
        until(`${d.name} up`, 20_000, async () => (await fetch(`${d.origin}${HTTP_V1_ROUTES.livez}`)).ok),
      ),
    );

    const shared = [
      "--nodes",
      daemons.map((d) => `${d.name}=${d.origin}`).join(","),
      "--intent-store",
      "postgres",
      "--database-url-file",
      secret("db", url),
      "--route-secret-file",
      secret("route", randomBytes(32).toString("hex")),
      "--api-keys-file",
      secret("keys", `tenant-a:key-1:${apiKey}\ntenant-b:key-1:${otherKey}`),
      "--capacity-key-file",
      capFile,
      "--node-service-token-file",
      svcFile,
      "--webhook-allow-loopback",
    ];
    routers = await Promise.all(
      ["router-a", "router-b"].map(async (name) => {
        const port = await freePort();
        return {
          name,
          origin: `http://127.0.0.1:${port}`,
          args: ["router", "--port", String(port), "--router-id", name, ...shared],
        };
      }),
    );
    // Both replicas create the schema on an empty database at the same moment.
    for (const r of routers) spawn(r.name, r.args);
    await Promise.all(routers.map((r) => ready(r.origin)));
  }, 90_000);

  afterAll(async () => {
    for (const name of ["router-a", "router-b", "node-1", "node-2"]) procs.get(name)?.kill("SIGTERM");
    await Promise.all([...procs.values()].map((p) => Promise.race([p.exited, Bun.sleep(10_000)])));
    for (const p of procs.values()) if (p.exitCode === null) p.kill("SIGKILL");
    await sql?.close().catch(() => {});
    hookServer?.stop(true);
    await run(["docker", "rm", "-f", container]).catch(() => {});
    if (process.env.BELLJAR_TEST_KEEP_LOGS !== "1") rmSync(dir, { recursive: true, force: true });
    else console.log(`logs kept in ${dir}`);
  }, 40_000);

  const [A, B] = [0, 1] as const;
  const origin = (i: 0 | 1) => (routers[i] as { origin: string }).origin;
  let first: CreateReply;

  test("24 duplicate creates split across both routers yield one lease, counted once", async () => {
    const hook = await fetch(`${origin(A)}/v1/webhooks`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        url: `http://127.0.0.1:${hookServer.port}/hook`,
        events: ["lease.created", "lease.ended", "lease.lost"],
        secret: randomBytes(32).toString("hex"),
      }),
    });
    expect([await hook.text(), hook.status]).toEqual([expect.any(String), 201]);

    const replies = await Promise.all(
      Array.from({ length: 24 }, (_, i) => create(origin(i % 2 === 0 ? A : B), "dup-1")),
    );
    expect(replies.map((r) => r.status).filter((s) => s !== 201 && s !== 202)).toEqual([]);
    expect(new Set(replies.map((r) => r.body.acquired.leaseId)).size).toBe(1);
    expect(new Set(replies.map((r) => r.body.handle)).size).toBe(1);
    first = replies[0]?.body as CreateReply;

    expect(await activeSlots()).toBe(1);
    const rows = await sql`SELECT state, accepted_status FROM fleet_create_intents`;
    expect(rows.map((r: { state: string }) => r.state)).toEqual(["accepted"]);
    expect((await create(origin(B), "dup-1", { ttlMs: 60_000 })).status).toBe(409);

    await Bun.sleep(1_500);
    expect(await auditCounts()).toEqual({ "lease.created": 1 });
    expect(hookCounts()).toEqual({ "lease.created": 1 });
  }, 60_000);

  test("a SIGKILLed router restarts, still routes the lease, and a retry does not count it again", async () => {
    const a = procs.get("router-a") as Subprocess;
    a.kill("SIGKILL");
    await a.exited;
    expect((await fetch(`${origin(B)}${HTTP_V1_ROUTES.lease(first.handle)}`, { headers: auth })).status).toBe(
      200,
    );
    spawn("router-a", (routers[A] as { args: string[] }).args);
    await ready(origin(A));

    expect((await fetch(`${origin(A)}${HTTP_V1_ROUTES.lease(first.handle)}`, { headers: auth })).status).toBe(
      200,
    );
    const retry = await create(origin(A), "dup-1");
    expect(retry.body.acquired.leaseId).toBe(first.acquired.leaseId);
    expect(await activeSlots()).toBe(1);
    await Bun.sleep(1_500);
    expect(await auditCounts()).toEqual({ "lease.created": 1 });
    expect(hookCounts()).toEqual({ "lease.created": 1 });
  }, 60_000);

  for (const mode of ["immediate", "fast"] as const) {
    test(`database ${mode} stop: creates fail fast and retryable, the lease keeps working, both routers recover`, async () => {
      await pg(`pg_ctl -w -m ${mode} stop >/dev/null`);
      try {
        const down = await Promise.all([A, B, A, B].map((i) => create(origin(i), `during-${mode}-${i}`)));
        for (const r of down) {
          expect([r.status, r.body.error?.code, r.body.error?.retryable]).toEqual([
            503,
            "service_unavailable",
            true,
          ]);
          expect(r.ms).toBeLessThan(OUTAGE_ANSWER_MS);
        }
        for (const i of [A, B] as const) {
          const t = performance.now();
          expect((await fetch(`${origin(i)}${HTTP_V1_ROUTES.readyz}`)).status).toBe(503);
          expect(performance.now() - t).toBeLessThan(OUTAGE_ANSWER_MS);
          expect((await fetch(`${origin(i)}${HTTP_V1_ROUTES.livez}`)).status).toBe(200);
          const lease = await fetch(`${origin(i)}${HTTP_V1_ROUTES.lease(first.handle)}`, { headers: auth });
          expect(lease.status).toBe(200);
        }
        expect(await activeSlots()).toBe(1);
      } finally {
        await pgStart();
      }
      await Promise.all([A, B].map((i) => ready(origin(i as 0 | 1), RECOVERY_MS)));
      for (const i of [A, B] as const) {
        const retry = await create(origin(i), "dup-1");
        expect(retry.body.acquired?.leaseId).toBe(first.acquired.leaseId);
      }
      expect(await activeSlots()).toBe(1);
    }, 120_000);
  }

  test("a frozen database is reported as an outage and recovers without a restart", async () => {
    await run(["docker", "pause", container]);
    try {
      for (const i of [A, B] as const) {
        const r = await create(origin(i), `frozen-${i}`);
        expect([r.status, r.body.error?.code, r.body.error?.retryable]).toEqual([
          503,
          "service_unavailable",
          true,
        ]);
        expect(r.ms).toBeLessThan(OUTAGE_ANSWER_MS);
      }
    } finally {
      await run(["docker", "unpause", container]);
    }
    await Promise.all([A, B].map((i) => ready(origin(i as 0 | 1), RECOVERY_MS)));
    expect((await create(origin(B), "dup-1")).body.acquired?.leaseId).toBe(first.acquired.leaseId);
    expect(await activeSlots()).toBe(1);
  }, 60_000);

  test("a database crash in the middle of duplicate creates still converges on one new lease", async () => {
    const pending = Array.from({ length: 12 }, (_, i) => create(origin(i % 2 === 0 ? A : B), "crash-1"));
    await Bun.sleep(40);
    await pg("pg_ctl -w -m immediate stop >/dev/null");
    const during = await Promise.all(pending);
    for (const r of during) expect([201, 202, 503]).toContain(r.status);
    await pgStart();
    await Promise.all([A, B].map((i) => ready(origin(i as 0 | 1), RECOVERY_MS)));

    const settled = await Promise.all(
      [A, B].map((i) =>
        until("retry converges", RECOVERY_MS, async () => {
          const r = await create(origin(i as 0 | 1), "crash-1");
          return (r.status === 201 || r.status === 202) && r.body;
        }),
      ),
    );
    const ids = new Set(
      [...settled, ...during.filter((r) => r.status < 300).map((r) => r.body)].map((b) => b.acquired.leaseId),
    );
    expect(ids.size).toBe(1);
    expect(await activeSlots()).toBe(2);
    await Bun.sleep(1_500);
    expect(await auditCounts()).toEqual({ "lease.created": 2 });

    const second = settled[0] as CreateReply;
    const rows = await sql`SELECT DISTINCT lease_id FROM belljar_audit_events WHERE event = 'lease.created'`;
    expect(rows.length).toBe(2);
    for (const reply of [second, first]) {
      // Delete through B, whichever router placed it, then repeat through A.
      const generation = (
        (await (
          await fetch(`${origin(B)}${HTTP_V1_ROUTES.lease(reply.handle)}`, { headers: auth })
        ).json()) as { generation: number }
      ).generation;
      for (const i of [B, A] as const) {
        const res = await fetch(`${origin(i)}${HTTP_V1_ROUTES.lease(reply.handle)}?sync=1`, {
          method: "DELETE",
          headers: { ...auth, "if-match": formatGenerationEtag(generation) },
        });
        expect([200, 410]).toContain(res.status);
      }
    }
    expect(await activeSlots()).toBe(0);
    await Bun.sleep(1_500);
    expect(await auditCounts()).toEqual({ "lease.created": 2, "lease.ended": 2 });
    expect(hookCounts()).toEqual({ "lease.created": 2, "lease.ended": 2 });
    const history = await fetch(`${origin(A)}${HTTP_V1_ROUTES.audit}?leaseId=${first.acquired.leaseId}`, {
      headers: auth,
    });
    const { events } = (await history.json()) as { events: { event: string }[] };
    expect(events.map((e) => e.event)).toEqual(["lease.created", "lease.ended"]);
  }, 120_000);

  test("a lease lost with its node is reported once, to its owner, by a router that never saw it", async () => {
    const before = await auditCounts();
    const lease = (await create(origin(A), "doomed-1")).body;
    const nodeOf = async () => {
      for (const d of daemons) {
        const res = await fetch(`${d.origin}${HTTP_V1_ROUTES.capacity}`, {
          headers: { authorization: `Bearer ${capKey}` },
        });
        if (((await res.json()) as { activeSlots: number }).activeSlots === 1) return d;
      }
      throw new Error("no node holds the lease");
    };
    const node = await nodeOf();
    const dead = procs.get(node.name) as Subprocess;
    dead.kill("SIGKILL");
    await dead.exited;
    spawn(node.name, node.args);
    await ready(node.origin);

    const status = (key: string) =>
      fetch(`${origin(B)}${HTTP_V1_ROUTES.lease(lease.handle)}`, {
        headers: { authorization: `Bearer ${key}` },
      });
    // The other tenant holds a valid handle and sees the same 410, which must not become its event.
    await until("router B sees the loss", 20_000, async () => (await status(otherKey)).status === 410);
    await Bun.sleep(500);
    expect((await auditCounts())["lease.lost"]).toBeUndefined();

    for (let i = 0; i < 3; i++) expect((await status(apiKey)).status).toBe(410);
    await until("the loss is recorded", 5_000, async () => (await auditCounts())["lease.lost"] === 1);
    await Bun.sleep(500);
    expect(await auditCounts()).toEqual({
      ...before,
      "lease.created": (before["lease.created"] ?? 0) + 1,
      "lease.lost": 1,
    });
    const [row] =
      await sql`SELECT principal_id, lease_id FROM belljar_audit_events WHERE event = 'lease.lost'`;
    expect([row.principal_id, row.lease_id]).toEqual(["tenant-a", lease.acquired.leaseId]);
    expect(hookCounts()["lease.lost"]).toBe(1);
  }, 60_000);
});
