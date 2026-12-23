// SPDX-License-Identifier: Apache-2.0
// A router in front of real daemons whose browsers are made up. Set BELLJAR_TEST_DATABASE_URL to run the
// placement tests on Postgres too.
import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatGenerationEtag, localArtifacts } from "@belljar/contracts";
import { type Answer, type Ask, ask, Daemon, refusal, until } from "../../daemon/test/harness.ts";
import { parseApiKeys, parseNodes, parseRouterOptions } from "../src/options.ts";
import { type RouterOptions, type RouterServer, startRouter } from "../src/router.ts";

const [A, B] = ["belljar_sk_a_0123456789", "belljar_sk_b_0123456789"];
const SERVICE = "service-token-0123456789";
const routeSecret = "s".repeat(32);
const dir = mkdtempSync(join(tmpdir(), "belljar-fleet-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const freshFile = () => join(dir, `${++files}.sqlite`);
const daemonOptions = { routerServiceTokens: [{ token: SERVICE, allowAnyLoopback: true }] };

/** A router and its daemons. */
class Fleet {
  readonly daemons: Daemon[];
  router: RouterServer;
  readonly #options: RouterOptions;

  constructor(
    count: number,
    options: Partial<RouterOptions> = {},
    more: ConstructorParameters<typeof Daemon>[0] = {},
  ) {
    this.daemons = Array.from(
      { length: count },
      (_, i) => new Daemon({ nodeId: `n${i}`, ...daemonOptions, ...more }),
    );
    this.#options = {
      nodes: this.daemons.map(({ server }, i) => ({ nodeId: `n${i}`, origin: server.origin })),
      apiKeys: [
        { key: A, principalId: "tenant-a", keyId: "a" },
        { key: B, principalId: "tenant-b", keyId: "b" },
      ],
      routeSecret,
      intentsDb: ":memory:",
      capacityKey: "capacity-key",
      nodeServiceToken: SERVICE,
      adminTokens: ["admin-token"],
      ...options,
    };
    this.router = startRouter(this.#options);
  }
  /** Another router for the same daemons. */
  replica = (options: Partial<RouterOptions> = {}): RouterServer =>
    startRouter({ ...this.#options, ...options });
  static async start(...args: ConstructorParameters<typeof Fleet>): Promise<Fleet> {
    const fleet = new Fleet(...args);
    await fleet.router.ready;
    return fleet;
  }

  ask = (path: string, method?: string, options: Ask = {}, router = this.router): Promise<Answer> =>
    ask(`${router.origin}${path}`, method, { token: A, ...options });
  create = (
    key: string = randomUUID(),
    body: object = {},
    options: Ask = {},
    router = this.router,
  ): Promise<Answer> =>
    this.ask(
      "/v1/leases?waitMs=1000",
      "POST",
      { headers: { "idempotency-key": key }, body: { ttlMs: 30_000, ...body }, ...options },
      router,
    );
  async open() {
    const { body } = await this.create();
    const at = `/v1/leases/${body.handle}`;
    const headers = { "if-match": formatGenerationEtag(body.status.generation) };
    const attach = { op: "attach", capability: "full" };
    const attached = await this.ask(`${at}/control`, "POST", {
      token: body.status.owner.token,
      headers,
      body: attach,
    });
    const token: string = attached.body.grant.token;
    const daemon = this.daemons.find(({ browsers }) =>
      browsers.leases.has(attached.body.grant.leaseId ?? ""),
    );
    return { handle: body.handle as string, at, headers, token, daemon };
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.router.close();
    await Promise.all(this.daemons.map(({ server }) => server.close()));
  }
}
const acquired = ({ daemons }: Fleet) => daemons.map(({ browsers }) => browsers.calls.acquire);

const databases = [
  ":memory:",
  ...(process.env.BELLJAR_TEST_DATABASE_URL ? [process.env.BELLJAR_TEST_DATABASE_URL] : []),
];
describe.each(databases)("placing sessions (%s)", (intentsDb) => {
  test("a key is one session, however often it is asked for, through whichever router", async () => {
    await using fleet = await Fleet.start(2, { intentsDb });
    const isShared = intentsDb !== ":memory:";
    const other = isShared ? fleet.replica() : fleet.router;
    await other.ready;
    const key = randomUUID();
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, i) => fleet.create(key, {}, {}, i % 2 ? other : fleet.router)),
    );
    expect(answers.map(({ status }) => status)).toEqual(Array(8).fill(201));
    expect(new Set(answers.map(({ body }) => `${body.handle} ${body.status.owner.token}`)).size).toBe(1);
    expect(acquired(fleet).reduce((a, b) => a + b)).toBe(1);
    expect(refusal(await fleet.create(key, { ttlMs: 9_000 }))).toEqual([
      409,
      "idempotency_conflict",
      "create_body_mismatch",
    ]);
    expect(
      (await fleet.create(key, {}, { token: B, headers: { "idempotency-key": key } })).body.handle,
    ).not.toBe(answers[0]?.body.handle);
    if (isShared) await other.close();
  });

  test("a full daemon is passed over, and when all are full the key is refused", async () => {
    await using fleet = await Fleet.start(3, { intentsDb });
    for (const { browsers } of fleet.daemons.slice(0, 2)) browsers.slots = 0;
    expect((await fleet.create()).status).toBe(201);
    expect(fleet.daemons[2]?.browsers.active).toBe(1);
    for (const { browsers } of fleet.daemons) browsers.slots = 0;
    const key = randomUUID();
    const full = await fleet.create(key);
    expect(refusal(full)).toEqual([429, "capacity_refused", "max_active_slots_reached"]);
    expect(full.headers.get("retry-after")).toBe("2");
    for (const { browsers } of fleet.daemons) browsers.slots = 8;
    expect((await fleet.create(key)).status).toBe(429);
    expect((await fleet.create()).status).toBe(201);
  });

  test("refusals do not use up what a tenant may ask for", async () => {
    await using fleet = await Fleet.start(1, { intentsDb });
    const router = fleet.replica({
      apiKeys: [{ key: A, principalId: `refused-${randomUUID()}`, keyId: "a" }],
      maxIntentsPerTenant: 2,
    });
    await router.ready;
    const [daemon] = fleet.daemons;
    if (daemon) daemon.browsers.slots = 0;
    for (let i = 0; i < 4; i++)
      expect(refusal(await fleet.create(undefined, {}, {}, router))[1]).toBe("capacity_refused");
    if (daemon) daemon.browsers.slots = 8;
    expect((await fleet.create(undefined, {}, {}, router)).status).toBe(201);
    await router.close();
  });

  test("routers that hear of an end at the same moment tell of it once", async () => {
    await using fleet = await Fleet.start(1, {
      intentsDb,
      allowLoopbackWebhooks: true,
      apiKeys: [{ key: A, principalId: `ends-${randomUUID()}`, keyId: "a" }],
    });
    const other = intentsDb === ":memory:" ? fleet.router : fleet.replica();
    await other.ready;
    const got: string[] = [];
    await using receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        got.push(((await req.json()) as { leaseId: string }).leaseId);
        return new Response();
      },
    });
    const body = { url: receiver.url.href, events: ["lease.ended"] };
    expect((await fleet.ask("/v1/webhooks", "POST", { body })).status).toBe(201);
    const made = await Promise.all(
      Array.from({ length: 6 }, () => fleet.create(undefined, { ttlMs: 1_000 })),
    );
    await until(() => fleet.daemons[0]?.browsers.active === 0);
    await Promise.all([fleet.router, other, fleet.router, other].map(({ nodes }) => nodes.poll()));
    await until(() => got.length >= made.length);
    await Bun.sleep(100);
    expect(got.sort()).toEqual(made.map(({ body }) => body.acquired.leaseId).sort());
    if (other !== fleet.router) await other.close();
  });

  test("a daemon that may have started a session is asked again, not another one", async () => {
    let isCut = true;
    const cut = (async (input: string, init?: RequestInit) => {
      const answer = await fetch(input, init);
      if (isCut && init?.method === "POST" && String(input).includes("/v1/leases?"))
        throw new Error("connection lost");
      return answer;
    }) as typeof fetch;
    await using fleet = await Fleet.start(2, { intentsDb, fetch: cut });
    const key = randomUUID();
    expect(refusal(await fleet.create(key))).toEqual([503, "placement_unknown", "node_create_uncertain"]);
    isCut = false;
    const again = await fleet.create(key);
    expect(again.status).toBe(201);
    expect(acquired(fleet).reduce((a, b) => a + b)).toBe(1);
  });

  test("a session the database could not hear of is not denied, and is found under its key", async () => {
    await using fleet = await Fleet.start(1, {
      intentsDb: intentsDb === ":memory:" ? freshFile() : intentsDb,
    });
    const { openDb } = await import("@belljar/contracts");
    const location = intentsDb === ":memory:" ? join(dir, `${files}.sqlite`) : intentsDb;
    const db = await openDb(location, []);
    await db`ALTER TABLE belljar_sessions RENAME TO belljar_away`;
    const key = randomUUID();
    expect(refusal(await fleet.create(key))[1]).toBe("placement_unknown");
    await db`ALTER TABLE belljar_away RENAME TO belljar_sessions`;
    expect((await fleet.create(key)).status).toBe(201);
    expect(acquired(fleet)).toEqual([1]);
  });

  test("a request that is wrong is refused as the daemon refuses it, and the key stays free", async () => {
    await using fleet = await Fleet.start(1, { intentsDb });
    const key = randomUUID();
    expect(refusal(await fleet.create(key, { engineDigest: "other" }))).toEqual([
      400,
      "bad_request",
      "engine_digest_mismatch",
    ]);
    expect(refusal(await fleet.create(key, { nonsense: 1 }))).toEqual([
      400,
      "bad_request",
      "unknown_field:nonsense",
    ]);
    expect((await fleet.create(key)).status).toBe(201);
  });

  test("tenants have a limit of their own, and all of them one together", async () => {
    await using fleet = await Fleet.start(1, {
      intentsDb: intentsDb === ":memory:" ? intentsDb : `${intentsDb}`,
      maxIntentsPerTenant: 1,
    });
    const tenant = `quota-${randomUUID()}`;
    const router = fleet.replica({
      apiKeys: [{ key: A, principalId: tenant, keyId: "a" }],
      maxIntentsPerTenant: 2,
    });
    await router.ready;
    expect((await fleet.create("1", {}, {}, router)).status).toBe(201);
    expect((await fleet.create("2", {}, {}, router)).status).toBe(201);
    expect(refusal(await fleet.create("3", {}, {}, router))).toEqual([
      429,
      "operation_busy",
      "intent_store_quota_exceeded",
    ]);
    expect((await fleet.create("2", {}, {}, router)).status).toBe(201);
    await router.close();
  });
});

describe("a session behind a router", () => {
  test("is reached by its handle alone, through a router that never saw it", async () => {
    await using fleet = await Fleet.start(2);
    const session = await fleet.open();
    const op = { op: "controlQueryText", args: { selector: "h1" } };
    const fresh = fleet.replica();
    await fresh.ready;
    for (const router of [fleet.router, fresh]) {
      const answer = await fleet.ask(
        `${session.at}/ops`,
        "POST",
        { token: session.token, headers: session.headers, body: op },
        router,
      );
      expect(answer.body.value).toBe("text of h1");
      const issue = { op: "issue", scope: "cdp_owner", ticketTtlMs: 5_000 };
      const issued = await fleet.ask(
        `${session.at}/control`,
        "POST",
        { token: session.token, headers: session.headers, body: issue },
        router,
      );
      expect(issued.body.endpoint.wsPath).toBe(`${session.at}/cdp/ws`);
      expect(issued.body.ticket.wsUrl).toStartWith(
        `${router.origin.replace("http", "ws")}${session.at}/cdp/ws?ticket=`,
      );
      expect(JSON.stringify(issued.body)).not.toContain(fleet.daemons[0]?.server.origin as string);
    }
    await fresh.close();
  });

  test("is reached through a router that started while its database was down", async () => {
    await using fleet = await Fleet.start(1);
    const session = await fleet.open();
    const lonely = fleet.replica({ intentsDb: "postgres://nobody@127.0.0.1:1/none" });
    expect((await fleet.ask(session.at, "GET", {}, lonely)).body.state).toBe("leased");
    expect(refusal(await fleet.ask("/readyz", "GET", {}, lonely))[2]).toBe("intent_store_unavailable");
    let isGivenUp = false;
    lonely.ready.catch(() => {
      isGivenUp = true;
    });
    await Bun.sleep(1_500);
    expect(isGivenUp).toBe(false);
    await lonely.close();
  }, 20_000);

  test("belongs to its tenant, and a handle that was tampered with is nothing", async () => {
    await using fleet = await Fleet.start(1);
    const { at, handle, headers } = await fleet.open();
    expect(refusal(await fleet.ask(at, "GET", { token: B }))).toEqual([404, "not_found", "lease_not_found"]);
    expect(refusal(await fleet.ask(at, "DELETE", { token: B, headers }))).toEqual([
      404,
      "not_found",
      "lease_not_found",
    ]);
    expect(refusal(await fleet.ask(at, "GET", { token: "nobody" }))).toEqual([
      401,
      "unauthorized",
      "invalid_api_key",
    ]);
    const flipped = `${handle.slice(0, 30)}${handle[30] === "A" ? "B" : "A"}${handle.slice(31)}`;
    expect(refusal(await fleet.ask(`/v1/leases/${flipped}`))).toEqual([404, "not_found", "invalid_handle"]);
    const { body } = await fleet.ask("/v1/audit?event=auth.denied", "GET", { token: B });
    expect(body.events).toHaveLength(2);
    expect((await fleet.ask(at, "GET")).body.state).toBe("leased");
  });

  test("is listed with the others of its tenant, or the list says who is missing", async () => {
    await using fleet = await Fleet.start(2);
    const handles = [(await fleet.open()).handle, (await fleet.open()).handle];
    expect(fleet.daemons.map(({ browsers }) => browsers.active)).toEqual([1, 1]);
    const { leases } = (await fleet.ask("/v1/leases")).body;
    expect(leases.map(({ handle }: { handle: string }) => handle)).toEqual(handles);
    expect((await fleet.ask("/v1/leases", "GET", { token: B })).body.leases).toEqual([]);
    expect(refusal(await fleet.ask("/v1/leases?label=%20"))[0]).toBe(400);
    await fleet.daemons[1]?.server.close();
    const partial = await fleet.ask("/v1/leases");
    expect(refusal(partial)).toEqual([503, "service_unavailable", "directory_incomplete"]);
    expect(partial.body.missingNodes).toEqual(["n1"]);
  });

  test("is lost when its daemon restarts, and says so once", async () => {
    await using fleet = await Fleet.start(1, { allowLoopbackWebhooks: true });
    const got: string[] = [];
    await using receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const { event, deliveryId } = (await req.json()) as { event: string; deliveryId: string };
        got.push(`${event} ${deliveryId}`);
        return new Response();
      },
    });
    const body = { url: receiver.url.href, events: ["lease.created", "lease.ended", "lease.lost"] };
    expect((await fleet.ask("/v1/webhooks", "POST", { body })).status).toBe(201);
    const session = await fleet.open();
    const ended = await fleet.open();
    await fleet.ask(ended.at, "DELETE", { headers: ended.headers });
    const [first] = fleet.daemons;
    const port = first?.server.port as number;
    await first?.server.close();
    await using second = new Daemon({ port, ...daemonOptions });
    const op = { op: "tabList", args: {} };
    for (const token of [session.token, A, session.token])
      expect(
        refusal(
          await fleet.ask(token === A ? session.at : `${session.at}/ops`, token === A ? "GET" : "POST", {
            token,
            headers: session.headers,
            body: token === A ? undefined : op,
          }),
        ),
      ).toEqual([410, "lease_lost", "owner_boot_lost"]);
    await until(() => got.length === 4);
    await Bun.sleep(50);
    expect(got.map((line) => line.split(" ")[0]).sort()).toEqual([
      "lease.created",
      "lease.created",
      "lease.ended",
      "lease.lost",
    ]);
    const { events } = (await fleet.ask("/v1/audit?limit=100")).body;
    expect(
      events
        .filter(({ event }: { event: string }) => event.startsWith("lease."))
        .map(({ event }: { event: string }) => event)
        .sort(),
    ).toEqual(["lease.created", "lease.created", "lease.ended", "lease.lost"]);
    void second;
  });

  test("ends in the audit log and at webhooks however it ends, with nobody asking about it", async () => {
    const intentsDb = freshFile();
    const controlDb = freshFile();
    const auditDb = freshFile();
    await using fleet = await Fleet.start(1, { allowLoopbackWebhooks: true, intentsDb, controlDb, auditDb });
    const got: string[] = [];
    await using receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const { event, leaseId } = (await req.json()) as { event: string; leaseId: string };
        got.push(`${event} ${leaseId}`);
        return new Response();
      },
    });
    const body = { url: receiver.url.href, events: ["lease.ended", "lease.lost"] };
    expect((await fleet.ask("/v1/webhooks", "POST", { body })).status).toBe(201);
    const ends = async (leaseId: string) =>
      (await fleet.ask(`/v1/audit?leaseId=${leaseId}`)).body.events
        .filter(({ event }: { event: string }) => event !== "lease.created")
        .map(({ event, reason }: { event: string; reason: string }) => `${event} ${reason}`);
    const reaches = (leaseId: string, end: string) =>
      until(async () => (await ends(leaseId)).includes(end) && got.some((e) => e.endsWith(leaseId)), 10_000);

    const expired = (await fleet.create(undefined, { ttlMs: 1_000 })).body.acquired.leaseId;
    await reaches(expired, "lease.ended deadline_expired");

    // Ends while the router is away.
    const away = (await fleet.create(undefined, { ttlMs: 1_000 })).body.acquired.leaseId;
    await fleet.router.close();
    await until(() => fleet.daemons[0]?.browsers.active === 0);
    fleet.router = fleet.replica();
    await fleet.router.ready;
    await reaches(away, "lease.ended deadline_expired");

    // Its daemon is gone, and the one that has taken its place never heard of it.
    const doomed = (await fleet.create()).body.acquired.leaseId;
    await fleet.router.close();
    const [first] = fleet.daemons;
    const port = first?.server.port as number;
    await first?.server.close();
    await using second = new Daemon({ port, ...daemonOptions });
    fleet.router = fleet.replica();
    await reaches(doomed, "lease.lost owner_boot_lost");
    void second;

    await fleet.router.nodes.poll();
    await Bun.sleep(50);
    for (const leaseId of [expired, away, doomed]) {
      expect(await ends(leaseId)).toHaveLength(1);
      expect(got.filter((e) => e.endsWith(leaseId))).toHaveLength(1);
    }
  }, 40_000);

  test("is in the log from its beginning, though its router died before it had written that down", async () => {
    const auditDb = freshFile();
    await using fleet = await Fleet.start(1, { auditDb });
    const session = await fleet.open();
    const { openDb } = await import("@belljar/contracts");
    await (await openDb(auditDb, []))`DELETE FROM belljar_audit`;
    await fleet.ask(session.at, "DELETE", { headers: session.headers });
    const log = async () => (await fleet.ask("/v1/audit")).body.events;
    await until(async () => (await log()).length === 2);
    const [created, ended] = await log();
    expect([created.event, ended.event]).toEqual(["lease.created", "lease.ended"]);
    expect(created.tsMs).toBeLessThan(ended.tsMs);
  });

  test("has one id, in every answer, event and receipt, and can be asked for by it", async () => {
    await using fleet = await Fleet.start(2, { allowLoopbackWebhooks: true });
    const hooked: string[] = [];
    await using receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        hooked.push(((await req.json()) as { leaseId: string }).leaseId);
        return new Response();
      },
    });
    const body = { url: receiver.url.href, events: ["lease.created"] };
    expect((await fleet.ask("/v1/webhooks", "POST", { body })).status).toBe(201);
    const session = await fleet.open();
    const status = (await fleet.ask(session.at)).body;
    const { leaseId } = status;
    const act = await fleet.ask(`${session.at}/ops`, "POST", {
      token: session.token,
      headers: session.headers,
      body: { op: "act", args: { step: { op: "press", key: "Tab" }, options: { settle: false } } },
    });
    const [listed] = (await fleet.ask("/v1/leases")).body.leases;
    const { events } = (await fleet.ask("/v1/audit?event=lease.created")).body;
    await until(() => hooked.length === 1);
    expect([
      status.ready.lease.leaseId,
      act.body.value.leaseId,
      listed.leaseId,
      events[0].leaseId,
      hooked[0],
    ]).toEqual(Array(5).fill(leaseId));
    expect(listed.handle).toBe(session.handle);
    expect((await fleet.ask(`/v1/leases/${leaseId}`)).body.leaseId).toBe(leaseId);
    expect(refusal(await fleet.ask(`/v1/leases/${leaseId}`, "GET", { token: B }))).toEqual([
      404,
      "not_found",
      "lease_not_found",
    ]);
    await fleet.ask(session.at, "DELETE", { headers: session.headers });
    expect((await fleet.ask(`/v1/leases/${leaseId}`)).body.retirement.leaseId).toBe(leaseId);
  });

  test("keeps its handle when a review gives it more time", async () => {
    await using fleet = await Fleet.start(1);
    const { at, handle, headers, token } = await fleet.open();
    const listed = async () => (await fleet.ask("/v1/leases")).body.leases[0];
    const before = await listed();
    const review = { op: "issue", scope: "live_view", mode: "interactive", ttlMs: 120_000 };
    expect((await fleet.ask(`${at}/control`, "POST", { token, headers, body: review })).status).toBe(201);
    const after = await listed();
    expect(after.expiresAtMs).toBeGreaterThan(before.expiresAtMs + 60_000);
    expect([before.handle, after.handle]).toEqual([handle, handle]);
    expect((await fleet.ask(at)).body.deadlineMs).toBe(after.expiresAtMs);
  });

  test("does not take durable actions, whose records stay on one daemon", async () => {
    await using fleet = await Fleet.start(1);
    const session = await fleet.open();
    const unsupported = [501, "unsupported_remote_operation", "durable_actions_unsupported_by_router"];
    const ask = {
      token: session.token,
      headers: { ...session.headers, "idempotency-key": "k", "x-belljar-effect-run": "run" },
      body: { op: "act", args: { step: { op: "press", key: "Tab" } } },
    };
    expect(refusal(await fleet.ask(`${session.at}/ops`, "POST", ask))).toEqual(unsupported);
    expect(refusal(await fleet.ask("/v1/effects/run"))).toEqual(unsupported);
    expect(refusal(await fleet.ask("/v1/effects/run/k/settle", "POST", { body: {} }))).toEqual(unsupported);
  });

  test("large uploads and downloads stream through, and closed sessions' files come from the store", async () => {
    const artifacts = localArtifacts(join(dir, "artifacts"));
    await using fleet = await Fleet.start(1, { artifacts }, { artifacts });
    const session = await fleet.open();
    const body = new Uint8Array(12 * 1024 * 1024).map((_, i) => i % 253);
    const upload = await fleet.ask(`${session.at}/uploads?filename=big.bin`, "POST", {
      token: session.token,
      body,
    });
    expect(upload.body).toMatchObject({ filename: "big.bin", bytes: body.byteLength });
    expect(
      refusal(
        await fleet.ask(`${session.at}/uploads?filename=..`, "POST", { token: session.token, body: "x" }),
      )[2],
    ).toBe("invalid_filename");
    await fleet.ask(`${session.at}/traces/start`, "POST", {
      token: session.token,
      headers: session.headers,
      body: { traceId: "t" },
    });
    await fleet.ask(session.at, "DELETE", { headers: session.headers });
    await fleet.daemons[0]?.server.close();
    const kept = await fleet.ask(`${session.at}/traces`);
    expect(kept.body).toMatchObject({ archived: true, traces: [{ traceId: "t" }] });
    expect((await fleet.ask(`${session.at}/traces/t`)).status).toBe(200);
    expect((await fleet.ask(`${session.at}/traces/t`, "GET", { token: B })).status).toBe(404);
    expect((await fleet.ask("/v1/workspaces/w/files/a.txt", "PUT", { body: "kept" })).status).toBe(201);
    expect((await fleet.ask("/v1/workspaces/w/files/a.txt")).body).toBe("kept");
  });
});

describe("the router itself", () => {
  test("is ready while a daemon answers", async () => {
    const daemon = new Daemon(daemonOptions);
    const { origin, port } = daemon.server;
    await daemon.server.close();
    const router = startRouter({
      nodes: [{ nodeId: "n", origin }],
      apiKeys: [{ key: A, principalId: "a", keyId: "a" }],
      routeSecret,
      intentsDb: ":memory:",
      capacityKey: "capacity-key",
      nodeServiceToken: SERVICE,
    });
    await router.ready;
    const at = (path: string) => ask(`${router.origin}${path}`, "GET", { token: "" });
    expect(refusal(await at("/readyz"))).toEqual([503, "service_unavailable", "no_node_reached"]);
    expect((await at("/livez")).status).toBe(200);
    const create = () =>
      ask(`${router.origin}/v1/leases`, "POST", {
        token: A,
        headers: { "idempotency-key": "k" },
        body: { ttlMs: 5_000 },
      });
    expect(refusal(await create())).toEqual([429, "capacity_refused", "no_eligible_nodes"]);
    const back = new Daemon({ port, ...daemonOptions });
    await router.nodes.poll();
    expect((await at("/readyz")).body).toEqual({ ok: true, state: "healthy" });
    expect((await create()).status).toBeLessThan(300);
    await back.server.close();
    await router.nodes.poll();
    // One missed answer may be a busy machine. Several are not.
    expect((await at("/readyz")).status).toBe(200);
    try {
      setSystemTime(new Date(Date.now() + 10_000));
      expect(refusal(await at("/readyz"))).toEqual([503, "service_unavailable", "no_node_reached"]);
      expect((await at("/v1/health")).body).toEqual({ state: "unhealthy" });
    } finally {
      setSystemTime();
    }
    await router.close();
  });

  test("says how much room there is, however many looks at a daemon overlap", async () => {
    await using fleet = await Fleet.start(2);
    for (const { browsers } of fleet.daemons) await browsers.before.ready();
    const [node] = fleet.router.nodes.all;
    if (!node) throw new Error("no node");
    const room = node.room;
    node.sent += 5;
    expect(node.room).toBe(room - 5);
    await Promise.all([node.poll(), node.poll()]);
    expect(node.room).toBe(room);
    await fleet.open();
    await fleet.daemons[1]?.server.manager.drain(0);
    await fleet.router.nodes.poll();
    const { body } = await fleet.ask("/metrics");
    const free = fleet.router.nodes.all.reduce((sum, { isOpen, room }) => sum + (isOpen ? room : 0), 0);
    expect(body).toContain('belljar_router_nodes{state="reachable"} 2');
    expect(body).toContain('belljar_router_nodes{state="accepting"} 1');
    expect(body).toContain(`belljar_router_free_slots ${free}`);
  });

  test("drains for an admin only", async () => {
    await using fleet = await Fleet.start(1);
    const session = await fleet.open();
    expect(refusal(await fleet.ask("/v1/admin/drain", "POST"))).toEqual([
      401,
      "unauthorized",
      "invalid_admin_credential",
    ]);
    expect((await fleet.ask("/v1/admin/drain", "POST", { token: "admin-token" })).status).toBe(202);
    expect(refusal(await fleet.create())).toEqual([429, "capacity_refused", "host_draining"]);
    const ready = await fleet.ask("/readyz");
    expect([ready.status, ready.body.ok, ready.body.state]).toEqual([503, false, "draining"]);
    expect((await fleet.ask("/v1/health")).body).toEqual({ state: "draining" });
    expect((await fleet.ask(session.at)).status).toBe(200);
    const { body } = await fleet.ask("/metrics");
    expect(body).toContain("belljar_router_draining 1");
    expect(body).toContain('belljar_router_lease_creates_total{outcome="accepted"} 1');
    expect(body).toContain('belljar_router_admission_refusals_total{reason="host_draining"} 1');
  });

  test("a SQLite file belongs to one router; another process takes it over when that one is gone", async () => {
    const intentsDb = freshFile();
    await using fleet = await Fleet.start(1, { intentsDb });
    const key = randomUUID();
    const { handle } = (await fleet.create(key)).body;
    const script = `
      const { startRouter } = await import(${JSON.stringify(join(import.meta.dir, "../src/index.ts"))});
      const router = startRouter({ nodes: [], apiKeys: [{ key: "k", principalId: "p", keyId: "k" }], routeSecret: "${routeSecret}", intentsDb: ${JSON.stringify(intentsDb)} });
      await router.ready.then(() => console.log("open"), (error) => console.log(error.message));
      process.exit(0);`;
    const second = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    expect(await new Response(second.stdout).text()).toContain("Only one router may use a SQLite file");
    await fleet.router.close();
    fleet.router = fleet.replica();
    await fleet.router.ready;
    expect((await fleet.create(key)).body.handle).toBe(handle);
  }, 20_000);

  test("abandoned creates are closed", async () => {
    const intentsDb = freshFile();
    await using fleet = await Fleet.start(1, { intentsDb, reconcileIntervalMs: 20 });
    const key = randomUUID();
    fleet.daemons[0]!.browsers.acquire = () => {
      throw new Error("?");
    };
    expect((await fleet.create(key)).status).toBe(503);
    const { openDb } = await import("@belljar/contracts");
    const db = await openDb(intentsDb, []);
    await db`UPDATE belljar_intents SET updated_at_ms = 0`;
    await until(async () => (await db`SELECT state FROM belljar_intents`)[0].state === "lost");
    expect(refusal(await fleet.create(key))).toEqual([410, "lease_lost", "owner_boot_lost"]);
  });

  test("any daemon fetches, and the next one when the first is gone", async () => {
    await using fleet = await Fleet.start(2, {}, { allowLoopbackFetch: true });
    await using site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("<h1>hello</h1>", { headers: { "content-type": "text/html" } }),
    });
    const { origin } = new URL(site.url);
    const body = { url: `${origin}/`, allowLoopbackOrigins: [origin] };
    for (let i = 0; i < 2; i++)
      expect((await fleet.ask("/v1/fetch", "POST", { body })).body.content).toContain("hello");
    expect(fleet.daemons.map(({ server }) => server.audit !== undefined)).toEqual([true, true]);
    await fleet.daemons[0]?.server.close();
    for (let i = 0; i < 2; i++) expect((await fleet.ask("/v1/fetch", "POST", { body })).status).toBe(200);
    expect(refusal(await fleet.ask("/v1/fetch", "POST", { body: { url: "ftp://x" } }))[0]).toBe(400);
    await fleet.daemons[1]?.server.close();
    expect(refusal(await fleet.ask("/v1/fetch", "POST", { body }))).toEqual([
      503,
      "service_unavailable",
      "no_fetch_node_available",
    ]);
  });

  test("a read that one daemon fails at is asked of the next; the first failure is told when all fail", async () => {
    const asked: string[] = [];
    let failing = 1;
    const flaky = (async (input: string, init?: RequestInit) => {
      if (!String(input).endsWith("/v1/fetch")) return fetch(input, init);
      asked.push(String(input));
      if (asked.length > failing) return Response.json({ content: "hello" });
      const error = { code: "service_unavailable", reason: `failure_${asked.length}`, retryable: true };
      return Response.json({ error }, { status: 503 });
    }) as typeof fetch;
    await using fleet = await Fleet.start(2, { fetch: flaky });
    const read = (method?: string) =>
      fleet.ask("/v1/fetch", "POST", { body: { url: "https://site.example/", method } });
    expect((await read()).body).toEqual({ content: "hello" });
    expect(new Set(asked).size).toBe(2);
    asked.length = 0;
    failing = 2;
    expect(refusal(await read())).toEqual([503, "service_unavailable", "failure_1"]);
    asked.length = 0;
    failing = 1;
    expect(refusal(await read("POST"))[2]).toBe("failure_1");
    expect(asked).toHaveLength(1);
  });

  test("webhooks go only where the operator allows", async () => {
    await using fleet = await Fleet.start(1, { webhookHosts: ["hooks.example", "other.example:8443"] });
    const register = (url: string) =>
      fleet.ask("/v1/webhooks", "POST", { body: { url, events: ["lease.created"] } });
    for (const url of [
      "https://evil.example/",
      "https://hooks.example:444/",
      "https://other.example/",
      "http://127.0.0.1:1/",
    ])
      expect(refusal(await register(url))[2]).toBe("webhook_origin_forbidden");
  });
});

describe("options", () => {
  test("nodes and keys are read as documented", () => {
    const local = (url: URL) => url.hostname === "127.0.0.1";
    expect(parseNodes("a=https://x:1, b=http://127.0.0.1:2", local)).toEqual([
      { nodeId: "a", origin: "https://x:1" },
      { nodeId: "b", origin: "http://127.0.0.1:2" },
    ]);
    expect(() => parseNodes("a=http://10.0.0.1:1", local)).toThrow("--insecure-node-transport");
    expect(() => parseNodes("a=https://x,a=https://y", local)).toThrow("same nodeId");
    expect(() => parseNodes("", local)).toThrow("Missing fleet nodes");
    expect(parseApiKeys("t1:k1:s:e:c\n# note\nt2:k2:x,t3:k3:y")).toEqual([
      { principalId: "t1", keyId: "k1", key: "s:e:c" },
      { principalId: "t2", keyId: "k2", key: "x" },
      { principalId: "t3", keyId: "k3", key: "y" },
    ]);
    expect(() => parseApiKeys("nonsense")).toThrow("expected tenantId:keyId:key");
    expect(() => parseApiKeys("t1:k1:x,local-user:k2:y")).toThrow("cannot be named");
    expect(() => parseRouterOptions(["--route-secret", "x"], {})).toThrow("visible via ps");
    expect(parseRouterOptions([], { BELLJAR_FLEET_MAX_INTENTS: "0" })["max-intents"]).toBe(0);
  });
});

const database = process.env.BELLJAR_TEST_DATABASE_URL;
test.skipIf(!database)(
  "a database that hangs or is gone means a quick 503, and sessions go on",
  async () => {
    const real = new URL(database ?? "");
    const sockets = new Set<net.Socket>();
    const between = net.createServer((client) => {
      const server = net.connect(Number(real.port), real.hostname);
      for (const [socket, other] of [
        [client, server],
        [server, client],
      ] as const) {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => sockets.delete(socket) && other.destroy());
        socket.pipe(other);
      }
    });
    const listen = (port = 0) => new Promise<void>((resolve) => between.listen(port, "127.0.0.1", resolve));
    await listen();
    const { port } = between.address() as net.AddressInfo;
    const intentsDb = Object.assign(new URL(real), { host: `127.0.0.1:${port}` }).href;
    await using fleet = await Fleet.start(1, { intentsDb });
    const key = randomUUID();
    const first = await fleet.create(key);
    expect(first.status).toBe(201);
    const isRefusedQuickly = async () => {
      const startedAtMs = performance.now();
      const [created, ready, known] = await Promise.all([
        fleet.create(),
        fleet.ask("/readyz"),
        fleet.ask(`/v1/leases/${first.body.handle}`),
      ]);
      expect([created.status, ready.status, known.status]).toEqual([503, 503, 200]);
      expect(created.body.error.retryable).toBe(true);
      expect(performance.now() - startedAtMs).toBeLessThan(5_000);
    };
    const isBack = async () => {
      await until(async () => (await fleet.ask("/readyz")).status === 200, 15_000);
      expect((await fleet.create(key)).body.handle).toBe(first.body.handle);
    };
    for (const socket of sockets) socket.pause();
    await isRefusedQuickly();
    for (const socket of sockets) socket.resume();
    await isBack();
    between.close();
    for (const socket of sockets) socket.destroy();
    await isRefusedQuickly();
    await listen(port);
    await isBack();
    between.close();
  },
  60_000,
);
