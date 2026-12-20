// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type {
  ActionReceipt,
  CapturedApiExchange,
  ControlStateCursor,
  ControlStateView,
  NetworkReceipt,
  OpReply,
  OpRequest,
} from "@belljar/contracts";
import { createEmptyResourceByteMap, decodeOpRequest } from "@belljar/contracts";
import { WriterGate } from "@belljar/engine/internal";
import type { RuntimeSession } from "@belljar/runtime";
import { LeaseOpLane } from "../src/ops.ts";

function makeRuntime() {
  const cdp: NetworkReceipt[] = [];
  const broker: NetworkReceipt[] = [];
  const actions: ActionReceipt[] = [];
  const ex: CapturedApiExchange[] = [];
  let n = 0;
  const rec = (id: string): NetworkReceipt => ({
    requestId: id,
    leaseId: "L",
    generation: 1,
    method: "GET",
    url: `https://a.test/${id}`,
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
  const net = () => [...cdp, ...broker];
  const runtime = {
    control: {
      networkReceipts: net,
      bytesByResourceType: () => createEmptyResourceByteMap(),
      getLastMainDocumentStatus: () => 200,
      flightTrace: () => ({
        leaseId: "L",
        generation: 1,
        principalId: "p",
        startedAtMs: 1,
        actions: [...actions],
        network: net(),
        bytesByResourceType: createEmptyResourceByteMap(),
        terminalOutcome: "ok" as const,
      }),
    },
    apiExchanges: () => ex.map((e) => ({ ...e })),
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
      broker.push(rec(`b${n}`));
      ex.push({
        requestId: `x${n}`,
        method: "POST",
        url: `https://a.test/api/${n}`,
        origin: "https://a.test",
        pathname: `/api/${n}`,
        queryParams: {},
        status: 200,
        contentType: "application/json",
        requestHeaders: {},
        responseHeaders: {},
        responseBytes: 12,
        durationMs: 1,
        authRequired: false,
        capturedAtMs: 1_000 + n,
      });
      return a;
    },
    async goto() {
      return { receipt: actions.at(-1) ?? null, url: "u", finalUrl: "u", status: 200, navMs: 1 };
    },
    writers: new WriterGate(),
    handoff: () => ({ state: "active" as const, events: () => [] }),
    latestSnapshotId: 0,
    humanInteractionSeq: 0,
    isNetworkDomainEnabled: true,
  } as unknown as RuntimeSession;
  return { runtime, cdp, rec };
}

const cursorOf = (v: ControlStateView): ControlStateCursor => ({
  actions: v.flightTrace.actions.length,
  networkReceipts: v.networkReceipts.length,
  flightNetwork: v.flightTrace.network.length,
  apiExchanges: v.apiExchanges?.length ?? 0,
});

function apply(v: ControlStateView, r: OpReply): ControlStateView {
  if (r.stateView) return r.stateView;
  const d = r.stateDelta;
  if (!d) throw new Error("Expected stateView or stateDelta");
  expect(d.base).toEqual(cursorOf(v));
  return {
    ...v,
    networkReceipts: [...v.networkReceipts, ...d.networkReceipts],
    apiExchanges: [...(v.apiExchanges ?? []), ...(d.apiExchanges ?? [])],
    flightTrace: {
      ...v.flightTrace,
      actions: [...v.flightTrace.actions, ...d.actions],
      network: [...v.flightTrace.network, ...d.flightNetwork],
    },
  };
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

const full = (rt: RuntimeSession) => ({
  net: rt.control.networkReceipts(),
  acts: rt.control.flightTrace().actions,
  ex: rt.apiExchanges(),
});

test("decoder: accepts valid cursor, rejects bad cursor and other unknown keys", () => {
  const c = { actions: 1, networkReceipts: 2, flightNetwork: 2, apiExchanges: 0 };
  expect(decodeOpRequest({ op: "act", args: { step: { op: "click" } }, stateCursor: c }).ok).toBe(true);
  for (const bad of [
    { ...c, actions: -1 },
    { ...c, actions: 1.5 },
    { ...c, extra: 1 },
    { actions: 1 },
    [],
    "x",
    null,
  ]) {
    expect(decodeOpRequest({ op: "act", args: { step: { op: "click" } }, stateCursor: bad })).toEqual({
      ok: false,
      reason: "invalid_stateCursor",
    });
  }
  expect(decodeOpRequest({ op: "act", args: { step: { op: "click" } }, other: 1 })).toEqual({
    ok: false,
    reason: "unknown_field:other",
  });
});

test("lane: no cursor -> full; matching cursor -> delta; parity after 20 ops", async () => {
  const { runtime } = makeRuntime();
  const lane = new LeaseOpLane();
  const initial = (await dispatch(lane, runtime, { op: "goto", args: { url: "https://a.test" } })).stateView;
  expect(initial).toBeDefined();
  if (!initial) return;
  let view = initial;
  for (let i = 0; i < 20; i++) {
    const r = await dispatch(lane, runtime, {
      op: "act",
      args: { step: { op: "click", target: "@e1" } },
      stateCursor: cursorOf(view),
    });
    expect(r.stateDelta).toBeDefined();
    expect(r.stateView).toBeUndefined();
    view = apply(view, r);
  }
  const f = full(runtime);
  expect(view.networkReceipts).toEqual(f.net);
  expect(view.flightTrace.network).toEqual(f.net);
  expect(view.flightTrace.actions).toEqual(f.acts);
  expect(view.apiExchanges).toEqual(f.ex);
  const old = await dispatch(lane, runtime, { op: "act", args: { step: { op: "click", target: "@e1" } } });
  expect(old.stateView).toBeDefined();
  expect(old.stateDelta).toBeUndefined();
});

test("lane: CDP refusal inserted mid-list (before broker receipts) forces full view", async () => {
  const { runtime, cdp, rec } = makeRuntime();
  const lane = new LeaseOpLane();
  const initial = (await dispatch(lane, runtime, { op: "goto", args: { url: "https://a.test" } })).stateView;
  expect(initial).toBeDefined();
  if (!initial) return;
  const view = apply(
    initial,
    await dispatch(lane, runtime, {
      op: "act",
      args: { step: { op: "click", target: "@e1" } },
      stateCursor: cursorOf(initial),
    }),
  );
  cdp.push(rec("refused"));
  const r = await dispatch(lane, runtime, {
    op: "act",
    args: { step: { op: "click", target: "@e1" } },
    stateCursor: cursorOf(view),
  });
  expect(r.stateDelta).toBeUndefined();
  expect(r.stateView?.networkReceipts).toEqual(full(runtime).net);
});

test("lane: unknown/ahead cursor forces full view", async () => {
  const { runtime } = makeRuntime();
  const lane = new LeaseOpLane();
  await dispatch(lane, runtime, { op: "goto", args: { url: "https://a.test" } });
  const r = await dispatch(lane, runtime, {
    op: "act",
    args: { step: { op: "click", target: "@e1" } },
    stateCursor: { actions: 99, networkReceipts: 99, flightNetwork: 99, apiExchanges: 99 },
  });
  expect(r.stateView).toBeDefined();
  expect(r.stateDelta).toBeUndefined();
});

test("lane: idempotent replay with same cursor reuses delta; different/missing cursor gets fresh state", async () => {
  const { runtime } = makeRuntime();
  const lane = new LeaseOpLane();
  const initial = (await dispatch(lane, runtime, { op: "goto", args: { url: "https://a.test" } })).stateView;
  expect(initial).toBeDefined();
  if (!initial) return;
  const view = apply(
    initial,
    await dispatch(lane, runtime, {
      op: "act",
      args: { step: { op: "click", target: "@e1" } },
      stateCursor: cursorOf(initial),
    }),
  );
  const cursor = cursorOf(view);
  expect(cursor.actions).toBe(1);
  const req: OpRequest = { op: "act", args: { step: { op: "click", target: "@e1" } }, stateCursor: cursor };
  const first = await dispatch(lane, runtime, req, "k1");
  expect(first.stateDelta?.base).toEqual(cursor);
  const same = await dispatch(lane, runtime, req, "k1");
  expect(same).toBe(first);
  const none = await dispatch(
    lane,
    runtime,
    { op: "act", args: { step: { op: "click", target: "@e1" } } },
    "k1",
  );
  expect(none.stateDelta).toBeUndefined();
  expect(none.stateView?.networkReceipts).toEqual(full(runtime).net);
  expect(none.value).toEqual(first.value);
  const zeroCursor = { actions: 0, networkReceipts: 0, flightNetwork: 0, apiExchanges: 0 };
  const other = await dispatch(lane, runtime, { ...req, stateCursor: zeroCursor }, "k1");
  expect(other.stateDelta?.base).toEqual(zeroCursor);
  expect(other.stateDelta?.networkReceipts).toEqual(full(runtime).net);
  const unknown = await dispatch(
    lane,
    runtime,
    { ...req, stateCursor: { actions: 0, networkReceipts: 7, flightNetwork: 0, apiExchanges: 0 } },
    "k1",
  );
  expect(unknown.stateDelta).toBeUndefined();
  expect(unknown.stateView).toBeDefined();
  expect(first.stateDelta?.base).toEqual(cursor);
});
