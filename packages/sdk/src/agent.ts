// SPDX-License-Identifier: Apache-2.0
import {
  ActionCache,
  type ActionCacheDriftPolicy,
  type ActionCacheEntry,
  type ActionCacheKey,
  type ActionCacheOptions,
  type AgentDriver,
  type AgentHandoffCheck,
  type AgentRunHandle,
  type AgentRunner,
  type AgentRunnerOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRunStatus,
  type AgentStepRecord,
  type AgentTranscriptEntry,
  type AgentTurnResult,
  buildJudgeMessages,
  cacheKeyFromUrl,
  createAgentRunner,
  createModelJudge,
  DEFAULT_AGENT_MAX_STEPS,
  formatActionCacheKey,
  type JudgeDecision,
  type JudgeFn,
  type JudgeInput,
  type JudgeModelTrace,
  type JudgeVerdict,
  MAX_AGENT_MAX_STEPS,
  type ModelPort,
  normalizeCacheInstruction,
  parseJudgeVerdict,
  redactActReceipt,
  validateJudgeVerdict,
} from "@belljar/runtime";
import type { BrowserSession } from "./session.ts";

export {
  ActionCache,
  type ActionCacheDriftPolicy,
  type ActionCacheEntry,
  type ActionCacheKey,
  type ActionCacheOptions,
  type AgentDriver,
  type AgentHandoffCheck,
  type AgentRunHandle,
  type AgentRunner,
  type AgentRunnerOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRunStatus,
  type AgentStepRecord,
  type AgentTranscriptEntry,
  type AgentTurnResult,
  buildJudgeMessages,
  cacheKeyFromUrl,
  createAgentRunner,
  createModelJudge,
  DEFAULT_AGENT_MAX_STEPS,
  formatActionCacheKey,
  type JudgeDecision,
  type JudgeFn,
  type JudgeInput,
  type JudgeModelTrace,
  type JudgeVerdict,
  MAX_AGENT_MAX_STEPS,
  normalizeCacheInstruction,
  parseJudgeVerdict,
  redactActReceipt,
  validateJudgeVerdict,
};

/** Adapts one `BrowserSession` to `AgentDriver` (snapshot, typed act, and handoff detection). */
export function agentDriver(session: BrowserSession): AgentDriver {
  return {
    snapshot: () => session.snapshot({ diff: false }),
    act: (step) => session.act(step, { throwOnRefusal: false }),
    detectHandoff: () => session.detectHandoff(),
  };
}

/**
 * Creates a bounded agent task runner on `session` using the caller's configured `model`.
 * Every browser step runs through Belljar's deterministic executor with authoritative receipts.
 */
export function createAgent(
  session: BrowserSession,
  model: ModelPort,
  options?: AgentRunnerOptions,
): AgentRunner {
  return createAgentRunner(agentDriver(session), model, options);
}

/** Runs a single bounded agent task on `session` and resolves with the final `AgentRunResult`. */
export function runAgentTask(
  session: BrowserSession,
  model: ModelPort,
  goal: string,
  options?: AgentRunnerOptions & AgentRunOptions,
): Promise<AgentRunResult> {
  return createAgent(session, model, options).start(goal, options).result;
}
