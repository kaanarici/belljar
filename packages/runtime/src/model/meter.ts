// SPDX-License-Identifier: Apache-2.0
// Asks a model within a budget, and counts what that cost.

import { randomUUID } from "node:crypto";
import { defined } from "@belljar/contracts";
import {
  BudgetExceededError,
  type BudgetSnapshot,
  calculateMicroUsd,
  type ModelPricing,
  type SpendingCapLedger,
} from "./budget.ts";
import {
  type ModelCallOptions,
  type ModelCompletionResult,
  type ModelMessage,
  type ModelPort,
  type ModelUsage,
  ReplySchemaRejectedError,
  SemanticError,
} from "./port.ts";

export interface SemanticBudgetOptions {
  readonly ledger: SpendingCapLedger;
  /** Needed when the ledger has a cap in USD. */
  readonly pricing?: ModelPricing;
  /** The most one call may cost. Its answer is kept as short as that takes. */
  readonly reserveMaxMicroUsd?: number;
  /** The longest answer to one call. */
  readonly reserveMaxTokens?: number;
}

export const zeroTotals = () => ({
  calls: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  spentMicroUsd: 0,
});
export type MeterTotals = ReturnType<typeof zeroTotals>;
export type SemanticMetrics = Readonly<MeterTotals> &
  Partial<Pick<BudgetSnapshot, `${"cap" | "remaining"}${"MicroUsd" | "Tokens" | "Calls"}`>> &
  Pick<BudgetSnapshot, "reservedMicroUsd">;

const DEFAULT_MAX_COMPLETION_TOKENS = 4_096;

/** On purpose too many, so that what is held is never less than what the provider counts. */
export const estimatePromptTokens = (request: readonly unknown[]): number =>
  Math.ceil(Buffer.byteLength(JSON.stringify(request)) / 3) + 64;

export interface ModelAnswer {
  readonly reply: string;
  readonly usage?: ModelUsage;
  readonly costMicroUsd?: number;
}
interface Hold {
  readonly key: string;
  readonly microUsd: number;
  readonly tokens: number;
  readonly maxTokens?: number;
}

export class ModelMeter {
  readonly #totals = zeroTotals();
  readonly #pricing: ModelPricing | undefined;

  constructor(
    private readonly budget: SemanticBudgetOptions | undefined,
    pricing?: ModelPricing,
  ) {
    this.#pricing = budget?.pricing ?? pricing;
    if (budget?.ledger.snapshot().capMicroUsd !== undefined && !this.#pricing)
      throw new SemanticError(
        "pricing_required_for_cost_cap",
        "a micro-USD cost cap needs explicit model pricing",
      );
  }

  /** Holds the most a call can cost, or refuses it before it is made. */
  #hold({ ledger, reserveMaxMicroUsd, reserveMaxTokens }: SemanticBudgetOptions, request: unknown[]): Hold {
    const { capMicroUsd, capTokens, remainingMicroUsd = 0, remainingTokens = 0 } = ledger.snapshot();
    const pricing = this.#pricing;
    const promptTokens = estimatePromptTokens(request);
    let maxTokens = reserveMaxTokens;
    if (capTokens !== undefined && reserveMaxTokens === undefined) {
      maxTokens = Math.min(DEFAULT_MAX_COMPLETION_TOKENS, remainingTokens - promptTokens);
      if (maxTokens < 1)
        throw new BudgetExceededError("tokens", promptTokens + 1, remainingTokens, capTokens);
    }
    let microUsd = reserveMaxMicroUsd ?? 0;
    if (capMicroUsd !== undefined && pricing) {
      const cost = (completionTokens: number) =>
        calculateMicroUsd({ promptTokens, completionTokens }, pricing);
      const most = reserveMaxMicroUsd ?? remainingMicroUsd;
      const perToken = BigInt(pricing.completionPerMillionMicroUsd);
      const room =
        BigInt(most) * 1_000_000n - BigInt(promptTokens) * BigInt(pricing.promptPerMillionMicroUsd);
      const affordable = perToken ? Number(room / perToken) : Number.POSITIVE_INFINITY;
      maxTokens = Math.min(maxTokens ?? DEFAULT_MAX_COMPLETION_TOKENS, room < 0n ? 0 : affordable);
      if (maxTokens < 1) throw new BudgetExceededError("micro_usd", cost(1), remainingMicroUsd, capMicroUsd);
      microUsd = reserveMaxMicroUsd ?? cost(maxTokens);
    }
    // The provider counts the prompt, too.
    const tokens = capTokens === undefined ? (reserveMaxTokens ?? 0) : promptTokens + (maxTokens ?? 0);
    const key = randomUUID();
    ledger.reserve({ key, maxMicroUsd: microUsd, maxTokens: tokens });
    return { key, microUsd, tokens, maxTokens };
  }

  /** Counts what a call used; all that was held for it where the provider did not say. */
  #settle(hold: Hold | undefined, usage: ModelUsage | undefined, also: readonly MeterTotals[]) {
    const { promptTokens = 0, completionTokens = 0, totalTokens: said = 0 } = usage ?? {};
    const isKnown = usage !== undefined && promptTokens + completionTokens >= said;
    const known = this.#pricing ? calculateMicroUsd({ promptTokens, completionTokens }, this.#pricing) : 0;
    const actualMicroUsd = isKnown ? known : Math.max(known, hold?.microUsd ?? 0);
    const totalTokens = Math.max(said, promptTokens + completionTokens, isKnown ? 0 : (hold?.tokens ?? 0));
    if (hold)
      this.budget?.ledger.settle(hold.key, { actualMicroUsd, promptTokens, completionTokens, totalTokens });
    for (const totals of [this.#totals, ...also]) {
      totals.calls += 1;
      totals.promptTokens += promptTokens;
      totals.completionTokens += completionTokens;
      totals.totalTokens += totalTokens;
      totals.spentMicroUsd += actualMicroUsd;
    }
    return this.#pricing && (usage || hold) ? actualMicroUsd : undefined;
  }

  async ask(
    model: ModelPort,
    request: readonly ModelMessage[],
    { signal, replySchema, also = [] }: Meanwhile = {},
  ): Promise<ModelAnswer> {
    // Some count the format as part of the prompt.
    const counted = replySchema
      ? [...request, { role: "system", content: JSON.stringify(replySchema) }]
      : [...request];
    const hold = this.budget && this.#hold(this.budget, counted);
    let answer: string | ModelCompletionResult;
    try {
      answer = await model.complete(request, signal, { maxTokens: hold?.maxTokens, replySchema });
    } catch (error) {
      const { code, billing } = error instanceof SemanticError ? error : {};
      if (code !== "model_unavailable" || billing) this.#settle(hold, billing?.usage, also);
      else if (hold) this.budget?.ledger.cancel(hold.key);
      if (error instanceof ReplySchemaRejectedError) return this.ask(model, request, { signal, also });
      throw error;
    }
    const { content: reply, usage } = typeof answer === "string" ? { content: answer } : answer;
    return { reply, usage, costMicroUsd: this.#settle(hold, usage, also) };
  }

  /** Of all calls, or of those counted in `totals`. */
  metrics(totals: MeterTotals = this.#totals): SemanticMetrics {
    const kept: Partial<BudgetSnapshot> = this.budget?.ledger.snapshot() ?? {};
    const { reservedMicroUsd = 0, capMicroUsd, remainingMicroUsd, capTokens, remainingTokens } = kept;
    const { capCalls, remainingCalls } = kept;
    const usd = { reservedMicroUsd, capMicroUsd, remainingMicroUsd };
    return defined({ ...totals, ...usd, capTokens, remainingTokens, capCalls, remainingCalls });
  }
}
export interface Meanwhile extends Pick<ModelCallOptions, "replySchema"> {
  readonly signal?: AbortSignal;
  /** Where the call is counted besides the meter itself. */
  readonly also?: readonly MeterTotals[];
}
