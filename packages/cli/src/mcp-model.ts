// SPDX-License-Identifier: Apache-2.0
// MCP tools that ask the operator's own model. They are only there if the operator has named one.
import { hasFailed } from "@belljar/contracts";
import {
  ActionCache,
  type AgentTurnResult,
  type BrowserSession,
  createAgent,
  createModelJudge,
  DEFAULT_AGENT_MAX_STEPS,
  MAX_AGENT_MAX_STEPS,
  type ModelPort,
  redactActReceipt,
  replaySemanticSteps,
  type SemanticSession,
  semantic,
} from "@belljar/sdk";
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
  /** What the sessions have asked it so far. */
  const asked = new WeakMap<BrowserSession, SemanticSession>();
  const caches = new WeakMap<BrowserSession, ActionCache>();
  const nlOf = (session: BrowserSession) => {
    const nl = asked.get(session) ?? semantic(session, model, costLimits({}, env));
    asked.set(session, nl);
    return nl;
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
        const nl = nlOf(session);
        const { ref, step, receipt } = await nl.act(instruction);
        return answerOf(
          hasFailed(receipt),
          answer({ ok: receipt.ok, ref, step, receipt, metrics: nl.metrics() }),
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
        const nl = nlOf(session);
        return answer({ candidates: await nl.observe(instruction), metrics: nl.metrics() });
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
        const nl = nlOf(session);
        return answer({ data: await nl.extract(instruction, schema), metrics: nl.metrics() });
      },
    }),
    sessions.tool({
      name: "browser_nl_replay",
      description: "Repeat the browser_nl_act steps of this session that worked, without a model.",
      hints: CHANGING,
      async run({ session }) {
        const steps = nlOf(session).recordedSteps();
        if (!steps.length) throw new CliError("nothing_recorded", "No successful browser_nl_act steps yet");
        // No secret is authorized, so a step that fills one is refused.
        const receipts = await replaySemanticSteps(session, steps);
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
        const task = createAgent(session, model, {
          ...costLimits({ maxTokens, maxCostUsd }, env),
          maxSteps,
          cache,
          onDrift,
          judge: judge ? createModelJudge(model) : undefined,
        }).start(goal, { schema, signal });
        for (const next of followUps) task.enqueueFollowUp(next);
        const { transcript: _, ...result } = await task.result;
        const turns = result.turns.map((turn) => ({ ...turn, steps: shown(turn) }));
        return answer({ ...result, steps: shown(result), turns });
      },
    }),
  ];
}
