// SPDX-License-Identifier: Apache-2.0
import {
  ActionCache,
  type AgentRunnerOptions,
  type AgentStepRecord,
  type AgentTurnResult,
  type BrowserSession,
  BudgetExceededError,
  BudgetLedgerError,
  createAgent,
  createModelJudge,
  DEFAULT_AGENT_MAX_STEPS,
  MAX_AGENT_MAX_STEPS,
  type ModelPort,
  redactActReceipt,
  replaySemanticSteps,
  SemanticError,
  type SemanticSession,
  type SemanticSessionOptions,
  semantic,
} from "@belljar/sdk";
import { PRICE_ENV, parseCostBudget } from "./browse-semantic.ts";
import { bool, enumStr, integer, sessionSchema } from "./mcp-actions.ts";
import type { SessionRegistry } from "./mcp-registry.ts";
import { errorResult, str, type ToolArgs, type ToolDef, type ToolResult, textResult } from "./mcp-tools.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** A tool that stops its work when the MCP client cancels the request (`notifications/cancelled`). */
export interface CancellableToolDef extends ToolDef {
  runCancellable(args: ToolArgs, signal: AbortSignal): Promise<ToolResult>;
}

const nlAnnotations = (title: string, readOnlyHint: boolean) => ({
  title,
  readOnlyHint,
  ...(readOnlyHint ? {} : { destructiveHint: true, idempotentHint: false }),
  openWorldHint: true,
});

const redactStep = (step: AgentStepRecord): AgentStepRecord => ({
  ...step,
  receipt: redactActReceipt(step.receipt),
});

const redactTurn = (turn: AgentTurnResult): AgentTurnResult => ({
  ...turn,
  steps: turn.steps.map(redactStep),
});

function agentRunTool(
  typed: (run: Parameters<SessionRegistry["withSession"]>[0]) => ToolDef["run"],
  model: ModelPort,
  options: SemanticSessionOptions | undefined,
  caches: WeakMap<BrowserSession, ActionCache>,
  env: Env,
): CancellableToolDef {
  const runFor = (signal?: AbortSignal): ToolDef["run"] =>
    typed(async (session, args) => {
      const goal = args.need("goal");
      const maxSteps = args.num("maxSteps") ?? DEFAULT_AGENT_MAX_STEPS;
      const schema = args.get("schema");
      const followUps =
        args.list("followUps")?.filter((item): item is string => typeof item === "string") ?? [];
      const budgetCheck = parseCostBudget(args.num("maxTokens"), args.str("maxCostUsd"), env);
      if (!budgetCheck.ok) return errorResult(budgetCheck.code, budgetCheck.error);
      const budget = budgetCheck.budget ?? options?.budget;
      const pricing = budgetCheck.pricing ?? options?.pricing;
      const useJudge = args.bool("judge") === true;
      const onDrift = args.str("onDrift") === "replan" ? "replan" : "fail";
      let cache: ActionCache | undefined;
      if (args.bool("useCache") === true) {
        cache = caches.get(session);
        if (!cache) {
          cache = new ActionCache({ onDrift });
          caches.set(session, cache);
        }
      }
      const runnerOptions: AgentRunnerOptions = {
        maxSteps,
        ...(budget ? { budget } : {}),
        ...(pricing ? { pricing } : {}),
        ...(cache ? { cache, onDrift } : {}),
        ...(useJudge ? { judge: createModelJudge(model) } : {}),
      };
      const handle = createAgent(session, model, runnerOptions).start(goal, {
        ...(schema !== undefined ? { schema } : {}),
        ...(signal ? { signal } : {}),
      });
      for (const next of followUps) handle.enqueueFollowUp(next);
      const res = await handle.result;
      return textResult({
        status: res.status,
        ...(res.output !== undefined ? { output: res.output } : {}),
        ...(res.summary !== undefined ? { summary: res.summary } : {}),
        ...(res.judge ? { judge: res.judge } : {}),
        metrics: res.metrics,
        steps: res.steps.map(redactStep),
        turns: res.turns.map(redactTurn),
        cacheHits: res.cacheHits,
        ...(res.error ? { error: res.error } : {}),
      });
    });
  return {
    name: "browser_agent_run",
    description: `Run a bounded multi-step agent task through the operator's model (${model.id}). Enforces maxSteps (default ${DEFAULT_AGENT_MAX_STEPS}, max ${MAX_AGENT_MAX_STEPS}), optional per-run maxTokens and maxCostUsd caps (a USD cap needs ${PRICE_ENV.input} and ${PRICE_ENV.output} on the server and is refused without them), handoff detection, strict JSON schema output validation, optional judge, and optional instruction-keyed action cache. Cancelling the request stops the run. Belljar executes and receipts every browser action.`,
    inputSchema: sessionSchema(
      {
        goal: str("Task goal for the agent in plain words"),
        schema: { type: "object", description: "Optional strict JSON schema for structured output" },
        maxSteps: integer(
          1,
          MAX_AGENT_MAX_STEPS,
          `Maximum planning steps (default ${DEFAULT_AGENT_MAX_STEPS}, max ${MAX_AGENT_MAX_STEPS})`,
        ),
        followUps: {
          type: "array",
          items: str("Follow-up instruction"),
          description: "Optional sequential follow-up goals in the same live browser session",
        },
        judge: bool("Verify completion with an independent model judge against the live page and receipts"),
        useCache: bool("Reuse verified steps from this session's instruction-keyed action cache"),
        onDrift: enumStr(
          ["fail", "replan"],
          "Behavior when a cached step fails on a changed page (default: fail)",
        ),
        maxTokens: integer(1, undefined, "Optional total token cap for this run"),
        maxCostUsd: str('Optional USD cap for this run as a decimal string, e.g. "0.10"'),
      },
      "goal",
    ),
    annotations: nlAnnotations("Run bounded agent task", false),
    run: runFor(),
    runCancellable: (args, signal) => runFor(signal)(args),
  };
}

/** Natural-language and agent tools, listed only when the operator configured a model (`--model-url`, `--model`). */
export function semanticTools(
  reg: SessionRegistry,
  model: ModelPort,
  options?: SemanticSessionOptions,
  env: Env = process.env,
): ToolDef[] {
  const bySession = new WeakMap<BrowserSession, SemanticSession>();
  const caches = new WeakMap<BrowserSession, ActionCache>();
  const nlFor = (session: BrowserSession): SemanticSession => {
    const existing = bySession.get(session);
    if (existing) return existing;
    const nl = semantic(session, model, options);
    bySession.set(session, nl);
    return nl;
  };
  const typed = (run: Parameters<SessionRegistry["withSession"]>[0]): ToolDef["run"] =>
    reg.withSession(async (session, args, entry) => {
      try {
        return await run(session, args, entry);
      } catch (error) {
        if (error instanceof SemanticError) return semanticError(error);
        if (error instanceof BudgetExceededError) return budgetError(error);
        if (error instanceof BudgetLedgerError) return errorResult(error.code, error.message);
        throw error;
      }
    });
  const instruction = str("What to do or find, in plain words");
  return [
    {
      name: "browser_nl_act",
      description: `Natural-language act through the operator's model (${model.id}): it picks one typed step on the current page and Belljar's executor runs it and writes the receipt. Lookalike targets are refused as ambiguous_target, never guessed.`,
      inputSchema: sessionSchema({ instruction }, "instruction"),
      annotations: nlAnnotations("Act from an instruction", false),
      run: typed(async (session, args) => {
        const nl = nlFor(session);
        const { ref, step, receipt } = await nl.act(args.need("instruction"));
        return textResult({ ok: receipt.ok, ref, step, receipt, metrics: nl.metrics() });
      }),
    },
    {
      name: "browser_nl_observe",
      description:
        "Typed candidate steps (with refs) for an instruction, from the operator's model. Runs nothing.",
      inputSchema: sessionSchema({ instruction }, "instruction"),
      annotations: nlAnnotations("Observe from an instruction", true),
      run: typed(async (session, args) => {
        const nl = nlFor(session);
        const candidates = await nl.observe(args.need("instruction"));
        return textResult({ candidates, metrics: nl.metrics() });
      }),
    },
    {
      name: "browser_nl_extract",
      description:
        'Data from the current page that strictly matches a JSON schema (types, required, additionalProperties, enum, bounds; format "uri" strings must be hrefs on the page). Invalid model output is refused as model_output_invalid, never coerced.',
      inputSchema: sessionSchema(
        { instruction, schema: { type: "object", description: "JSON schema for the result" } },
        "instruction",
        "schema",
      ),
      annotations: nlAnnotations("Extract from an instruction", true),
      run: typed(async (session, args) => {
        const nl = nlFor(session);
        const data = await nl.extract(args.need("instruction"), args.get("schema"));
        return textResult({ data, metrics: nl.metrics() });
      }),
    },
    {
      name: "browser_nl_replay",
      description:
        "Rerun every successful browser_nl_act step of this session with no model calls; receipts come from Belljar's executor.",
      inputSchema: sessionSchema(),
      annotations: nlAnnotations("Replay recorded steps", false),
      run: typed(async (session) => {
        const steps = nlFor(session).recordedSteps();
        if (steps.length === 0)
          return errorResult("nothing_recorded", "No successful browser_nl_act steps yet");
        // No authorizeSecrets is passed by default, so secret steps in untrusted replay input are refused.
        const receipts = await replaySemanticSteps(session, steps);
        return textResult({
          ok: receipts.every((r) => r.ok) && receipts.length === steps.length,
          steps,
          receipts,
        });
      }),
    },
    agentRunTool(typed, model, options, caches, env),
  ];
}

function semanticError({ code, message, candidates }: SemanticError): ToolResult {
  const error = { code, message, ...(candidates.length > 0 ? { candidates } : {}) };
  return { content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true };
}

function budgetError({ code, message, limit, remaining, requested, cap }: BudgetExceededError): ToolResult {
  return {
    content: [
      { type: "text", text: JSON.stringify({ error: { code, message, limit, remaining, requested, cap } }) },
    ],
    isError: true,
  };
}
