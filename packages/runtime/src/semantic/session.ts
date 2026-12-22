// SPDX-License-Identifier: Apache-2.0
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import { BudgetExceededError, BudgetLedgerError, type ModelPricing } from "../budget/index.ts";
import { createModelMeter, type SemanticBudgetOptions, type SemanticMetrics } from "./metered-model.ts";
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
import { actReply, extractReply, observeReply, type ReplySchema } from "./reply-schema.ts";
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

export interface SemanticSessionOptions {
  readonly budget?: SemanticBudgetOptions;
  /** Optional explicit pricing when metering spend without a spending-cap ledger. */
  readonly pricing?: ModelPricing;
}

export type { SemanticBudgetOptions, SemanticMetrics } from "./metered-model.ts";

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

export function createSemanticSession(
  driver: SemanticDriver,
  model: ModelPort,
  options?: SemanticSessionOptions,
): SemanticSession {
  const transcript: SemanticTranscriptEntry[] = [];
  const meter = createModelMeter("semantic", options?.budget, options?.pricing);

  async function ask<T>(
    kind: SemanticTranscriptEntry["kind"],
    instruction: string,
    decide: (
      reply: Record<string, unknown>,
      page: SemanticPage,
    ) => Promise<Partial<SemanticTranscriptEntry> & { out: T }>,
    replySchema: (page: SemanticPage) => ReplySchema,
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
      const invoked = await meter.invoke(model, request, undefined, [], replySchema(page));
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
    metrics: () => meter.metrics(),
    recordedSteps: () =>
      transcript.flatMap((e) => (e.kind === "act" && e.step && e.receipt?.ok ? [e.step] : [])),
    act: (instruction, actOptions) =>
      ask(
        "act",
        instruction,
        async (reply, page) => {
          const planned = planStep(reply, page);
          assertSecretAuthorized(planned, page, actOptions?.authorizeSecrets);
          const receipt = await driver.act(planned.step);
          if (receipt.effect === "refused" && receipt.evidence.reason === "ambiguous_ref")
            throw new SemanticError("ambiguous_target", receipt.error ?? "executor found several matches");
          return { step: planned.step, receipt, out: { ref: planned.ref, step: planned.step, receipt } };
        },
        actReply,
      ),
    observe: (instruction) =>
      ask(
        "observe",
        instruction,
        async (reply, page) => {
          if (!Array.isArray(reply.candidates) || Object.keys(reply).length !== 1)
            throw new SemanticError(
              "model_output_invalid",
              'model output refused: expected {"candidates":[...]}',
            );
          const candidates = reply.candidates.map((c) => planStep(c, page, true));
          if (candidates.length === 0)
            throw new SemanticError("target_not_found", "model found no matching element");
          return { candidates, out: candidates };
        },
        observeReply,
      ),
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
        () => extractReply(schema),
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
