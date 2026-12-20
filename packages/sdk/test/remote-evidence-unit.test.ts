// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  type ActionReceipt,
  type ActReceipt,
  type BatchActionReceipt,
  type CapacityV1,
  type CapturedApiExchange,
  type ControlStateView,
  createEmptyResourceByteMap,
  type EgressMeteringStats,
  type FlightTrace,
  type NavigateResult,
  type NetworkReceipt,
  type OpName,
  type SessionMetaDelta,
  type TabInfo,
} from "@belljar/contracts";
import { RemoteBrowserControl, RemoteLeaseProvider } from "../src/remote-provider.ts";
import { BrowserSession } from "../src/session.ts";
import { createRemoteSessionOps } from "../src/session-ops.ts";

function makeNetworkReceipt(overrides: Partial<NetworkReceipt> = {}): NetworkReceipt {
  return {
    requestId: "req-doc-1",
    leaseId: "lease-remote-1",
    generation: 1,
    method: "GET",
    url: "https://blocked.example/pricing",
    origin: "https://blocked.example",
    host: "blocked.example",
    resourceType: "document",
    status: 403,
    allowed: true,
    bytesSent: 120,
    bytesReceived: 1840,
    startedAtMs: 1_700_000_000_000,
    durationMs: 42,
    requestHeaders: { accept: "text/html" },
    responseHeaders: { "content-type": "text/html" },
    ...overrides,
  };
}

function makeApiExchange(overrides: Partial<CapturedApiExchange> = {}): CapturedApiExchange {
  return {
    requestId: "req-api-1",
    method: "GET",
    url: "https://blocked.example/api/v1/plans",
    origin: "https://blocked.example",
    pathname: "/api/v1/plans",
    queryParams: {},
    status: 200,
    contentType: "application/json",
    requestHeaders: { accept: "application/json" },
    responseHeaders: { "content-type": "application/json" },
    responseBody: { plans: ["starter", "pro"] },
    responseBytes: 64,
    durationMs: 19,
    authRequired: false,
    capturedAtMs: 1_700_000_000_100,
    ...overrides,
  };
}

interface MockHarnessOptions {
  onOp: (op: OpName, args: Record<string, unknown>) => unknown | Promise<unknown>;
  /** Inline `OpReply.stateView` the daemon attaches after the op (undefined = legacy daemon). */
  stateView?: (op: OpName) => ControlStateView | undefined;
}

function createRemoteHarness(options: MockHarnessOptions) {
  const opsCalled: OpName[] = [];
  let seq = 0;
  const baseMeta: SessionMetaDelta = {
    seq: 0,
    latestSnapshotId: 0,
    humanInteractionSeq: 0,
    handoffState: "active",
    networkEnabled: true,
  };

  const fetchMock = (async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { op: OpName; args: Record<string, unknown> };
    opsCalled.push(parsed.op);
    seq += 1;
    const replySeq = seq;
    const value = await options.onOp(parsed.op, parsed.args);
    if (value instanceof Response) return value;
    const stateView = parsed.op === "controlTrace" ? undefined : options.stateView?.(parsed.op);
    return Response.json({
      value,
      meta: { ...baseMeta, seq: replySeq },
      ...(stateView ? { stateView } : {}),
    });
  }) as typeof globalThis.fetch;

  const provider = new RemoteLeaseProvider({
    endpoint: "http://127.0.0.1:19450",
    apiKey: "test-api-key",
    fetch: fetchMock,
  });

  const control = new RemoteBrowserControl({
    leaseId: "lease-remote-1",
    generation: 1,
    capability: "full",
    role: "owner",
    handle: "handle-remote-1",
    sessionGrant: {
      grantId: "grant-1",
      token: "session-token-1",
      generation: 1,
      scope: "session",
      capability: "full",
      expiresAtMs: Date.now() + 60_000,
    },
    initialMeta: baseMeta,
    provider,
  });

  const sessionOps = createRemoteSessionOps(control);
  const session = new BrowserSession({
    lease: {
      leaseId: "lease-remote-1",
      requestId: "req-lease-1",
      principalId: "principal-1",
      generation: 1,
      state: "leased",
      acquiredAtMs: 1_700_000_000_000,
      readyAtMs: 1_700_000_000_010,
      deadlineMs: Date.now() + 60_000,
      controlTokenHash: "hash-1",
    },
    readiness: {
      leaseId: "lease-remote-1",
      generation: 1,
      bootMode: "warm_pool",
      isolationClass: "process_single_use",
      engineVersion: "Chrome/135.0.0.0",
      engineDigest: "sha256:test",
      reboundAtMs: 1_700_000_000_010,
      phases: { queueMs: 1, allocateMs: 1, rebindMs: 1, contextMs: 1, totalReadyMs: 4 },
    },
    controlToken: {
      tokenId: "grant-1",
      leaseId: "lease-remote-1",
      generation: 1,
      principalId: "principal-1",
      role: "owner",
      capability: "full",
      token: "session-token-1",
      tokenHash: "hash-1",
      issuedAtMs: 1_700_000_000_010,
      expiresAtMs: Date.now() + 60_000,
    },
    control,
    runtime: sessionOps,
    provider,
    lineage: {
      egressPolicy: { allowPublicInternet: true, readOnly: true },
      fork: async () => [],
    },
    onClosed: () => {},
  });

  return { control, sessionOps, session, opsCalled };
}

function makeTrace(overrides: Partial<FlightTrace> = {}): FlightTrace {
  return {
    leaseId: "lease-remote-1",
    generation: 1,
    principalId: "principal-1",
    startedAtMs: 1_700_000_000_000,
    actions: [],
    network: [],
    bytesByResourceType: createEmptyResourceByteMap(),
    terminalOutcome: "ok",
    ...overrides,
  };
}

function makeMeteringStats(overrides: Partial<EgressMeteringStats> = {}): EgressMeteringStats {
  return {
    tier: "direct",
    egressLabel: "direct",
    costUsdPerGb: 0,
    ingressBytes: 1840,
    egressBytes: 120,
    totalBilledBytes: 1960,
    blockedRequests: 0,
    strippedRequests: 0,
    strippedBytesEstimate: 0,
    estimatedTrafficCostUsd: 0,
    estimatedSavedTrafficCostUsd: 0,
    bytesByResourceType: { ...createEmptyResourceByteMap(), document: 1840 },
    ...overrides,
  };
}

function makeBatch(overrides: Partial<BatchActionReceipt> = {}): BatchActionReceipt {
  return {
    actionId: "batch-1",
    leaseId: "lease-remote-1",
    generation: 1,
    verb: "batch",
    startedAtMs: 1_700_000_004_000,
    durationMs: 25,
    outcome: "ok",
    ok: true,
    url: "https://app.example/",
    totalMs: 25,
    title: "App",
    steps: [],
    networkReceipts: [],
    apiExchanges: [],
    ...overrides,
  };
}

describe("remote evidence truthfulness", () => {
  test("one HTTP call per goto/act/run/tab op populates evidence from the inline stateView", async () => {
    const blockedAction: ActionReceipt = {
      actionId: "act-goto-1",
      leaseId: "lease-remote-1",
      generation: 1,
      verb: "navigate",
      startedAtMs: 1_700_000_000_050,
      durationMs: 45,
      outcome: "source_blocked",
      url: "https://blocked.example/pricing",
      httpStatus: 403,
      detail: "HTTP 403 Forbidden",
    };
    const gotoReceipt = makeNetworkReceipt();
    const receipts: NetworkReceipt[] = [];
    const exchanges: CapturedApiExchange[] = [];
    const bytes = createEmptyResourceByteMap();
    let lastStatus: number | undefined;
    let trace = makeTrace();

    const { control, sessionOps, session, opsCalled } = createRemoteHarness({
      onOp: (op) => {
        if (op === "goto") {
          receipts.push(gotoReceipt);
          exchanges.push(makeApiExchange({ requestId: "req-api-goto" }));
          bytes.document += gotoReceipt.bytesReceived;
          lastStatus = 403;
          trace = makeTrace({
            actions: [blockedAction],
            network: [...receipts],
            bytesByResourceType: { ...bytes },
            terminalOutcome: "source_blocked",
          });
          return {
            receipt: blockedAction,
            url: "https://blocked.example/pricing",
            finalUrl: "https://blocked.example/pricing",
            status: 403,
            navMs: 45,
          } satisfies NavigateResult;
        }
        if (op === "act") {
          exchanges.push(makeApiExchange({ requestId: "req-api-act", url: "https://blocked.example/api/f" }));
          return {
            actionId: "act-click-1",
            leaseId: "lease-remote-1",
            generation: 1,
            op: "click",
            target: "@e1",
            durationMs: 12,
            ok: true,
            outcome: "ok",
            effect: "confirmed",
            evidence: { domMutated: true },
            url: "https://blocked.example/pricing",
            title: "Pricing",
          } satisfies ActReceipt;
        }
        if (op === "run") {
          exchanges.push(makeApiExchange({ requestId: "req-api-run" }));
          return makeBatch();
        }
        if (op === "tabOpen" || op === "tabSwitch") {
          exchanges.push(makeApiExchange({ requestId: `req-api-${op}` }));
          return {
            targetId: "target-2",
            url: "https://blocked.example/docs",
            title: "Docs",
            active: true,
          } satisfies TabInfo;
        }
        throw new Error(`Unexpected op: ${op}`);
      },
      stateView: () => ({
        networkReceipts: [...receipts],
        bytesByResourceType: { ...bytes },
        ...(lastStatus !== undefined ? { lastMainDocumentStatus: lastStatus } : {}),
        flightTrace: trace,
        apiExchanges: [...exchanges],
      }),
    });

    const nav = await sessionOps.goto("https://blocked.example/pricing");
    expect(opsCalled).toEqual(["goto"]);
    expect(nav.receipt.outcome).toBe("source_blocked");
    expect(control.flightTrace().terminalOutcome).toBe("source_blocked");
    expect(control.networkReceipts().length).toBe(1);
    expect(control.bytesByResourceType().document).toBe(1840);
    expect(control.getLastMainDocumentStatus()).toBe(403);
    expect(sessionOps.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-goto"]);
    expect(session.listNetworkRequests().map((req) => req.id)).toEqual(["req-doc-1", "req-api-goto"]);

    await sessionOps.act({ op: "click", target: "@e1" });
    expect(opsCalled.length).toBe(2);
    expect(sessionOps.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-goto", "req-api-act"]);

    await sessionOps.run([{ op: "click", target: "@e1" }]);
    expect(opsCalled.length).toBe(3);
    expect(sessionOps.apiExchanges().at(-1)?.requestId).toBe("req-api-run");

    await sessionOps.switchTab("target-2");
    expect(opsCalled.length).toBe(4);
    expect(sessionOps.apiExchanges().at(-1)?.requestId).toBe("req-api-tabSwitch");

    await sessionOps.openTab("https://blocked.example/docs");
    expect(opsCalled).toEqual(["goto", "act", "run", "tabSwitch", "tabOpen"]);
    expect(sessionOps.apiExchanges().at(-1)?.requestId).toBe("req-api-tabOpen");
    expect(sessionOps.flightTrace().terminalOutcome).toBe("source_blocked");
    expect(sessionOps.receipts().length).toBe(1);
  });

  test("out-of-order controlTrace replies never regress evidence to an older seq", async () => {
    const viewFor = (n: number): ControlStateView => ({
      networkReceipts: [makeNetworkReceipt({ requestId: `req-doc-${n}`, status: 200 })],
      bytesByResourceType: createEmptyResourceByteMap(),
      lastMainDocumentStatus: 200 + n,
      flightTrace: makeTrace({ startedAtMs: n }),
      apiExchanges: [makeApiExchange({ requestId: `req-api-${n}` })],
    });
    let release: (() => void) | undefined;
    let traceCalls = 0;
    const { control } = createRemoteHarness({
      onOp: async (op) => {
        if (op !== "controlTrace") throw new Error(`Unexpected op: ${op}`);
        traceCalls += 1;
        const n = traceCalls;
        if (n === 1) await new Promise<void>((resolve) => (release = resolve));
        return viewFor(n);
      },
    });

    const slowSeq1 = control.refreshStateView();
    const fastSeq2 = control.refreshStateView();
    await fastSeq2;
    expect(control.networkReceipts().map((r) => r.requestId)).toEqual(["req-doc-2"]);

    release?.();
    expect((await slowSeq1).networkReceipts[0]?.requestId).toBe("req-doc-2");
    expect(control.networkReceipts().map((r) => r.requestId)).toEqual(["req-doc-2"]);
    expect(control.flightTrace().startedAtMs).toBe(2);
    expect(control.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-2"]);
    expect(control.getLastMainDocumentStatus()).toBe(202);
  });

  test("legacy daemon without stateView: blocked navigate falls back to its receipt, never a prior ok view", async () => {
    let navCount = 0;
    const { control, opsCalled } = createRemoteHarness({
      onOp: (op) => {
        if (op !== "goto") throw new Error(`Unexpected op: ${op}`);
        navCount += 1;
        const ok = navCount === 1;
        const url = ok ? "https://ok.example/" : "https://blocked.example/";
        return {
          receipt: {
            actionId: `act-nav-${navCount}`,
            leaseId: "lease-remote-1",
            generation: 1,
            verb: "navigate",
            startedAtMs: 1_700_000_002_000 + navCount,
            durationMs: 15,
            outcome: ok ? "ok" : "source_blocked",
            url,
            httpStatus: ok ? 200 : 403,
          },
          url,
          finalUrl: url,
          status: ok ? 200 : 403,
          navMs: 15,
        } satisfies NavigateResult;
      },
      stateView: () =>
        navCount === 1
          ? {
              networkReceipts: [makeNetworkReceipt({ status: 200, url: "https://ok.example/" })],
              bytesByResourceType: createEmptyResourceByteMap(),
              lastMainDocumentStatus: 200,
              flightTrace: makeTrace(),
              apiExchanges: [],
            }
          : undefined,
    });

    await control.navigate("https://ok.example/");
    expect(control.flightTrace().terminalOutcome).toBe("ok");
    expect(control.getLastMainDocumentStatus()).toBe(200);

    await control.navigate("https://blocked.example/");
    expect(opsCalled).toEqual(["goto", "goto"]);
    expect(control.flightTrace().terminalOutcome).toBe("source_blocked");
    expect(control.flightTrace().actions.map((a) => a.actionId)).toEqual(["act-nav-2"]);
    expect(control.getLastMainDocumentStatus()).toBe(403);
    expect(control.networkReceipts()).toEqual([]);
  });

  test("falls back to run() apiExchanges when the inline stateView omits apiExchanges", async () => {
    const { sessionOps, opsCalled } = createRemoteHarness({
      onOp: (op) => {
        if (op === "run") return makeBatch({ apiExchanges: [makeApiExchange({ requestId: "req-api-run" })] });
        throw new Error(`Unexpected op: ${op}`);
      },
      stateView: () => ({
        networkReceipts: [],
        bytesByResourceType: createEmptyResourceByteMap(),
        flightTrace: makeTrace(),
      }),
    });

    await sessionOps.run([{ op: "click", target: "@e1" }]);
    expect(opsCalled).toEqual(["run"]);
    expect(sessionOps.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-run"]);
  });

  test("a truncated inline stateView surfaces the newest evidence", async () => {
    const metering = makeMeteringStats({
      ingressBytes: 9_000,
      totalBilledBytes: 9_120,
      failoverReasons: ["upstream_proxy_connect_522"],
    });
    const { control, session } = createRemoteHarness({
      onOp: () => makeBatch(),
      stateView: () => ({
        networkReceipts: [makeNetworkReceipt({ requestId: "req-doc-newest" })],
        bytesByResourceType: createEmptyResourceByteMap(),
        egressMeteringStats: metering,
        flightTrace: makeTrace(),
        apiExchanges: [makeApiExchange({ requestId: "req-api-newest" })],
        truncated: true,
      }),
    });

    expect(session.egressMeteringStats()).toBeNull();
    await session.run([{ op: "click", target: "@e1" }]);
    expect(control.networkReceipts().map((r) => r.requestId)).toEqual(["req-doc-newest"]);
    expect(control.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-newest"]);
    const got = session.egressMeteringStats();
    expect(got).toEqual(metering);
    if (got) {
      got.bytesByResourceType.document = 0;
      (got.failoverReasons as string[] | undefined)?.push("mutated");
    }
    expect(session.egressMeteringStats()).toEqual(metering);
  });

  test("older daemon omitting egressMeteringStats returns null from session.egressMeteringStats()", async () => {
    const { session } = createRemoteHarness({
      onOp: () => makeBatch(),
      stateView: () => ({
        networkReceipts: [],
        bytesByResourceType: createEmptyResourceByteMap(),
        flightTrace: makeTrace(),
      }),
    });
    await session.run([{ op: "click", target: "@e1" }]);
    expect(session.egressMeteringStats()).toBeNull();
  });

  test("CapacityV1 exposes explicit egressCapabilities readOnly attestation", () => {
    const capacity: CapacityV1 = {
      nodeId: "node-1",
      bootId: "boot-1",
      sampledAtMs: 1_700_000_000_000,
      state: "accepting",
      engineDigest: "sha256:test",
      isolation: "process_single_use",
      renderModes: ["headless-new"],
      warmSlots: 2,
      activeSlots: 1,
      maxActiveSlots: 4,
      freeMemoryMiB: 2048,
      freeCores: 2,
      coldCost: { memoryMiB: 256, cores: 0.5 },
      warmPromotionCost: { memoryMiB: 64, cores: 0.1 },
      egressCapabilities: { readOnly: true, allowLoopbackOrigins: false },
    };
    expect(capacity.egressCapabilities?.readOnly).toBe(true);
    expect(capacity.egressCapabilities?.allowLoopbackOrigins).toBe(false);
  });
});
