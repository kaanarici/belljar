// SPDX-License-Identifier: Apache-2.0
// One object for everything a model does with a session.
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import {
  type AgentDriver,
  AgentError,
  type AgentOnDriver,
  type AgentOptions,
  type AgentRunOptions,
  type AgentRunResult,
  createAgentOn,
  type ModelPort,
  type SemanticActOptions,
  type SemanticActResult,
} from "@belljar/runtime";
import { assertDone } from "./refusal.ts";
import type { BrowserSession } from "./session.ts";

interface Loud {
  /** `false` returns what was refused or failed, for a program that reads every result (default: throw). */
  readonly throwOnRefusal?: boolean;
}

/** `run` did not reach its goal. `code` says why, and `result` has every step it took. */
export class AgentRunError extends AgentError {
  override readonly name = "AgentRunError";
  constructor(readonly result: AgentRunResult) {
    const { status, error } = result;
    super(error?.code ?? status, `The task ended with "${status}": ${error?.message ?? "no reason given"}`);
  }
}

export interface Agent extends Pick<AgentOnDriver, "observe" | "extract"> {
  /**
   * Works towards a goal, one step at a time, and throws `AgentRunError` when it did not get there. That it did is
   * the model's claim: check what matters.
   */
  run(goal: string, options?: AgentRunOptions & Loud): Promise<AgentRunResult>;
  /** Takes the one step that fits. Several that fit are refused, not guessed. */
  act(instruction: string, options?: SemanticActOptions & Loud): Promise<SemanticActResult>;
  /** Takes steps again without a model: those `act` took on this agent, or `steps` you kept. */
  replay(steps?: readonly ActionStep[], options?: SemanticActOptions & Loud): Promise<ActReceipt[]>;
}

/** All that a model gets to do with a session. */
export const agentOn = (session: BrowserSession, model: ModelPort, options?: AgentOptions): AgentOnDriver => {
  const driver: AgentDriver = {
    // Whoever holds the session does not get to see this one, so no later one is told as a difference to it.
    snapshot: () => session.snapshot({ diff: false, resetDiff: true }),
    act: (step) => session.act(step, { throwOnRefusal: false }),
    detectHandoff: () => session.detectHandoff(),
  };
  return createAgentOn(driver, model, options);
};

/** Has your `model` work on `session`. It only proposes: Belljar checks and takes every step, and writes its receipt. */
export function createAgent(session: BrowserSession, model: ModelPort, options?: AgentOptions): Agent {
  const agent = agentOn(session, model, options);
  return {
    observe: agent.observe,
    extract: agent.extract,
    async run(goal, given = {}) {
      const result = await agent.run(goal, given);
      if (result.status !== "completed" && given.throwOnRefusal !== false) throw new AgentRunError(result);
      return result;
    },
    async act(instruction, given) {
      const done = await agent.act(instruction, given);
      assertDone(done.receipt, [done.step], given);
      return done;
    },
    async replay(steps = agent.recordedSteps(), given) {
      const receipts = await agent.replay(steps, given);
      const last = receipts.at(-1);
      const step = steps[receipts.length - 1];
      if (last && step) assertDone(last, [step], given);
      return receipts;
    },
  };
}
