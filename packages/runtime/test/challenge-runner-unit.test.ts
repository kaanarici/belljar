// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome unit tests for runChallengeHandler (ChallengeSolver, lifecycle events, verification, human fallback).
import { describe, expect, test } from "bun:test";
import { attachSnapshotHelpers, type HandoffDetection, type PageSnapshot } from "@belljar/contracts";
import type { ChallengeEvent, ChallengeSolveContext, ChallengeSolver } from "@belljar/contracts/stealth";
import { type ChallengeRunnerOps, runChallengeHandler } from "../src/index.ts";

const CHALLENGE_URL = "https://target.example/login?token=super-secret-value&step=2#frag";
const REDACTED_URL = "https://target.example/login";

function challengeDetection(needed = true, overrides: Partial<HandoffDetection> = {}): HandoffDetection {
  return needed
    ? {
        needed: true,
        kind: "cloudflare_challenge",
        reason: "interactive_challenge",
        signal: "cf_turnstile",
        url: CHALLENGE_URL,
        ...overrides,
      }
    : { needed: false, url: CHALLENGE_URL, ...overrides };
}

function fakeSnapshot(): PageSnapshot {
  return attachSnapshotHelpers({
    snapshotId: 1,
    url: REDACTED_URL,
    title: "Challenge",
    tree: "",
    nodes: {},
    nodeCount: 0,
    interactiveCount: 0,
    diffMode: "full",
    estimatedTokens: 0,
    savedTokens: 0,
    webMcpTools: [],
    snapshotMs: 1,
    capturedAtMs: Date.now(),
  });
}

function createFakeOps(
  detections: Array<HandoffDetection | Error>,
  extra: Partial<ChallengeRunnerOps> = {},
): {
  ops: ChallengeRunnerOps;
  humanCalls: number;
  detectCalls: number;
} {
  let detectIdx = 0;
  const state = { humanCalls: 0, detectCalls: 0 };
  const ops: ChallengeRunnerOps = {
    leaseId: "lease-test-1",
    postSolveSettleMs: 0,
    detect: async () => {
      state.detectCalls += 1;
      const item = detections[Math.min(detectIdx, detections.length - 1)] ?? challengeDetection(false);
      detectIdx += 1;
      if (item instanceof Error) throw item;
      return item;
    },
    snapshot: async () => fakeSnapshot(),
    screenshot: async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }),
    evalIsolated: async <T = unknown>() => ({ ok: true }) as T,
    withHumanControl: async (review) => {
      state.humanCalls += 1;
      return review({ url: "http://127.0.0.1:9999/live#tok", expiresAtMs: Date.now() + 60_000 });
    },
    ...extra,
  };
  return {
    ops,
    get humanCalls() {
      return state.humanCalls;
    },
    get detectCalls() {
      return state.detectCalls;
    },
  };
}

describe("runChallengeHandler", () => {
  test("returns none and emits zero events when no challenge is detected", async () => {
    const fake = createFakeOps([challengeDetection(false)]);
    const observed: ChallengeEvent[] = [];
    const res = await runChallengeHandler(fake.ops, { onEvent: (ev) => observed.push(ev) });
    expect(res).toMatchObject({ detected: false, resolved: true, outcome: "none", events: [] });
    expect(observed).toHaveLength(0);
    expect(fake.humanCalls).toBe(0);
  });

  test("adapter solve + confirmed clear emits detected -> solving_started -> solved with redacted URL & context", async () => {
    const fake = createFakeOps([challengeDetection(true), challengeDetection(false)]);
    const observed: ChallengeEvent[] = [];
    let leakedCtx: ChallengeSolveContext | undefined;
    const solver: ChallengeSolver = {
      name: "acme-solver",
      solve: async (ctx) => {
        leakedCtx = ctx;
        expect(ctx.url).toBe(REDACTED_URL);
        expect(ctx.detection.url).toBe(REDACTED_URL);
        expect(ctx.kind).toBe("cloudflare_challenge");
        expect(ctx.reason).toBe("interactive_challenge");
        expect(ctx.signal).toBe("cf_turnstile");
        expect(await ctx.snapshot()).toMatchObject({ snapshotId: 1 });
        expect((await ctx.screenshot()).mimeType).toBe("image/png");
        expect(await ctx.evalIsolated("1+1")).toEqual({ ok: true });
        return { status: "solved", detail: "token_injected" };
      },
    };
    const res = await runChallengeHandler(fake.ops, { solver, onEvent: (ev) => observed.push(ev) });
    expect(res.detected).toBe(true);
    expect(res.resolved).toBe(true);
    expect(res.outcome).toBe("solved_by_adapter");
    expect(res.solverName).toBe("acme-solver");
    expect(res.detail).toBe("token_injected");
    expect(res.events.map((e) => e.stage)).toEqual([
      "challenge.detected",
      "challenge.solving_started",
      "challenge.solved",
    ]);
    expect(observed).toEqual([...res.events]);
    for (const ev of res.events) {
      expect(ev.url).toBe(REDACTED_URL);
      expect(ev.url).not.toContain("super-secret-value");
      expect(ev.leaseId).toBe("lease-test-1");
      expect(ev.eventId.length).toBeGreaterThan(0);
    }
    // Page access is revoked on EVERY solver exit, not just timeout
    expect(leakedCtx?.abortSignal.aborted).toBe(true);
    expect(() => leakedCtx?.evalIsolated("document.cookie")).toThrow("challenge_solver_finished");
    expect(() => leakedCtx?.snapshot()).toThrow("challenge_solver_finished");
    expect(() => leakedCtx?.screenshot()).toThrow("challenge_solver_finished");
    expect(fake.detectCalls).toBe(2);
    expect(fake.humanCalls).toBe(0);
  });

  test("never invokes solver on auth_required, security_block, or rate_limited detections", async () => {
    for (const detection of [
      challengeDetection(true, { kind: "auth_required", reason: "auth_required" }),
      challengeDetection(true, { kind: "http_security_block", reason: "security_block" }),
      challengeDetection(true, { kind: "rate_limited", reason: "security_block" }),
    ]) {
      const fake = createFakeOps([detection]);
      let invoked = false;
      const res = await runChallengeHandler(fake.ops, {
        solver: {
          name: "should-not-run",
          canHandle: () => {
            invoked = true;
            return true;
          },
          solve: async () => {
            invoked = true;
            return { status: "solved" };
          },
        },
      });
      expect(invoked).toBe(false);
      expect(res.outcome).toBe("unsolved");
      expect(res.events.map((e) => e.stage)).toEqual(["challenge.detected", "challenge.handoff_required"]);
    }
  });

  test("rejects lying adapter when post-solve detect() still reports a challenge and falls back to human", async () => {
    const fake = createFakeOps([
      challengeDetection(true),
      challengeDetection(true),
      challengeDetection(false),
    ]);
    const solver: ChallengeSolver = {
      name: "liar-solver",
      solve: async () => ({ status: "solved", detail: "pretend" }),
    };
    const res = await runChallengeHandler(fake.ops, {
      solver,
      onHumanHandoff: async () => "resume",
    });
    expect(res.events.map((e) => e.stage)).toEqual([
      "challenge.detected",
      "challenge.solving_started",
      "challenge.failed",
      "challenge.handoff_required",
      "challenge.solved",
    ]);
    expect(res.events[2]?.detail).toBe("solver_claimed_solved_but_challenge_persists");
    expect(res.events[4]?.detail).toBe("resolved_by_human");
    expect(fake.humanCalls).toBe(1);
    expect(res.outcome).toBe("resolved_by_human");
    expect(res.resolved).toBe(true);
  });

  test("post-solve settle tolerates transient navigation errors before clearing", async () => {
    const fake = createFakeOps(
      [challengeDetection(true), new Error("Execution context was destroyed"), challengeDetection(false)],
      { postSolveSettleMs: 10 },
    );
    const res = await runChallengeHandler(fake.ops, {
      solver: { name: "nav-solver", solve: async () => ({ status: "solved" }) },
    });
    expect(res.outcome).toBe("solved_by_adapter");
    expect(res.resolved).toBe(true);
  });

  test("adapter fallback_to_human, throw, timeout (revoking late eval), human persist & withHumanControl error", async () => {
    const fallbackFake = createFakeOps([challengeDetection(true), challengeDetection(false)]);
    const fallbackRes = await runChallengeHandler(fallbackFake.ops, {
      solver: { name: "fb", solve: async () => ({ status: "fallback_to_human", detail: "unsupported" }) },
      onHumanHandoff: async () => "resume",
    });
    expect(fallbackRes.outcome).toBe("resolved_by_human");
    expect(fallbackRes.events.map((e) => e.stage)).toEqual([
      "challenge.detected",
      "challenge.solving_started",
      "challenge.failed",
      "challenge.handoff_required",
      "challenge.solved",
    ]);

    const throwFake = createFakeOps([challengeDetection(true)]);
    const throwRes = await runChallengeHandler(throwFake.ops, {
      solver: {
        name: "boom",
        solve: async () => {
          throw new Error("failed calling https://u:p@api.example/solve?key=secret_123");
        },
      },
      onHumanHandoff: async () => "cancel",
    });
    expect(throwRes.outcome).toBe("cancelled");
    expect(throwRes.resolved).toBe(false);
    expect(throwRes.events[2]?.detail).not.toContain("secret_123");
    expect(throwRes.events[2]?.detail).not.toContain("u:p@");
    expect(throwRes.events.at(-1)?.stage).toBe("challenge.failed");
    expect(throwRes.events.at(-1)?.detail).toBe("human_handoff_cancelled");

    // Timeout aborts context and revokes post-timeout evalIsolated; human resuming without clearing emits challenge.failed
    let timedOutCtx: ChallengeSolveContext | undefined;
    const timeoutFake = createFakeOps([challengeDetection(true), challengeDetection(true)]);
    const timeoutRes = await runChallengeHandler(timeoutFake.ops, {
      timeoutMs: 1_000,
      solver: {
        name: "slow",
        solve: (ctx) => {
          timedOutCtx = ctx;
          return new Promise(() => {});
        },
      },
      onHumanHandoff: async () => "resume",
    });
    expect(timeoutRes.outcome).toBe("unsolved");
    expect(timeoutRes.resolved).toBe(false);
    expect(timeoutRes.events[2]?.detail).toBe("challenge_solver_timeout");
    expect(timeoutRes.events.at(-1)).toMatchObject({
      stage: "challenge.failed",
      detail: "human_resumed_but_challenge_persists",
    });
    expect(() => timedOutCtx?.evalIsolated("1+1")).toThrow("challenge_solver_timeout");

    // withHumanControl throwing returns events instead of discarding them
    const errFake = createFakeOps([challengeDetection(true)], {
      withHumanControl: async () => {
        throw new Error("controller_busy");
      },
    });
    const errRes = await runChallengeHandler(errFake.ops, {
      onHumanHandoff: async () => "resume",
    });
    expect(errRes.outcome).toBe("unsolved");
    expect(errRes.events.map((e) => e.stage)).toEqual([
      "challenge.detected",
      "challenge.handoff_required",
      "challenge.failed",
    ]);
    expect(errRes.events[2]?.detail).toBe("controller_busy");
  });

  test("canHandle returning false skips solving_started and proceeds directly to handoff_required", async () => {
    const fake = createFakeOps([challengeDetection(true)]);
    let solveCalled = false;
    const solver: ChallengeSolver = {
      name: "selective",
      canHandle: () => false,
      solve: async () => {
        solveCalled = true;
        return { status: "solved" };
      },
    };
    const res = await runChallengeHandler(fake.ops, { solver });
    expect(solveCalled).toBe(false);
    expect(res.outcome).toBe("unsolved");
    expect(res.events.map((e) => e.stage)).toEqual(["challenge.detected", "challenge.handoff_required"]);
  });

  test("canHandle throwing emits challenge.failed and proceeds to handoff_required", async () => {
    const fake = createFakeOps([challengeDetection(true)]);
    const solver: ChallengeSolver = {
      name: "bad-filter",
      canHandle: () => {
        throw new Error("filter_crashed");
      },
      solve: async () => ({ status: "solved" }),
    };
    const res = await runChallengeHandler(fake.ops, { solver });
    expect(res.events.map((e) => e.stage)).toEqual([
      "challenge.detected",
      "challenge.failed",
      "challenge.handoff_required",
    ]);
    expect(res.events[1]?.detail).toBe("filter_crashed");
  });

  test("observer onEvent throwing does not break challenge resolution", async () => {
    const fake = createFakeOps([challengeDetection(true), challengeDetection(false)]);
    const res = await runChallengeHandler(fake.ops, {
      solver: { name: "ok-solver", solve: async () => ({ status: "solved" }) },
      onEvent: () => {
        throw new Error("observer_broken");
      },
    });
    expect(res.resolved).toBe(true);
    expect(res.outcome).toBe("solved_by_adapter");
    expect(res.events).toHaveLength(3);
  });
});
