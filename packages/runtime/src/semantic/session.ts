// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import {
  BudgetExceededError,
  BudgetLedgerError,
  type BudgetSnapshot,
  calculateMicroUsd,
  type ModelPricing,
  type SpendingCapLedger,
} from "../budget/index.ts";
import { type ModelMessage, type ModelPort, type ModelUsage, SemanticError } from "./model.ts";
import {
  assertSecretAuthorized,
  assertStepSecretAuthorized,
  buildMessages,
  type PlannedStep,
  parseReplyObject,
  planStep,
  type SecretAuthorization,
  type SemanticPage,
  throwIfRefusal,
} from "./plan.ts";
import { checkExtractSchema, type ExtractSchema, validateExtracted } from "./schema.ts";

/** What natural-language calls need from a session: Belljar's own snapshot and typed act. */
export interface SemanticDriver {
  snapshot(): Promise<SemanticPage>;
  act(step: ActionStep): Promise<ActReceipt>;
}

export interface SemanticTranscriptEntry {
  readonly kind: "act" | "observe" | "extract";
  readonly instruction: string;
  readonly model: string;
  readonly snapshotId: number;
  readonly url: string;
  /** Exactly what was sent to the model. */
  readonly request: readonly ModelMessage[];
  readonly reply?: string;
  readonly usage?: ModelUsage;
  readonly costMicroUsd?: number;
  /** The typed step Belljar ran; replay runs these with no model. */
  readonly step?: ActionStep;
  /** Belljar's executor receipt, never model text. */
  readonly receipt?: ActReceipt;
  readonly candidates?: readonly PlannedStep[];
  readonly data?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

export type { SecretAuthorization } from "./plan.ts";

export interface SemanticActOptions {
  /**
   * Explicit caller-authorized secret bindings keyed by secret name. Any model-proposed or replayed
   * secret fill or type step is refused with `SemanticError("secret_not_authorized")` unless a
   * matching binding constrains at least `origin` or `targetName`.
   */
  readonly authorizeSecrets?: Readonly<Record<string, SecretAuthorization>>;
}

export interface SemanticBudgetOptions {
  readonly ledger: SpendingCapLedger;
  readonly pricing?: ModelPricing;
  readonly reserveMaxMicroUsd?: number;
  readonly reserveMaxTokens?: number;
}

export interface SemanticSessionOptions {
  readonly budget?: SemanticBudgetOptions;
  /** Optional explicit pricing when metering spend without a spending-cap ledger. */
  readonly pricing?: ModelPricing;
}

export interface SemanticMetrics {
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly spentMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly remainingMicroUsd?: number;
  readonly capMicroUsd?: number;
  readonly capTokens?: number;
  readonly remainingTokens?: number;
  readonly capCalls?: number;
  readonly remainingCalls?: number;
}

export interface SemanticActResult {
  readonly ref: string;
  readonly step: ActionStep;
  readonly receipt: ActReceipt;
}

export interface SemanticSession {
  /** One step from an instruction, run and receipted by Belljar's executor. */
  act(instruction: string, options?: SemanticActOptions): Promise<SemanticActResult>;
  /** Typed candidate steps for an instruction; runs nothing. */
  observe(instruction: string): Promise<PlannedStep[]>;
  /** Data from the current page, strictly valid against `schema` (refused otherwise). */
  extract<T = unknown>(instruction: string, schema: unknown): Promise<T>;
  /** Exact token, call, and integer micro-dollar usage and budget metrics for this session. */
  metrics(): SemanticMetrics;
  readonly transcript: readonly SemanticTranscriptEntry[];
  /** Steps of every act so far, for `replaySteps` with zero model calls. */
  recordedSteps(): ActionStep[];
}

interface SessionMeterState {
  readonly budget: SemanticBudgetOptions | undefined;
  readonly pricing: ModelPricing | undefined;
  readonly keyPrefix: string;
  reserveSeq: number;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  spentMicroUsd: number;
}

function computeReserveMicroUsd(budget: SemanticBudgetOptions, snap: BudgetSnapshot): number {
  if (budget.reserveMaxMicroUsd !== undefined) return budget.reserveMaxMicroUsd;
  if (snap.capMicroUsd === undefined) return 0;
  if (budget.pricing !== undefined && budget.reserveMaxTokens !== undefined) {
    const rate = Math.max(
      budget.pricing.promptPerMillionMicroUsd,
      budget.pricing.completionPerMillionMicroUsd,
    );
    if (rate === 0) return 0;
    const est = calculateMicroUsd(
      { promptTokens: 0, completionTokens: budget.reserveMaxTokens },
      { promptPerMillionMicroUsd: rate, completionPerMillionMicroUsd: rate },
    );
    return Math.max(1, est);
  }
  return 1;
}

function computeReserveTokens(budget: SemanticBudgetOptions, snap: BudgetSnapshot): number {
  if (budget.reserveMaxTokens !== undefined) return budget.reserveMaxTokens;
  return snap.capTokens === undefined ? 0 : 1;
}

function errorCodeOf(error: unknown): string {
  if (
    error instanceof SemanticError ||
    error instanceof BudgetExceededError ||
    error instanceof BudgetLedgerError
  ) {
    return error.code;
  }
  return "semantic_failed";
}

async function invokeMeteredModel(
  model: ModelPort,
  request: readonly ModelMessage[],
  meter: SessionMeterState,
): Promise<{ reply: string; usage?: ModelUsage; costMicroUsd?: number }> {
  let reservationKey: string | undefined;
  if (meter.budget) {
    const snap = meter.budget.ledger.snapshot();
    const key = `${meter.keyPrefix}:${++meter.reserveSeq}`;
    meter.budget.ledger.reserve({
      key,
      maxMicroUsd: computeReserveMicroUsd(meter.budget, snap),
      maxTokens: computeReserveTokens(meter.budget, snap),
      calls: 1,
    });
    reservationKey = key;
  }
  try {
    const completion = model.completeWithUsage
      ? await model.completeWithUsage(request)
      : { content: await model.complete(request) };
    const usage = completion.usage;
    const callPrompt = usage?.promptTokens ?? 0;
    const callCompletion = usage?.completionTokens ?? 0;
    const callTotal = usage?.totalTokens ?? callPrompt + callCompletion;
    const actualMicroUsd =
      meter.pricing && usage
        ? calculateMicroUsd({ promptTokens: callPrompt, completionTokens: callCompletion }, meter.pricing)
        : 0;
    const costMicroUsd = meter.pricing && usage ? actualMicroUsd : undefined;
    if (meter.budget && reservationKey !== undefined) {
      meter.budget.ledger.settle(reservationKey, {
        actualMicroUsd,
        promptTokens: callPrompt,
        completionTokens: callCompletion,
        totalTokens: callTotal,
        allowOverflow: true,
      });
    }
    meter.calls += 1;
    meter.promptTokens += callPrompt;
    meter.completionTokens += callCompletion;
    meter.totalTokens += callTotal;
    meter.spentMicroUsd += actualMicroUsd;
    return {
      reply: completion.content,
      ...(usage ? { usage } : {}),
      ...(costMicroUsd !== undefined ? { costMicroUsd } : {}),
    };
  } catch (error) {
    if (meter.budget && reservationKey !== undefined) meter.budget.ledger.cancel(reservationKey);
    throw error;
  }
}

function buildMetrics(meter: SessionMeterState): SemanticMetrics {
  const snap = meter.budget?.ledger.snapshot();
  return {
    calls: meter.calls,
    promptTokens: meter.promptTokens,
    completionTokens: meter.completionTokens,
    totalTokens: meter.totalTokens,
    spentMicroUsd: meter.spentMicroUsd,
    reservedMicroUsd: snap?.reservedMicroUsd ?? 0,
    ...(snap?.capMicroUsd !== undefined
      ? { capMicroUsd: snap.capMicroUsd, remainingMicroUsd: snap.remainingMicroUsd }
      : {}),
    ...(snap?.capTokens !== undefined
      ? { capTokens: snap.capTokens, remainingTokens: snap.remainingTokens }
      : {}),
    ...(snap?.capCalls !== undefined ? { capCalls: snap.capCalls, remainingCalls: snap.remainingCalls } : {}),
  };
}

export function createSemanticSession(
  driver: SemanticDriver,
  model: ModelPort,
  options?: SemanticSessionOptions,
): SemanticSession {
  const transcript: SemanticTranscriptEntry[] = [];
  const meter: SessionMeterState = {
    budget: options?.budget,
    pricing: options?.budget?.pricing ?? options?.pricing,
    keyPrefix: `semantic:${randomUUID()}`,
    reserveSeq: 0,
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    spentMicroUsd: 0,
  };

  async function ask<T>(
    kind: SemanticTranscriptEntry["kind"],
    instruction: string,
    decide: (
      reply: Record<string, unknown>,
      page: SemanticPage,
    ) => Promise<Partial<SemanticTranscriptEntry> & { out: T }>,
    schema?: unknown,
  ): Promise<T> {
    if (!instruction.trim()) throw new SemanticError("invalid_instruction", "instruction is empty");
    const page = await driver.snapshot();
    const request = buildMessages(kind, instruction, page, schema);
    const base = { kind, instruction, model: model.id, snapshotId: page.snapshotId, url: page.url, request };
    let reply: string | undefined;
    let usage: ModelUsage | undefined;
    let costMicroUsd: number | undefined;
    try {
      const invoked = await invokeMeteredModel(model, request, meter);
      reply = invoked.reply;
      usage = invoked.usage;
      costMicroUsd = invoked.costMicroUsd;
      const parsed = parseReplyObject(reply);
      throwIfRefusal(parsed);
      const { out, ...rest } = await decide(parsed, page);
      transcript.push({
        ...base,
        reply,
        ...(usage ? { usage } : {}),
        ...(costMicroUsd !== undefined ? { costMicroUsd } : {}),
        ...rest,
      });
      return out;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      transcript.push({
        ...base,
        ...(reply !== undefined ? { reply } : {}),
        ...(usage ? { usage } : {}),
        ...(costMicroUsd !== undefined ? { costMicroUsd } : {}),
        error: { code: errorCodeOf(error), message },
      });
      throw error;
    }
  }

  return {
    transcript,
    metrics: () => buildMetrics(meter),
    recordedSteps: () =>
      transcript.flatMap((e) => (e.kind === "act" && e.step && e.receipt?.ok ? [e.step] : [])),
    act: (instruction, actOptions) =>
      ask("act", instruction, async (reply, page) => {
        const planned = planStep(reply, page);
        assertSecretAuthorized(planned, page, actOptions?.authorizeSecrets);
        const receipt = await driver.act(planned.step);
        if (receipt.effect === "refused" && receipt.evidence.reason === "ambiguous_ref")
          throw new SemanticError("ambiguous_target", receipt.error ?? "executor found several matches");
        return { step: planned.step, receipt, out: { ref: planned.ref, step: planned.step, receipt } };
      }),
    observe: (instruction) =>
      ask("observe", instruction, async (reply, page) => {
        if (!Array.isArray(reply.candidates) || Object.keys(reply).length !== 1)
          throw new SemanticError(
            "model_output_invalid",
            'model output refused: expected {"candidates":[...]}',
          );
        const candidates = reply.candidates.map((c) => planStep(c, page, true));
        if (candidates.length === 0)
          throw new SemanticError("target_not_found", "model found no matching element");
        return { candidates, out: candidates };
      }),
    extract: async <T>(instruction: string, rawSchema: unknown) => {
      const schema: ExtractSchema = checkExtractSchema(rawSchema);
      return ask<T>(
        "extract",
        instruction,
        async (reply, page) => {
          if (!Object.hasOwn(reply, "data") || Object.keys(reply).length !== 1)
            throw new SemanticError("model_output_invalid", 'model output refused: expected {"data": ...}');
          const hrefs = new Set(
            Object.values(page.nodes).flatMap((n) => (n.href === undefined ? [] : [n.href])),
          );
          const problems = validateExtracted(schema, reply.data, hrefs);
          if (problems.length > 0)
            throw new SemanticError(
              "model_output_invalid",
              `model output refused: ${problems.slice(0, 5).join("; ")}`,
            );
          return { data: reply.data, out: reply.data as T };
        },
        schema,
      );
    },
  };
}

/**
 * Re-runs recorded steps through Belljar's executor with zero model calls.
 * Any fill/type step carrying a secret is refused unless `options.authorizeSecrets` matches
 * the current snapshot's page origin and uniquely resolved target element.
 */
export async function replaySteps(
  driver: SemanticDriver,
  steps: readonly ActionStep[],
  options?: SemanticActOptions,
): Promise<ActReceipt[]> {
  const receipts: ActReceipt[] = [];
  for (const step of steps) {
    // Query targets resolve against the latest snapshot, so take a fresh one first.
    const page = await driver.snapshot();
    assertStepSecretAuthorized(step, page, options?.authorizeSecrets);
    const receipt = await driver.act(step);
    receipts.push(receipt);
    if (!receipt.ok) break;
  }
  return receipts;
}
