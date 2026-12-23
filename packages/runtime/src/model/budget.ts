// SPDX-License-Identifier: Apache-2.0
// What a model may cost, in whole micro-USD so that nothing is lost to rounding. The most a call can cost is held
// before it is made and settled after it, so that calls at the same time cannot spend more than the cap together.
import { BelljarError, defined } from "@belljar/contracts";

export class BudgetExceededError extends BelljarError {
  override readonly name = "BudgetExceededError";
  readonly code = "budget_exceeded";
  constructor(
    readonly limit: "micro_usd" | "tokens" | "calls",
    readonly requested: number,
    readonly remaining: number,
    readonly cap: number,
  ) {
    super(`budget exceeded (${limit}): requested ${requested}, remaining ${remaining}, cap ${cap}`);
  }
}
export class BudgetLedgerError extends BelljarError {
  override readonly name = "BudgetLedgerError";
  constructor(
    readonly code: "budget_invalid_amount" | "budget_reservation_not_found" | "budget_key_conflict",
    message: string,
  ) {
    super(message);
  }
}

/** What the operator says a million tokens cost. It is never guessed. */
export interface ModelPricing {
  readonly promptPerMillionMicroUsd: number;
  readonly completionPerMillionMicroUsd: number;
}
const MILLION = 1_000_000n;

/** An amount in USD with up to six decimals. */
export function usdToMicroUsd(amount: number | string): number {
  const [, whole, decimals = ""] = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(amount).trim()) ?? [];
  const microUsd = Number(BigInt(whole ?? 0) * MILLION + BigInt(decimals.padEnd(6, "0")));
  if (whole !== undefined && Number.isSafeInteger(microUsd)) return microUsd;
  throw new BudgetLedgerError("budget_invalid_amount", `invalid USD amount ${JSON.stringify(amount)}`);
}

export const modelPricingFromUsd = (rates: {
  readonly promptPerMillionUsd: number | string;
  readonly completionPerMillionUsd: number | string;
}): ModelPricing => ({
  promptPerMillionMicroUsd: usdToMicroUsd(rates.promptPerMillionUsd),
  completionPerMillionMicroUsd: usdToMicroUsd(rates.completionPerMillionUsd),
});

/** Rounded up, so that it is never too little. */
export function calculateMicroUsd(
  { promptTokens, completionTokens }: { readonly promptTokens: number; readonly completionTokens: number },
  pricing: ModelPricing,
): number {
  const cost =
    BigInt(promptTokens) * BigInt(pricing.promptPerMillionMicroUsd) +
    BigInt(completionTokens) * BigInt(pricing.completionPerMillionMicroUsd);
  return Number((cost + MILLION - 1n) / MILLION);
}

export interface SpendingCapOptions {
  readonly maxMicroUsd?: number;
  /** The same in USD. */
  readonly maxCostUsd?: number | string;
  readonly maxTokens?: number;
  readonly maxCalls?: number;
}
export interface ReserveBudgetInput {
  /** Names the call until it is settled or cancelled. */
  readonly key: string;
  readonly maxMicroUsd?: number;
  readonly maxTokens?: number;
  readonly calls?: number;
}
export interface SettleBudgetInput {
  readonly actualMicroUsd: number;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
}
export interface BudgetSnapshot {
  readonly capMicroUsd?: number;
  readonly reservedMicroUsd: number;
  readonly spentMicroUsd: number;
  readonly remainingMicroUsd?: number;
  readonly capTokens?: number;
  readonly reservedTokens: number;
  readonly remainingTokens?: number;
  readonly capCalls?: number;
  readonly reservedCalls: number;
  readonly remainingCalls?: number;
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

/** One cap: what is spent, what is held for calls under way, and what is left. */
class Purse {
  spent = 0;
  held = 0;
  constructor(
    readonly limit: BudgetExceededError["limit"],
    readonly cap: number | undefined,
  ) {
    if (cap !== undefined && !(Number.isSafeInteger(cap) && cap >= 0))
      throw new BudgetLedgerError("budget_invalid_amount", `the cap of ${limit} must be a whole number`);
  }
  get left(): number | undefined {
    return this.cap === undefined ? undefined : Math.max(0, this.cap - this.spent - this.held);
  }
  assertHas(amount: number): void {
    const { limit, cap, left } = this;
    if (!(Number.isSafeInteger(amount) && amount >= 0))
      throw new BudgetLedgerError("budget_invalid_amount", `${limit} must be a whole number: ${amount}`);
    if (cap !== undefined && left !== undefined && amount > left)
      throw new BudgetExceededError(limit, amount, left, cap);
  }
}

const PURSES = ["microUsd", "tokens", "calls"] as const;
type Amounts = Readonly<Record<(typeof PURSES)[number], number>>;

/** A spending cap that several sessions and tasks can share. */
export class SpendingCapLedger {
  readonly #purses: Readonly<Record<(typeof PURSES)[number], Purse>>;
  readonly #held = new Map<string, Amounts>();
  #promptTokens = 0;
  #completionTokens = 0;

  constructor({ maxMicroUsd, maxCostUsd, maxTokens, maxCalls }: SpendingCapOptions) {
    if (maxMicroUsd !== undefined && maxCostUsd !== undefined)
      throw new BudgetLedgerError("budget_invalid_amount", "pass either maxMicroUsd or maxCostUsd, not both");
    const cap = maxCostUsd === undefined ? maxMicroUsd : usdToMicroUsd(maxCostUsd);
    this.#purses = {
      microUsd: new Purse("micro_usd", cap),
      tokens: new Purse("tokens", maxTokens),
      calls: new Purse("calls", maxCalls),
    };
  }

  /** Before a call: holds the most it can cost, or throws `BudgetExceededError`. */
  reserve({ key, maxMicroUsd: microUsd = 0, maxTokens: tokens = 0, calls = 1 }: ReserveBudgetInput): void {
    if (this.#held.has(key))
      throw new BudgetLedgerError("budget_key_conflict", `call ${JSON.stringify(key)} is held already`);
    const amounts = { microUsd, tokens, calls };
    for (const name of PURSES) this.#purses[name].assertHas(amounts[name]);
    for (const name of PURSES) this.#purses[name].held += amounts[name];
    this.#held.set(key, amounts);
  }
  #release(key: string): Amounts {
    const amounts = this.#held.get(key);
    if (!amounts)
      throw new BudgetLedgerError("budget_reservation_not_found", `call ${JSON.stringify(key)} is not held`);
    this.#held.delete(key);
    for (const name of PURSES) this.#purses[name].held -= amounts[name];
    return amounts;
  }
  /** After it: what it did cost, even if that is more than was held. */
  settle(key: string, spent: SettleBudgetInput): void {
    const { actualMicroUsd, promptTokens = 0, completionTokens = 0, totalTokens = 0 } = spent;
    const { microUsd, tokens, calls } = this.#purses;
    calls.spent += this.#release(key).calls;
    microUsd.spent += actualMicroUsd;
    tokens.spent += Math.max(totalTokens, promptTokens + completionTokens);
    this.#promptTokens += promptTokens;
    this.#completionTokens += completionTokens;
  }
  /** It was never made. */
  cancel(key: string): void {
    this.#release(key);
  }

  snapshot(): BudgetSnapshot {
    const { microUsd, tokens, calls } = this.#purses;
    return defined({
      capMicroUsd: microUsd.cap,
      reservedMicroUsd: microUsd.held,
      spentMicroUsd: microUsd.spent,
      remainingMicroUsd: microUsd.left,
      capTokens: tokens.cap,
      reservedTokens: tokens.held,
      remainingTokens: tokens.left,
      capCalls: calls.cap,
      reservedCalls: calls.held,
      remainingCalls: calls.left,
      calls: calls.spent,
      promptTokens: this.#promptTokens,
      completionTokens: this.#completionTokens,
      totalTokens: tokens.spent,
    });
  }
}
