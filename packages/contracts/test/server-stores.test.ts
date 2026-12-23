// SPDX-License-Identifier: Apache-2.0
// What servers remember, on every database they support. Set BELLJAR_TEST_DATABASE_URL to include Postgres.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_TABLES,
  AuditLog,
  closeDb,
  type Db,
  GraduatedReads,
  HttpError,
  MemoryReads,
  openDb,
  READ_TABLES,
  SqlReads,
  sealGraduatedReadPlan,
  verifyWebhookSignature,
  WEBHOOK_TABLES,
  type WebhookDeadLetter,
  type WebhookPayload,
  Webhooks,
} from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "belljar-stores-"));
const tables = [...AUDIT_TABLES, ...WEBHOOK_TABLES, ...READ_TABLES];
const postgres = process.env.BELLJAR_TEST_DATABASE_URL;
const places = [":memory:", join(dir, "server.sqlite"), ...(postgres ? [postgres] : [])];
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function emptied(place: string): Promise<Db> {
  const db = await openDb(place, tables);
  for (const table of ["belljar_audit", "belljar_webhooks", "belljar_deliveries", "belljar_reads"])
    await db.unsafe(`DELETE FROM ${table}`);
  return db;
}
const until = async (what: () => Promise<boolean> | boolean) => {
  const end = Date.now() + 8_000;
  while (!(await what())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

/** A receiver whose answers can be scripted; every request it got is in `got`. */
function receiver(answer: (path: string) => number | Promise<number> = () => 200) {
  const got: { path: string; payload: WebhookPayload; body: string; signature: string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = await req.text();
      got.push({
        path,
        payload: JSON.parse(body),
        body,
        signature: req.headers.get("x-belljar-signature-256"),
      });
      return new Response(null, { status: await answer(path) });
    },
  });
  return {
    got,
    url: (path: string) => `http://127.0.0.1:${server.port}${path}`,
    stop: () => server.stop(true),
  };
}

const anyone = () => true;
async function call(hooks: Webhooks, tenant: string, method: string, path = "", body?: object) {
  const req = new Request(`http://belljar.test/v1/webhooks${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const res = await hooks.serve(req, tenant, "req-1", anyone).catch((error: unknown) => {
    if (error instanceof HttpError) return Response.json({ reason: error.reason }, { status: error.status });
    throw error;
  });
  // biome-ignore lint/suspicious/noExplicitAny: replies are checked field by field.
  return { status: res.status, json: res.status === 204 ? null : ((await res.json()) as any) };
}
const deadLetters = async (hooks: Webhooks, tenant: string): Promise<WebhookDeadLetter[]> =>
  (await call(hooks, tenant, "GET", "/dlq")).json.deliveries;

for (const place of places) {
  const label = place.startsWith("postgres") ? "postgres" : place === ":memory:" ? "memory" : "file";

  describe(`audit log (${label})`, () => {
    test("keeps the first entry of an id, pages in order, and scopes tenants", async () => {
      const db = await emptied(place);
      const log = new AuditLog(Promise.resolve(db), "node-1");
      const lease = { principalId: "a", leaseId: "l1", outcome: "ok" } as const;
      log.record({ id: "x-end", event: "lease.ended", ...lease, reason: "client_ended" });
      log.record({ id: "x-end", event: "lease.lost", ...lease });
      for (let i = 0; i < 5; i++) log.record({ event: "file.uploaded", ...lease, resourceId: `f${i}` });
      log.record({ event: "lease.created", ...lease, principalId: "b", leaseId: "l2" });
      expect((await log.query({ leaseId: "l1", event: "lease.ended" })).events).toEqual([
        expect.objectContaining({
          id: "x-end",
          event: "lease.ended",
          nodeId: "node-1",
          reason: "client_ended",
        }),
      ]);
      expect((await log.query({ event: "lease.lost" })).events).toEqual([]);
      const first = await log.query({ principalId: "a", limit: 4 });
      const second = await log.query({ principalId: "a", limit: 4, cursor: first.nextCursor });
      expect([first.events.length, second.events.length, second.nextCursor]).toEqual([4, 2, undefined]);
      expect(new Set([...first.events, ...second.events].map((entry) => entry.id)).size).toBe(6);

      const ask = (query: string, who: { principalId?: string; isAdmin: boolean }) =>
        log.serve(new Request(`http://belljar.test/v1/audit${query}`), who, "r").then(
          (res) => res.json(),
          (error: HttpError) => [error.status, error.reason],
        );
      const tenant = { principalId: "b", isAdmin: false };
      expect((await ask("", tenant)).events.map((entry: { leaseId: string }) => entry.leaseId)).toEqual([
        "l2",
      ]);
      expect((await ask("?limit=500", { isAdmin: true })).events).toHaveLength(7);
      expect(await ask("?principalId=a", tenant)).toEqual([403, "principal_mismatch"]);
      expect(await ask("", { isAdmin: false })).toEqual([401, "invalid_api_key"]);
      expect(await ask("?limit=0", tenant)).toEqual([400, "invalid_limit"]);
      expect(await ask("?wat=1", tenant)).toEqual([400, "unknown_field:wat"]);
      await closeDb(db);
    });
  });

  describe(`webhooks (${label})`, () => {
    test("deliver signed events to the tenant's own subscriptions, once per event id", async () => {
      const db = await emptied(place);
      const target = receiver();
      const hooks = new Webhooks(Promise.resolve(db), { allowLoopback: true });
      const made = await call(hooks, "a", "POST", "", { url: target.url("/ok"), events: ["lease.created"] });
      expect(made.status).toBe(201);
      await call(hooks, "b", "POST", "", { url: target.url("/other"), events: ["lease.created"] });
      hooks.emit("a", "lease.created", "lease-1", "same-event");
      hooks.emit("a", "lease.ended", "lease-1");
      await until(() => target.got.length === 1);
      hooks.emit("a", "lease.created", "lease-2");
      await until(() => target.got.length === 2);
      const [first] = target.got;
      if (!first) throw new Error("no delivery");
      expect([first.path, first.payload.event, first.payload.leaseId]).toEqual([
        "/ok",
        "lease.created",
        "lease-1",
      ]);
      expect(verifyWebhookSignature(first.body, first.signature, made.json.secret)).toBe(true);
      expect(verifyWebhookSignature(`${first.body} `, first.signature, made.json.secret)).toBe(false);
      expect((await call(hooks, "a", "GET")).json.webhooks).toEqual([made.json.webhook]);
      expect((await call(hooks, "b", "DELETE", `/${made.json.webhook.id}`)).status).toBe(404);
      expect((await call(hooks, "a", "DELETE", `/${made.json.webhook.id}`)).status).toBe(204);
      expect((await call(hooks, "a", "GET")).json.webhooks).toEqual([]);
      await hooks.close();
      target.stop();
      await closeDb(db);
    });

    test("retry, then dead-letter; a retried letter is delivered; a refusal is not retried", async () => {
      const db = await emptied(place);
      let answer = 503;
      const target = receiver((path) => (path === "/gone" ? 410 : answer));
      const hooks = new Webhooks(Promise.resolve(db), { allowLoopback: true });
      const events = ["lease.ended"];
      await call(hooks, "a", "POST", "", { url: target.url("/flaky"), events });
      hooks.emit("a", "lease.ended", "lease-1");
      await until(async () => (await deadLetters(hooks, "a")).length === 1);
      const [letter] = await deadLetters(hooks, "a");
      expect(letter).toMatchObject({
        status: "dead_letter",
        attempts: 3,
        lastError: "http_503",
        lastStatus: 503,
      });
      expect(target.got).toHaveLength(3);
      expect(await deadLetters(hooks, "b")).toEqual([]);
      expect((await call(hooks, "b", "POST", `/dlq/${letter?.deliveryId}/retry`)).status).toBe(404);
      answer = 200;
      expect((await call(hooks, "a", "POST", `/dlq/${letter?.deliveryId}/retry`)).status).toBe(202);
      await until(() => target.got.length === 4);
      expect(await deadLetters(hooks, "a")).toEqual([]);

      await call(hooks, "c", "POST", "", { url: target.url("/gone"), events });
      hooks.emit("c", "lease.ended", "lease-2");
      await until(async () => (await deadLetters(hooks, "c")).length === 1);
      expect((await deadLetters(hooks, "c"))[0]).toMatchObject({ attempts: 1, lastError: "http_410" });
      const { deliveryId } = (await deadLetters(hooks, "c"))[0] as WebhookDeadLetter;
      expect((await call(hooks, "c", "DELETE", `/dlq/${deliveryId}`)).status).toBe(204);
      expect(await deadLetters(hooks, "c")).toEqual([]);
      await hooks.close();
      target.stop();
      await closeDb(db);
    });

    test("a hanging receiver delays only its own tenant", async () => {
      const db = await emptied(place);
      const hang = Promise.withResolvers<number>();
      const target = receiver((path) => (path === "/slow" ? hang.promise : 200));
      const hooks = new Webhooks(Promise.resolve(db), { allowLoopback: true });
      await call(hooks, "slow", "POST", "", { url: target.url("/slow"), events: ["lease.created"] });
      await call(hooks, "fast", "POST", "", { url: target.url("/fast"), events: ["lease.created"] });
      for (let i = 0; i < 20; i++) hooks.emit("slow", "lease.created", `s${i}`);
      await until(() => target.got.some((request) => request.path === "/slow"));
      hooks.emit("fast", "lease.created", "f1");
      await until(() => target.got.some((request) => request.path === "/fast"));
      expect(target.got.filter((request) => request.path === "/slow")).toHaveLength(1);
      await hooks.close();
      hang.resolve(200);
      target.stop();
      await closeDb(db);
    });

    test("signing secrets are sealed with a key and unreadable without it", async () => {
      const db = await emptied(place);
      const target = receiver();
      const secret = "a-signing-secret-of-the-customer";
      const encryptionKey = Buffer.alloc(32, 7);
      const open = (options: object) =>
        new Webhooks(Promise.resolve(db), { allowLoopback: true, ...options });
      const sealing = open({ encryptionKey });
      await call(sealing, "a", "POST", "", { url: target.url("/ok"), events: ["lease.created"], secret });
      const stored = JSON.stringify(await db`SELECT * FROM belljar_webhooks`);
      expect(stored).not.toContain(secret);
      sealing.emit("a", "lease.created", "lease-1");
      await until(() => target.got.length === 1);
      expect(verifyWebhookSignature(target.got[0]?.body ?? "", target.got[0]?.signature, secret)).toBe(true);
      await sealing.close();
      const blind = open({});
      blind.emit("a", "lease.created", "lease-2");
      await until(async () => (await deadLetters(blind, "a")).length === 1);
      expect((await deadLetters(blind, "a"))[0]?.lastError).toBe("secret_unreadable");
      expect(target.got).toHaveLength(1);
      await blind.close();
      target.stop();
      await closeDb(db);
    });

    test("refuse private, loopback and malformed destinations, and more than sixteen per tenant", async () => {
      const db = await emptied(place);
      const hooks = new Webhooks(Promise.resolve(db));
      const events = ["lease.created"];
      const refused: [object, string][] = [
        [{ url: "https://127.0.0.1/x", events }, "webhook_destination_refused"],
        [{ url: "https://169.254.169.254/latest", events }, "webhook_destination_refused"],
        [{ url: "https://[::ffff:10.0.0.1]/", events }, "webhook_destination_refused"],
        [{ url: "http://1.1.1.1/", events }, "webhook_destination_refused"],
        [{ url: "https://user:pass@example.com/", events }, "invalid_url"],
        [{ url: "ftp://example.com/", events }, "invalid_url"],
        [{ url: "https://1.1.1.1/", events: [] }, "invalid_events"],
        [{ url: "https://1.1.1.1/", events: ["nope"] }, "invalid_events"],
        [{ url: "https://1.1.1.1/", events, secret: "short" }, "invalid_secret"],
        [{ url: "https://1.1.1.1/", events, extra: 1 }, "unknown_field:extra"],
      ];
      for (const [body, reason] of refused)
        expect(await call(hooks, "a", "POST", "", body)).toEqual({ status: 400, json: { reason } });
      const made = await Promise.all(
        Array.from({ length: 20 }, () => call(hooks, "a", "POST", "", { url: "https://1.1.1.1/", events })),
      );
      expect(made.filter((reply) => reply.status === 201)).toHaveLength(16);
      expect(made.find((reply) => reply.status === 429)?.json.reason).toBe("webhook_limit");
      await hooks.close();
      await closeDb(db);
    });
  });

  if (place !== ":memory:")
    test(`webhooks (${label}): what one server left waiting, the next one sends`, async () => {
      const db = await emptied(place);
      const target = receiver(() => new Promise<number>(() => {}));
      const first = new Webhooks(Promise.resolve(db), { allowLoopback: true });
      await call(first, "a", "POST", "", { url: target.url("/x"), events: ["lease.created"] });
      first.emit("a", "lease.created", "lease-1");
      await until(() => target.got.length === 1);
      await first.close();
      // The claim of a server that died runs out; here it is over at once.
      await db`UPDATE belljar_deliveries SET claimed_until_ms = 0`;
      const rival = await openDb(place, tables);
      const others = [db, rival].map((each) => new Webhooks(Promise.resolve(each), { allowLoopback: true }));
      await until(() => target.got.length === 2);
      await Bun.sleep(100);
      expect(target.got).toHaveLength(2);
      expect(target.got[1]?.payload.deliveryId).toBe(target.got[0]?.payload.deliveryId as string);
      target.stop();
      await Promise.all(others.map((each) => each.close()));
      await closeDb(rival);
      await closeDb(db);
    });

  describe(`graduated reads (${label})`, () => {
    const plan = (planId: string, createdAtIso = "2026-01-01T00:00:00.000Z") =>
      sealGraduatedReadPlan({
        version: 1,
        planId,
        traceId: "t",
        createdAtIso,
        policy: {
          allowedOrigins: ["https://api.example.com"],
          maxResponseBytes: 1,
          timeoutMs: 1,
          maxRedirects: 0,
        },
        steps: [],
      });

    for (const kind of place === ":memory:" ? ["sql", "map"] : ["sql"])
      test(`plans are kept per id, counted and quarantined (${kind})`, async () => {
        const db = await emptied(place);
        const reads = new GraduatedReads(
          kind === "sql" ? new SqlReads(Promise.resolve(db)) : new MemoryReads(),
        );
        const one = plan("one");
        expect((await reads.register("a", { plan: one, auditEveryN: 2 })).isNew).toBe(true);
        expect((await reads.register("a", { plan: one })).isNew).toBe(false);
        const other = { plan: plan("one", "2027-01-01T00:00:00.000Z") };
        await expect(reads.register("a", other)).rejects.toMatchObject({ status: 409 });
        const good = {
          ok: true,
          planDigest: one.planDigest,
          durationMs: 1,
          bytesReceived: 1,
          steps: [],
          auditRequested: false,
        } as const;
        const audited = [];
        for (let i = 0; i < 4; i++) {
          const result = await reads.execute("a", "one", {}, async () => good);
          audited.push(result.ok && result.auditRequested);
        }
        expect(audited).toEqual([false, true, false, true]);
        const drift = {
          ok: false,
          reason: "schema_drift",
          detail: "",
          quarantine: true,
          planDigest: one.planDigest,
          durationMs: 1,
        } as const;
        expect(await reads.execute("a", "one", {}, async () => drift)).toEqual(drift);
        const after = await reads.execute("a", "one", {}, async () => good);
        expect(after).toMatchObject({ ok: false, reason: "plan_quarantined", quarantine: true });
        expect(await reads.list("a")).toEqual([
          expect.objectContaining({
            planId: "one",
            hits: 4,
            quarantined: true,
            quarantineReason: "schema_drift",
          }),
        ]);
        await expect(reads.execute("a", "nope", {}, async () => good)).rejects.toMatchObject({ status: 404 });
        expect([await reads.delete("a", "one"), await reads.delete("a", "one")]).toEqual([true, false]);
        await closeDb(db);
      });
  });
}

test("a database file is readable by its owner only", async () => {
  const path = join(dir, "private", "new.sqlite");
  const db = await openDb(path, tables);
  await db`DELETE FROM belljar_audit`;
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(`${path}-wal`).mode & 0o777).toBe(0o600);
  await closeDb(db);
});
