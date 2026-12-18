// SPDX-License-Identifier: Apache-2.0
import {
  type BrowserSession,
  BudgetExceededError,
  BudgetLedgerError,
  type ModelPort,
  replaySemanticSteps,
  SemanticError,
  type SemanticSession,
  type SemanticSessionOptions,
  semantic,
} from "@belljar/sdk";
import { sessionSchema } from "./mcp-actions.ts";
import type { SessionRegistry } from "./mcp-registry.ts";
import { errorResult, str, type ToolDef, type ToolResult, textResult } from "./mcp-tools.ts";

const nlAnnotations = (title: string, readOnlyHint: boolean) => ({
  title,
  readOnlyHint,
  ...(readOnlyHint ? {} : { destructiveHint: true, idempotentHint: false }),
  openWorldHint: true,
});

/** Natural-language tools, listed only when the operator configured a model (`--model-url`, `--model`). */
export function semanticTools(
  reg: SessionRegistry,
  model: ModelPort,
  options?: SemanticSessionOptions,
): ToolDef[] {
  const bySession = new WeakMap<BrowserSession, SemanticSession>();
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
