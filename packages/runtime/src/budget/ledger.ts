// SPDX-License-Identifier: Apache-2.0

export type BudgetLimitKind = "micro_usd" | "tokens" | "calls";
export type BudgetReservationStatus = "reserved" | "settled" | "cancelled";
export type BudgetLedgerErrorCode =
  | "budget_key_conflict"
  | "budget_reservation_not_found"
  | "budget_reservation_closed"
  | "budget_settlement_overflow"
  | "budget_invalid_amount";

export class BudgetExceededError extends Error {
  override readonly name = "BudgetExceededError";
  readonly code = "budget_exceeded" as const;
  readonly remaining: number;
  readonly requested: number;
  readonly cap: number;
  constructor(
    readonly limit: BudgetLimitKind,
    detail: { remaining: number; requested: number; cap: number },
  ) {
    super(
      `budget exceeded (${limit}): requested ${detail.requested}, remaining ${detail.remaining}, cap ${detail.cap}`,
    );
    this.remaining = detail.remaining;
    this.requested = detail.requested;
    this.cap = detail.cap;
  }
}

export class BudgetLedgerError extends Error {
  override readonly name: string = "BudgetLedgerError";
  constructor(
    readonly code: BudgetLedgerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export class BudgetKeyConflictError extends BudgetLedgerError {
  override readonly name = "BudgetKeyConflictError";
  override readonly code = "budget_key_conflict" as const;
  constructor(
    readonly key: string,
    message: string,
  ) {
    super("budget_key_conflict", message);
  }
}

export interface SpendingCapOptions {
  readonly maxMicroUsd?: number;
  readonly maxCostUsd?: number | string;
  readonly maxTokens?: number;
  readonly maxCalls?: number;
}

export interface ReserveBudgetInput {
  readonly key: string;
  readonly maxMicroUsd?: number;
  readonly maxTokens?: number;
  readonly calls?: number;
}

export interface BudgetReservation {
  readonly key: string;
  readonly maxMicroUsd: number;
  readonly maxTokens: number;
  readonly calls: number;
  readonly status: BudgetReservationStatus;
}

export interface SettleBudgetInput {
  readonly actualMicroUsd: number;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
  readonly allowOverflow?: boolean;
}

export interface BudgetSettlement {
  readonly key: string;
  readonly actualMicroUsd: number;
  readonly refundedMicroUsd: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly refundedTokens: number;
}

export interface BudgetCancellation {
  readonly key: string;
  readonly releasedMicroUsd: number;
  readonly releasedTokens: number;
  readonly releasedCalls: number;
  readonly alreadyCancelled: boolean;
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

interface ReservationRecord extends BudgetReservation {
  status: BudgetReservationStatus;
  settlement?: BudgetSettlement;
}

/** 1 USD expressed in integer micro-dollars (no floating-point drift). */
export const MICRO_USD_PER_USD = 1_000_000;

const USD_DECIMAL_RE = /^(\d+)(?:\.(\d{1,6}))?$/;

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

/** Converts a non-negative USD string or finite number (up to 6 fractional digits) into exact integer micro-USD. */
export function usdToMicroUsd(amount: number | string): number {
  if (typeof amount === "string") return parseUsdToMicroUsd(amount);
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)
    throw new BudgetLedgerError("budget_invalid_amount", `invalid USD amount ${String(amount)}`);
  return parseUsdToMicroUsd(String(amount));
}

export function assertNonNegativeBudgetInt(label: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new BudgetLedgerError("budget_invalid_amount", `${label} must be a non-negative integer`);
}

function safeAdd(label: string, a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum))
    throw new BudgetLedgerError("budget_invalid_amount", `${label} overflows safe integer range`);
  return sum;
}

/** Synchronous reserve-before-spend integer micro-dollar and token ledger. */
export class SpendingCapLedger {
  private readonly capMicroUsd: number | undefined;
  private readonly capTokens: number | undefined;
  private readonly capCalls: number | undefined;
  private reservedMicroUsd = 0;
  private spentMicroUsd = 0;
  private reservedTokens = 0;
  private reservedCalls = 0;
  private calls = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private totalTokens = 0;
  private readonly reservations = new Map<string, ReservationRecord>();

  constructor(options: SpendingCapOptions) {
    if (options.maxMicroUsd !== undefined && options.maxCostUsd !== undefined)
      throw new BudgetLedgerError("budget_invalid_amount", "pass either maxMicroUsd or maxCostUsd, not both");
    if (options.maxMicroUsd !== undefined) assertNonNegativeBudgetInt("maxMicroUsd", options.maxMicroUsd);
    if (options.maxTokens !== undefined) assertNonNegativeBudgetInt("maxTokens", options.maxTokens);
    if (options.maxCalls !== undefined) assertNonNegativeBudgetInt("maxCalls", options.maxCalls);
    this.capMicroUsd =
      options.maxCostUsd !== undefined ? usdToMicroUsd(options.maxCostUsd) : options.maxMicroUsd;
    this.capTokens = options.maxTokens;
    this.capCalls = options.maxCalls;
  }

  /** Atomically reserves budget headroom BEFORE any external model or proxy call. */
  reserve(input: ReserveBudgetInput): BudgetReservation {
    if (typeof input.key !== "string" || input.key.trim().length === 0)
      throw new BudgetLedgerError("budget_invalid_amount", "reservation key must be non-empty");
    const maxMicroUsd = input.maxMicroUsd ?? 0;
    const maxTokens = input.maxTokens ?? 0;
    const calls = input.calls ?? 1;
    assertNonNegativeBudgetInt("maxMicroUsd", maxMicroUsd);
    assertNonNegativeBudgetInt("maxTokens", maxTokens);
    assertNonNegativeBudgetInt("calls", calls);

    const existing = this.reservations.get(input.key);
    if (existing) {
      if (
        existing.maxMicroUsd !== maxMicroUsd ||
        existing.maxTokens !== maxTokens ||
        existing.calls !== calls
      )
        throw new BudgetKeyConflictError(input.key, `reservation key ${JSON.stringify(input.key)} conflicts`);
      return toView(existing);
    }

    this.checkCap("micro_usd", this.capMicroUsd, this.spentMicroUsd, this.reservedMicroUsd, maxMicroUsd);
    this.checkCap("tokens", this.capTokens, this.totalTokens, this.reservedTokens, maxTokens);
    this.checkCap("calls", this.capCalls, this.calls, this.reservedCalls, calls);

    const nextMicro = safeAdd("reservedMicroUsd", this.reservedMicroUsd, maxMicroUsd);
    const nextTokens = safeAdd("reservedTokens", this.reservedTokens, maxTokens);
    const nextCalls = safeAdd("reservedCalls", this.reservedCalls, calls);
    this.reservedMicroUsd = nextMicro;
    this.reservedTokens = nextTokens;
    this.reservedCalls = nextCalls;
    const record: ReservationRecord = { key: input.key, maxMicroUsd, maxTokens, calls, status: "reserved" };
    this.reservations.set(input.key, record);
    return toView(record);
  }

  /** Reconciles actual spend and refunds unused reserved headroom immediately. */
  settle(key: string, input: SettleBudgetInput): BudgetSettlement {
    const { actualMicroUsd } = input;
    const promptTokens = input.promptTokens ?? 0;
    const completionTokens = input.completionTokens ?? 0;
    const totalTokens = input.totalTokens ?? safeAdd("totalTokens", promptTokens, completionTokens);
    assertNonNegativeBudgetInt("actualMicroUsd", actualMicroUsd);
    assertNonNegativeBudgetInt("promptTokens", promptTokens);
    assertNonNegativeBudgetInt("completionTokens", completionTokens);
    assertNonNegativeBudgetInt("totalTokens", totalTokens);
    if (totalTokens < promptTokens + completionTokens)
      throw new BudgetLedgerError("budget_invalid_amount", "totalTokens is less than prompt + completion");

    const record = this.requireRecord(key);
    if (record.status === "settled" && record.settlement) {
      const p = record.settlement;
      if (
        p.actualMicroUsd === actualMicroUsd &&
        p.promptTokens === promptTokens &&
        p.completionTokens === completionTokens &&
        p.totalTokens === totalTokens
      )
        return { ...p };
      throw new BudgetKeyConflictError(key, `reservation ${JSON.stringify(key)} already settled differently`);
    }
    if (record.status === "cancelled")
      throw new BudgetLedgerError(
        "budget_reservation_closed",
        `reservation ${JSON.stringify(key)} cancelled`,
      );
    if (!input.allowOverflow) {
      if (actualMicroUsd > record.maxMicroUsd)
        throw new BudgetLedgerError(
          "budget_settlement_overflow",
          `actualMicroUsd (${actualMicroUsd}) exceeds reserved (${record.maxMicroUsd})`,
        );
      if ((record.maxTokens > 0 || this.capTokens !== undefined) && totalTokens > record.maxTokens)
        throw new BudgetLedgerError(
          "budget_settlement_overflow",
          `totalTokens (${totalTokens}) exceeds reserved (${record.maxTokens})`,
        );
    }

    const nextSpent = safeAdd("spentMicroUsd", this.spentMicroUsd, actualMicroUsd);
    const nextPrompt = safeAdd("promptTokens", this.promptTokens, promptTokens);
    const nextComp = safeAdd("completionTokens", this.completionTokens, completionTokens);
    const nextTotal = safeAdd("totalTokens", this.totalTokens, totalTokens);
    const nextCalls = safeAdd("calls", this.calls, record.calls);
    this.releaseReserved(record);
    this.spentMicroUsd = nextSpent;
    this.promptTokens = nextPrompt;
    this.completionTokens = nextComp;
    this.totalTokens = nextTotal;
    this.calls = nextCalls;

    const settlement: BudgetSettlement = {
      key,
      actualMicroUsd,
      refundedMicroUsd: Math.max(0, record.maxMicroUsd - actualMicroUsd),
      promptTokens,
      completionTokens,
      totalTokens,
      refundedTokens: Math.max(0, record.maxTokens - totalTokens),
    };
    record.status = "settled";
    record.settlement = settlement;
    return { ...settlement };
  }

  /** Releases a reserved entry back to available budget on transport or provider failure. */
  cancel(key: string): BudgetCancellation {
    const record = this.requireRecord(key);
    const base = {
      key,
      releasedMicroUsd: record.maxMicroUsd,
      releasedTokens: record.maxTokens,
      releasedCalls: record.calls,
    };
    if (record.status === "cancelled") return { ...base, alreadyCancelled: true };
    if (record.status === "settled")
      throw new BudgetLedgerError("budget_reservation_closed", `reservation ${JSON.stringify(key)} settled`);
    this.releaseReserved(record);
    record.status = "cancelled";
    return { ...base, alreadyCancelled: false };
  }

  /** Exact integer snapshot of caps, reserved headroom, settled spend, tokens, and call counts. */
  snapshot(): BudgetSnapshot {
    const rem = (cap: number | undefined, used: number, res: number) =>
      cap === undefined ? undefined : Math.max(0, cap - used - res);
    const remainingMicroUsd = rem(this.capMicroUsd, this.spentMicroUsd, this.reservedMicroUsd);
    const remainingTokens = rem(this.capTokens, this.totalTokens, this.reservedTokens);
    const remainingCalls = rem(this.capCalls, this.calls, this.reservedCalls);
    return {
      ...(this.capMicroUsd !== undefined ? { capMicroUsd: this.capMicroUsd, remainingMicroUsd } : {}),
      reservedMicroUsd: this.reservedMicroUsd,
      spentMicroUsd: this.spentMicroUsd,
      ...(this.capTokens !== undefined ? { capTokens: this.capTokens, remainingTokens } : {}),
      reservedTokens: this.reservedTokens,
      ...(this.capCalls !== undefined ? { capCalls: this.capCalls, remainingCalls } : {}),
      reservedCalls: this.reservedCalls,
      calls: this.calls,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.totalTokens,
    };
  }

  private releaseReserved(record: ReservationRecord): void {
    this.reservedMicroUsd -= record.maxMicroUsd;
    this.reservedTokens -= record.maxTokens;
    this.reservedCalls -= record.calls;
  }

  private requireRecord(key: string): ReservationRecord {
    const record = this.reservations.get(key);
    if (!record)
      throw new BudgetLedgerError(
        "budget_reservation_not_found",
        `unknown reservation ${JSON.stringify(key)}`,
      );
    return record;
  }

  private checkCap(
    limit: BudgetLimitKind,
    cap: number | undefined,
    used: number,
    reserved: number,
    requested: number,
  ): void {
    if (cap === undefined) return;
    const rawRemaining = cap - used - reserved;
    if (requested > rawRemaining)
      throw new BudgetExceededError(limit, { requested, remaining: Math.max(0, rawRemaining), cap });
  }
}

const toView = (r: ReservationRecord): BudgetReservation => ({
  key: r.key,
  maxMicroUsd: r.maxMicroUsd,
  maxTokens: r.maxTokens,
  calls: r.calls,
  status: r.status,
});
