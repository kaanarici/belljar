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
    const value = await options.onOp(parsed.op, parsed.args);
    if (value instanceof Response) return value;
    seq += 1;
    return Response.json({
      value,
      meta: { ...baseMeta, seq },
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

describe("remote evidence truthfulness", () => {
  test("populates receipts, status, flightTrace, and apiExchanges after remote goto (source_blocked 403), act, and openTab", async () => {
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
    const gotoExchange = makeApiExchange({ requestId: "req-api-goto" });
    const actExchange = makeApiExchange({
      requestId: "req-api-act",
      url: "https://blocked.example/api/v1/filter",
      pathname: "/api/v1/filter",
    });
    const tabExchange = makeApiExchange({
      requestId: "req-api-tab",
      url: "https://blocked.example/api/v1/docs",
      pathname: "/api/v1/docs",
    });

    const receipts: NetworkReceipt[] = [];
    const exchanges: CapturedApiExchange[] = [];
    const bytes = createEmptyResourceByteMap();
    let lastStatus: number | undefined;
    let trace: FlightTrace = {
      leaseId: "lease-remote-1",
      generation: 1,
      principalId: "principal-1",
      startedAtMs: 1_700_000_000_000,
      actions: [],
      network: [],
      bytesByResourceType: createEmptyResourceByteMap(),
      terminalOutcome: "ok",
    };

    const { control, sessionOps, session, opsCalled } = createRemoteHarness({
      onOp: (op) => {
        if (op === "goto") {
          receipts.push(gotoReceipt);
          exchanges.push(gotoExchange);
          bytes.document += gotoReceipt.bytesReceived;
          lastStatus = 403;
          trace = {
            ...trace,
            actions: [blockedAction],
            network: [...receipts],
            bytesByResourceType: { ...bytes },
            terminalOutcome: "source_blocked",
          };
          const navResult: NavigateResult = {
            receipt: blockedAction,
            url: "https://blocked.example/pricing",
            finalUrl: "https://blocked.example/pricing",
            status: 403,
            navMs: 45,
          };
          return navResult;
        }
        if (op === "act") {
          exchanges.push(actExchange);
          const actReceipt: ActReceipt = {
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
          };
          return actReceipt;
        }
        if (op === "tabOpen") {
          exchanges.push(tabExchange);
          const tab: TabInfo = {
            targetId: "target-2",
            url: "https://blocked.example/docs",
            title: "Docs",
            active: true,
          };
          return tab;
        }
        if (op === "controlTrace") {
          const stateView: ControlStateView = {
            networkReceipts: [...receipts],
            bytesByResourceType: { ...bytes },
            ...(lastStatus !== undefined ? { lastMainDocumentStatus: lastStatus } : {}),
            flightTrace: trace,
            apiExchanges: [...exchanges],
          };
          return stateView;
        }
        throw new Error(`Unexpected op: ${op}`);
      },
    });

    const nav = await sessionOps.goto("https://blocked.example/pricing");
    expect(nav.status).toBe(403);
    expect(nav.receipt.outcome).toBe("source_blocked");

    expect(control.flightTrace().terminalOutcome).toBe("source_blocked");
    expect(control.networkReceipts().length).toBe(1);
    expect(control.bytesByResourceType().document).toBe(1840);
    expect(control.getLastMainDocumentStatus()).toBe(403);
    expect(control.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-goto"]);

    expect(sessionOps.flightTrace().terminalOutcome).toBe("source_blocked");
    expect(sessionOps.receipts().length).toBe(1);
    expect(sessionOps.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-goto"]);
    expect(session.listNetworkRequests().map((req) => req.id)).toEqual(["req-doc-1", "req-api-goto"]);

    await sessionOps.act({ op: "click", target: "@e1" });
    expect(sessionOps.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-goto", "req-api-act"]);

    await sessionOps.openTab("https://blocked.example/docs");
    expect(sessionOps.apiExchanges().map((ex) => ex.requestId)).toEqual([
      "req-api-goto",
      "req-api-act",
      "req-api-tab",
    ]);

    expect(opsCalled).toEqual(["goto", "controlTrace", "act", "controlTrace", "tabOpen", "controlTrace"]);
  });

  test("never invents terminalOutcome ok when controlTrace fails after source_blocked navigate", async () => {
    const blockedAction: ActionReceipt = {
      actionId: "act-goto-blocked",
      leaseId: "lease-remote-1",
      generation: 1,
      verb: "navigate",
      startedAtMs: 1_700_000_001_000,
      durationMs: 30,
      outcome: "source_blocked",
      url: "https://waf.example/",
      httpStatus: 403,
      detail: "Cloudflare 403",
    };

    const { control } = createRemoteHarness({
      onOp: (op) => {
        if (op === "goto") {
          const navResult: NavigateResult = {
            receipt: blockedAction,
            url: "https://waf.example/",
            finalUrl: "https://waf.example/",
            status: 403,
            navMs: 30,
          };
          return navResult;
        }
        if (op === "controlTrace") {
          return Response.json(
            { error: { code: "service_unavailable", reason: "trace_unavailable", requestId: "req-503" } },
            { status: 503 },
          );
        }
        throw new Error(`Unexpected op: ${op}`);
      },
    });

    await control.navigate("https://waf.example/");

    const trace = control.flightTrace();
    expect(trace.terminalOutcome).toBe("source_blocked");
    expect(trace.actions).toEqual([blockedAction]);
    expect(control.getLastMainDocumentStatus()).toBe(403);
  });

  test("invalidates prior ok state view if a subsequent navigate is blocked and controlTrace fails", async () => {
    let navCount = 0;
    let traceShouldFail = false;

    const { control } = createRemoteHarness({
      onOp: (op) => {
        if (op === "goto") {
          navCount += 1;
          if (navCount === 1) {
            return {
              receipt: {
                actionId: "act-ok-1",
                leaseId: "lease-remote-1",
                generation: 1,
                verb: "navigate",
                startedAtMs: 1_700_000_002_000,
                durationMs: 15,
                outcome: "ok",
                url: "https://ok.example/",
                httpStatus: 200,
              },
              url: "https://ok.example/",
              finalUrl: "https://ok.example/",
              status: 200,
              navMs: 15,
            } satisfies NavigateResult;
          }
          traceShouldFail = true;
          return {
            receipt: {
              actionId: "act-blocked-2",
              leaseId: "lease-remote-1",
              generation: 1,
              verb: "navigate",
              startedAtMs: 1_700_000_003_000,
              durationMs: 20,
              outcome: "source_blocked",
              url: "https://blocked.example/",
              httpStatus: 403,
            },
            url: "https://blocked.example/",
            finalUrl: "https://blocked.example/",
            status: 403,
            navMs: 20,
          } satisfies NavigateResult;
        }
        if (op === "controlTrace") {
          if (traceShouldFail) {
            return Response.json(
              { error: { code: "service_unavailable", reason: "down", requestId: "req-fail" } },
              { status: 503 },
            );
          }
          return {
            networkReceipts: [makeNetworkReceipt({ status: 200, url: "https://ok.example/" })],
            bytesByResourceType: createEmptyResourceByteMap(),
            lastMainDocumentStatus: 200,
            flightTrace: {
              leaseId: "lease-remote-1",
              generation: 1,
              principalId: "principal-1",
              startedAtMs: 1_700_000_002_000,
              actions: [],
              network: [],
              bytesByResourceType: createEmptyResourceByteMap(),
              terminalOutcome: "ok",
            },
            apiExchanges: [],
          } satisfies ControlStateView;
        }
        throw new Error(`Unexpected op: ${op}`);
      },
    });

    await control.navigate("https://ok.example/");
    expect(control.flightTrace().terminalOutcome).toBe("ok");
    expect(control.getLastMainDocumentStatus()).toBe(200);

    await control.navigate("https://blocked.example/");
    expect(control.flightTrace().terminalOutcome).toBe("source_blocked");
    expect(control.getLastMainDocumentStatus()).toBe(403);
  });

  test("falls back to run() apiExchanges when controlTrace omits apiExchanges", async () => {
    const runExchange = makeApiExchange({ requestId: "req-api-run" });

    const { sessionOps } = createRemoteHarness({
      onOp: (op) => {
        if (op === "run") {
          const batch: BatchActionReceipt = {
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
            apiExchanges: [runExchange],
          };
          return batch;
        }
        if (op === "controlTrace") {
          const stateView: ControlStateView = {
            networkReceipts: [],
            bytesByResourceType: createEmptyResourceByteMap(),
            flightTrace: {
              leaseId: "lease-remote-1",
              generation: 1,
              principalId: "principal-1",
              startedAtMs: 1_700_000_004_000,
              actions: [],
              network: [],
              bytesByResourceType: createEmptyResourceByteMap(),
              terminalOutcome: "ok",
            },
          };
          return stateView;
        }
        throw new Error(`Unexpected op: ${op}`);
      },
    });

    await sessionOps.run([{ op: "click", target: "@e1" }]);
    expect(sessionOps.apiExchanges().map((ex) => ex.requestId)).toEqual(["req-api-run"]);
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
