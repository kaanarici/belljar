// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CdpGateway } from "@belljar/bridge";
import {
  type BrowserControl,
  type CapturedApiExchange,
  type ControlIssueReply,
  createEmptyResourceByteMap,
  type FlightTrace,
  type NetworkReceipt,
  WIRE_LIMITS,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import { WriterGate } from "@belljar/engine/internal";
import { RuntimeSession } from "@belljar/runtime";
import { DaemonAuthStore } from "../src/auth.ts";
import { DaemonJournal } from "../src/journal.ts";
import { LeaseAccess } from "../src/lease-access.ts";
import { type DaemonHostBackend, LeaseContext, type ManagedLease } from "../src/lease-model.ts";
import { buildBoundedStateView, LeaseOpLane } from "../src/ops.ts";

function createTestLeaseHarness() {
  const removedLiveViewerGrants: string[] = [];
  const control = {
    leaseId: "lease-1",
    generation: 1,
    role: "owner",
    capability: "full",
  } as unknown as BrowserControl;
  const runtime = new RuntimeSession(control);
  const origRemoveLiveViewers = runtime.removeLiveViewers.bind(runtime);
  runtime.removeLiveViewers = (grantId?: string) => {
    if (grantId) removedLiveViewerGrants.push(grantId);
    origRemoveLiveViewers(grantId);
  };

  const auth = new DaemonAuthStore({
    apiKeys: [{ keyId: "k1", key: "secret-key-1", principalId: "principal-1", capabilityCeiling: "full" }],
  });
  const journal = new DaemonJournal({ bootId: "boot-1" });
  const backend = {
    status: () => ({ generation: 1, state: "ready" }),
  } as unknown as DaemonHostBackend;
  const ctx = new LeaseContext(backend, auth, journal, "boot-1");
  const access = new LeaseAccess(ctx, undefined);

  const now = Date.now();
  const leaseDeadlineMs = now + 3_600_000;
  const sessionGrantWire = auth.issueGrant({
    leaseId: "lease-1",
    generation: 1,
    principalId: "principal-1",
    scope: "session",
    capability: "full",
    expiresAtMs: leaseDeadlineMs,
    creatorKeyId: "k1",
    creatorKeyVersion: 1,
  });
  const sessionGrant = auth.getGrant(sessionGrantWire.grantId)!;

  const managed: ManagedLease = {
    leaseId: "lease-1",
    principalId: "principal-1",
    credentialId: "k1",
    creatorKeyVersion: 1,
    capabilityCeiling: "full",
    maxTtlMs: 30 * 60_000,
    reviews: new Map(),
    acquired: {
      ok: true,
      leaseId: "lease-1",
      requestId: "req-1",
      principalId: "principal-1",
      generation: 1,
      state: "pending",
      acquiredAtMs: now,
      deadlineMs: leaseDeadlineMs,
    },
    readyLease: {
      leaseId: "lease-1",
      requestId: "req-1",
      principalId: "principal-1",
      generation: 1,
      state: "ready",
      acquiredAtMs: now,
      readyAtMs: now,
      deadlineMs: leaseDeadlineMs,
      controlTokenHash: "",
    },
    control,
    runtime,
    attachedSessionGrantId: sessionGrant.grantId,
    attachedCapability: "full",
    renderProfile: { mode: "headless-new" },
    issuedByIdempotency: new Map(),
    cdpGateways: new Map(),
    cdpGatewayInFlight: new Map(),
    liveViewFps: new Map(),
    opLane: new LeaseOpLane(),
    waiters: new Set(),
    readySettled: true,
    state: { kind: "active" },
  };
  ctx.leases.set(managed.leaseId, managed);

  const makeMockGateway = () => {
    const closes: Array<{ code: number; reason: string }> = [];
    let closed = false;
    const gw = {
      leaseId: "lease-1",
      generation: 1,
      role: "observer",
      get isClosed() {
        return closed;
      },
      close(code = 1000, reason = "") {
        closed = true;
        closes.push({ code, reason });
      },
    } as unknown as CdpGateway;
    return { gw, closes };
  };

  return {
    auth,
    ctx,
    access,
    managed,
    sessionGrant,
    removedLiveViewerGrants,
    makeMockGateway,
    cleanup: () => journal.close(),
  };
}

describe("daemon per-grant map pruning", () => {
  test("short-TTL live-view and CDP grants leave zero stale entries after expiry and compaction", async () => {
    const h = createTestLeaseHarness();
    try {
      const issuedLive: ControlIssueReply[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await h.access.handleControl({
          leaseId: "lease-1",
          generation: 1,
          grant: h.sessionGrant,
          idempotencyKey: `idem-lv-${i}`,
          publicOrigin: "http://127.0.0.1:8790",
          request: { op: "issue", scope: "live_view", mode: "watch", fps: 10 + i, ttlMs: 25 },
        });
        expect(res.status).toBe(201);
        if (res.status === 201) issuedLive.push(res.reply);
      }

      const cdpRes = await h.access.handleControl({
        leaseId: "lease-1",
        generation: 1,
        grant: h.sessionGrant,
        idempotencyKey: "idem-cdp-1",
        publicOrigin: "http://127.0.0.1:8790",
        request: { op: "issue", scope: "cdp_observer", ttlMs: 25 },
      });
      expect(cdpRes.status).toBe(201);
      if (cdpRes.status !== 201) throw new Error("expected 201");
      const cdpGrantId = cdpRes.reply.grant.grantId;

      const mockGw = h.makeMockGateway();
      h.managed.cdpGateways.set(cdpGrantId, mockGw.gw);

      const inFlightDeferred = Promise.withResolvers<CdpGateway>();
      const inFlightGw = h.makeMockGateway();
      const cdpInFlightRes = await h.access.handleControl({
        leaseId: "lease-1",
        generation: 1,
        grant: h.sessionGrant,
        idempotencyKey: "idem-cdp-2",
        publicOrigin: "http://127.0.0.1:8790",
        request: { op: "issue", scope: "cdp_owner", ttlMs: 25 },
      });
      if (cdpInFlightRes.status !== 201) throw new Error("expected 201");
      const inFlightGrantId = cdpInFlightRes.reply.grant.grantId;
      h.managed.cdpGatewayInFlight.set(inFlightGrantId, inFlightDeferred.promise);

      expect(h.managed.liveViewFps.size).toBe(3);
      expect(h.managed.cdpGateways.size).toBe(1);
      expect(h.managed.cdpGatewayInFlight.size).toBe(1);
      expect(h.managed.issuedByIdempotency.size).toBe(5);
      // 1 session grant + 3 live-view + 2 CDP = 6
      expect(h.auth.grantCount).toBe(6);

      // Let short-TTL grants expire
      await new Promise((r) => setTimeout(r, 40));

      // Compaction evicts all 5 expired grants and clears every per-grant map on the lease
      const compacted = h.auth.compactExpired();
      expect(compacted).toBe(5);
      expect(h.auth.grantCount).toBe(1); // only long-lived session grant remains
      expect(h.managed.liveViewFps.size).toBe(0);
      expect(h.managed.cdpGateways.size).toBe(0);
      expect(h.managed.cdpGatewayInFlight.size).toBe(0);
      expect(h.managed.issuedByIdempotency.size).toBe(0);
      expect(mockGw.closes).toEqual([{ code: WS_CLOSE_CODES.LEASE_ENDED, reason: "grant_expired" }]);
      for (const lv of issuedLive) {
        expect(h.removedLiveViewerGrants).toContain(lv.grant.grantId);
      }

      // If the in-flight gateway resolves after eviction, it is immediately closed and never retained
      inFlightDeferred.resolve(inFlightGw.gw);
      await Promise.resolve();
      expect(inFlightGw.closes).toEqual([{ code: WS_CLOSE_CODES.LEASE_ENDED, reason: "grant_expired" }]);
      expect(h.managed.cdpGateways.size).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("opportunistic pruning on new issue cleans expired entries even before compactExpired", async () => {
    const h = createTestLeaseHarness();
    try {
      const first = await h.access.handleControl({
        leaseId: "lease-1",
        generation: 1,
        grant: h.sessionGrant,
        publicOrigin: "http://127.0.0.1:8790",
        request: { op: "issue", scope: "live_view", mode: "watch", fps: 12, ttlMs: 20 },
      });
      if (first.status !== 201) throw new Error("expected 201");
      expect(h.managed.liveViewFps.size).toBe(1);

      await new Promise((r) => setTimeout(r, 35));

      const second = await h.access.handleControl({
        leaseId: "lease-1",
        generation: 1,
        grant: h.sessionGrant,
        publicOrigin: "http://127.0.0.1:8790",
        request: { op: "issue", scope: "live_view", mode: "watch", fps: 24, ttlMs: 60_000 },
      });
      if (second.status !== 201) throw new Error("expected 201");
      expect(h.managed.liveViewFps.size).toBe(1);
      expect(h.managed.liveViewFps.has(first.reply.grant.grantId)).toBe(false);
      expect(h.managed.liveViewFps.get(second.reply.grant.grantId)).toBe(24);
    } finally {
      h.cleanup();
    }
  });

  test("revoking grants immediately clears live maps, prevents idempotency resurrection, and compacts cleanly", async () => {
    const h = createTestLeaseHarness();
    try {
      const lvRes = await h.access.handleControl({
        leaseId: "lease-1",
        generation: 1,
        grant: h.sessionGrant,
        idempotencyKey: "idem-rev-lv",
        publicOrigin: "http://127.0.0.1:8790",
        request: { op: "issue", scope: "live_view", mode: "interactive", fps: 15, ttlMs: 60_000 },
      });
      if (lvRes.status !== 201) throw new Error("expected 201");
      const lvGrantId = lvRes.reply.grant.grantId;

      const cdpRes = await h.access.handleControl({
        leaseId: "lease-1",
        generation: 1,
        grant: h.sessionGrant,
        idempotencyKey: "idem-rev-cdp",
        publicOrigin: "http://127.0.0.1:8790",
        request: { op: "issue", scope: "cdp_observer", ttlMs: 60_000 },
      });
      if (cdpRes.status !== 201) throw new Error("expected 201");
      const cdpGrantId = cdpRes.reply.grant.grantId;
      const mockGw = h.makeMockGateway();
      h.managed.cdpGateways.set(cdpGrantId, mockGw.gw);

      // Revoke live-view via handleControl
      const revLv = await h.access.handleControl({
        leaseId: "lease-1",
        generation: 1,
        grant: h.sessionGrant,
        publicOrigin: "http://127.0.0.1:8790",
        request: { op: "revoke", grantId: lvGrantId },
      });
      expect(revLv.status).toBe(204);
      expect(h.managed.liveViewFps.size).toBe(0);
      expect(h.removedLiveViewerGrants).toContain(lvGrantId);

      // Replaying the revoked grant's idempotency key before compaction must reject with 403 grant_revoked
      await expect(
        h.access.handleControl({
          leaseId: "lease-1",
          generation: 1,
          grant: h.sessionGrant,
          idempotencyKey: "idem-rev-lv",
          publicOrigin: "http://127.0.0.1:8790",
          request: { op: "issue", scope: "live_view", mode: "interactive", fps: 15, ttlMs: 60_000 },
        }),
      ).rejects.toMatchObject({ status: 403, reason: "grant_revoked" });

      // Revoke CDP directly via auth.revokeGrant -> LeaseContext eviction listener cleans gateway immediately
      expect(h.auth.revokeGrant("lease-1", cdpGrantId)).toBe(true);
      expect(h.managed.cdpGateways.size).toBe(0);
      expect(mockGw.closes).toEqual([{ code: WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason: "grant_revoked" }]);

      // Compaction removes both revoked grants and clears issuedByIdempotency
      expect(h.auth.compactExpired()).toBe(2);
      expect(h.auth.grantCount).toBe(1);
      expect(h.managed.issuedByIdempotency.size).toBe(0);

      // Revoking all lease grants + compacting leaves zero entries across both auth store and lease maps
      expect(h.auth.revokeLeaseGrants("lease-1")).toBe(1);
      expect(h.auth.compactExpired()).toBe(1);
      expect(h.auth.grantCount).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

function createLargeEvidenceRuntime() {
  const bytesByResourceType = createEmptyResourceByteMap();
  bytesByResourceType.fetch = 3 * 1024 * 1024;

  const makeReceipt = (requestId: string, startedAtMs: number, padBytes: number): NetworkReceipt => ({
    requestId,
    leaseId: "lease-bounded",
    generation: 1,
    method: "GET",
    url: `https://shop.test/items/${requestId}`,
    origin: "https://shop.test",
    host: "shop.test",
    resourceType: "fetch",
    status: 200,
    allowed: true,
    bytesSent: 128,
    bytesReceived: padBytes,
    startedAtMs,
    durationMs: 12,
    requestHeaders: {},
    responseHeaders: padBytes > 0 ? { "x-pad": "r".repeat(padBytes) } : {},
  });

  const makeExchange = (requestId: string, capturedAtMs: number, padBytes: number): CapturedApiExchange => ({
    requestId,
    method: "GET",
    url: `https://shop.test/api/${requestId}`,
    origin: "https://shop.test",
    pathname: `/api/${requestId}`,
    queryParams: {},
    status: 200,
    contentType: "application/json",
    requestHeaders: {},
    responseHeaders: {},
    responseBody: padBytes > 0 ? { pad: "a".repeat(padBytes) } : { ok: true, id: requestId },
    responseBytes: Math.max(32, padBytes),
    durationMs: 15,
    authRequired: false,
    capturedAtMs,
  });

  const receipts: NetworkReceipt[] = [];
  const exchanges: CapturedApiExchange[] = [];
  for (let i = 0; i < 120; i++) {
    receipts.push(makeReceipt(`req-old-${i}`, 1_000 + i * 10, 8 * 1024));
    exchanges.push(makeExchange(`api-old-${i}`, 1_000 + i * 10, 8 * 1024));
  }
  // Oversized 1 MiB items even with higher timestamps must be skipped so smaller newest items still fit.
  receipts.push(makeReceipt("req-oversized", 200_000, 1024 * 1024));
  exchanges.push(makeExchange("api-oversized", 200_000, 1024 * 1024));
  // Compact newest items that must be retained.
  receipts.push(makeReceipt("req-newest", 100_000, 0));
  exchanges.push(makeExchange("api-newest", 100_001, 0));

  const trace: FlightTrace = {
    leaseId: "lease-bounded",
    generation: 1,
    principalId: "principal-1",
    startedAtMs: 1_000,
    actions: [],
    network: receipts,
    bytesByResourceType,
    terminalOutcome: "ok",
  };

  let gotoCalls = 0;
  const runtime = {
    latestSnapshotId: 7,
    humanInteractionSeq: 0,
    isNetworkDomainEnabled: true,
    control: {
      getLastMainDocumentStatus: () => 200,
      networkReceipts: () => receipts,
      bytesByResourceType: () => bytesByResourceType,
      flightTrace: () => trace,
    },
    apiExchanges: () => exchanges,
    writers: new WriterGate(),
    handoff: () => ({
      state: "active" as const,
      events: () => [],
    }),
    goto: async (url: string) => {
      gotoCalls += 1;
      return {
        url,
        status: 200,
        receipt: {
          actionId: `act-goto-${gotoCalls}`,
          leaseId: "lease-bounded",
          generation: 1,
          op: "goto" as const,
          url,
          startedAtMs: 100_005,
          endedAtMs: 100_020,
          durationMs: 15,
          outcome: "ok" as const,
          effect: "confirmed" as const,
        },
      };
    },
  } as unknown as RuntimeSession;

  const rawBytes = Buffer.byteLength(
    JSON.stringify({ networkReceipts: receipts, apiExchanges: exchanges }),
    "utf8",
  );
  return { runtime, receipts, exchanges, rawBytes, getGotoCalls: () => gotoCalls };
}

describe("daemon bounded ControlStateView and LeaseOpLane inline evidence", () => {
  test("buildBoundedStateView caps JSON size, marks truncated, skips oversized items, and retains newest evidence", () => {
    const { runtime, receipts, exchanges, rawBytes } = createLargeEvidenceRuntime();
    // Raw accumulated receipts + exchanges exceed 3 MiB.
    expect(rawBytes).toBeGreaterThan(3 * 1024 * 1024);

    const budget = 32 * 1024;
    const view = buildBoundedStateView(runtime, budget);
    const encodedBytes = Buffer.byteLength(JSON.stringify(view), "utf8");

    expect(encodedBytes).toBeLessThanOrEqual(budget);
    expect(view.truncated).toBe(true);
    expect(view.lastMainDocumentStatus).toBe(200);

    // Oversized 1 MiB entries are skipped rather than blowing the budget or halting retention.
    expect(view.networkReceipts.some((r) => r.requestId === "req-oversized")).toBe(false);
    expect(view.flightTrace.network.some((r) => r.requestId === "req-oversized")).toBe(false);
    expect(view.apiExchanges?.some((e) => e.requestId === "api-oversized")).toBe(false);

    // Newest fitting receipt and newest fitting API exchange are retained.
    expect(view.networkReceipts.some((r) => r.requestId === "req-newest")).toBe(true);
    expect(view.flightTrace.network.some((r) => r.requestId === "req-newest")).toBe(true);
    expect(view.apiExchanges?.some((e) => e.requestId === "api-newest")).toBe(true);

    // Older evidence was trimmed to fit the 32 KiB cap.
    expect(view.networkReceipts.length).toBeLessThan(receipts.length);
    expect(view.apiExchanges?.length ?? 0).toBeLessThan(exchanges.length);
  });

  test("LeaseOpLane goto succeeds cleanly with large accumulated evidence and attaches bounded stateView in 1 op", async () => {
    // 1. Tight maxOutputBytes (64 KiB) with > 3 MiB accumulated evidence never throws 413 payload_too_large.
    const tightCap = 64 * 1024;
    const tightFixture = createLargeEvidenceRuntime();
    const tightLane = new LeaseOpLane({ maxOutputBytes: tightCap });
    const tightReply = await tightLane.dispatch({
      runtime: tightFixture.runtime,
      generation: 1,
      grantId: "grant-1",
      capability: "full",
      request: { op: "goto", args: { url: "https://shop.test/checkout" } },
      assertAuthorized: () => {},
    });

    expect(tightFixture.getGotoCalls()).toBe(1);
    expect(tightReply.stateView).toBeDefined();
    expect(tightReply.stateView?.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(tightReply), "utf8")).toBeLessThanOrEqual(tightCap);
    expect(tightReply.stateView?.networkReceipts.some((r) => r.requestId === "req-newest")).toBe(true);
    expect(tightReply.stateView?.networkReceipts.some((r) => r.requestId === "req-oversized")).toBe(false);
    expect(tightReply.stateView?.apiExchanges?.some((e) => e.requestId === "api-newest")).toBe(true);
    expect(tightReply.stateView?.apiExchanges?.some((e) => e.requestId === "api-oversized")).toBe(false);

    // 2. Default LeaseOpLane also bounds inline stateView to <= 2 MiB in a single op.
    const defaultFixture = createLargeEvidenceRuntime();
    const defaultLane = new LeaseOpLane();
    const defaultReply = await defaultLane.dispatch({
      runtime: defaultFixture.runtime,
      generation: 1,
      grantId: "grant-1",
      capability: "full",
      request: { op: "goto", args: { url: "https://shop.test/orders" } },
      assertAuthorized: () => {},
    });

    expect(defaultFixture.getGotoCalls()).toBe(1);
    expect(defaultReply.stateView).toBeDefined();
    expect(defaultReply.stateView?.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(defaultReply.stateView), "utf8")).toBeLessThanOrEqual(
      2 * 1024 * 1024,
    );
    expect(Buffer.byteLength(JSON.stringify(defaultReply), "utf8")).toBeLessThanOrEqual(
      WIRE_LIMITS.MAX_JSON_OUTPUT_BYTES,
    );
    expect(defaultReply.stateView?.networkReceipts.some((r) => r.requestId === "req-newest")).toBe(true);
    expect(defaultReply.stateView?.apiExchanges?.some((e) => e.requestId === "api-newest")).toBe(true);
  });
});
