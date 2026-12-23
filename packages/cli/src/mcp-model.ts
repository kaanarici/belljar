// SPDX-License-Identifier: Apache-2.0
// MCP tools that ask the operator's own model. They are only there if the operator has named one.
import { hasFailed } from "@belljar/contracts";
import { ActionCache, type BrowserSession, createModelJudge, type ModelPort } from "@belljar/sdk";
import {
  type AgentOnDriver,
  type AgentTurnResult,
  agentOn,
  DEFAULT_AGENT_MAX_STEPS,
  MAX_AGENT_MAX_STEPS,
  redactActReceipt,
} from "@belljar/sdk/internal";
import { CliError } from "./command.ts";
import type { McpSessions } from "./mcp-sessions.ts";
import {
  answer,
  answerOf,
  bool,
  CHANGING,
  LOOKING,
  loose,
  oneOf,
  type Tool,
  text,
  texts,
  whole,
} from "./mcp-tool.ts";
import { costLimits, type Env, PRICES } from "./model-costs.ts";

export function modelTools(sessions: McpSessions, model: ModelPort, env: Env): Tool[] {
  /** One for each session, which knows what it has asked so far. */
  const agents = new WeakMap<BrowserSession, AgentOnDriver>();
  const caches = new WeakMap<BrowserSession, ActionCache>();
  const agentOf = (session: BrowserSession) => {
    const agent = agents.get(session) ?? agentOn(session, model, costLimits({}, env));
    agents.set(session, agent);
    return agent;
  };
  const instruction = text();
  const shown = ({ steps }: Pick<AgentTurnResult, "steps">) =>
    steps.map((step) => ({ ...step, receipt: redactActReceipt(step.receipt) }));

  return [
    sessions.tool({
      name: "browser_nl_act",
      description: `Have the operator's model (${model.id}) pick one step for an instruction, and take it. If several controls fit, it is refused, not guessed.`,
      fields: { instruction },
      needs: ["instruction"],
      hints: CHANGING,
      async run({ session }, { instruction }) {
        const agent = agentOf(session);
        const { ref, step, receipt } = await agent.act(instruction);
        return answerOf(
          hasFailed(receipt),
          answer({ ok: receipt.ok, ref, step, receipt, metrics: agent.metrics() }),
        );
      },
    }),
    sessions.tool({
      name: "browser_nl_observe",
      description: "Steps that would fit an instruction, from the operator's model. Takes none.",
      fields: { instruction },
      needs: ["instruction"],
      hints: LOOKING,
      async run({ session }, { instruction }) {
        const agent = agentOf(session);
        return answer({ candidates: await agent.observe(instruction), metrics: agent.metrics() });
      },
    }),
    sessions.tool({
      name: "browser_nl_extract",
      description:
        'Data from the page, by the operator\'s model, that matches a JSON schema or is refused. A string with format "uri" must be a link on the page.',
      fields: { instruction, schema: loose("JSON schema") },
      needs: ["instruction", "schema"],
      hints: LOOKING,
      async run({ session }, { instruction, schema }) {
        const agent = agentOf(session);
        return answer({ data: await agent.extract(instruction, schema), metrics: agent.metrics() });
      },
    }),
    sessions.tool({
      name: "browser_nl_replay",
      description: "Repeat the browser_nl_act steps of this session that worked, without a model.",
      hints: CHANGING,
      async run({ session }) {
        const agent = agentOf(session);
        const steps = agent.recordedSteps();
        if (!steps.length) throw new CliError("nothing_recorded", "No successful browser_nl_act steps yet");
        // No secret is authorized, so a step that fills one is refused.
        const receipts = await agent.replay(steps);
        const ok = receipts.length === steps.length && receipts.every((receipt) => receipt.ok);
        return answerOf(receipts.some(hasFailed), answer({ ok, steps, receipts }));
      },
    }),
    sessions.tool({
      name: "browser_agent_run",
      description: `Have the operator's model (${model.id}) work towards a goal, step by step. It stops at a cap, when a person is needed, or when the request is cancelled. "completed" is the model's claim: check it.`,
      fields: {
        goal: text(),
        schema: loose("JSON schema for the result"),
        maxSteps: whole(1, MAX_AGENT_MAX_STEPS, `Default ${DEFAULT_AGENT_MAX_STEPS}`),
        followUps: texts("Goals for after it, in the same session"),
        judge: bool("Have the model check the end against the page"),
        useCache: bool("Repeat steps that worked for this goal before"),
        onDrift: oneOf(["fail", "replan"], "When such a step fails; default fail"),
        maxTokens: whole(1),
        maxCostUsd: text(`Such as "0.10". Needs ${PRICES.input} and ${PRICES.output} on the server`),
      },
      needs: ["goal"],
      hints: CHANGING,
      async run({ session }, { goal, schema, followUps = [], onDrift = "fail", ...wish }, signal) {
        const { maxSteps, maxTokens, maxCostUsd, judge, useCache } = wish;
        const cache = useCache ? (caches.get(session) ?? new ActionCache({ onDrift })) : undefined;
        if (cache) caches.set(session, cache);
        const task = agentOn(session, model, {
          ...costLimits({ maxTokens, maxCostUsd }, env),
          maxSteps,
          cache,
          onDrift,
          judge: judge ? createModelJudge(model) : undefined,
        });
        const { transcript: _, ...result } = await task.run(goal, { schema, signal, followUps });
        const turns = result.turns.map((turn) => ({ ...turn, steps: shown(turn) }));
        return answer({ ...result, steps: shown(result), turns });
      },
    }),
  ];
}
