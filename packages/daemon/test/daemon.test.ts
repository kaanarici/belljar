// SPDX-License-Identifier: Apache-2.0
// The daemon over HTTP, with made-up browsers: who may do what, and what happens when things go wrong.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactStore,
  formatGenerationEtag,
  openDb,
  type PendingLease,
  type RetirementReceipt,
  ROUTER_PRINCIPAL_HEADER,
  signRouterPrincipalAssertion,
  zip,
} from "@belljar/contracts";
import { NetnsPolicyIncompatibleError } from "@belljar/sandbox";
import { parseDaemonOptions } from "../src/index.ts";
import { JOURNAL_TABLES, Journal } from "../src/journal.ts";
import { Daemon, FakeBrowsers, KEY, OTHER_KEY, refusal, until } from "./harness.ts";

const DAY = 24 * 60 * 60_000;
const hold = () => Promise.withResolvers<void>();

/** A store that finds an extension under any id, once `gate` opens. */
const artifactsAfter = (gate: Promise<void>) => {
  const manifest = { manifest_version: 3, name: "Test", version: "1" };
  const body = zip([{ path: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) }]);
  return { get: () => gate.then(() => ({ body })) } as unknown as ArtifactStore;
};

describe("creating", () => {
  test("a repeated key gets the same session and token back, however often it is sent at once", async () => {
    await using daemon = new Daemon();
    const answers = await Promise.all(
      [1, 2, 3, 4].map(() => daemon.create("one", { labels: { team: "x" } })),
    );
    expect(answers.map(({ status }) => status)).toEqual([201, 201, 201, 201]);
    const [first] = answers;
    expect(first?.body.status).toMatchObject({
      state: "leased",
      labels: { team: "x" },
      ready: { lease: {} },
    });
    expect(first?.body.status.owner.token).toStartWith("belljar_g1_");
    expect(new Set(answers.map(({ body }) => `${body.handle} ${body.status.owner.token}`)).size).toBe(1);
    expect(daemon.browsers.calls.acquire).toBe(1);
    expect(refusal(await daemon.create("one", { ttlMs: 9_000 }))).toEqual([
      409,
      "idempotency_conflict",
      "create_body_mismatch",
    ]);
    expect((await daemon.create("one", {}, { token: OTHER_KEY })).body.handle).not.toBe(first?.body.handle);
  });

  test("a bad request starts nothing", async () => {
    await using daemon = new Daemon({
      apiKeys: [{ key: KEY, principalId: "a", maxTtlMs: 5_000, allowedOrigins: ["https://ok.example"] }],
    });
    const refused = async (body: object) =>
      refusal(await daemon.create(undefined, { ttlMs: 2_000, ...body }));
    expect(refusal(await daemon.ask("/v1/leases", "POST", { body: { ttlMs: 2_000 } }))).toEqual([
      400,
      "bad_request",
      "missing_idempotency_key",
    ]);
    expect(refusal(await daemon.create(undefined, {}, { token: "nobody" }))).toEqual([
      401,
      "unauthorized",
      "invalid_api_key",
    ]);
    const { status, body } = await daemon.create(undefined, { ttlMs: 6_000 });
    expect([status, body.error]).toMatchObject([
      400,
      { reason: "ttl_exceeds_policy_ceiling", message: expect.stringContaining("at most 5 seconds") },
    ]);
    expect(await refused({ nonsense: 1 })).toEqual([400, "bad_request", "unknown_field:nonsense"]);
    expect(await refused({ engineDigest: "other" })).toEqual([400, "bad_request", "engine_digest_mismatch"]);
    expect(await refused({ workspaceId: "w" })).toEqual([400, "bad_request", "artifact_store_unavailable"]);
    expect(await refused({ profileId: "p" })).toEqual([400, "bad_request", "profile_store_unavailable"]);
    const egress = async (egress: object) => (await refused({ egress }))[2];
    expect(await egress({ allowPublicInternet: true })).toBe("public_internet_forbidden_by_policy");
    expect(await egress({ allowedOrigins: ["https://other.example"] })).toBe("origin_exceeds_policy_ceiling");
    expect(await egress({ allowedOrigins: ["http://127.0.0.1:1"] })).toBe(
      "loopback_must_use_allowLoopbackOrigins",
    );
    expect(await egress({ allowLoopbackOrigins: ["http://127.0.0.1:1"] })).toBe(
      "loopback_forbidden_by_policy",
    );
    expect(await egress({ allowLoopbackOrigins: ["https://ok.example"] })).toBe("invalid_loopback_origin");
    expect(daemon.browsers.calls.acquire).toBe(0);
    expect(
      (await daemon.create(undefined, { ttlMs: 2_000, egress: { allowedOrigins: ["https://ok.example"] } }))
        .status,
    ).toBe(201);
  });

  test("a full machine refuses, and refuses the same key again", async () => {
    await using daemon = new Daemon();
    daemon.browsers.slots = 1;
    const { end } = await daemon.open();
    const full = await daemon.create("late");
    expect(refusal(full)).toEqual([429, "capacity_refused", "max_active_slots_reached"]);
    expect(full.headers.get("retry-after")).toBe("2");
    await end();
    expect(refusal(await daemon.create("late"))).toEqual([
      429,
      "capacity_refused",
      "max_active_slots_reached",
    ]);
    expect((await daemon.create("later")).status).toBe(201);
  });

  test("a day of refusals, or of finished sessions, takes no room from the next session", async () => {
    await using daemon = new Daemon();
    const { manager } = daemon.server;
    const actor = { principalId: "tenant-a", keyId: "a", capability: "full" } as const;
    const create = (key: string) => manager.create(actor, key, { ttlMs: 30_000 }, { waitMs: 0 });
    daemon.browsers.slots = 0;
    for (let i = 0; i < 4_100; i++)
      expect(await create(`no-${i}`).catch(({ reason }) => reason)).toBe("max_active_slots_reached");
    daemon.browsers.slots = 8;
    expect((await daemon.create()).status).toBe(201);
    const { body: first } = await daemon.create("first");
    for (let i = 0; i < 4_100; i++) {
      const { reply } = await create(`done-${i}`);
      const lease = manager.leases.get(reply.handle);
      if (lease) await manager.end(lease, "completed");
    }
    expect((await daemon.create()).status).toBe(201);
    // Only what is over makes room: a running session is still what its key stands for.
    expect((await daemon.create("first")).body.handle).toBe(first.handle);
  }, 60_000);

  test("memory that runs out refuses the next session, and ends the largest only when it has to", async () => {
    let availableMiB = 3_500;
    const used = new Map([[1, 900]]);
    const host = {
      read: () => ({ cores: 8, memoryMiB: 10_000, availableMiB, cpuPressure: 0.25 }),
      memoryOf: (pids: readonly number[]) => new Map(pids.map((pid) => [pid, used.get(pid) ?? 300])),
    };
    await using daemon = new Daemon({
      backend: new FakeBrowsers({ maxConcurrent: undefined, admission: { host } }),
    });
    const large = await daemon.open();
    const small = await daemon.open();
    const capacity = async () => (await daemon.ask("/v1/capacity", "GET", { token: "capacity-key" })).body;
    await until(async () => (await capacity()).refusing === undefined);

    availableMiB = 3_300;
    await until(async () => (await capacity()).refusing === "host_memory_ceiling");
    const full = await daemon.create();
    expect(refusal(full)).toEqual([429, "capacity_refused", "host_memory_ceiling"]);
    expect(Number(full.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await capacity()).toMatchObject({
      activeSlots: 2,
      maxActiveSlots: 2,
      memory: { totalMiB: 10_000, availableMiB: 3_300, reserveMiB: 1_000 },
      cpuPressure: 0.25,
    });
    const { body: metrics } = await daemon.ask("/metrics", "GET", { token: "" });
    expect(metrics).toContain('belljar_daemon_refusing{reason="host_memory_ceiling"} 1');
    expect(metrics).toContain('belljar_daemon_memory_mib{part="available"} 3300');
    expect(metrics).toContain("belljar_daemon_evictions_total 0");
    // Nobody inside notices.
    const look = (session: typeof large) => session.op("controlQueryText", { selector: "h1" });
    for (const session of [large, small]) expect((await look(session)).status).toBe(200);

    availableMiB = 300;
    await until(async () => (await large.status()).body.retirement !== undefined);
    availableMiB = 8_000;
    expect(refusal(await look(large))).toEqual([410, "lease_expired", "host_memory_exhausted"]);
    expect((await large.status()).body.failureCode).toBe("host_memory_exhausted");
    expect((await look(small)).status).toBe(200);
    expect((await daemon.ask("/metrics", "GET", { token: "" })).body).toContain(
      "belljar_daemon_evictions_total 1",
    );
    await until(async () => (await daemon.create()).status === 201);
  });

  test("a browser that could not even be asked for leaves the key free", async () => {
    await using daemon = new Daemon();
    const { browsers } = daemon;
    const acquire = browsers.acquire.bind(browsers);
    browsers.acquire = () => {
      throw new NetnsPolicyIncompatibleError("max_bytes_unsupported", "does not count bytes");
    };
    expect(refusal(await daemon.create("x"))).toEqual([400, "bad_request", "max_bytes_unsupported"]);
    browsers.acquire = acquire;
    expect((await daemon.create("x")).status).toBe(201);
  });

  test("a slow browser is waited for as long as asked, and a failed one is taken down", async () => {
    await using daemon = new Daemon();
    const gate = hold();
    daemon.browsers.before.ready = () => gate.promise;
    const early = await daemon.create("slow", {}, { wait: 0 });
    expect(early.status).toBe(202);
    expect(early.body.status.ready).toBeUndefined();
    const waiting = daemon.ask(`/v1/leases/${early.body.handle}?waitMs=2000&include=owner`);
    gate.resolve();
    expect((await waiting).body).toMatchObject({ state: "leased", owner: { scope: "owner_bootstrap" } });
    daemon.browsers.before.ready = () => Promise.reject(new Error("no chrome"));
    const failed = await daemon.create("broken");
    expect(failed.body.status).toMatchObject({ state: "reaped", failureCode: "readiness_failed" });
    expect(failed.body.status.owner).toBeUndefined();
    expect(daemon.browsers.active).toBe(1);
  });
});

describe("who may use a session", () => {
  test("another tenant, or a made-up token, finds nothing", async () => {
    await using daemon = new Daemon();
    const mine = await daemon.open();
    expect(refusal(await mine.status("", OTHER_KEY))).toEqual([404, "not_found", "lease_not_found"]);
    expect(refusal(await mine.end("", OTHER_KEY))).toEqual([404, "not_found", "lease_not_found"]);
    const theirs = await daemon.open();
    expect(
      refusal(await mine.ask("/ops", "POST", { token: theirs.token, body: { op: "tabList", args: {} } })),
    ).toEqual([403, "forbidden", "grant_lease_mismatch"]);
    expect((await mine.ask("/ops", "POST", { token: `${mine.token}x`, body: {} })).status).toBe(401);
    expect((await mine.ask("/ops", "POST", { token: KEY, body: {} })).status).toBe(401);
    expect((await daemon.ask("/v1/leases", "GET", { token: OTHER_KEY })).body.leases).toEqual([]);
    const { body } = await daemon.ask("/v1/audit?event=auth.denied", "GET", { token: OTHER_KEY });
    expect(body.events.map(({ reason }: { reason: string }) => reason)).toEqual([
      "lease_not_found",
      "lease_not_found",
    ]);
  });

  test("the owner's token attaches once, at one capability", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open({}, "interact");
    const again = await session.control({ op: "attach", capability: "interact" }, {}, session.owner);
    expect(again.body.grant.token).toBe(session.token);
    expect(refusal(await session.control({ op: "attach", capability: "full" }, {}, session.owner))).toEqual([
      409,
      "owner_conflict",
      "incompatible_reattach_capability",
    ]);
    expect(refusal(await session.control({ op: "attach", capability: "interact" }))).toEqual([
      403,
      "forbidden",
      "attach_requires_owner_bootstrap_grant",
    ]);
    expect(refusal(await session.control({ op: "issue", scope: "live_view" }, {}, session.owner))).toEqual([
      403,
      "forbidden",
      "requires_attached_session_grant",
    ]);
    const { status } = (await session.status("?include=owner")).body.attachedCapability
      ? { status: "seen" }
      : { status: "" };
    expect(status).toBe("seen");
  });

  test("a session token does no more than its capability", async () => {
    await using daemon = new Daemon();
    const reader = await daemon.open({}, "read");
    expect((await reader.op("controlQueryText", { selector: "h1" })).body.value).toBe("text of h1");
    expect(refusal(await reader.op("goto", { url: "https://x.example" }))).toEqual([
      403,
      "forbidden",
      "capability_read_only",
    ]);
    expect(refusal(await reader.control({ op: "issue", scope: "live_view", mode: "interactive" }))).toEqual([
      403,
      "forbidden",
      "interactive_requires_interact",
    ]);
    const actor = await daemon.open({}, "interact");
    for (const [op, args] of [
      ["controlEvaluateIsolated", { expression: "1" }],
      ["act", { step: { op: "eval", expression: "1" } }],
      ["run", { steps: [{ op: "eval", expression: "1" }] }],
    ] as const)
      expect(refusal(await actor.op(op, args))).toEqual([403, "forbidden", "capability_requires_full"]);
    expect(refusal(await actor.control({ op: "issue", scope: "cdp_owner" }))).toEqual([
      403,
      "forbidden",
      "capability_requires_full",
    ]);
    expect((await actor.control({ op: "issue", scope: "cdp_observer" })).body.grant.capability).toBe("read");
    expect(refusal(await actor.ask("/uploads?filename=x", "POST", { body: "x" }))).toEqual([
      403,
      "forbidden",
      "capability_requires_full",
    ]);
  });

  test("issued tokens repeat with their key, end when told to, and expire", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    const issue = (request: object, key?: string) =>
      session.control({ op: "issue", ...request }, key ? { "idempotency-key": key } : {});
    const first = await issue({ scope: "cdp_owner", ticketTtlMs: 5_000 }, "k");
    const { origin } = daemon.server;
    expect(first.body).toMatchObject({
      grant: { scope: "cdp_owner", capability: "full" },
      endpoint: { scope: "cdp_owner" },
    });
    expect(first.body.ticket.wsUrl).toStartWith(
      `${origin.replace("http", "ws")}/v1/leases/${session.leaseId}/cdp/ws?ticket=belljar_t1_`,
    );
    expect((await issue({ scope: "cdp_owner", ticketTtlMs: 5_000 }, "k")).body.grant.token).toBe(
      first.body.grant.token,
    );
    expect(refusal(await issue({ scope: "cdp_observer" }, "k"))).toEqual([
      409,
      "idempotency_conflict",
      "issue_args_mismatch",
    ]);
    const { grantId } = first.body.grant;
    expect((await session.control({ op: "revoke", grantId })).status).toBe(204);
    expect(refusal(await issue({ scope: "cdp_owner", ticketTtlMs: 5_000 }, "k"))).toEqual([
      403,
      "forbidden",
      "grant_revoked",
    ]);
    expect(refusal(await session.control({ op: "revoke", grantId: "gr_none" }))).toEqual([
      404,
      "not_found",
      "grant_not_found",
    ]);
    const discovery = (url: string) =>
      daemon.ask(url.slice(origin.length).replace("/cdp?", "/cdp/json/version?"), "GET", { token: "" });
    expect(refusal(await discovery(first.body.ticket.discoveryUrl))).toEqual([
      403,
      "forbidden",
      "grant_revoked",
    ]);
    const at = `/v1/leases/${session.leaseId}/cdp/json/version`;
    expect(refusal(await daemon.ask(`${at}?ticket=${KEY}`, "GET", { token: "" }))).toEqual([
      401,
      "unauthorized",
      "api_key_in_url_forbidden",
    ]);
    expect(refusal(await daemon.ask(`${at}?token=${session.token}`, "GET", { token: "" }))).toEqual([
      401,
      "unauthorized",
      "raw_token_in_url_forbidden",
    ]);
    const brief = await issue({ scope: "live_view", ttlMs: 1_000 });
    expect(brief.body.grant.expiresAtMs - Date.now()).toBeLessThanOrEqual(1_000);
    await Bun.sleep(1_050);
    const frame = await session.ask("/live/frame", "GET", { token: brief.body.grant.token });
    expect(refusal(frame)).toEqual([410, "lease_expired", "grant_expired"]);
  });

  test("a ticket is only made where it stays on this machine", async () => {
    await using daemon = new Daemon({ publicOrigin: "https://browsers.example" });
    const session = await daemon.open();
    expect(refusal(await session.control({ op: "issue", scope: "cdp_owner", ticketTtlMs: 5_000 }))).toEqual([
      403,
      "forbidden",
      "loopback_ticket_requires_loopback",
    ]);
    const live = await session.control({ op: "issue", scope: "live_view" });
    expect(live.body.endpoint.url).toBe(`https://browsers.example/v1/leases/${session.leaseId}/live`);
  });

  test("changes need the generation the caller believes in", async () => {
    await using daemon = new Daemon();
    const { leaseId, token, owner } = await daemon.open();
    const at = `/v1/leases/${leaseId}`;
    const body = { op: "tabList", args: {} };
    const wrong = { "if-match": formatGenerationEtag(9) };
    expect(refusal(await daemon.ask(`${at}/ops`, "POST", { token, body }))).toEqual([
      428,
      "precondition_required",
      "missing_if_match_generation",
    ]);
    expect(
      refusal(await daemon.ask(`${at}/ops`, "POST", { token, body, headers: { "if-match": "nine" } })),
    ).toEqual([400, "bad_request", "invalid_if_match_format"]);
    for (const [path, method, as, body] of [
      ["/ops", "POST", token, { op: "controlQueryText", args: { selector: "h1" } }],
      ["/control", "POST", owner, { op: "attach", capability: "full" }],
      ["", "DELETE", KEY, undefined],
    ] as const)
      expect(refusal(await daemon.ask(`${at}${path}`, method, { token: as, body, headers: wrong }))).toEqual([
        409,
        "stale_generation",
        "generation_mismatch",
      ]);
  });

  test("a router speaks for its tenants only with its service token", async () => {
    await using daemon = new Daemon({
      routerServiceTokens: [{ token: "service-token", capabilityCeiling: "interact" }],
    });
    const vouched = (token: string) =>
      signRouterPrincipalAssertion(token, { principalId: "tenant-z", credentialId: "key-z" });
    const list = (token: string, header: string) =>
      daemon.ask("/v1/leases", "GET", { token, headers: { [ROUTER_PRINCIPAL_HEADER]: header } });
    const allowed = await list("service-token", vouched("service-token"));
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get(ROUTER_PRINCIPAL_HEADER)).toBe("tenant-z");
    expect((await list("service-token", vouched("another"))).status).toBe(401);
    expect((await list(KEY, vouched("service-token"))).status).toBe(401);
    expect((await list("service-token", "tenant-z")).status).toBe(401);
  });

  test("a page from another site may not call the API", async () => {
    await using daemon = new Daemon();
    const from = (origin: string) => daemon.ask("/v1/leases", "GET", { headers: { origin } });
    expect(refusal(await from("https://evil.example"))).toEqual([403, "forbidden", "origin_not_allowed"]);
    expect((await from(daemon.server.origin)).status).toBe(200);
  });
});

describe("operations", () => {
  test("changes run one at a time and in order, reads beside them, and a long line is refused", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    const gates = Array.from({ length: 12 }, hold);
    const ran: string[] = [];
    daemon.browsers.before.evaluate = async (expression) => {
      ran.push(expression);
      await gates[Number(expression)]?.promise;
      return expression;
    };
    const evaluate = (expression: string) => session.op("controlEvaluateIsolated", { expression });
    const running = [evaluate("0")];
    await until(() => ran.length === 1);
    for (let i = 1; i <= 8; i++) {
      running.push(evaluate(`${i}`));
      await Bun.sleep(5);
    }
    expect(refusal(await evaluate("9"))).toEqual([429, "operation_busy", "lease_op_queue_full"]);
    expect((await session.op("controlQueryText", { selector: "h1" })).status).toBe(200);
    expect(ran).toEqual(["0"]);
    for (const gate of gates) gate.resolve();
    expect((await Promise.all(running)).map(({ body }) => body.value)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
    ]);
    expect(ran).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8"]);
  });

  test("a repeated key does it once", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    let count = 0;
    daemon.browsers.before.evaluate = async () => {
      count += 1;
      await Bun.sleep(20);
      return { count };
    };
    const once = (expression: string, key = "k") =>
      session.op("controlEvaluateIsolated", { expression }, { "idempotency-key": key });
    const answers = await Promise.all([once("a"), once("a")]);
    answers.push(await once("a"));
    expect(answers.map(({ body }) => body.value)).toEqual([{ count: 1 }, { count: 1 }, { count: 1 }]);
    expect(refusal(await once("b"))).toEqual([409, "idempotency_conflict", "op_args_mismatch"]);
    expect((await once("b", "other")).body.value).toEqual({ count: 2 });
  });

  test("a repeated action says that it is a repeat, and a changed one is refused as in a local session", async () => {
    await using daemon = new Daemon();
    const { op, leaseId } = await daemon.open();
    const press = (key: string) =>
      op("act", { step: { op: "press", key }, options: { settle: false } }, { "idempotency-key": "k" });
    const [first, second] = await Promise.all([press("Tab"), press("Tab")]);
    const third = await press("Tab");
    const receipts = [first, second, third].map(({ body }) => body.value);
    expect(receipts.map(({ idempotentReplay }) => idempotentReplay)).toEqual([false, true, true]);
    expect(new Set(receipts.map(({ actionId }) => actionId)).size).toBe(1);
    expect(receipts[0].leaseId).toBe(leaseId);
    expect((await press("Enter")).body.value).toMatchObject({
      ok: false,
      effect: "refused",
      evidence: { reason: "idempotency_conflict" },
      idempotentReplay: false,
    });
  });

  test("what waits is left undone when its caller is gone, unless someone else waits for it too", async () => {
    await using daemon = new Daemon();
    const { op, ask, leaseId, token, etag } = await daemon.open();
    const ran: string[] = [];
    const gate = hold();
    daemon.browsers.before.evaluate = async (expression) => {
      ran.push(expression);
      if (expression === "first") await gate.promise;
      return expression;
    };
    const first = op("controlEvaluateIsolated", { expression: "first" }, { "x-belljar-attempt": "a" });
    await until(() => ran.length === 1);
    const leave = (expression: string, key: string, signal: AbortSignal) =>
      fetch(`http://127.0.0.1:${daemon.server.port}/v1/leases/${leaseId}/ops`, {
        method: "POST",
        headers: {
          ...etag,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify({ op: "controlEvaluateIsolated", args: { expression } }),
        signal,
      }).catch(() => "left");
    const signal = AbortSignal.timeout(100);
    const left = [leave("nobody", "k1", signal), leave("shared", "k2", signal)];
    await Bun.sleep(30);
    const shared = op("controlEvaluateIsolated", { expression: "shared" }, { "idempotency-key": "k2" });
    expect(await Promise.all(left)).toEqual(["left", "left"]);
    const callOff = async (attempt: string) => (await ask(`/ops/${attempt}`, "DELETE")).body.begun;
    expect([await callOff("a"), await callOff("late")]).toEqual([true, false]);
    gate.resolve();
    expect((await first).body.value).toBe("first");
    expect((await shared).body.value).toBe("shared");
    // Called off before it arrived.
    const late = await op("controlEvaluateIsolated", { expression: "late" }, { "x-belljar-attempt": "late" });
    expect(refusal(late)).toEqual([409, "action_cancelled", "cancelled_before_it_began"]);
    expect(ran).toEqual(["first", "shared"]);
  });

  test("bad arguments and unknown operations are refused by name", async () => {
    await using daemon = new Daemon();
    const { op } = await daemon.open();
    expect(refusal(await op("fly"))).toEqual([400, "bad_request", "unknown_op"]);
    expect(refusal(await op("goto"))).toEqual([400, "bad_request", "invalid_url"]);
    expect(refusal(await op("snapshot", { nonsense: 1 }))[1]).toBe("invalid_argument");
  });

  test("an answer over the size limit is refused", async () => {
    await using daemon = new Daemon();
    const { op } = await daemon.open();
    daemon.browsers.before.evaluate = async () => "x".repeat(9 * 1024 * 1024);
    expect(refusal(await op("controlEvaluateIsolated", { expression: "1" }))).toEqual([
      413,
      "payload_too_large",
      "operation_result_exceeds_limit",
    ]);
  });
});

describe("ending", () => {
  test("many ends are one, a second is told so, and the tokens are dead at once", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    const gate = hold();
    daemon.browsers.before.end = () => gate.promise;
    const ends = [session.end(), session.end("?sync=1")];
    await until(() => daemon.browsers.calls.end === 1);
    expect((await session.op("tabList")).status).toBe(403);
    expect((await session.status()).body.state).toBe("revoked");
    gate.resolve();
    const answers = await Promise.all(ends);
    expect(answers.map(({ body }) => [body.ok, body.reaping, body.idempotentReplay])).toEqual([
      [true, false, false],
      [true, false, true],
    ]);
    expect(daemon.browsers.calls.end).toBe(1);
    expect((await session.end()).body.idempotentReplay).toBe(true);
    expect((await session.status()).body).toMatchObject({
      state: "reaped",
      retirement: { reason: "client_ended" },
    });
  });

  test("with async reap the answer comes before the browser is gone, but its slot stays taken", async () => {
    await using daemon = new Daemon({ asyncReap: true });
    const session = await daemon.open();
    const [cut, gate] = [hold(), hold()];
    daemon.browsers.before.fence = () => cut.promise;
    daemon.browsers.before.end = () => gate.promise;
    let isAnswered = false;
    const ending = session.end().finally(() => {
      isAnswered = true;
    });
    // Not before it is cut off from the network, though.
    await Bun.sleep(30);
    expect(isAnswered).toBe(false);
    cut.resolve();
    expect((await ending).body).toMatchObject({ ok: true, reaping: true });
    expect((await session.op("tabList")).status).toBe(403);
    const capacity = () => daemon.ask("/v1/capacity", "GET", { token: "capacity-key" });
    expect((await capacity()).body).toMatchObject({ activeSlots: 1, reapingSlots: 1, outstandingWork: 1 });
    gate.resolve();
    await until(async () => (await capacity()).body.activeSlots === 0);
    expect((await session.end("?sync=1")).body).toMatchObject({ reaping: false, idempotentReplay: true });
  });

  test("a browser that will not go is reported, and can be tried again", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    daemon.browsers.before.end = () => Promise.reject(new Error("stuck"));
    expect(refusal(await session.end())).toEqual([503, "service_unavailable", "reap_failed"]);
    expect((await session.status()).body).toMatchObject({ state: "revoked", failureCode: "reap_failed" });
    expect((await daemon.ask("/metrics")).body).toContain('belljar_daemon_leases{state="reap_failed"} 1');
    daemon.browsers.before.end = async () => {};
    expect((await session.end()).status).toBe(200);
  });

  test("a session whose time is up, or whose browser is gone, ends without being told", async () => {
    await using daemon = new Daemon();
    const brief = await daemon.open({ ttlMs: 1_000 });
    const crashed = await daemon.open();
    void daemon.browsers.leases.get(crashed.leaseId)?.end("engine_crash");
    await until(() => daemon.browsers.active === 0, 4_000);
    await until(async () => (await brief.status()).body.retirement !== undefined);
    expect((await brief.status()).body.retirement.reason).toBe("deadline_expired");
    expect((await crashed.status()).body.retirement.reason).toBe("engine_crash");
    expect((await daemon.ask("/v1/capacity", "GET", { token: "capacity-key" })).body.activeSlots).toBe(0);
    const { events } = (await daemon.ask("/v1/audit?limit=100")).body;
    const ends = events.filter(({ event }: { event: string }) => /^lease\.(ended|lost)$/.test(event));
    expect(
      ends.map(({ event, leaseId }: { event: string; leaseId: string }) => [event, leaseId]).sort(),
    ).toEqual(
      [
        ["lease.ended", brief.leaseId],
        ["lease.lost", crashed.leaseId],
      ].sort(),
    );
  });

  test("webhooks hear of a session's start and end once", async () => {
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
    await using daemon = new Daemon({
      allowLoopbackWebhooks: true,
      apiKeys: [
        { key: KEY, principalId: "tenant-a" },
        { key: OTHER_KEY, principalId: "tenant-b", allowLoopbackOrigins: ["http://127.0.0.1:1"] },
      ],
    });
    const register = (token: string) =>
      daemon.ask("/v1/webhooks", "POST", {
        token,
        body: { url: receiver.url.href, events: ["lease.created", "lease.ended"] },
      });
    expect(refusal(await register(OTHER_KEY))).toEqual([403, "forbidden", "webhook_origin_forbidden"]);
    expect((await register(KEY)).status).toBe(201);
    const session = await daemon.open();
    await session.end();
    await session.end();
    await until(() => got.length === 2);
    await Bun.sleep(50);
    expect(got).toEqual([`lease.created ${session.leaseId}`, `lease.ended ${session.leaseId}`]);
  });
});

describe("draining and restarting", () => {
  test("a draining daemon takes no more, lets sessions finish, and says so", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    expect(refusal(await daemon.ask("/v1/admin/drain", "POST"))).toEqual([
      401,
      "unauthorized",
      "invalid_admin_credential",
    ]);
    const drained = await daemon.ask("/v1/admin/drain?graceMs=4000", "POST", { token: "admin-token" });
    expect([drained.status, drained.body]).toEqual([
      202,
      { ok: true, state: "draining", activeLeases: 1, outstandingWork: 0 },
    ]);
    expect((await daemon.ask("/readyz")).status).toBe(503);
    expect((await daemon.ask("/livez")).status).toBe(200);
    expect((await daemon.ask("/v1/health")).body).toEqual({ state: "draining" });
    expect(refusal(await daemon.create())).toEqual([429, "capacity_refused", "host_draining"]);
    expect((await session.op("controlQueryText", { selector: "h1" })).status).toBe(200);
    await session.end();
    expect(await daemon.server.drain()).toEqual({ ok: true, timedOut: false, unreapedCount: 0 });
  });

  test("a drain waits for a create under way, and wakes whoever waits for a slow browser", async () => {
    const gate = hold();
    const daemon = new Daemon({ artifacts: artifactsAfter(gate.promise) });
    daemon.browsers.before.ready = () => new Promise(() => {});
    const creating = daemon.create("x", { extensionIds: ["any"] });
    await until(() => daemon.server.manager.outstanding === 1);
    const draining = daemon.server.drain(400);
    gate.resolve();
    expect((await creating).status).toBe(202);
    await draining;
    expect(daemon.browsers.calls.end).toBe(1);
  });

  test("nothing that hangs holds a drain past its time", async () => {
    const never = new Promise<void>(() => {});
    for (const stuck of ["create", "end", "close"] as const) {
      const gate = hold();
      const daemon = new Daemon({ artifacts: artifactsAfter(gate.promise) });
      if (stuck === "create") {
        daemon.create("x", { extensionIds: ["any"] }).catch(() => {});
        await until(() => daemon.server.manager.outstanding === 1);
      } else {
        await daemon.open();
        daemon.browsers.before[stuck] = () => never;
      }
      const started = performance.now();
      const { ok, timedOut } = await daemon.server.drain(200);
      expect({ stuck, ok, timedOut }).toEqual({ stuck, ok: false, timedOut: true });
      expect(performance.now() - started).toBeLessThan(600);
      gate.resolve();
    }
  });

  test("a drain is over once nobody has used the last session for a while", async () => {
    process.env.BELLJAR_TEST_IDLE_MS = "300";
    try {
      await using daemon = new Daemon();
      const { leaseId } = await daemon.open({ ttlMs: DAY });
      expect(await daemon.server.drain(20_000)).toEqual({ ok: true, timedOut: false, unreapedCount: 0 });
      expect(daemon.browsers.leases.get(leaseId)?.retirement?.reason).toBe("idle_expired");
    } finally {
      delete process.env.BELLJAR_TEST_IDLE_MS;
    }
  });

  test("a day-long session is remembered for a day after its end, and for as long as it runs", async () => {
    const journal = new Journal(openDb(":memory:", JOURNAL_TABLES), "boot");
    const now = Date.now();
    const rows = { ended: now + DAY, running: undefined, unknown: undefined };
    for (const [name, reapedAtMs] of Object.entries(rows)) {
      const key = { principalId: "p", keyId: "k", idempotencyKey: name };
      await journal.reserve(key, "hash");
      if (name === "unknown") continue;
      const retirement = reapedAtMs === undefined ? undefined : ({ reapedAtMs } as RetirementReceipt);
      await journal.settle(key, { acquired: { leaseId: name } as PendingLease, retirement });
    }
    const known = async (at: number) => {
      await journal.sweep(at);
      const found = await Promise.all(
        Object.keys(rows).map((idempotencyKey) =>
          journal.find({ principalId: "p", keyId: "k", idempotencyKey }),
        ),
      );
      return found.map((row) => row !== undefined);
    };
    expect(await known(now + DAY - 1_000)).toEqual([true, true, true]);
    expect(await known(now + 2 * DAY - 1_000)).toEqual([true, true, false]);
    expect(await known(now + 2 * DAY + 1_000)).toEqual([false, true, false]);
  });

  test("a daemon restarted on its journal knows how sessions went", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-journal-"));
    const journalDb = join(dir, "journal.sqlite");
    const first = new Daemon({ journalDb });
    const done = (await first.create("done")).body;
    await first.ask(`/v1/leases/${done.handle}`, "DELETE", {
      headers: { "if-match": formatGenerationEtag(2) },
    });
    const live = (await first.create("live")).body;
    first.browsers.slots = 1;
    await first.create("refused");
    expect(statSync(journalDb).mode & 0o777).toBe(0o600);
    {
      // The first daemon is still there, but as far as the second can tell it crashed.
      await using second = new Daemon({ journalDb });
      expect((await second.create("done")).body).toMatchObject({
        handle: done.handle,
        status: { state: "reaped" },
      });
      expect((await second.ask(`/v1/leases/${done.handle}`)).body.retirement.reason).toBe("client_ended");
      expect(refusal(await second.create("live"))).toEqual([410, "lease_lost", "owner_boot_lost"]);
      expect(refusal(await second.ask(`/v1/leases/${live.handle}`))).toEqual([
        410,
        "lease_lost",
        "owner_boot_lost",
      ]);
      expect(refusal(await second.create("refused"))[2]).toBe("max_active_slots_reached");
      expect((await second.ask(`/v1/leases/${done.handle}`, "GET", { token: OTHER_KEY })).status).toBe(404);
      expect(second.browsers.calls.acquire).toBe(0);
    }
    await first.server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("sessions a daemon had when it died are in its log as lost, once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-lost-"));
    const files = { journalDb: join(dir, "journal.sqlite"), auditDb: join(dir, "audit.sqlite") };
    // It is still there, but as far as the others can tell it crashed.
    const first = new Daemon(files);
    const done = await first.open();
    await done.end();
    const { leaseId } = await first.open();
    await first.server.audit.flush();
    const db = await openDb(files.auditDb, []);
    await db`DELETE FROM belljar_audit WHERE lease_id = ${leaseId}`;
    for (let i = 0; i < 2; i++) {
      await using next = new Daemon(files);
      const lost = async () => (await next.ask("/v1/audit?event=lease.lost")).body.events;
      await until(async () => (await lost()).length > 0);
      await Bun.sleep(50);
      expect((await lost()).map((entry: { leaseId: string }) => entry.leaseId)).toEqual([leaseId]);
      const { events } = (await next.ask(`/v1/audit?leaseId=${leaseId}`)).body;
      expect(events.map(({ event }: { event: string }) => event)).toEqual(["lease.created", "lease.lost"]);
    }
    await first.server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("an end that was not in the log yet when the daemon died is there after the next start, once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-end-"));
    const files = { journalDb: join(dir, "journal.sqlite"), auditDb: join(dir, "audit.sqlite") };
    const first = new Daemon(files);
    const session = await first.open();
    const { audit } = first.server;
    const write = audit.write.bind(audit);
    const gate = hold();
    audit.write = async (record) => {
      if (record.event === "lease.ended") await gate.promise;
      return write(record);
    };
    const ending = session.end();
    await until(() => first.browsers.active === 0);
    await Bun.sleep(50);
    const ends = async (daemon: Daemon) =>
      (await daemon.ask(`/v1/audit?leaseId=${session.leaseId}`)).body.events.filter(
        ({ id }: { id: string }) => id.startsWith("ended:"),
      );
    {
      await using next = new Daemon(files);
      await until(async () => (await ends(next)).length === 1);
    }
    gate.resolve();
    await ending;
    expect(await ends(first)).toHaveLength(1);
    await first.server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("an idle daemon goes, a busy one stays", async () => {
    const gone = hold();
    const daemon = new Daemon({ idleShutdownMs: 300, onIdleShutdown: gone.resolve });
    const session = await daemon.open();
    await Bun.sleep(700);
    expect((await session.end()).status).toBe(200);
    await gone.promise;
    expect(daemon.ask("/livez")).rejects.toThrow();
  });
});

test("health, version, capacity and metrics", async () => {
  await using daemon = new Daemon();
  expect((await daemon.ask("/readyz", "GET", { token: "" })).body).toEqual({ ok: true, state: "healthy" });
  expect((await daemon.ask("/v1/health", "GET", { token: "" })).body).toEqual({ state: "accepting" });
  expect((await daemon.ask("/v1/version", "GET", { token: "" })).body.version).toBe("1.1");
  expect((await daemon.ask("/v1/capacity")).status).toBe(401);
  await daemon.open();
  expect((await daemon.ask("/v1/capacity", "GET", { token: "capacity-key" })).body).toMatchObject({
    nodeId: "node-1",
    activeSlots: 1,
    lifecycleState: "healthy",
  });
  const { body } = await daemon.ask("/metrics", "GET", { token: "" });
  expect(body).toContain('belljar_daemon_node_state{state="healthy"} 1');
  expect(body).toContain('belljar_daemon_lease_creates_total{outcome="accepted"} 1');
  expect(refusal(await daemon.ask("/v1/nothing"))).toEqual([404, "not_found", "route_not_found"]);
});

describe("options", () => {
  const parse = (args: string[], env = {}) => parseDaemonOptions(args, env);
  test("flags win over the environment, and defaults over nothing", () => {
    expect(parse([])).toMatchObject({
      host: "127.0.0.1",
      port: 8790,
      backend: "local",
      "fc-vcpu": 2,
    });
    expect(parse([])["allow-loopback-egress"]).toBeUndefined();
    const env = { BELLJAR_DAEMON_PORT: "9001", BELLJAR_FC_XVFB: "1", BELLJAR_DAEMON_BACKEND: "firecracker" };
    expect(parse(["--port", "9002"], env)).toMatchObject({
      port: 9002,
      "fc-xvfb": true,
      backend: "firecracker",
    });
  });
  test.each([
    [["--port", "70000"], "Invalid --port: 70000"],
    [["--fc-mem-mib", "10"], "Invalid --fc-mem-mib: 10"],
    [["--backend", "docker"], "expected local|firecracker"],
    [["--api-key", "s3cret"], "visible via ps"],
    [["--chrome-arg=--remote-debugging-port=1"], "Invalid --chrome-arg"],
    [["--owner-dir", "/tmp/x", "--backend", "firecracker"], "--owner-dir requires --backend local"],
    [["--nonsense"], "nonsense"],
  ])("refuses %p", (args, message) => {
    expect(() => parse(args)).toThrow(message);
    expect(() => parse(args)).not.toThrow("s3cret");
  });
});
