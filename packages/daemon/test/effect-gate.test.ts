// SPDX-License-Identifier: Apache-2.0
// Keyed durable acts through the real runtime executor and Chrome against a local shop whose ledger counts
// every order POST and checks, at that moment, that the prepare record is already on disk.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import type { HostBackend } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { RuntimeSession } from "@belljar/runtime";
import { readEffect, runDurableAct, settleEffect } from "../src/effect-gate.ts";
import { type Barrier, EffectStore, EffectStoreError } from "../src/effect-store.ts";
import type { DaemonHttpServer } from "../src/http-request.ts";
import { startDaemon } from "../src/index.ts";
import { DaemonHttpError } from "../src/op-errors.ts";

const API_KEY = "belljar_sk_effects_route_tenant_0123456789";
const PRINCIPAL = "tenant-x";

interface Order {
  principal: string;
  run: string;
  key: string;
}
const registered = new Map<string, Order>();
const posts = new Map<string, number>();
const orders = new Map<string, number>();
const preparedAtSend = new Map<string, boolean[]>();

let root: string;
let store: EffectStore;
let app: { srv: http.Server; origin: string };
let provider: LocalLeaseProvider;
let session: RuntimeSession;
let end: () => Promise<void>;
let daemon: DaemonHttpServer;

/** Reads the record from disk with a fresh store, as a recovering process would. */
const stepOnDisk = (o: Order) =>
  readEffect(new EffectStore({ root }), o.principal, o.run, o.key).steps[0] as
    | { state: string; applied?: boolean }
    | undefined;

function shop(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://x");
  const id = url.searchParams.get("id") ?? "";
  if (req.method === "POST" && url.pathname === "/api/order") {
    posts.set(id, (posts.get(id) ?? 0) + 1);
    const o = registered.get(id);
    preparedAtSend.set(id, [
      ...(preparedAtSend.get(id) ?? []),
      o ? stepOnDisk(o)?.state === "pending" : false,
    ]);
    if (url.searchParams.get("fail") === "1") {
      res.writeHead(500, { "content-type": "application/json" }).end('{"error":"boom"}');
      return;
    }
    orders.set(id, (orders.get(id) ?? 0) + 1);
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    return;
  }
  // /checkout/... pages already match `urlContains: "checkout"`; `pre=1` already shows the confirmation;
  // `optimistic=1` shows it whatever the server answered; `thirdparty=1` runs failing cross-origin fetches.
  const delay = Number(url.searchParams.get("delay") ?? 0);
  const fail = url.searchParams.get("fail") === "1" ? "&fail=1" : "";
  const thirdPartyNoise =
    url.searchParams.get("thirdparty") === "1"
      ? `<script>setInterval(() => fetch("http://127.0.0.1:9/x").catch(() => {}), 40);</script>`
      : "";
  const action =
    url.searchParams.get("noop") === "1"
      ? ""
      : `fetch('/api/order?id=${id}${fail}', { method: 'POST' }).then((r) => { if (r.ok || ${url.searchParams.get("optimistic") === "1"}) setTimeout(() => {
          document.getElementById('s').textContent = 'Order confirmed ${id}'; }, ${delay}); })`;
  const moves =
    url.searchParams.get("moves") === "1"
      ? `<script>addEventListener("mousemove", () => { document.body.style.paddingTop = "300px"; }, { once: true });</script>`
      : "";
  const pre = url.searchParams.get("pre") === "1" ? `Order confirmed ${id}` : "";
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><body><p id="s">${pre}</p>
    <button id="buy" onclick="${action}">Buy</button>${thirdPartyNoise}${moves}</body></html>`);
}

const writer = { writer: "test", inc: 1 };
let next = 0;

/** Opens a fresh shop page for a new order id and registers which durable record should precede its POST. */
async function openOrder(o: Order, query = "", path = "/shop"): Promise<string> {
  const id = `o${++next}`;
  registered.set(id, o);
  await session.goto(`${app.origin}${path}/${id}?id=${id}${query}`, { waitUntil: "load" });
  return id;
}

function act(
  o: Order,
  id: string,
  extra: { expect?: Contracts.ActionExpectation; settleMaxMs?: number; assertAuthorized?: () => void } = {},
  on: EffectStore = store,
) {
  return runDurableAct({
    store: () => on,
    project: o.principal,
    run: o.run,
    key: o.key,
    step: { op: "click", target: "#buy" },
    options: {
      expect: extra.expect ?? { textContains: `Order confirmed ${id}` },
      ...(extra.settleMaxMs ? { settleMaxMs: extra.settleMaxMs } : {}),
    },
    runtime: session,
    assertAuthorized: extra.assertAuthorized ?? (() => {}),
    writer,
  });
}

const outcome = async (p: Promise<unknown>): Promise<string> => {
  try {
    const r = (await p) as Contracts.ActReceipt;
    return r.idempotentReplay ? "replay" : `ok:${r.effect}`;
  } catch (error) {
    if (error instanceof DaemonHttpError) return `${error.code}:${error.reason}`;
    if (error instanceof EffectStoreError) return `store:${error.message}`;
    return String(error);
  }
};

/** A backend that never opens a browser; the effects route needs no lease. */
function noBrowserBackend(nodeId: string): HostBackend {
  const refuse = async (): Promise<never> => {
    throw new Error("the effects route must not open a browser lease");
  };
  return {
    provider: { acquire: refuse, ready: refuse, openControl: refuse, end: refuse },
    status: () => undefined,
    capacity: () => ({
      nodeId,
      bootId: `boot-${nodeId}`,
      sampledAtMs: Date.now(),
      state: "accepting",
      engineDigest: "sha256:test",
      isolation: "process_single_use",
      renderModes: ["headless-new"],
      warmSlots: 0,
      activeSlots: 0,
      maxActiveSlots: 1,
      freeMemoryMiB: 4096,
      freeCores: 4,
      coldCost: { memoryMiB: 256, cores: 0.5 },
      warmPromotionCost: { memoryMiB: 64, cores: 0.25 },
    }),
    stopRefill: () => undefined,
    close: async () => undefined,
  };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "bj-effect-gate-"));
  process.env.BELLJAR_EFFECTS_DIR = root;
  store = new EffectStore({ root });
  const srv = http.createServer(shop);
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  app = { srv, origin: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}` };

  provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
  const deadline = Date.now() + 60_000;
  const pending = await provider.acquire(
    {
      principalId: "effect-gate",
      engineDigest: provider.engineInfo.digest,
      renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
      egressPolicy: { allowLoopbackOrigins: [app.origin, "http://127.0.0.1:9"] },
      deadlineMs: deadline,
    },
    "req-effect-gate",
    deadline,
  );
  if (!pending.ok) throw new Error("lease acquisition failed");
  const { lease, controlToken } = await provider.ready(pending);
  session = new RuntimeSession(await provider.openControl(lease, "full", { token: controlToken.token }));
  end = async () => {
    await session.close();
    await provider.end(lease.leaseId, lease.generation, "completed");
  };
  daemon = startDaemon({
    hostname: "127.0.0.1",
    port: 0,
    apiKeys: [{ keyId: "x", key: API_KEY, principalId: PRINCIPAL }],
    customBackend: noBrowserBackend("effects"),
  });
});

afterAll(async () => {
  await daemon?.close();
  await end?.();
  await provider?.close();
  await new Promise<void>((resolve) => app?.srv.close(() => resolve()));
  delete process.env.BELLJAR_EFFECTS_DIR;
  rmSync(root, { recursive: true, force: true });
  expect(provider.liveTrackedPids).toEqual([]);
});

describe("durable keyed act on the real executor", () => {
  test("the prepare record is on disk before the click reaches the origin; a retry replays", async () => {
    const o = { principal: "p", run: "r-basic", key: "k1" };
    const id = await openOrder(o);
    expect(await outcome(act(o, id))).toBe("ok:confirmed");
    expect(preparedAtSend.get(id)).toEqual([true]);
    expect(await outcome(act(o, id))).toBe("replay");
    expect(orders.get(id)).toBe(1);
    expect(stepOnDisk(o)?.state).toBe("confirmed");
  });

  test("F1: principals that differ only in punctuation keep separate records", async () => {
    const a = { principal: "team:a", run: "r", key: "k" };
    const b = { principal: "team_a", run: "r", key: "k" };
    const id = await openOrder(a);
    expect(await outcome(act(a, id))).toBe("ok:confirmed");
    registered.set(id, b);
    await session.goto(`${app.origin}/shop/${id}?id=${id}`, { waitUntil: "load" });
    expect(await outcome(act(b, id))).toBe("ok:confirmed");
    expect(orders.get(id)).toBe(2);
    expect(stepOnDisk(a)?.state).toBe("confirmed");
    expect(stepOnDisk(b)?.state).toBe("confirmed");
  });

  test("F1: runs that differ only in punctuation or after 92 characters keep separate records", async () => {
    const long = "x".repeat(92);
    for (const [r1, r2] of [
      ["order:1", "order_1"],
      [`${long}aaaa`, `${long}bbbb`],
    ] as const) {
      const first = { principal: "p", run: r1, key: "same" };
      const second = { principal: "p", run: r2, key: "same" };
      const id1 = await openOrder(first);
      expect(await outcome(act(first, id1))).toBe("ok:confirmed");
      const id2 = await openOrder(second);
      expect(await outcome(act(second, id2))).toBe("ok:confirmed");
      expect([orders.get(id1), orders.get(id2)]).toEqual([1, 1]);
    }
  });

  test("F2: settle is refused while the act that prepared the step is still running", async () => {
    const o = { principal: "p", run: "r-settle", key: "k" };
    const id = await openOrder(o, "&delay=1500");
    const running = act(o, id, { settleMaxMs: 6000 });
    const deadline = Date.now() + 5000;
    while (!posts.get(id) && Date.now() < deadline) await Bun.sleep(10);
    expect(posts.get(id)).toBe(1);
    const settle = await outcome(settleEffect(store, o.principal, o.run, o.key, false, "looked", writer));
    expect(settle).toContain("still in flight");
    expect(readEffect(store, o.principal, o.run).inFlight).toBe(true);
    expect(await outcome(running)).toBe("ok:confirmed");
    expect(stepOnDisk(o)?.state).toBe("confirmed");
    expect(orders.get(id)).toBe(1);
  });

  test("F4: a click on /checkout expecting a URL with checkout over a server 500 is held, not replayed", async () => {
    const o = { principal: "p", run: "r-checkout", key: "k" };
    const id = await openOrder(o, "&fail=1", "/checkout");
    const first = await outcome(act(o, id, { expect: { urlContains: "checkout" } }));
    expect(first).toStartWith("action_unknown_after_dispatch:effect_unconfirmed:");
    expect(await outcome(act(o, id, { expect: { urlContains: "checkout" } }))).toBe(
      "action_unknown_after_dispatch:effect_pending:needs_settlement",
    );
    expect([posts.get(id), orders.get(id) ?? 0]).toEqual([1, 0]);
  });

  test("F4: a URL expectation that already held before a click that does nothing is not confirmation", async () => {
    const o = { principal: "p", run: "r-checkout-noop", key: "k" };
    const id = await openOrder(o, "&noop=1", "/checkout");
    expect(await outcome(act(o, id, { expect: { urlContains: "checkout" } }))).toBe(
      "action_unknown_after_dispatch:effect_unconfirmed:unverifiable:expect_held_before_action",
    );
  });

  test("F4: confirmation text shown over a same-origin server 500 is not confirmation", async () => {
    const o = { principal: "p", run: "r-optimistic", key: "k" };
    const id = await openOrder(o, "&fail=1&optimistic=1");
    expect(await outcome(act(o, id))).toBe(
      "action_unknown_after_dispatch:effect_unconfirmed:partial:server_rejected",
    );
    expect([posts.get(id), orders.get(id) ?? 0]).toEqual([1, 0]);
  });

  test("F4: text that was on the page before a click that does nothing is not confirmation", async () => {
    const o = { principal: "p", run: "r-already", key: "k" };
    const id = await openOrder(o, "&pre=1&noop=1");
    expect(await outcome(act(o, id))).toBe(
      "action_unknown_after_dispatch:effect_unconfirmed:unverifiable:expect_held_before_action",
    );
    expect(stepOnDisk(o)?.state).toBe("pending");
    expect(posts.get(id) ?? 0).toBe(0);
  });

  test("an authority recheck failure after prepare records aborted_before_dispatch and sends nothing", async () => {
    const o = { principal: "p", run: "r-abort", key: "k" };
    const id = await openOrder(o);
    const revoked = await outcome(
      act(o, id, {
        assertAuthorized: () => {
          throw new DaemonHttpError(403, "forbidden", "revoked");
        },
      }),
    );
    expect(revoked).toBe("forbidden:revoked");
    expect(posts.get(id) ?? 0).toBe(0);
    expect(stepOnDisk(o)?.state).toBe("aborted");
    expect(await outcome(act(o, id))).toBe("ok:confirmed");
    expect(orders.get(id)).toBe(1);
  });

  test("a click withheld because its button moved is recorded as not sent, and the same key can try again", async () => {
    const o = { principal: "p", run: "r-moved", key: "k" };
    const id = await openOrder(o, "&moves=1");
    expect(await outcome(act(o, id))).toBe("ok:refused");
    expect(posts.get(id) ?? 0).toBe(0);
    expect(stepOnDisk(o)?.state).toBe("aborted");
    expect(await outcome(act(o, id))).toBe("ok:confirmed");
    expect(orders.get(id)).toBe(1);
  });

  test("a failed barrier blocks the click and leaves no record", async () => {
    const failing: Barrier = {
      name: "fail",
      sync: () => {
        throw new EffectStoreError("barrier_failed", "injected");
      },
    };
    const broken = new EffectStore({
      root: mkdtempSync(join(tmpdir(), "bj-effect-barrier-")),
      barrier: failing,
    });
    const o = { principal: "p", run: "r-barrier", key: "k" };
    const id = await openOrder(o);
    expect(await outcome(act(o, id, {}, broken))).toBe(
      "service_unavailable:effect_prepare_failed:barrier_failed",
    );
    expect(posts.get(id) ?? 0).toBe(0);
    rmSync(broken.root, { recursive: true, force: true });
  });

  test("an unconfirmed click stays held, blocks the run, survives a fresh store, and settles", async () => {
    const o = { principal: "p", run: "r-held", key: "k1" };
    const id = await openOrder(o, "&noop=1");
    expect(await outcome(act(o, id))).toStartWith("action_unknown_after_dispatch:effect_unconfirmed:");
    const fresh = new EffectStore({ root });
    expect(await outcome(act(o, id, {}, fresh))).toBe(
      "action_unknown_after_dispatch:effect_pending:needs_settlement",
    );
    const k2 = { ...o, key: "k2" };
    expect(await outcome(act(k2, id))).toBe("operation_busy:effect_stream_blocked:k1");
    await settleEffect(store, o.principal, o.run, o.key, false, "ledger shows 0", writer);
    expect(await outcome(act(o, id))).toBe("idempotency_conflict:effect_settled:not_applied");
    const id2 = await openOrder(k2);
    expect(await outcome(act(k2, id2))).toBe("ok:confirmed");
  });

  test("changed inputs on a used key and a concurrent second delivery never click again", async () => {
    const o = { principal: "p", run: "r-reuse", key: "k" };
    const id = await openOrder(o);
    const [a, b] = await Promise.all([act(o, id), act(o, id)]);
    expect(a).toBe(b);
    expect(await outcome(act(o, id, { expect: { textContains: "something else" } }))).toBe(
      "idempotency_conflict:effect_key_reused_with_changed_inputs",
    );
    expect(orders.get(id)).toBe(1);
  });

  test("S3: failing unrelated third-party requests do not make a durable keyed click unknown or block the run", async () => {
    const k1 = { principal: "p", run: "r-thirdparty", key: "k1" };
    const id1 = await openOrder(k1, "&thirdparty=1&delay=120");
    await Bun.sleep(100);
    expect(await outcome(act(k1, id1))).toBe("ok:confirmed");
    expect(orders.get(id1)).toBe(1);
    expect(stepOnDisk(k1)?.state).toBe("confirmed");

    const k2 = { principal: "p", run: "r-thirdparty", key: "k2" };
    const id2 = await openOrder(k2, "&thirdparty=1");
    expect(await outcome(act(k2, id2))).toBe("ok:confirmed");
    expect(orders.get(id2)).toBe(1);
  });
});

describe("/v1/effects", () => {
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${daemon.origin}/v1/effects/${path}`, {
      ...init,
      headers: { authorization: `Bearer ${API_KEY}`, ...(init.headers as Record<string, string>) },
    });

  test("F3: a key and run with space, slash, @ and non-ASCII can be read and settled", async () => {
    const o = { principal: PRINCIPAL, run: "run 1/@é", key: "order 42/@ü" };
    const id = await openOrder(o, "&noop=1");
    expect(await outcome(act(o, id))).toStartWith("action_unknown_after_dispatch:effect_unconfirmed:");
    const path = `${encodeURIComponent(o.run)}/${encodeURIComponent(o.key)}`;
    const read = await call(path);
    expect(read.status).toBe(200);
    expect(((await read.json()) as { steps: { state: string }[] }).steps[0]?.state).toBe("pending");
    const settled = await call(`${path}/settle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ applied: false, proof: "origin has no order" }),
    });
    expect(settled.status).toBe(200);
    expect(stepOnDisk(o)?.state).toBe("settled");
  });

  test("F3: the act path refuses the names the route refuses", async () => {
    const o = { principal: "p", run: "bad\nrun", key: "k" };
    expect(await outcome((async () => act(o, "x"))())).toBe("invalid_argument:bad_effect_run");
    expect(await outcome((async () => act({ ...o, run: "ok", key: "k".repeat(257) }, "x"))())).toBe(
      "invalid_argument:bad_effect_key",
    );
  });

  test("F5: a foreign Origin is refused and replies never carry the store path", async () => {
    const evil = await call("anything", { headers: { origin: "https://evil.example" } });
    expect(evil.status).toBe(403);
    const ok = await call(encodeURIComponent("r-basic"));
    expect(ok.status).toBe(200);
    const text = await ok.text();
    expect(text).not.toContain(root);
    expect(JSON.parse(text)).not.toHaveProperty("dir");
  });
});
