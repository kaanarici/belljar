// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CdpGateway } from "@belljar/bridge";
import { type BrowserControl, type ControlIssueReply, WS_CLOSE_CODES } from "@belljar/contracts";
import { RuntimeSession } from "@belljar/runtime";
import { DaemonAuthStore } from "../src/auth.ts";
import { DaemonJournal } from "../src/journal.ts";
import { LeaseAccess } from "../src/lease-access.ts";
import { type DaemonHostBackend, LeaseContext, type ManagedLease } from "../src/lease-model.ts";
import { LeaseOpLane } from "../src/ops.ts";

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
