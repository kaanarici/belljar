// SPDX-License-Identifier: Apache-2.0
import type { ClaimFence, CreateIntentStore } from "./intent-rules.ts";

export const DEFAULT_RECONCILE_INTERVAL_MS = 15_000;
export const DEFAULT_RECONCILE_STALE_AFTER_MS = 60_000;
export const DEFAULT_RECONCILE_CLAIM_TTL_MS = 30_000;
export const DEFAULT_RECONCILE_BATCH_SIZE = 50;

export interface ReconcileSettings {
  readonly claimOwner: string;
  readonly staleAfterMs: number;
  readonly claimTtlMs: number;
  readonly batchSize: number;
}

/**
 * One reconciliation pass: claims stale `pending` intents and resolves each fail-closed under the
 * mandatory `(incarnationId, claimOwner, claimToken)` fence. Returns how many intents it resolved.
 */
export async function reconcileStalePendingIntents(
  store: CreateIntentStore,
  settings: ReconcileSettings,
  nowMs: number,
  isClosed: () => boolean,
): Promise<number> {
  if (typeof store.claimStalePendingIntents !== "function") return 0;
  const claimed = await store.claimStalePendingIntents({
    staleBeforeMs: nowMs - settings.staleAfterMs,
    claimOwner: settings.claimOwner,
    claimTtlMs: settings.claimTtlMs,
    nowMs,
    limit: settings.batchSize,
  });
  let resolved = 0;
  for (const intent of claimed) {
    if (isClosed()) break;
    const expectedClaim: ClaimFence = {
      claimOwner: intent.claimOwner,
      claimToken: intent.claimToken,
      incarnationId: intent.incarnationId,
      claimGeneration: intent.claimGeneration,
    };
    const key = {
      principalId: intent.principalId,
      credentialId: intent.credentialId,
      idempotencyKey: intent.idempotencyKey,
      incarnationId: intent.incarnationId,
    };
    if (!intent.attempt) {
      const refused = await store.markTerminalRefusal({
        ...key,
        expectedAttemptSeq: intent.attemptSeq,
        reason: "stale_pending_unbound",
        retryAfterMs: 1_000,
        nowMs,
        expectedClaim,
      });
      if (refused) resolved += 1;
      continue;
    }

    // A stale pending attempt carries no daemon lease id, so there is nothing to reap here:
    // fail closed as lost and let the daemon's lease deadline retire any lease it did create.
    const markedLost = await store.markTerminalLost({
      ...key,
      attemptId: intent.attempt.attemptId,
      nowMs,
      expectedClaim,
    });
    if (markedLost) resolved += 1;
  }
  return resolved;
}
