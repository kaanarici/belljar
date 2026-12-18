// SPDX-License-Identifier: Apache-2.0
import type { ActionStep, ActReceipt } from "@belljar/contracts";
import {
  createSemanticSession,
  type ModelPort,
  replaySteps,
  type SemanticDriver,
  type SemanticSession,
} from "@belljar/runtime";
import type { BrowserSession } from "./session.ts";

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
export function semantic(session: BrowserSession, model: ModelPort): SemanticSession {
  return createSemanticSession(semanticDriver(session), model);
}

/** Replays steps recorded by `semantic(...).recordedSteps()` with no model at all. */
export function replaySemanticSteps(
  session: BrowserSession,
  steps: readonly ActionStep[],
): Promise<ActReceipt[]> {
  return replaySteps(semanticDriver(session), steps);
}
