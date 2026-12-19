// SPDX-License-Identifier: Apache-2.0
import { assertNonNegativeBudgetInt, BudgetLedgerError } from "./ledger.ts";

/** 1 USD expressed in integer micro-dollars (no floating-point drift). */
export const MICRO_USD_PER_USD = 1_000_000;

/** Explicit operator-supplied model rates in integer micro-USD per 1,000,000 tokens. */
export interface ModelPricing {
  readonly promptPerMillionMicroUsd: number;
  readonly completionPerMillionMicroUsd: number;
}

const TOKENS_PER_MILLION = 1_000_000n;
const USD_DECIMAL_RE = /^(\d+)(?:\.(\d{1,6}))?$/;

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

/** Parses a non-negative decimal USD string (up to 6 fractional digits) into exact integer micro-USD. */
export function parseUsdToMicroUsd(raw: string): number {
  const match = USD_DECIMAL_RE.exec(raw.trim());
  if (!match)
    throw new BudgetLedgerError("budget_invalid_amount", `invalid USD amount ${JSON.stringify(raw)}`);
  const microUsd =
    BigInt(match[1] ?? "0") * BigInt(MICRO_USD_PER_USD) + BigInt((match[2] ?? "").padEnd(6, "0"));
  if (microUsd > BigInt(Number.MAX_SAFE_INTEGER))
    throw new BudgetLedgerError("budget_invalid_amount", `USD amount ${JSON.stringify(raw)} is too large`);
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
  type ReserveBudgetInput,
  type SettleBudgetInput,
  SpendingCapLedger,
  type SpendingCapOptions,
} from "./ledger.ts";
