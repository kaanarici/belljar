// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type {
  ActionReceipt,
  ControlStateCursor,
  ControlStateView,
  EgressMeteringStats,
  NetworkReceipt,
  OpRequest,
} from "@belljar/contracts";
import { createEmptyResourceByteMap } from "@belljar/contracts";
import { WriterGate } from "@belljar/engine/internal";
import type { RuntimeSession } from "@belljar/runtime";
import { LeaseOpLane } from "../src/ops.ts";
import { buildBoundedStateView, StateViewMemo } from "../src/state-view.ts";

function makeRuntime(options: { includeMetering?: boolean; receiptPadding?: number } = {}) {
  const includeMetering = options.includeMetering ?? true;
  const padding = "x".repeat(options.receiptPadding ?? 0);
  const receipts: NetworkReceipt[] = [];
  const actions: ActionReceipt[] = [];
  const bytes = createEmptyResourceByteMap();
  let ingressBytes = 0;
  let egressBytes = 0;
  let droppedReceipts = 0;
  let n = 0;

  const pushTraffic = (docBytes: number, fetchBytes: number) => {
    n += 1;
    const at = 1_700_000_000_000 + n * 100;
    const action: ActionReceipt = {
      actionId: `act-${n}`,
      leaseId: "lease-meter-1",
      generation: 1,
      verb: n === 1 ? "navigate" : "click",
      startedAtMs: at,
      durationMs: 12,
      outcome: "ok",
      url: `https://meter.test/p/${n}`,
    };
    actions.push(action);
    const rec: NetworkReceipt = {
      requestId: `req-${n}`,
      leaseId: "lease-meter-1",
      generation: 1,
      method: "GET",
      url: `https://meter.test/p/${n}?pad=${padding}`,
      origin: "https://meter.test",
      host: "meter.test",
      resourceType: n === 1 ? "document" : "fetch",
      status: 200,
      allowed: true,
      bytesSent: 240,
      bytesReceived: docBytes + fetchBytes,
      startedAtMs: at,
      durationMs: 18,
      requestHeaders: {},
      responseHeaders: {},
    };
    receipts.push(rec);
    bytes.document += docBytes;
    bytes.fetch += fetchBytes;
    egressBytes += 240;
    ingressBytes += docBytes + fetchBytes;
    if (n > 1) droppedReceipts += 1;
    return action;
  };

  const metering = (): EgressMeteringStats => ({
    tier: "direct",
    egressLabel: "direct",
    costUsdPerGb: 0,
    ingressBytes,
    egressBytes,
    totalBilledBytes: ingressBytes + egressBytes,
    blockedRequests: 1,
    strippedRequests: 2,
    strippedBytesEstimate: 4096,
    estimatedTrafficCostUsd: 0,
    estimatedSavedTrafficCostUsd: 0,
    bytesByResourceType: { ...bytes },
    failoverReasons: ["upstream_proxy_connect_403"],
    droppedReceipts,
  });

  const runtime = {
    control: {
      networkReceipts: () => [...receipts],
      bytesByResourceType: () => ({ ...bytes }),
      ...(includeMetering ? { egressMeteringStats: metering } : {}),
      getLastMainDocumentStatus: () => 200,
      flightTrace: () => ({
        leaseId: "lease-meter-1",
        generation: 1,
        principalId: "principal-1",
        startedAtMs: 1_700_000_000_000,
        actions: [...actions],
        network: [...receipts],
        bytesByResourceType: { ...bytes },
        terminalOutcome: "ok" as const,
      }),
    },
    apiExchanges: () => [],
    async goto() {
      const receipt = pushTraffic(2048, 0);
      return {
        receipt,
        url: "https://meter.test/p/1",
        finalUrl: "https://meter.test/p/1",
        status: 200,
        navMs: 15,
      };
    },
    async act() {
      return pushTraffic(0, 1024);
    },
    writers: new WriterGate(),
    handoff: () => ({ state: "active" as const, events: () => [] }),
    latestSnapshotId: 0,
    humanInteractionSeq: 0,
    isNetworkDomainEnabled: true,
  } as unknown as RuntimeSession;

  return { runtime, pushTraffic, metering };
}

const cursorOf = (view: ControlStateView): ControlStateCursor => ({
  actions: view.flightTrace.actions.length,
  networkReceipts: view.networkReceipts.length,
  flightNetwork: view.flightTrace.network.length,
  apiExchanges: view.apiExchanges?.length ?? 0,
});

const dispatch = (lane: LeaseOpLane, runtime: RuntimeSession, request: OpRequest) =>
  lane.dispatch({
    runtime,
    generation: 1,
    grantId: "g-1",
    capability: "full",
    request,
    assertAuthorized: () => {},
  });

describe("daemon state-view egressMeteringStats", () => {
  test("full stateView, cursor stateDelta, and controlTrace all include live egressMeteringStats", async () => {
    const { runtime, metering } = makeRuntime();
    const lane = new LeaseOpLane();

    const first = await dispatch(lane, runtime, { op: "goto", args: { url: "https://meter.test/p/1" } });
    expect(first.stateView?.egressMeteringStats).toEqual(metering());
    expect(first.stateView?.egressMeteringStats?.ingressBytes).toBe(2048);
    expect(first.stateView?.egressMeteringStats?.totalBilledBytes).toBe(2288);

    const cursor = cursorOf(first.stateView as ControlStateView);
    const second = await dispatch(lane, runtime, {
      op: "act",
      args: { step: { op: "click", target: "@e1" } },
      stateCursor: cursor,
    });
    expect(second.stateView).toBeUndefined();
    expect(second.stateDelta?.egressMeteringStats).toEqual(metering());
    expect(second.stateDelta?.egressMeteringStats?.ingressBytes).toBe(3072);
    expect(second.stateDelta?.egressMeteringStats?.egressBytes).toBe(480);
    expect(second.stateDelta?.egressMeteringStats?.totalBilledBytes).toBe(3552);
    expect(second.stateDelta?.egressMeteringStats?.bytesByResourceType.fetch).toBe(1024);
    expect(second.stateDelta?.egressMeteringStats?.droppedReceipts).toBe(1);

    const trace = await dispatch(lane, runtime, { op: "controlTrace", args: {} });
    const traceView = trace.value as ControlStateView;
    expect(traceView.egressMeteringStats).toEqual(metering());
  });

  test("boundView and boundDelta preserve egressMeteringStats even when arrays are truncated", () => {
    const { runtime, pushTraffic, metering } = makeRuntime({ receiptPadding: 2048 });
    const memo = new StateViewMemo();

    pushTraffic(1000, 0);
    const initial = memo.view(runtime, 64 * 1024);
    expect(initial.truncated).toBeUndefined();
    expect(initial.egressMeteringStats).toEqual(metering());

    for (let i = 0; i < 6; i++) pushTraffic(0, 500);
    const truncatedView = buildBoundedStateView(runtime, 2_400);
    expect(truncatedView.truncated).toBe(true);
    expect(truncatedView.networkReceipts.length).toBeLessThan(7);
    expect(truncatedView.egressMeteringStats).toEqual(metering());

    const deltaResult = memo.delta(runtime, cursorOf(initial), 2_400);
    expect(deltaResult.kind).toBe("delta");
    if (deltaResult.kind === "delta") {
      expect(deltaResult.stateDelta.truncated).toBe(true);
      expect(deltaResult.stateDelta.networkReceipts.length).toBeLessThan(6);
      expect(deltaResult.stateDelta.egressMeteringStats).toEqual(metering());
    }
  });

  test("omits egressMeteringStats cleanly when runtime.control does not implement it", async () => {
    const { runtime } = makeRuntime({ includeMetering: false });
    const lane = new LeaseOpLane();

    const first = await dispatch(lane, runtime, { op: "goto", args: { url: "https://meter.test/p/1" } });
    expect(first.stateView?.egressMeteringStats).toBeUndefined();
    expect("egressMeteringStats" in (first.stateView ?? {})).toBe(false);

    const second = await dispatch(lane, runtime, {
      op: "act",
      args: { step: { op: "click", target: "@e1" } },
      stateCursor: cursorOf(first.stateView as ControlStateView),
    });
    expect(second.stateDelta?.egressMeteringStats).toBeUndefined();
    expect("egressMeteringStats" in (second.stateDelta ?? {})).toBe(false);
  });
});
