// SPDX-License-Identifier: Apache-2.0
// What a model may cost, for `browse` and MCP.
import { type AgentOptions, modelPricingFromUsd, SpendingCapLedger } from "@belljar/sdk";
import type { ModelPricing } from "@belljar/sdk/internal";
import { badRequest, CliError } from "./command.ts";

export type Env = Readonly<Record<string, string | undefined>>;
export const PRICES = { input: "BELLJAR_PRICE_INPUT_PER_M", output: "BELLJAR_PRICE_OUTPUT_PER_M" } as const;

/** What the operator says a million tokens cost, in USD. */
export function pricingFrom(env: Env): ModelPricing | undefined {
  const [input, output] = [env[PRICES.input]?.trim(), env[PRICES.output]?.trim()];
  if (!input && !output) return undefined;
  if (!input || !output) throw badRequest(`Set both ${PRICES.input} and ${PRICES.output}`);
  return modelPricingFromUsd({ promptPerMillionUsd: input, completionPerMillionUsd: output });
}

/** The caps of one run. */
export function costLimits(
  { maxTokens, maxCostUsd }: { maxTokens?: number; maxCostUsd?: string },
  env: Env,
): Pick<AgentOptions, "budget" | "pricing"> {
  const pricing = pricingFrom(env);
  if (maxCostUsd !== undefined && !pricing)
    throw new CliError(
      "pricing_required_for_cost_cap",
      `A USD cap needs explicit model prices: set ${PRICES.input} and ${PRICES.output} (USD per 1M tokens)`,
    );
  if (maxTokens === undefined && maxCostUsd === undefined) return { pricing };
  return { pricing, budget: { pricing, ledger: new SpendingCapLedger({ maxTokens, maxCostUsd }) } };
}
