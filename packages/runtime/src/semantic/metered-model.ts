// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  BudgetExceededError,
  type BudgetSnapshot,
  calculateMicroUsd,
  type ModelPricing,
  type SpendingCapLedger,
} from "../budget/index.ts";
import {
  type ModelMessage,
  type ModelPort,
  type ModelUsage,
  ReplySchemaRejectedError,
  SemanticError,
} from "./model.ts";
import type { ReplySchema } from "./reply-schema.ts";

export interface SemanticBudgetOptions {
  readonly ledger: SpendingCapLedger;
  /** Required whenever the ledger has a micro-USD cap. */
  readonly pricing?: ModelPricing;
  /** Per-call micro-USD reservation; the completion ceiling sent on the wire is derived to fit it. */
  readonly reserveMaxMicroUsd?: number;
  /** Per-call completion ceiling sent on the wire; under a token cap the prompt estimate is reserved on top. */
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

export interface SemanticMetrics extends Readonly<MeterTotals> {
  readonly reservedMicroUsd: number;
  readonly remainingMicroUsd?: number;
  readonly capMicroUsd?: number;
  readonly capTokens?: number;
  readonly remainingTokens?: number;
  readonly capCalls?: number;
  readonly remainingCalls?: number;
}

export interface ModelMeter {
  /** Reserves the worst case, calls the model with a wire `max_tokens`, then settles what was billed. */
  invoke(
    model: ModelPort,
    request: readonly ModelMessage[],
    signal?: AbortSignal,
    extraTotals?: readonly MeterTotals[],
    replySchema?: ReplySchema,
  ): Promise<{ readonly reply: string; readonly usage?: ModelUsage; readonly costMicroUsd?: number }>;
  metrics(totals?: MeterTotals): SemanticMetrics;
}

export const DEFAULT_MAX_COMPLETION_TOKENS = 4_096; // completion ceiling when a cap exists and none was set

/** Deliberately high (3 UTF-8 bytes per token, plus 64) so the reservation bounds the provider's count. */
export function estimatePromptTokens(request: readonly ModelMessage[]): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(request), "utf8") / 3) + 64;
}

/** A micro-USD cap without explicit pricing cannot be enforced, so it is refused instead of run uncapped. */
export function assertBudgetPriced(budget: SemanticBudgetOptions | undefined, pricing?: ModelPricing): void {
  if (budget?.ledger.snapshot().capMicroUsd !== undefined && !(budget.pricing ?? pricing))
    throw new SemanticError(
      "pricing_required_for_cost_cap",
      "a micro-USD cost cap needs explicit model pricing",
    );
}

type Reservation = { readonly microUsd: number; readonly tokens: number; readonly wireMaxTokens?: number };

/** Largest completion count with est*promptRate + n*completionRate <= ceiling micro-USD, exactly. */
function affordableCompletion(ceiling: number, est: number, pricing: ModelPricing): number {
  // The prompt alone must fit first: a free completion rate cannot make an unaffordable prompt affordable.
  const room = BigInt(ceiling) * 1_000_000n - BigInt(est) * BigInt(pricing.promptPerMillionMicroUsd);
  if (room < 0n) return -1;
  if (pricing.completionPerMillionMicroUsd === 0) return Number.POSITIVE_INFINITY;
  return Number(room / BigInt(pricing.completionPerMillionMicroUsd));
}

const refuse = (limit: "tokens" | "micro_usd", requested: number, remaining?: number, cap?: number) =>
  new BudgetExceededError(limit, { requested, remaining: remaining ?? 0, cap: cap ?? 0 });

function planReservation(
  budget: SemanticBudgetOptions,
  pricing: ModelPricing | undefined,
  snap: BudgetSnapshot,
  request: readonly ModelMessage[],
): Reservation {
  const est = estimatePromptTokens(request);
  const capped = snap.capMicroUsd ?? snap.capTokens;
  let wire = budget.reserveMaxTokens ?? (capped === undefined ? undefined : DEFAULT_MAX_COMPLETION_TOKENS);
  const deriveTokens = budget.reserveMaxTokens === undefined && snap.capTokens !== undefined;
  if (deriveTokens) {
    wire = Math.min(wire ?? DEFAULT_MAX_COMPLETION_TOKENS, (snap.remainingTokens ?? 0) - est);
    if (wire < 1) throw refuse("tokens", est + 1, snap.remainingTokens, snap.capTokens);
  }
  let microUsd = budget.reserveMaxMicroUsd ?? 0;
  if (snap.capMicroUsd !== undefined) {
    if (!pricing) throw new SemanticError("pricing_required_for_cost_cap", "cost cap set without pricing");
    const ceiling = budget.reserveMaxMicroUsd ?? snap.remainingMicroUsd ?? 0;
    wire = Math.min(wire ?? DEFAULT_MAX_COMPLETION_TOKENS, affordableCompletion(ceiling, est, pricing));
    const least = calculateMicroUsd({ promptTokens: est, completionTokens: 1 }, pricing);
    if (wire < 1) throw refuse("micro_usd", least, snap.remainingMicroUsd, snap.capMicroUsd);
    microUsd =
      budget.reserveMaxMicroUsd ?? calculateMicroUsd({ promptTokens: est, completionTokens: wire }, pricing);
  }
  // Settlement counts prompt plus completion, so a token cap must reserve both.
  const tokens = snap.capTokens !== undefined ? est + (wire ?? 0) : (budget.reserveMaxTokens ?? 0);
  return { microUsd, tokens, ...(wire !== undefined ? { wireMaxTokens: wire } : {}) };
}

/** What the provider billed: reported usage, or the whole reservation when usage is missing or partial. */
function billedAmounts(usage: ModelUsage | undefined, pricing: ModelPricing | undefined, held: Reservation) {
  const p = usage?.promptTokens ?? 0;
  const c = usage?.completionTokens ?? 0;
  const split = usage !== undefined && p + c >= usage.totalTokens;
  const priced = pricing ? calculateMicroUsd({ promptTokens: p, completionTokens: c }, pricing) : 0;
  const microUsd = split ? priced : Math.max(priced, held.microUsd);
  const totalTokens = Math.max(usage?.totalTokens ?? 0, split ? 0 : held.tokens, p + c);
  return { p, c, totalTokens, microUsd };
}

/** The one metering path for semantic sessions, agent runs and judges. */
export function createModelMeter(
  label: string,
  budget: SemanticBudgetOptions | undefined,
  explicitPricing: ModelPricing | undefined,
): ModelMeter {
  const pricing = budget?.pricing ?? explicitPricing;
  assertBudgetPriced(budget, pricing);
  const prefix = `${label}:${randomUUID()}`;
  const totals = zeroTotals();
  let seq = 0;

  const record = (
    key: string | undefined,
    held: Reservation,
    usage: ModelUsage | undefined,
    extra: readonly MeterTotals[],
  ): number | undefined => {
    const billed = billedAmounts(usage, pricing, held);
    // The reservation is a worst case, so overflow means the provider counted past the bound; record the truth.
    if (budget && key !== undefined)
      budget.ledger.settle(key, {
        actualMicroUsd: billed.microUsd,
        promptTokens: billed.p,
        completionTokens: billed.c,
        totalTokens: billed.totalTokens,
        allowOverflow: true,
      });
    for (const acc of [totals, ...extra]) {
      acc.calls += 1;
      acc.promptTokens += billed.p;
      acc.completionTokens += billed.c;
      acc.totalTokens += billed.totalTokens;
      acc.spentMicroUsd += billed.microUsd;
    }
    return pricing && (usage !== undefined || budget) ? billed.microUsd : undefined;
  };

  return {
    async invoke(model, request, signal, extra = [], replySchema) {
      let key: string | undefined;
      let held: Reservation = { microUsd: 0, tokens: 0 };
      if (budget) {
        // Providers may count the schema as prompt tokens, so a worst-case hold has to include it.
        const counted = replySchema
          ? [...request, { role: "system" as const, content: JSON.stringify(replySchema) }]
          : request;
        held = planReservation(budget, pricing, budget.ledger.snapshot(), counted);
        key = `${prefix}:${++seq}`;
        budget.ledger.reserve({ key, maxMicroUsd: held.microUsd, maxTokens: held.tokens, calls: 1 });
      }
      const callOptions = {
        ...(held.wireMaxTokens !== undefined ? { maxTokens: held.wireMaxTokens } : {}),
        ...(replySchema ? { replySchema } : {}),
      };
      let completion: { content: string; usage?: ModelUsage };
      try {
        completion = model.completeWithUsage
          ? await model.completeWithUsage(request, signal, callOptions)
          : { content: await model.complete(request, signal, callOptions) };
      } catch (error) {
        const unbilled =
          error instanceof SemanticError && error.code === "model_unavailable" && !error.billing;
        if (!unbilled)
          record(key, held, error instanceof SemanticError ? error.billing?.usage : undefined, extra);
        else if (budget && key !== undefined) budget.ledger.cancel(key);
        if (error instanceof ReplySchemaRejectedError) return this.invoke(model, request, signal, extra);
        throw error;
      }
      const costMicroUsd = record(key, held, completion.usage, extra);
      return {
        reply: completion.content,
        ...(completion.usage ? { usage: completion.usage } : {}),
        ...(costMicroUsd !== undefined ? { costMicroUsd } : {}),
      };
    },
    metrics(acc = totals) {
      const s = budget?.ledger.snapshot();
      return {
        ...acc,
        reservedMicroUsd: s?.reservedMicroUsd ?? 0,
        ...(s?.capMicroUsd !== undefined
          ? { capMicroUsd: s.capMicroUsd, remainingMicroUsd: s.remainingMicroUsd }
          : {}),
        ...(s?.capTokens !== undefined ? { capTokens: s.capTokens, remainingTokens: s.remainingTokens } : {}),
        ...(s?.capCalls !== undefined ? { capCalls: s.capCalls, remainingCalls: s.remainingCalls } : {}),
      };
    },
  };
}
