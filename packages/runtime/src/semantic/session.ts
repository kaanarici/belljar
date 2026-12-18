// SPDX-License-Identifier: Apache-2.0
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import { type ModelMessage, type ModelPort, SemanticError } from "./model.ts";
import {
  assertSecretAuthorized,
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
   * Explicit caller-authorized secret bindings keyed by secret name. Any model-proposed
   * `{{secret:NAME}}` fill or type step is refused with `SemanticError("secret_not_authorized")`
   * unless a matching binding constrains at least `origin` or `targetName`.
   */
  readonly authorizeSecrets?: Readonly<Record<string, SecretAuthorization>>;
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
  readonly transcript: readonly SemanticTranscriptEntry[];
  /** Steps of every act so far, for `replaySteps` with zero model calls. */
  recordedSteps(): ActionStep[];
}

export function createSemanticSession(driver: SemanticDriver, model: ModelPort): SemanticSession {
  const transcript: SemanticTranscriptEntry[] = [];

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
    try {
      reply = await model.complete(request);
      const parsed = parseReplyObject(reply);
      throwIfRefusal(parsed);
      const { out, ...rest } = await decide(parsed, page);
      transcript.push({ ...base, reply, ...rest });
      return out;
    } catch (error) {
      const code = error instanceof SemanticError ? error.code : "semantic_failed";
      const message = error instanceof Error ? error.message : String(error);
      transcript.push({ ...base, ...(reply !== undefined ? { reply } : {}), error: { code, message } });
      throw error;
    }
  }

  return {
    transcript,
    recordedSteps: () =>
      transcript.flatMap((e) => (e.kind === "act" && e.step && e.receipt?.ok ? [e.step] : [])),
    act: (instruction, options) =>
      ask("act", instruction, async (reply, page) => {
        const planned = planStep(reply, page);
        assertSecretAuthorized(planned, page, options?.authorizeSecrets);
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

/** Re-runs recorded steps through Belljar's executor. No model is involved. */
export async function replaySteps(
  driver: SemanticDriver,
  steps: readonly ActionStep[],
): Promise<ActReceipt[]> {
  const receipts: ActReceipt[] = [];
  for (const step of steps) {
    // Query targets resolve against the latest snapshot, so take a fresh one first.
    await driver.snapshot();
    const receipt = await driver.act(step);
    receipts.push(receipt);
    if (!receipt.ok) break;
  }
  return receipts;
}
