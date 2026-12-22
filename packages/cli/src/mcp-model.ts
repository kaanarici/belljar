// SPDX-License-Identifier: Apache-2.0
// MCP tools that ask the operator's own model. They are only there if the operator has named one.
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
import { answer, bool, changing, loose, oneOf, type Tool, text, texts, whole } from "./mcp-tool.ts";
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
  const instruction = text("What to do or find, in plain words");
  const reading = (title: string) => ({ title, readOnlyHint: true, openWorldHint: true });
  const shown = ({ steps }: Pick<AgentTurnResult, "steps">) =>
    steps.map((step) => ({ ...step, receipt: redactActReceipt(step.receipt) }));

  return [
    sessions.tool({
      name: "browser_nl_act",
      description: `Natural-language act through the operator's model (${model.id}): it picks one typed step on the current page and Belljar's executor runs it and writes the receipt. Lookalike targets are refused as ambiguous_target, never guessed.`,
      fields: { instruction },
      needs: ["instruction"],
      hints: changing("Act from an instruction"),
      async run({ session }, { instruction }) {
        const nl = nlOf(session);
        const { ref, step, receipt } = await nl.act(instruction);
        return answer({ ok: receipt.ok, ref, step, receipt, metrics: nl.metrics() });
      },
    }),
    sessions.tool({
      name: "browser_nl_observe",
      description:
        "Typed candidate steps (with refs) for an instruction, from the operator's model. Runs nothing.",
      fields: { instruction },
      needs: ["instruction"],
      hints: reading("Observe from an instruction"),
      async run({ session }, { instruction }) {
        const nl = nlOf(session);
        return answer({ candidates: await nl.observe(instruction), metrics: nl.metrics() });
      },
    }),
    sessions.tool({
      name: "browser_nl_extract",
      description:
        'Data from the current page that strictly matches a JSON schema (types, required, additionalProperties, enum, bounds; format "uri" strings must be hrefs on the page). Invalid model output is refused as model_output_invalid, never coerced.',
      fields: { instruction, schema: loose("JSON schema for the result") },
      needs: ["instruction", "schema"],
      hints: reading("Extract from an instruction"),
      async run({ session }, { instruction, schema }) {
        const nl = nlOf(session);
        return answer({ data: await nl.extract(instruction, schema), metrics: nl.metrics() });
      },
    }),
    sessions.tool({
      name: "browser_nl_replay",
      description:
        "Rerun every successful browser_nl_act step of this session with no model calls; receipts come from Belljar's executor.",
      hints: changing("Replay recorded steps"),
      async run({ session }) {
        const steps = nlOf(session).recordedSteps();
        if (!steps.length) throw new CliError("nothing_recorded", "No successful browser_nl_act steps yet");
        // No secret is authorized, so a step that fills one is refused.
        const receipts = await replaySemanticSteps(session, steps);
        const ok = receipts.length === steps.length && receipts.every((receipt) => receipt.ok);
        return answer({ ok, steps, receipts });
      },
    }),
    sessions.tool({
      name: "browser_agent_run",
      description: `Run a bounded multi-step agent task through the operator's model (${model.id}). Enforces maxSteps (default ${DEFAULT_AGENT_MAX_STEPS}, max ${MAX_AGENT_MAX_STEPS}), optional per-run maxTokens and maxCostUsd caps (a USD cap needs ${PRICES.input} and ${PRICES.output} on the server and is refused without them), handoff detection, strict JSON schema output validation, optional judge, and optional instruction-keyed action cache. Cancelling the request stops the run. Belljar executes and receipts every browser action.`,
      fields: {
        goal: text("Task goal for the agent in plain words"),
        schema: loose("Optional strict JSON schema for structured output"),
        maxSteps: whole(
          1,
          MAX_AGENT_MAX_STEPS,
          `Maximum planning steps (default ${DEFAULT_AGENT_MAX_STEPS}, max ${MAX_AGENT_MAX_STEPS})`,
        ),
        followUps: texts("Optional sequential follow-up goals in the same live browser session"),
        judge: bool("Verify completion with an independent model judge against the live page and receipts"),
        useCache: bool("Reuse verified steps from this session's instruction-keyed action cache"),
        onDrift: oneOf(
          ["fail", "replan"],
          "Behavior when a cached step fails on a changed page (default: fail)",
        ),
        maxTokens: whole(1, undefined, "Optional total token cap for this run"),
        maxCostUsd: text('Optional USD cap for this run as a decimal string, e.g. "0.10"'),
      },
      needs: ["goal"],
      hints: changing("Run bounded agent task"),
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
        const result = await task.result;
        const { status, output, summary, judge: verdict, metrics, cacheHits, error } = result;
        const turns = result.turns.map((turn) => ({ ...turn, steps: shown(turn) }));
        return answer({
          status,
          output,
          summary,
          judge: verdict,
          metrics,
          steps: shown(result),
          turns,
          cacheHits,
          error,
        });
      },
    }),
  ];
}
