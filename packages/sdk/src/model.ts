// SPDX-License-Identifier: Apache-2.0
// Tasks and instructions in plain words, with a model of the caller's own.
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import {
  type AgentDriver,
  type AgentRunner,
  type AgentRunnerOptions,
  type AgentRunOptions,
  type AgentRunResult,
  createAgentRunner,
  createSemanticSession,
  type ModelPort,
  replaySteps,
  type SemanticActOptions,
  type SemanticSession,
  type SemanticSessionOptions,
} from "@belljar/runtime";
import type { BrowserSession } from "./session.ts";

/** All that a model gets to do with a session. */
export const agentDriver = (session: BrowserSession): AgentDriver => ({
  // Whoever holds the session does not get to see this one, so no later one is told as a difference to it.
  snapshot: () => session.snapshot({ diff: false, resetDiff: true }),
  act: (step) => session.act(step, { throwOnRefusal: false }),
  detectHandoff: () => session.detectHandoff(),
});

/** Runs tasks on `session` with your `model`. Belljar takes every step, and writes its receipt. */
export const createAgent = (
  session: BrowserSession,
  model: ModelPort,
  options?: AgentRunnerOptions,
): AgentRunner => createAgentRunner(agentDriver(session), model, options);

/** Runs one task. The result says how it ended. */
export const runAgentTask = (
  session: BrowserSession,
  model: ModelPort,
  goal: string,
  options?: AgentRunnerOptions & AgentRunOptions,
): Promise<AgentRunResult> => createAgent(session, model, options).start(goal, options).result;

/** Act, observe and extract on `session` in plain words, with your `model`. */
export const semantic = (
  session: BrowserSession,
  model: ModelPort,
  options?: SemanticSessionOptions,
): SemanticSession => createSemanticSession(agentDriver(session), model, options);

/** Takes the steps of `semantic(...).recordedSteps()` again, without a model. */
export const replaySemanticSteps = (
  session: BrowserSession,
  steps: readonly ActionStep[],
  options?: SemanticActOptions,
): Promise<ActReceipt[]> => replaySteps(agentDriver(session), steps, options);
