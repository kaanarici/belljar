// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type {
  ActionReceipt,
  ControlStateCursor,
  NetworkReceipt,
  OpReply,
  OpRequest,
} from "@belljar/contracts";
import { createEmptyResourceByteMap } from "@belljar/contracts";
import { WriterGate } from "@belljar/engine/internal";
import type { RuntimeSession } from "@belljar/runtime";
import { getPreencodedJson, makeJsonResponse } from "../src/http-request.ts";
import { DaemonHttpError, LeaseOpLane } from "../src/ops.ts";

function makeRuntime(gotoValue: () => unknown = () => ({ url: "https://a.test/ü", status: 200 })) {
  const actions: ActionReceipt[] = [];
  const network: NetworkReceipt[] = [];
  let n = 0;
  const runtime = {
    control: {
      networkReceipts: () => [...network],
      bytesByResourceType: () => createEmptyResourceByteMap(),
      getLastMainDocumentStatus: () => 200,
      flightTrace: () => ({
        leaseId: "L",
        generation: 1,
        principalId: "p",
        startedAtMs: 1,
        actions: [...actions],
        network: [...network],
        bytesByResourceType: createEmptyResourceByteMap(),
        terminalOutcome: "ok" as const,
      }),
    },
    apiExchanges: () => [],
    async act() {
      n++;
      const a: ActionReceipt = {
        actionId: `a${n}`,
        leaseId: "L",
        generation: 1,
        verb: "click",
        startedAtMs: 1_000 + n,
        durationMs: 1,
        outcome: "ok",
      };
      actions.push(a);
      network.push({
        requestId: `r${n}`,
        leaseId: "L",
        generation: 1,
        method: "GET",
        url: `https://a.test/é/${n}`,
        origin: "https://a.test",
        host: "a.test",
        resourceType: "fetch",
        allowed: true,
        bytesSent: 1,
        bytesReceived: 2,
        startedAtMs: 1_000 + n,
        durationMs: 1,
        requestHeaders: {},
        responseHeaders: {},
      });
      return a;
    },
    goto: async () => gotoValue(),
    tabs: async () => [{ targetId: "t1", url: "https://a.test/日本", title: "☃", active: true }],
    writers: new WriterGate(),
    handoff: () => ({ state: "active" as const, events: () => [] }),
    latestSnapshotId: 0,
    humanInteractionSeq: 0,
    isNetworkDomainEnabled: true,
  } as unknown as RuntimeSession;
  return runtime;
}

const dispatch = (lane: LeaseOpLane, runtime: RuntimeSession, request: OpRequest, idempotencyKey?: string) =>
  lane.dispatch({
    runtime,
    generation: 1,
    grantId: "g",
    capability: "full",
    request,
    assertAuthorized: () => {},
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });

/** The pre-encoded wire JSON must be exactly what a fresh `JSON.stringify(reply)` would produce. */
function expectExactPreencoding(reply: OpReply): string {
  const pre = getPreencodedJson(reply);
  expect(pre).toBeDefined();
  if (!pre) throw new Error("missing pre-encoded JSON");
  const fresh = JSON.stringify(reply);
  expect(pre.json).toBe(fresh);
  expect(JSON.parse(pre.json)).toEqual(JSON.parse(fresh));
  expect(pre.byteLength).toBe(Buffer.byteLength(fresh, "utf8"));
  return pre.json;
}

/** Counts `ownKeys` traps: canonicalWireJson walks args with Object.keys, op handlers only read properties. */
function countingArgs<T extends object>(args: T): { args: T; reads: () => number } {
  let reads = 0;
  const proxy = new Proxy(args, {
    ownKeys(target) {
      reads++;
      return Reflect.ownKeys(target);
    },
  });
  return { args: proxy, reads: () => reads };
}

const cursorOf = (r: OpReply): ControlStateCursor => {
  const v = r.stateView;
  if (!v) throw new Error("expected stateView");
  return {
    actions: v.flightTrace.actions.length,
    networkReceipts: v.networkReceipts.length,
    flightNetwork: v.flightTrace.network.length,
    apiExchanges: v.apiExchanges?.length ?? 0,
  };
};

test("unkeyed ops skip args hashing; keyed ops hash and keep replay + 409 conflict", async () => {
  const runtime = makeRuntime();
  const lane = new LeaseOpLane();
  const unkeyed = countingArgs({ url: "https://a.test" });
  await dispatch(lane, runtime, { op: "goto", args: unkeyed.args });
  await dispatch(lane, runtime, { op: "goto", args: unkeyed.args });
  expect(unkeyed.reads()).toBe(0);

  const keyed = countingArgs({ url: "https://a.test" });
  const first = await dispatch(lane, runtime, { op: "goto", args: keyed.args }, "k1");
  expect(keyed.reads()).toBeGreaterThan(0);
  const replay = await dispatch(lane, runtime, { op: "goto", args: { url: "https://a.test" } }, "k1");
  expect(replay).toBe(first);
  expect(getPreencodedJson(replay)).toBe(getPreencodedJson(first));
  expectExactPreencoding(replay);

  const conflict = await dispatch(lane, runtime, { op: "goto", args: { url: "https://b.test" } }, "k1").catch(
    (error: unknown) => error,
  );
  expect(conflict).toBeInstanceOf(DaemonHttpError);
  expect((conflict as DaemonHttpError).status).toBe(409);
  expect((conflict as DaemonHttpError).code).toBe("idempotency_conflict");
});

test("pre-encoded JSON matches JSON.stringify for base, stateView, stateDelta and cursor-mismatch replay", async () => {
  const runtime = makeRuntime();
  const lane = new LeaseOpLane();

  const base = await dispatch(lane, runtime, { op: "tabList", args: {} });
  expect(base.stateView).toBeUndefined();
  expectExactPreencoding(base);

  const view = await dispatch(lane, runtime, { op: "goto", args: { url: "https://a.test" } });
  expect(view.stateView).toBeDefined();
  expect(expectExactPreencoding(view)).toContain(',"stateView":{');

  const cursor = cursorOf(view);
  const act = { op: "act", args: { step: { op: "click", target: "@e1" } } } as const;
  const delta = await dispatch(lane, runtime, { ...act, stateCursor: cursor }, "a1");
  expect(delta.stateDelta).toBeDefined();
  expect(expectExactPreencoding(delta)).toContain(',"stateDelta":{');

  await dispatch(lane, runtime, act);
  const rebuilt = await dispatch(
    lane,
    runtime,
    { ...act, stateCursor: { ...cursor, actions: 1, networkReceipts: 1, flightNetwork: 1 } },
    "a1",
  );
  expect(rebuilt.stateDelta?.base.actions).toBe(1);
  expect(rebuilt).not.toBe(delta);
  expect(rebuilt.value).toEqual(delta.value);
  expectExactPreencoding(rebuilt);
  expect(getPreencodedJson(rebuilt)?.json).not.toBe(getPreencodedJson(delta)?.json);

  const same = await dispatch(lane, runtime, { ...act, stateCursor: cursor }, "a1");
  expect(same).toBe(delta);
});

test("undefined value and oversized state still pre-encode exactly", async () => {
  const lane = new LeaseOpLane();
  const undef = await dispatch(
    lane,
    makeRuntime(() => undefined),
    { op: "goto", args: { url: "https://a.test" } },
  );
  expect(expectExactPreencoding(undef).startsWith('{"meta":')).toBe(true);

  const runtime = makeRuntime(() => "x".repeat(900));
  for (let i = 0; i < 5; i++) await runtime.act({ op: "click", target: "@e1" });
  const tight = new LeaseOpLane({ maxOutputBytes: 1_200 });
  const noState = await dispatch(tight, runtime, { op: "goto", args: { url: "https://a.test" } });
  expect(noState.stateView).toBeUndefined();
  expectExactPreencoding(noState);
});

test("makeJsonResponse sends the pre-encoded bytes; the reply value is serialized once", async () => {
  let toJsonCalls = 0;
  const value = {
    toJSON() {
      toJsonCalls++;
      return { url: "https://a.test/ü", status: 200 };
    },
  };
  const lane = new LeaseOpLane();
  const reply = await dispatch(
    lane,
    makeRuntime(() => value),
    { op: "goto", args: { url: "https://a.test" } },
    "k",
  );
  const res = makeJsonResponse(200, reply, "req-1");
  const body = await res.text();
  expect(toJsonCalls).toBe(1);
  expect(body).toBe(getPreencodedJson(reply)?.json ?? "");
  expect(Object.keys(reply).sort()).toEqual(["meta", "stateView", "value"]);
  expect(body).toBe(JSON.stringify(reply));

  const plain = { ok: true, n: "ß" };
  expect(await makeJsonResponse(200, plain, "req-2").text()).toBe(JSON.stringify(plain));
  expect(await makeJsonResponse(200, null, "req-3").text()).toBe("null");
});
