// SPDX-License-Identifier: Apache-2.0
// Opt-in pluggable ChallengeSolver runner with post-solve verification, typed lifecycle events, and human handoff.
import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type { HandoffDetection, PageSnapshot } from "@belljar/contracts";
import {
  type ChallengeEvent,
  type ChallengeLifecycleStage,
  type ChallengeLiveViewOptions,
  type ChallengeSolveContext,
  type ChallengeSolver,
  DEFAULT_CHALLENGE_TIMEOUT_MS,
  type HandleChallengeOptions,
  type HandleChallengeResult,
  MAX_CHALLENGE_TIMEOUT_MS,
  MIN_CHALLENGE_TIMEOUT_MS,
  redactChallengeText,
  redactChallengeUrl,
  sanitizeChallengeSolverName,
} from "@belljar/contracts/stealth";

const log = debuglog("belljar");
const DEFAULT_SETTLE_INTERVAL_MS = 100;
const POST_SOLVE_MAX_RETRIES = 3;

export interface ChallengeRunnerOps {
  readonly leaseId?: string;
  readonly postSolveSettleMs?: number;
  detect: () => Promise<HandoffDetection>;
  snapshot: () => Promise<PageSnapshot>;
  screenshot: () => Promise<{ readonly data: Uint8Array; readonly mimeType: string }>;
  evalIsolated: <T = unknown>(expression: string) => Promise<T>;
  withHumanControl: (
    review: (view: { readonly url: string; readonly expiresAtMs: number }) => Promise<"resume" | "cancel">,
    options?: ChallengeLiveViewOptions,
  ) => Promise<"resume" | "cancel">;
}

type EmitFn = (
  stage: ChallengeLifecycleStage,
  extra?: { solverName?: string; durationMs?: number; detail?: string },
) => void;

const clampTimeoutMs = (raw?: number): number => {
  const value = raw !== undefined && Number.isFinite(raw) ? raw : DEFAULT_CHALLENGE_TIMEOUT_MS;
  return Math.max(MIN_CHALLENGE_TIMEOUT_MS, Math.min(MAX_CHALLENGE_TIMEOUT_MS, Math.floor(value)));
};

const errorDetail = (error: unknown): string =>
  redactChallengeText(error instanceof Error ? error.message : String(error));

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

async function verifyChallengeCleared(
  ops: ChallengeRunnerOps,
  deadlineMs: number,
): Promise<{ cleared: boolean; after?: HandoffDetection; error?: string }> {
  const settleMs = Math.max(0, ops.postSolveSettleMs ?? DEFAULT_SETTLE_INTERVAL_MS);
  const attempts = settleMs === 0 ? 1 : POST_SOLVE_MAX_RETRIES + 1;
  let lastAfter: HandoffDetection | undefined;
  let lastErr: string | undefined;
  for (let i = 0; i < attempts; i++) {
    try {
      const after = await ops.detect();
      lastAfter = after;
      lastErr = undefined;
      if (!after.needed) return { cleared: true, after };
    } catch (error) {
      lastErr = errorDetail(error);
    }
    const remaining = deadlineMs - Date.now();
    if (i + 1 >= attempts || remaining <= 0 || settleMs === 0) break;
    await sleep(Math.min(settleMs, remaining));
  }
  return {
    cleared: false,
    ...(lastAfter ? { after: lastAfter } : {}),
    ...(lastErr ? { error: lastErr } : {}),
  };
}

async function invokeSolver(
  ops: ChallengeRunnerOps,
  redactedDetection: HandoffDetection,
  solver: ChallengeSolver,
  timeoutRaw: number | undefined,
  emit: EmitFn,
): Promise<{
  solved: boolean;
  afterDetection?: HandoffDetection;
  solverName?: string;
  detail?: string;
}> {
  const solverName = sanitizeChallengeSolverName(solver.name) || "unnamed-solver";
  if (solver.canHandle) {
    try {
      if (!solver.canHandle(redactedDetection)) return { solved: false };
    } catch (error) {
      const detail = errorDetail(error);
      emit("challenge.failed", { solverName, detail });
      return { solved: false, solverName, detail };
    }
  }

  const timeoutMs = clampTimeoutMs(timeoutRaw);
  const startedAt = Date.now();
  const deadlineMs = startedAt + timeoutMs;
  emit("challenge.solving_started", { solverName });

  const abortController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const assertActive = (): void => {
    if (abortController.signal.aborted) {
      throw abortController.signal.reason instanceof Error
        ? abortController.signal.reason
        : new Error("challenge_solver_aborted");
    }
  };
  const guarded = <T>(fn: () => Promise<T>): Promise<T> => {
    assertActive();
    return fn();
  };
  const context: ChallengeSolveContext = {
    detection: redactedDetection,
    url: redactedDetection.url,
    kind: redactedDetection.kind ?? "challenge",
    reason: redactedDetection.reason ?? "interactive_challenge",
    ...(redactedDetection.signal !== undefined ? { signal: redactedDetection.signal } : {}),
    timeoutMs,
    abortSignal: abortController.signal,
    inspect: () => guarded(() => ops.detect()),
    snapshot: () => guarded(() => ops.snapshot()),
    screenshot: () => guarded(() => ops.screenshot()),
    evalIsolated: <T = unknown>(expression: string) => guarded(() => ops.evalIsolated<T>(expression)),
  };

  const solvePromise = Promise.resolve().then(() => solver.solve(context));
  solvePromise.catch((lateErr) => {
    log(`challenge-runner: late solver rejection ignored: ${errorDetail(lateErr)}`);
  });
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error("challenge_solver_timeout");
      abortController.abort(err);
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    const result = await Promise.race([solvePromise, timeoutPromise]);
    abortController.abort(new Error("challenge_solver_finished"));
    const durationMs = Math.max(0, Date.now() - startedAt);
    const resultDetail = result.detail !== undefined ? redactChallengeText(result.detail) : undefined;
    if (result.status === "solved") {
      const verified = await verifyChallengeCleared(ops, deadlineMs);
      if (verified.cleared && verified.after) {
        emit("challenge.solved", {
          solverName,
          durationMs,
          ...(resultDetail ? { detail: resultDetail } : {}),
        });
        return {
          solved: true,
          afterDetection: verified.after,
          solverName,
          ...(resultDetail ? { detail: resultDetail } : {}),
        };
      }
      const detail = verified.error
        ? redactChallengeText(`post_solve_verify_failed: ${verified.error}`)
        : "solver_claimed_solved_but_challenge_persists";
      emit("challenge.failed", { solverName, durationMs, detail });
      return { solved: false, solverName, detail };
    }
    const detail = resultDetail ?? result.status;
    emit("challenge.failed", { solverName, durationMs, detail });
    return { solved: false, solverName, ...(resultDetail !== undefined ? { detail: resultDetail } : {}) };
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const detail = errorDetail(error);
    emit("challenge.failed", { solverName, durationMs, detail });
    return { solved: false, solverName, detail };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (!abortController.signal.aborted) {
      abortController.abort(new Error("challenge_solver_finished"));
    }
  }
}

export async function runChallengeHandler(
  ops: ChallengeRunnerOps,
  options: HandleChallengeOptions = {},
): Promise<HandleChallengeResult> {
  const detection = await ops.detect();
  if (!detection.needed) {
    return { detected: false, resolved: true, outcome: "none", detection, events: [] };
  }

  const events: ChallengeEvent[] = [];
  const kind = detection.kind ?? "challenge";
  const reason = detection.reason ?? "interactive_challenge";
  const redactedUrl = redactChallengeUrl(detection.url);
  const redactedDetection: HandoffDetection = { ...detection, url: redactedUrl };

  const emit: EmitFn = (stage, extra = {}) => {
    const event: ChallengeEvent = {
      eventId: randomUUID(),
      stage,
      ...(ops.leaseId !== undefined ? { leaseId: ops.leaseId } : {}),
      kind,
      reason,
      ...(detection.signal !== undefined ? { signal: detection.signal } : {}),
      url: redactedUrl,
      ...(extra.solverName !== undefined
        ? { solverName: sanitizeChallengeSolverName(extra.solverName) }
        : {}),
      ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
      ...(extra.detail !== undefined ? { detail: redactChallengeText(extra.detail) } : {}),
      atMs: Date.now(),
    };
    events.push(event);
    if (!options.onEvent) return;
    try {
      options.onEvent(event);
    } catch (error) {
      log(`challenge-runner: onEvent observer threw: ${errorDetail(error)}`);
    }
  };

  emit("challenge.detected");

  let solverName: string | undefined;
  let detail: string | undefined;
  // Never hand login walls, rate limits, or security blocks to third-party challenge solvers.
  if (options.solver && reason === "interactive_challenge") {
    const outcome = await invokeSolver(ops, redactedDetection, options.solver, options.timeoutMs, emit);
    solverName = outcome.solverName;
    detail = outcome.detail;
    if (outcome.solved && outcome.afterDetection) {
      return {
        detected: true,
        resolved: true,
        outcome: "solved_by_adapter",
        detection: outcome.afterDetection,
        events,
        ...(solverName !== undefined ? { solverName } : {}),
        ...(detail !== undefined ? { detail } : {}),
      };
    }
  }

  emit("challenge.handoff_required", {
    ...(solverName !== undefined ? { solverName } : {}),
    ...(detail !== undefined ? { detail } : {}),
  });

  if (options.onHumanHandoff) {
    let decision: "resume" | "cancel";
    try {
      decision = await ops.withHumanControl(
        (view) => options.onHumanHandoff?.(redactedDetection, view) ?? Promise.resolve("cancel"),
        options.liveView,
      );
    } catch (error) {
      const handoffErr = errorDetail(error);
      emit("challenge.failed", {
        ...(solverName !== undefined ? { solverName } : {}),
        detail: handoffErr,
      });
      return {
        detected: true,
        resolved: false,
        outcome: "unsolved",
        detection,
        events,
        ...(solverName !== undefined ? { solverName } : {}),
        detail: handoffErr,
      };
    }
    if (decision === "cancel") {
      emit("challenge.failed", {
        ...(solverName !== undefined ? { solverName } : {}),
        detail: "human_handoff_cancelled",
      });
      return {
        detected: true,
        resolved: false,
        outcome: "cancelled",
        detection,
        events,
        ...(solverName !== undefined ? { solverName } : {}),
        detail: "human_handoff_cancelled",
      };
    }
    const afterHuman = await ops.detect();
    if (!afterHuman.needed) {
      emit("challenge.solved", {
        ...(solverName !== undefined ? { solverName } : {}),
        detail: "resolved_by_human",
      });
      return {
        detected: true,
        resolved: true,
        outcome: "resolved_by_human",
        detection: afterHuman,
        events,
        ...(solverName !== undefined ? { solverName } : {}),
        detail: "resolved_by_human",
      };
    }
    emit("challenge.failed", {
      ...(solverName !== undefined ? { solverName } : {}),
      detail: "human_resumed_but_challenge_persists",
    });
    return {
      detected: true,
      resolved: false,
      outcome: "unsolved",
      detection: afterHuman,
      events,
      ...(solverName !== undefined ? { solverName } : {}),
      detail: "human_resumed_but_challenge_persists",
    };
  }

  return {
    detected: true,
    resolved: false,
    outcome: "unsolved",
    detection,
    events,
    ...(solverName !== undefined ? { solverName } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}
