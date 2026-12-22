import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WIRE_LIMITS } from "../src/http-types.ts";
import {
  ControlAuthError,
  ControlTokenStore,
  generateScopedTokenSecret,
  hashScopedToken,
  LeaseExpiredError,
  LeaseStateMachine,
  StaleGenerationError,
} from "../src/index.ts";
import { InvalidLeaseTransitionError } from "../src/state-machine.ts";

describe("LeaseStateMachine", () => {
  test("walks full valid lifecycle and increments generation on rebind", () => {
    const now = 1_000;
    const sm = new LeaseStateMachine({
      leaseId: "lease-1",
      principalId: "tenant-a",
      deadlineMs: now + 30_000,
      nowMs: now,
    });

    expect(sm.state).toBe("pending");
    expect(sm.generation).toBe(1);

    expect(sm.transition("allocated", 1, now + 5)).toBe(1);
    expect(sm.state).toBe("allocated");

    const gen2 = sm.transition("rebinding", 1, now + 10);
    expect(gen2).toBe(2);
    expect(sm.state).toBe("rebinding");

    expect(sm.transition("ready", 2, now + 20)).toBe(2);
    expect(sm.transition("leased", 2, now + 25)).toBe(2);
    expect(sm.transition("revoked", 2, now + 30)).toBe(2);

    const receipt = sm.reap(2, "completed", "ok", 4242, now + 35);
    expect(sm.state).toBe("reaped");
    expect(receipt.idempotentReplay).toBe(false);
    expect(receipt.generation).toBe(2);
    expect(receipt.reapedPid).toBe(4242);
  });

  test("rejects stale generations fail-closed on transitions and reap", () => {
    const now = 1_000;
    const sm = new LeaseStateMachine({
      leaseId: "lease-2",
      principalId: "tenant-a",
      deadlineMs: now + 30_000,
      nowMs: now,
    });

    sm.transition("allocated", 1, now + 1);
    const gen2 = sm.transition("rebinding", 1, now + 2);
    expect(gen2).toBe(2);

    expect(() => sm.transition("ready", 1, now + 3)).toThrow(StaleGenerationError);
    expect(() => sm.revoke(1, now + 4)).toThrow(StaleGenerationError);
    expect(() => sm.reap(1, "client_ended", "ok", undefined, now + 5)).toThrow(StaleGenerationError);
    expect(sm.state).toBe("rebinding");
  });

  test("idempotent reap returns prior receipt on matching generation and rejects stale generation", () => {
    const now = 1_000;
    const sm = new LeaseStateMachine({
      leaseId: "lease-3",
      principalId: "tenant-a",
      deadlineMs: now + 30_000,
      nowMs: now,
    });

    sm.transition("allocated", 1, now + 1);
    const gen = sm.transition("rebinding", 1, now + 2);
    sm.transition("ready", gen, now + 3);
    sm.transition("leased", gen, now + 4);

    const first = sm.reap(gen, "completed", "ok", 9001, now + 10);
    const second = sm.reap(gen, "client_ended", "lease_expired", 9999, now + 20);

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.reason).toBe("completed");
    expect(second.reapedPid).toBe(9001);
    expect(() => sm.reap(1, "completed", "ok", undefined, now + 25)).toThrow(StaleGenerationError);
  });

  test("rejects illegal state jumps and expired forward transitions", () => {
    const now = 1_000;
    const sm = new LeaseStateMachine({
      leaseId: "lease-4",
      principalId: "tenant-a",
      deadlineMs: now + 50,
      nowMs: now,
    });

    expect(() => sm.transition("leased", 1, now + 1)).toThrow(InvalidLeaseTransitionError);
    expect(() => sm.transition("allocated", 1, now + 100)).toThrow(LeaseExpiredError);

    // Revoking and reaping an expired lease must still succeed.
    const receipt = sm.reap(1, "deadline_expired", "lease_expired", undefined, now + 100);
    expect(receipt.outcome).toBe("lease_expired");
    expect(sm.state).toBe("reaped");
  });
});

describe("ControlTokenStore", () => {
  test("stores only SHA-256 hashes, enforces owner/observer roles, expiry, revocation, and generation", () => {
    const store = new ControlTokenStore();
    const now = 10_000;
    const owner = store.issue({
      leaseId: "lease-sec",
      generation: 2,
      principalId: "tenant-1",
      role: "owner",
      capability: "full",
      ttlMs: 5_000,
      leaseDeadlineMs: now + 30_000,
      nowMs: now,
    });
    expect(owner.token.startsWith("pbct_")).toBe(true);
    expect(owner.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const meta = store.listMetadata("lease-sec");
    expect(JSON.stringify(meta)).not.toContain(owner.token);

    // Missing/wrong/stale/expired/revoked tokens must fail closed
    expect(() =>
      store.verify({
        leaseId: "lease-sec",
        generation: 2,
        principalId: "tenant-1",
        rawToken: undefined,
        requestedCapability: "read",
        nowMs: now + 100,
      }),
    ).toThrow(ControlAuthError);

    expect(() =>
      store.verify({
        leaseId: "lease-sec",
        generation: 2,
        principalId: "tenant-1",
        rawToken: "pbct_wrong_secret",
        requestedCapability: "read",
        nowMs: now + 100,
      }),
    ).toThrow(ControlAuthError);

    expect(() =>
      store.verify({
        leaseId: "lease-sec",
        generation: 1,
        principalId: "tenant-1",
        rawToken: owner.token,
        requestedCapability: "full",
        nowMs: now + 100,
      }),
    ).toThrow(StaleGenerationError);

    expect(() =>
      store.verify({
        leaseId: "lease-sec",
        generation: 2,
        principalId: "tenant-1",
        rawToken: owner.token,
        requestedCapability: "full",
        nowMs: now + 6_000,
      }),
    ).toThrow(ControlAuthError);

    // Observer token cannot request interact/full capability
    const observer = store.issue({
      leaseId: "lease-sec",
      generation: 2,
      principalId: "tenant-1",
      role: "observer",
      capability: "read",
      ttlMs: 5_000,
      leaseDeadlineMs: now + 30_000,
      nowMs: now,
    });
    expect(
      store.verify({
        leaseId: "lease-sec",
        generation: 2,
        principalId: "tenant-1",
        rawToken: observer.token,
        requestedCapability: "read",
        nowMs: now + 100,
      }).role,
    ).toBe("observer");
    expect(() =>
      store.verify({
        leaseId: "lease-sec",
        generation: 2,
        principalId: "tenant-1",
        rawToken: observer.token,
        requestedCapability: "interact",
        nowMs: now + 100,
      }),
    ).toThrow(ControlAuthError);

    expect(store.revokeToken("lease-sec", observer.tokenId, now + 200)).toBe(true);
    expect(() =>
      store.verify({
        leaseId: "lease-sec",
        generation: 2,
        principalId: "tenant-1",
        rawToken: observer.token,
        requestedCapability: "read",
        nowMs: now + 201,
      }),
    ).toThrow(ControlAuthError);
  });

  test("canonical scoped-token helpers hash and verify control, observer, live_view, and handoff tokens", () => {
    const scopes = ["control", "observer", "live_view", "handoff"] as const;
    const issued = scopes.map((scope) => generateScopedTokenSecret(scope));
    for (const item of issued) {
      expect(item.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(hashScopedToken(item.token)).toBe(item.tokenHash);
      expect(hashScopedToken(`${item.token}x`)).not.toBe(item.tokenHash);
    }
    expect(issued[2]!.token.startsWith("pblv_")).toBe(true);
    expect(issued[3]!.token.startsWith("pbho_")).toBe(true);
  });

  test("owner token defaults to the lease deadline while observer tokens keep the 60 s default and explicit ttlMs caps both", () => {
    const store = new ControlTokenStore();
    const now = 1_000_000;
    const deadline = now + 5 * 60_000;

    const owner = store.issue({
      leaseId: "lease-ttl",
      generation: 1,
      principalId: "tenant-1",
      role: "owner",
      leaseDeadlineMs: deadline,
      nowMs: now,
    });
    expect(owner.expiresAtMs).toBe(deadline);
    expect(
      store.verify({
        leaseId: "lease-ttl",
        generation: 1,
        principalId: "tenant-1",
        rawToken: owner.token,
        requestedCapability: "full",
        nowMs: now + 62_000,
      }).tokenId,
    ).toBe(owner.tokenId);
    expect(
      store.verify({
        leaseId: "lease-ttl",
        generation: 1,
        principalId: "tenant-1",
        rawToken: owner.token,
        requestedCapability: "full",
        nowMs: deadline,
      }).tokenId,
    ).toBe(owner.tokenId);
    expect(() =>
      store.verify({
        leaseId: "lease-ttl",
        generation: 1,
        principalId: "tenant-1",
        rawToken: owner.token,
        requestedCapability: "full",
        nowMs: deadline + 1,
      }),
    ).toThrow(ControlAuthError);

    const shortOwner = store.issue({
      leaseId: "lease-ttl",
      generation: 1,
      principalId: "tenant-1",
      role: "owner",
      ttlMs: 15_000,
      leaseDeadlineMs: deadline,
      nowMs: now,
    });
    expect(shortOwner.expiresAtMs).toBe(now + 15_000);

    const observer = store.issue({
      leaseId: "lease-ttl",
      generation: 1,
      principalId: "tenant-1",
      role: "observer",
      leaseDeadlineMs: deadline,
      nowMs: now,
    });
    expect(observer.expiresAtMs).toBe(now + 60_000);
    expect(() =>
      store.verify({
        leaseId: "lease-ttl",
        generation: 1,
        principalId: "tenant-1",
        rawToken: observer.token,
        requestedCapability: "read",
        nowMs: now + 60_001,
      }),
    ).toThrow(ControlAuthError);

    store.revokeLease("lease-ttl", now + 10_000);
    let reason: string | undefined;
    try {
      store.verify({
        leaseId: "lease-ttl",
        generation: 1,
        principalId: "tenant-1",
        rawToken: owner.token,
        requestedCapability: "full",
        nowMs: now + 10_000,
      });
    } catch (error) {
      reason = error instanceof ControlAuthError ? error.reason : undefined;
    }
    expect(reason).toBe("token_revoked");
  });
});

test("a review never outlasts an operator's session limit, and the refusal names the real maximum", () => {
  const minute = 60_000;
  const open = () => {
    const nowMs = Date.now();
    const machine = new LeaseStateMachine({
      leaseId: "l",
      principalId: "p",
      deadlineMs: nowMs + minute,
      nowMs,
    });
    return { nowMs, machine };
  };
  const limited = open();
  expect(limited.machine.extendForReview(limited.nowMs + 10 * minute, 10 * minute)).toBe(
    limited.nowMs + 10 * minute,
  );
  expect(() => limited.machine.extendForReview(limited.nowMs + 10 * minute + 1, 10 * minute)).toThrow(
    "at most 10 minutes",
  );
  const usual = open();
  const most = WIRE_LIMITS.MAX_TTL_MS + minute;
  expect(usual.machine.extendForReview(usual.nowMs + most, WIRE_LIMITS.MAX_TTL_MS)).toBe(usual.nowMs + most);
  expect(() => usual.machine.extendForReview(usual.nowMs + most + 1, WIRE_LIMITS.MAX_TTL_MS)).toThrow(
    "at most 24 hours and 1 minute",
  );
  const readme = readFileSync(join(import.meta.dir, "../../../README.md"), "utf8");
  expect(readme).toContain("up to 24 hours from when it opened, or a lower limit");
});
