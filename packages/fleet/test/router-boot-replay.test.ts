// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { type CreateLease, HTTP_V1_ROUTES } from "@belljar/contracts";
import { SqliteCreateIntentStore } from "../src/intents.ts";
import { createFleetRouterServer, FleetRouter } from "../src/router.ts";

const ACTOR = { principalId: "tenant-boot", credentialId: "k1" };
const SPEC = { ttlMs: 60_000 } as unknown as CreateLease;

/** One daemon whose create journal survives reboots: a dead boot's attempt answers 410, a live one replays. */
function daemon() {
  const state = { boot: 1, uncertain: false, creates: 0 };
  const journal = new Map<string, { leaseId: string; boot: number }>();
  const json = (status: number, body: unknown) => Response.json(body, { status });
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === HTTP_V1_ROUTES.capacity) {
      return json(200, {
        nodeId: "n1",
        bootId: `boot-${state.boot}`,
        sampledAtMs: Date.now(),
        state: "accepting",
        engineDigest: "d",
        isolation: "process_single_use",
        renderModes: ["headless-new"],
        warmSlots: 0,
        activeSlots: 0,
        maxActiveSlots: 8,
        freeMemoryMiB: 10_000,
        freeCores: 8,
        coldCost: { memoryMiB: 1229, cores: 0.45 },
        warmPromotionCost: { memoryMiB: 768, cores: 0.44 },
      });
    }
    if (url.pathname !== HTTP_V1_ROUTES.leases) return leaseRoute(url, new Headers(init?.headers));
    const attemptId = new Headers(init?.headers).get("idempotency-key") ?? "";
    let entry = journal.get(attemptId);
    if (entry && entry.boot !== state.boot) {
      return json(410, { error: { code: "lease_lost", reason: "owner_boot_lost" } });
    }
    if (!entry) {
      state.creates += 1;
      entry = { leaseId: `L${state.creates}`, boot: state.boot };
      journal.set(attemptId, entry);
    }
    if (state.uncertain) return json(503, { error: { code: "service_unavailable" } });
    const deadlineMs = Date.now() + 60_000;
    const acquired = {
      ok: true,
      leaseId: entry.leaseId,
      requestId: attemptId,
      principalId: ACTOR.principalId,
      generation: 1,
      state: "pending",
      acquiredAtMs: Date.now(),
      deadlineMs,
    };
    const status = { leaseId: entry.leaseId, generation: 1, state: "pending", deadlineMs };
    return json(201, { handle: "", bootId: `boot-${state.boot}`, acquired, status });
  };
  const leaseCalls: string[] = [];
  /** Grants live in daemon memory, so a reboot forgets them (401 unknown_grant) along with the leases (404). */
  const leaseRoute = (url: URL, headers: Headers) => {
    leaseCalls.push(url.pathname);
    const bearer = headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!bearer) return json(401, { error: { code: "unauthorized", reason: "missing_bearer" } });
    if (bearer.startsWith("belljar_g1_")) {
      if (!/^belljar_g1_\w{3,}_\w+$/.test(bearer))
        return json(401, { error: { code: "unauthorized", reason: "invalid_bearer_format" } });
      if (state.boot !== 1) return json(401, { error: { code: "unauthorized", reason: "unknown_grant" } });
    } else if (!bearer.startsWith("belljar_sk_") || url.pathname.endsWith("/ops")) {
      return json(401, { error: { code: "unauthorized", reason: "invalid_bearer_format" } });
    }
    if (state.boot !== 1) return json(404, { error: { code: "not_found", reason: "lease_not_found" } });
    return json(200, { value: null, meta: {} });
  };
  return { state, leaseCalls, fetch: fetch as typeof globalThis.fetch };
}

async function setup() {
  const node = daemon();
  const store = new SqliteCreateIntentStore(":memory:");
  const router = new FleetRouter({
    nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "cap" }],
    routeSecret: "x".repeat(40),
    intentStore: store,
    staleAfterMs: 1e12,
    reconcileIntervalMs: 0,
    fetch: node.fetch,
  });
  await router.pool.pollAllNow();
  return { node, router, store };
}

describe("FleetRouter create after an owner reboot", () => {
  test("a stale cached boot id replays the attempt instead of declaring a live lease lost", async () => {
    const { node, router } = await setup();
    try {
      node.state.boot = 2; // reboot before the router's next poll
      node.state.uncertain = true;
      const first = await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      expect(first).toMatchObject({ ok: false, status: 503, code: "placement_unknown" });
      await router.pool.pollAllNow();
      node.state.uncertain = false;

      const retry = await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      expect(retry.ok).toBe(true);
      if (!retry.ok) return;
      expect(retry.reply.acquired.leaseId).toBe("L1");
      expect(router.owner(retry.reply.handle)?.bootId).toBe("boot-2");
      expect(node.state.creates).toBe(1);

      const replay = await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      expect(replay.ok && router.owner(replay.reply.handle)?.bootId).toBe("boot-2");
    } finally {
      await router.close();
    }
  });

  test("an attempt the dead boot served is still answered lost by the daemon journal", async () => {
    const { node, router, store } = await setup();
    try {
      node.state.uncertain = true;
      await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      node.state.boot = 2;
      node.state.uncertain = false;
      await router.pool.pollAllNow();

      const retry = await router.place(ACTOR, "k1", SPEC, { bearerToken: "tok" });
      expect(retry).toMatchObject({ ok: false, status: 410, code: "lease_lost" });
      expect((await store.get(ACTOR.principalId, ACTOR.credentialId, "k1"))?.state).toBe("lost");
      expect(node.state.creates).toBe(1);
    } finally {
      await router.close();
    }
  });

  test("a double node reboot between capacity poll and create reply signs with the serving daemon boot id", async () => {
    const { node, router } = await setup();
    try {
      // Router's cached capacity still has boot-1; node reboots twice (boot-2 -> boot-3) before poll.
      node.state.boot = 2;
      node.state.boot = 3;
      const created = await router.place(ACTOR, "k-double-reboot", SPEC, { bearerToken: "tok" });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.reply.bootId).toBe("boot-3");
      expect(router.owner(created.reply.handle)?.bootId).toBe("boot-3");

      // Subsequent idempotent replay before capacity poll also keeps boot-3.
      const replayed = await router.place(ACTOR, "k-double-reboot", SPEC, { bearerToken: "tok" });
      expect(replayed.ok && router.owner(replayed.reply.handle)?.bootId).toBe("boot-3");
    } finally {
      await router.close();
    }
  });
});

describe("fleet router lease routes after an owner reboot", () => {
  const API_KEY = "belljar_sk_boot_replay_0123456789";
  const GRANT = "belljar_g1_abc123_secretpart";

  async function served() {
    const node = daemon();
    const server = createFleetRouterServer({
      nodes: [{ nodeId: "n1", origin: "http://127.0.0.1:7101", capacityKey: "cap" }],
      routeSecret: "x".repeat(40),
      intentStore: new SqliteCreateIntentStore(":memory:"),
      apiKeyPrincipals: [{ key: API_KEY, principalId: ACTOR.principalId, keyId: ACTOR.credentialId }],
      staleAfterMs: 1e12,
      reconcileIntervalMs: 0,
      pollIntervalMs: 60_000,
      fetch: node.fetch,
    });
    await server.router.pool.pollAllNow();
    const placed = await server.router.place(ACTOR, "k-routes", SPEC, { bearerToken: API_KEY });
    if (!placed.ok) throw new Error(`placement failed: ${placed.code}`);
    const base = `${server.origin}${HTTP_V1_ROUTES.lease(placed.reply.handle)}`;
    const call = async (path: string, init: RequestInit & { bearer?: string } = {}) => {
      const headers = new Headers(init.headers);
      if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
      const res = await fetch(`${base}${path}`, { ...init, headers });
      const body = (await res.json()) as { error?: { code: string; reason?: string } };
      return { status: res.status, code: body.error?.code, reason: body.error?.reason };
    };
    const ops = (bearer?: string) =>
      call("/ops", {
        method: "POST",
        bearer,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "tabList", args: {} }),
      });
    return { node, server, call, ops };
  }

  const LOST = { status: 410, code: "lease_lost", reason: "owner_boot_lost" };

  test("grant and API-key calls answer 410 lease_lost while bad or missing auth stays 401", async () => {
    const { node, server, call, ops } = await served();
    try {
      expect((await ops(GRANT)).status).toBe(200);
      node.state.boot = 2;
      await server.router.pool.pollAllNow();

      expect(await ops(GRANT)).toEqual(LOST);
      expect(await call("", { bearer: GRANT })).toEqual(LOST);
      expect(await call("", { bearer: API_KEY })).toEqual(LOST);

      expect(await ops()).toMatchObject({ status: 401, reason: "missing_bearer" });
      expect(await ops("belljar_g1_x")).toMatchObject({ status: 401, reason: "invalid_bearer_format" });
      expect(await ops("not-a-grant")).toMatchObject({ status: 401 });
      expect(await call("")).toMatchObject({ status: 401, reason: "missing_credentials" });
      expect(await call("", { bearer: "belljar_sk_wrong" })).toMatchObject({
        status: 401,
        reason: "invalid_api_key",
      });
    } finally {
      await server.close();
    }
  });

  test("uploads and CDP websockets check the grant first, then refuse without reaching the dead boot", async () => {
    const { node, server, call } = await served();
    try {
      node.state.boot = 2;
      await server.router.pool.pollAllNow();
      const before = node.leaseCalls.length;
      const upload = (bearer?: string) =>
        call("/uploads", {
          method: "POST",
          bearer,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "a.txt", base64: "x".repeat(64 * 1024) }),
        });
      expect(await upload(GRANT)).toEqual(LOST);
      expect(await upload()).toMatchObject({ status: 401, reason: "invalid_or_missing_grant" });
      expect(await call("/cdp/ws", { bearer: GRANT })).toEqual(LOST);
      expect(await call("/cdp/ws")).toMatchObject({ status: 401, reason: "invalid_or_missing_grant" });
      expect(await call("/cdp/ws", { bearer: API_KEY })).toMatchObject({ status: 401 });
      expect(node.leaseCalls.length).toBe(before);
    } finally {
      await server.close();
    }
  });
});
