// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  type ActionReceipt,
  type CapturedApiExchange,
  type ControlStateCursor,
  type ControlStateDelta,
  type ControlStateView,
  createEmptyResourceByteMap,
  type EgressMeteringStats,
  type NetworkReceipt,
  type OpReply,
  type SessionMetaDelta,
} from "@belljar/contracts";
import { RemoteBrowserControl, RemoteLeaseProvider } from "../src/remote-provider.ts";

const LEASE = "lease-delta-1";

interface OpBody {
  op: string;
  args: Record<string, unknown>;
  stateCursor?: ControlStateCursor;
}

/** Append-only evidence like the daemon runtime, answering a cursor with the new tail (or a full view). */
class FakeDaemon {
  readonly actions: ActionReceipt[] = [];
  readonly receipts: NetworkReceipt[] = [];
  readonly exchanges: CapturedApiExchange[] = [];
  readonly bytes = createEmptyResourceByteMap();
  readonly requests: OpBody[] = [];
  replies: OpReply[] = [];
  responseBytes = 0;
  seq = 0;
  ingressBytes = 0;
  egressBytes = 0;
  includeMetering = true;

  constructor(readonly mode: "delta" | "legacy" | "strict-legacy") {}

  step(): void {
    const n = this.actions.length;
    const at = 1_700_000_000_000 + n * 100;
    this.actions.push({
      actionId: `act-${n}`,
      leaseId: LEASE,
      generation: 1,
      verb: "click",
      startedAtMs: at,
      durationMs: 12,
      outcome: "ok",
      url: `https://shop.test/p/${n}`,
    });
    for (let r = 0; r < 3; r++) {
      this.receipts.push({
        requestId: `req-${n}-${r}`,
        leaseId: LEASE,
        generation: 1,
        method: "GET",
        url: `https://shop.test/api/items/${n}?page=${r}`,
        origin: "https://shop.test",
        host: "shop.test",
        resourceType: r === 0 ? "document" : "fetch",
        status: 200,
        allowed: true,
        bytesSent: 300,
        bytesReceived: 4096,
        startedAtMs: at + r,
        durationMs: 40,
        requestHeaders: { accept: "application/json", "user-agent": "Mozilla/5.0 belljar-test" },
        responseHeaders: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    this.exchanges.push({
      requestId: `req-${n}-1`,
      method: "GET",
      url: `https://shop.test/api/items/${n}?page=1`,
      origin: "https://shop.test",
      pathname: `/api/items/${n}`,
      queryParams: { page: "1" },
      status: 200,
      contentType: "application/json",
      requestHeaders: { accept: "application/json" },
      responseHeaders: { "content-type": "application/json" },
      responseBody: { id: n, name: `Item ${n}`, price: n * 3 },
      responseBytes: 96,
      durationMs: 40,
      authRequired: false,
      capturedAtMs: at + 50,
    });
    this.bytes.document += 4096;
    this.bytes.fetch += 8192;
    this.egressBytes += 900;
    this.ingressBytes += 12288;
  }

  metering(): EgressMeteringStats {
    return {
      tier: "direct",
      egressLabel: "direct",
      costUsdPerGb: 0,
      ingressBytes: this.ingressBytes,
      egressBytes: this.egressBytes,
      totalBilledBytes: this.ingressBytes + this.egressBytes,
      blockedRequests: 0,
      strippedRequests: 0,
      strippedBytesEstimate: 0,
      estimatedTrafficCostUsd: 0,
      estimatedSavedTrafficCostUsd: 0,
      bytesByResourceType: { ...this.bytes },
      droppedReceipts: 0,
    };
  }

  view(): ControlStateView {
    return {
      networkReceipts: [...this.receipts],
      bytesByResourceType: { ...this.bytes },
      ...(this.includeMetering ? { egressMeteringStats: this.metering() } : {}),
      lastMainDocumentStatus: 200,
      flightTrace: {
        leaseId: LEASE,
        generation: 1,
        principalId: "principal-1",
        startedAtMs: 1_700_000_000_000,
        actions: [...this.actions],
        network: [...this.receipts],
        bytesByResourceType: { ...this.bytes },
        terminalOutcome: "ok",
      },
      apiExchanges: [...this.exchanges],
    };
  }

  delta(base: ControlStateCursor): ControlStateDelta {
    return {
      base,
      actions: this.actions.slice(base.actions),
      networkReceipts: this.receipts.slice(base.networkReceipts),
      flightNetwork: this.receipts.slice(base.flightNetwork),
      apiExchanges: this.exchanges.slice(base.apiExchanges),
      bytesByResourceType: { ...this.bytes },
      ...(this.includeMetering ? { egressMeteringStats: this.metering() } : {}),
      lastMainDocumentStatus: 200,
      terminalOutcome: "ok",
    };
  }

  handle(body: OpBody): Response {
    this.requests.push(body);
    if (this.mode === "strict-legacy" && body.stateCursor) {
      return Response.json(
        { error: { code: "bad_request", reason: "unknown_field:stateCursor", requestId: "r" } },
        { status: 400 },
      );
    }
    this.step();
    this.seq += 1;
    const meta: SessionMetaDelta = {
      seq: this.seq,
      latestSnapshotId: 0,
      humanInteractionSeq: 0,
      handoffState: "active",
      networkEnabled: true,
    };
    const last = this.actions.at(-1);
    const value =
      body.op === "goto" ? { receipt: last, url: "u", finalUrl: "u", status: 200, navMs: 1 } : last;
    const cursor = this.mode === "delta" ? body.stateCursor : undefined;
    const fits =
      cursor !== undefined &&
      cursor.actions <= this.actions.length &&
      cursor.networkReceipts <= this.receipts.length &&
      cursor.apiExchanges <= this.exchanges.length;
    const reply = {
      value,
      meta,
      ...(fits ? { stateDelta: this.delta(cursor) } : { stateView: this.view() }),
    };
    return this.respond(reply as OpReply);
  }

  respond(reply: OpReply): Response {
    this.replies.push(reply);
    const text = JSON.stringify(reply);
    this.responseBytes += Buffer.byteLength(text, "utf8");
    return new Response(text, { headers: { "content-type": "application/json" } });
  }
}

function harness(daemon: FakeDaemon, intercept?: (body: OpBody) => Response | undefined) {
  const fetchMock = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as OpBody;
    return intercept?.(body) ?? daemon.handle(body);
  }) as typeof globalThis.fetch;
  const provider = new RemoteLeaseProvider({
    endpoint: "http://127.0.0.1:19451",
    apiKey: "k",
    fetch: fetchMock,
  });
  return new RemoteBrowserControl({
    leaseId: LEASE,
    generation: 1,
    capability: "full",
    role: "owner",
    handle: "handle-delta-1",
    sessionGrant: {
      grantId: "grant-1",
      token: "token-1",
      generation: 1,
      scope: "session",
      capability: "full",
      expiresAtMs: Date.now() + 60_000,
    },
    initialMeta: {
      seq: 0,
      latestSnapshotId: 0,
      humanInteractionSeq: 0,
      handoffState: "active",
      networkEnabled: true,
    },
    provider,
  });
}

const act = (control: RemoteBrowserControl) =>
  control.callOp("act", { step: { op: "click", target: "#next" } });

async function drive(control: RemoteBrowserControl, acts: number): Promise<void> {
  await control.navigate("https://shop.test/");
  for (let i = 0; i < acts; i++) await act(control);
}

function expectParity(control: RemoteBrowserControl, daemon: FakeDaemon): void {
  const view = daemon.view();
  expect(control.networkReceipts()).toEqual(view.networkReceipts);
  expect(control.apiExchanges()).toEqual(view.apiExchanges ?? []);
  expect(control.flightTrace()).toEqual(view.flightTrace);
  expect(control.bytesByResourceType()).toEqual(view.bytesByResourceType);
  expect(control.getEgressMeteringStats()).toEqual(view.egressMeteringStats ?? null);
  expect(control.getLastMainDocumentStatus()).toBe(200);
}

describe("remote evidence delta streaming", () => {
  test("30 acts after a full goto stream tail deltas: >=5x fewer bytes, identical evidence", async () => {
    const deltaDaemon = new FakeDaemon("delta");
    const legacyDaemon = new FakeDaemon("legacy");
    const deltaControl = harness(deltaDaemon);
    const legacyControl = harness(legacyDaemon);
    await drive(deltaControl, 30);
    await drive(legacyControl, 30);

    expect(deltaDaemon.requests[0]?.stateCursor).toBeUndefined();
    expect(deltaDaemon.replies[0]?.stateView).toBeDefined();
    for (const [i, reply] of deltaDaemon.replies.slice(1).entries()) {
      expect(deltaDaemon.requests[i + 1]?.stateCursor).toEqual(reply.stateDelta?.base);
      expect(reply.stateDelta?.actions).toHaveLength(1);
      expect(reply.stateView).toBeUndefined();
    }
    expect(legacyDaemon.replies.every((reply) => reply.stateView && !reply.stateDelta)).toBe(true);

    const ratio = legacyDaemon.responseBytes / deltaDaemon.responseBytes;
    console.log(
      `delta: ${deltaDaemon.responseBytes} B, full: ${legacyDaemon.responseBytes} B, ratio ${ratio.toFixed(1)}x`,
    );
    expect(ratio).toBeGreaterThanOrEqual(5);
    expectParity(deltaControl, deltaDaemon);
    expectParity(legacyControl, legacyDaemon);
    expect(deltaControl.flightTrace()).toEqual(legacyControl.flightTrace());
    expect(deltaControl.networkReceipts()).toEqual(legacyControl.networkReceipts());
    expect(deltaControl.apiExchanges()).toEqual(legacyControl.apiExchanges());
  });

  test("a pre-delta daemon that rejects stateCursor is retried once without it and never sent one again", async () => {
    const daemon = new FakeDaemon("strict-legacy");
    const control = harness(daemon);
    await drive(control, 5);
    const withCursor = daemon.requests.filter((body) => body.stateCursor);
    expect(withCursor).toHaveLength(1);
    expect(daemon.requests).toHaveLength(7);
    expect(daemon.replies.every((reply) => reply.stateView && !reply.stateDelta)).toBe(true);
    expectParity(control, daemon);
  });

  test("a request without stateCursor is answered with a full stateView", async () => {
    const daemon = new FakeDaemon("delta");
    await drive(harness(daemon), 2);
    const parsed = (await daemon.handle({ op: "act", args: {} }).json()) as OpReply;
    expect(parsed.stateView?.networkReceipts).toHaveLength(daemon.receipts.length);
    expect(parsed.stateDelta).toBeUndefined();
  });

  test("a delta whose base does not match the cache is dropped and the next op resyncs a full view", async () => {
    const daemon = new FakeDaemon("delta");
    let sabotage = false;
    const control = harness(daemon, (body) => {
      if (!sabotage || !body.stateCursor) return undefined;
      sabotage = false;
      daemon.requests.push(body);
      daemon.step();
      daemon.seq += 1;
      const wrongBase = { ...body.stateCursor, networkReceipts: body.stateCursor.networkReceipts - 2 };
      return daemon.respond({
        value: daemon.actions.at(-1),
        meta: { ...control.meta, seq: daemon.seq },
        stateDelta: daemon.delta(wrongBase),
      } as OpReply);
    });
    await drive(control, 3);
    const before = control.networkReceipts();
    sabotage = true;
    await act(control);
    expect(control.networkReceipts()).toEqual(before);
    await act(control);
    expect(daemon.requests.at(-1)?.stateCursor).toBeUndefined();
    expect(daemon.replies.at(-1)?.stateView).toBeDefined();
    expectParity(control, daemon);
    await act(control);
    expect(daemon.replies.at(-1)?.stateDelta).toBeDefined();
    expectParity(control, daemon);
  });

  test("an out-of-order older reply never rewinds or corrupts the cache", async () => {
    const daemon = new FakeDaemon("delta");
    let stale: OpReply | undefined;
    let replay = false;
    const control = harness(daemon, (body) => {
      if (!replay || !stale) return undefined;
      replay = false;
      daemon.requests.push(body);
      return daemon.respond(stale);
    });
    await drive(control, 2);
    stale = daemon.replies.at(-1);
    expect(stale?.stateDelta).toBeDefined();
    await act(control);
    await act(control);
    const expected = control.flightTrace();
    replay = true;
    await act(control);
    expect(control.flightTrace()).toEqual(expected);
    await act(control);
    expectParity(control, daemon);
  });

  test("an idempotent replay carrying a delta for a different cursor is not spliced", async () => {
    const daemon = new FakeDaemon("delta");
    let cached: OpReply | undefined;
    const control = harness(daemon, (body) => {
      if (!cached) return undefined;
      daemon.requests.push(body);
      return daemon.respond(cached);
    });
    await drive(control, 2);
    const atReplay = control.flightTrace();
    const holdingCursor = daemon.requests.at(-1)?.stateCursor;
    expect(holdingCursor).toBeDefined();
    cached = {
      ...(daemon.replies.at(-1) as OpReply),
      meta: { ...control.meta, seq: daemon.seq + 1 },
      stateDelta: daemon.delta({ actions: 0, networkReceipts: 0, flightNetwork: 0, apiExchanges: 0 }),
    };
    await act(control);
    expect(control.flightTrace()).toEqual(atReplay);
    cached = undefined;
    await act(control);
    expect(daemon.requests.at(-1)?.stateCursor).toBeUndefined();
    expectParity(control, daemon);
  });

  test("egressMeteringStats updates on deltas, preserves cached stats when delta omits it, and clones defensively", async () => {
    const daemon = new FakeDaemon("delta");
    const control = harness(daemon);
    expect(control.getEgressMeteringStats()).toBeNull();

    await drive(control, 2);
    const afterTwo = control.getEgressMeteringStats();
    expect(afterTwo).toEqual(daemon.metering());
    expect(afterTwo?.totalBilledBytes).toBe(3 * (12288 + 900));

    // Mutating the returned object must not affect the cached state view.
    if (afterTwo) afterTwo.bytesByResourceType.document = 0;
    expect(control.getEgressMeteringStats()?.bytesByResourceType.document).toBe(3 * 4096);

    // If a delta omits egressMeteringStats, the prior cached stats remain intact.
    daemon.includeMetering = false;
    await act(control);
    expect(daemon.replies.at(-1)?.stateDelta?.egressMeteringStats).toBeUndefined();
    expect(control.getEgressMeteringStats()?.totalBilledBytes).toBe(3 * (12288 + 900));

    // Older daemon that never sends egressMeteringStats yields null.
    const oldDaemon = new FakeDaemon("delta");
    oldDaemon.includeMetering = false;
    const oldControl = harness(oldDaemon);
    await drive(oldControl, 2);
    expect(oldControl.getEgressMeteringStats()).toBeNull();
  });
});
