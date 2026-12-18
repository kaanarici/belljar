// SPDX-License-Identifier: Apache-2.0
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import {
  BudgetExceededError,
  createSemanticSession,
  type ModelPort,
  type ModelPricing,
  replaySteps,
  type SecretAuthorization,
  type SemanticActOptions,
  type SemanticBudgetOptions,
  type SemanticDriver,
  type SemanticMetrics,
  type SemanticSession,
  type SemanticSessionOptions,
  SpendingCapLedger,
} from "@belljar/runtime";
import type { BrowserSession } from "./session.ts";

export {
  BudgetExceededError,
  type ModelPricing,
  type SecretAuthorization,
  type SemanticActOptions,
  type SemanticBudgetOptions,
  type SemanticMetrics,
  type SemanticSessionOptions,
  SpendingCapLedger,
};

/** Belljar's own snapshot and typed act on one session, which is all the semantic layer drives. */
export function semanticDriver(session: BrowserSession): SemanticDriver {
  return {
    snapshot: () => session.snapshot({ diff: false }),
    act: (step) => session.act(step, { throwOnRefusal: false }),
  };
}

/**
 * Natural-language act, observe and extract on `session`, using only the model you pass. A model only
 * proposes typed steps; receipts always come from Belljar's executor.
 */
export function semantic(
  session: BrowserSession,
  model: ModelPort,
  options?: SemanticSessionOptions,
): SemanticSession {
  return createSemanticSession(semanticDriver(session), model, options);
}

/**
 * Replays steps recorded by `semantic(...).recordedSteps()` with no model at all.
 * Secret fill/type steps require matching `options.authorizeSecrets`.
 */
export function replaySemanticSteps(
  session: BrowserSession,
  steps: readonly ActionStep[],
  options?: SemanticActOptions,
): Promise<ActReceipt[]> {
  return replaySteps(semanticDriver(session), steps, options);
}
