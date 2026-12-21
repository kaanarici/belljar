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
  redactChallengeUrl,
} from "@belljar/contracts/stealth";

const log = debuglog("belljar");

export interface ChallengeRunnerOps {
  readonly leaseId?: string;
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

const errorDetail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function invokeSolver(
  ops: ChallengeRunnerOps,
  detection: HandoffDetection,
  redactedUrl: string,
  solver: ChallengeSolver,
  timeoutRaw: number | undefined,
  emit: EmitFn,
): Promise<{
  solved: boolean;
  afterDetection?: HandoffDetection;
  solverName?: string;
  detail?: string;
}> {
  if (solver.canHandle) {
    try {
      if (!solver.canHandle(detection)) return { solved: false };
    } catch (error) {
      const detail = errorDetail(error);
      emit("challenge.failed", { solverName: solver.name, detail });
      return { solved: false, solverName: solver.name, detail };
    }
  }

  const timeoutMs = clampTimeoutMs(timeoutRaw);
  const startedAt = Date.now();
  emit("challenge.solving_started", { solverName: solver.name });

  const abortController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const context: ChallengeSolveContext = {
    detection,
    url: redactedUrl,
    kind: detection.kind ?? "challenge",
    reason: detection.reason ?? "interactive_challenge",
    ...(detection.signal !== undefined ? { signal: detection.signal } : {}),
    timeoutMs,
    abortSignal: abortController.signal,
    inspect: () => ops.detect(),
    snapshot: () => ops.snapshot(),
    screenshot: () => ops.screenshot(),
    evalIsolated: <T = unknown>(expression: string) => ops.evalIsolated<T>(expression),
  };

  const solvePromise = Promise.resolve().then(() => solver.solve(context));
  solvePromise.catch((lateErr) => {
    log(`challenge-runner: late solver rejection ignored: ${errorDetail(lateErr)}`);
  });
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abortController.abort(new Error("challenge_solver_timeout"));
      reject(new Error("challenge_solver_timeout"));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    const result = await Promise.race([solvePromise, timeoutPromise]);
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (result.status === "solved") {
      const after = await ops.detect();
      if (!after.needed) {
        emit("challenge.solved", { solverName: solver.name, durationMs, detail: result.detail });
        return { solved: true, afterDetection: after, solverName: solver.name, detail: result.detail };
      }
      const detail = "solver_claimed_solved_but_challenge_persists";
      emit("challenge.failed", { solverName: solver.name, durationMs, detail });
      return { solved: false, solverName: solver.name, detail };
    }
    const detail = result.detail ?? result.status;
    emit("challenge.failed", { solverName: solver.name, durationMs, detail });
    return { solved: false, solverName: solver.name, detail: result.detail };
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const detail = errorDetail(error);
    emit("challenge.failed", { solverName: solver.name, durationMs, detail });
    return { solved: false, solverName: solver.name, detail };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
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

  const emit: EmitFn = (stage, extra = {}) => {
    const event: ChallengeEvent = {
      eventId: randomUUID(),
      stage,
      ...(ops.leaseId !== undefined ? { leaseId: ops.leaseId } : {}),
      kind,
      reason,
      ...(detection.signal !== undefined ? { signal: detection.signal } : {}),
      url: redactedUrl,
      ...(extra.solverName !== undefined ? { solverName: extra.solverName } : {}),
      ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
      ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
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
  if (options.solver) {
    const outcome = await invokeSolver(ops, detection, redactedUrl, options.solver, options.timeoutMs, emit);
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
    const decision = await ops.withHumanControl(
      (view) => options.onHumanHandoff?.(detection, view) ?? Promise.resolve("cancel"),
      options.liveView,
    );
    if (decision === "cancel") {
      return {
        detected: true,
        resolved: false,
        outcome: "cancelled",
        detection,
        events,
        ...(solverName !== undefined ? { solverName } : {}),
        ...(detail !== undefined ? { detail } : {}),
      };
    }
    const afterHuman = await ops.detect();
    return {
      detected: true,
      resolved: !afterHuman.needed,
      outcome: afterHuman.needed ? "unsolved" : "resolved_by_human",
      detection: afterHuman,
      events,
      ...(solverName !== undefined ? { solverName } : {}),
      ...(detail !== undefined ? { detail } : {}),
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
