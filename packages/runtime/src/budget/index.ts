// SPDX-License-Identifier: Apache-2.0
import { assertNonNegativeBudgetInt, BudgetLedgerError, usdToMicroUsd } from "./ledger.ts";

/** Explicit operator-supplied model rates in integer micro-USD per 1,000,000 tokens. */
export interface ModelPricing {
  readonly promptPerMillionMicroUsd: number;
  readonly completionPerMillionMicroUsd: number;
}

const TOKENS_PER_MILLION = 1_000_000n;

/** Converts explicit operator-supplied USD rates per 1,000,000 tokens into exact integer `ModelPricing`. */
export function modelPricingFromUsd(rates: {
  readonly promptPerMillionUsd: number | string;
  readonly completionPerMillionUsd: number | string;
}): ModelPricing {
  return {
    promptPerMillionMicroUsd: usdToMicroUsd(rates.promptPerMillionUsd),
    completionPerMillionMicroUsd: usdToMicroUsd(rates.completionPerMillionUsd),
  };
}

/** Exact integer micro-USD cost from explicit operator pricing (never guessed or inferred). */
export function calculateMicroUsd(
  usage: { readonly promptTokens: number; readonly completionTokens: number },
  pricing: ModelPricing,
): number {
  assertNonNegativeBudgetInt("promptTokens", usage.promptTokens);
  assertNonNegativeBudgetInt("completionTokens", usage.completionTokens);
  assertNonNegativeBudgetInt("promptPerMillionMicroUsd", pricing.promptPerMillionMicroUsd);
  assertNonNegativeBudgetInt("completionPerMillionMicroUsd", pricing.completionPerMillionMicroUsd);
  const num =
    BigInt(usage.promptTokens) * BigInt(pricing.promptPerMillionMicroUsd) +
    BigInt(usage.completionTokens) * BigInt(pricing.completionPerMillionMicroUsd);
  if (num === 0n) return 0;
  const microUsd = (num + TOKENS_PER_MILLION - 1n) / TOKENS_PER_MILLION;
  if (microUsd > BigInt(Number.MAX_SAFE_INTEGER))
    throw new BudgetLedgerError("budget_invalid_amount", "computed microUsd overflows safe integer range");
  return Number(microUsd);
}

export {
  type BudgetCancellation,
  BudgetExceededError,
  BudgetKeyConflictError,
  BudgetLedgerError,
  type BudgetLedgerErrorCode,
  type BudgetLimitKind,
  type BudgetReservation,
  type BudgetReservationStatus,
  type BudgetSettlement,
  type BudgetSnapshot,
  MICRO_USD_PER_USD,
  parseUsdToMicroUsd,
  type ReserveBudgetInput,
  type SettleBudgetInput,
  SpendingCapLedger,
  type SpendingCapOptions,
  usdToMicroUsd,
} from "./ledger.ts";
