// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  generateScopedTokenSecret,
  hashScopedToken,
  type LiveViewMode,
  type ReadyLease,
  type ScopedLiveViewToken,
  safeTokenHashEqual,
} from "@belljar/contracts";
import type { ScreencastFrame } from "@belljar/engine/internal";

export type LiveViewLeaseRef = Pick<ReadyLease, "leaseId" | "generation" | "principalId" | "deadlineMs">;

export interface StoredLiveViewToken {
  readonly tokenId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly scope: "live_view_read_only";
  readonly mode: LiveViewMode;
  readonly tokenHash: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  revokedAtMs?: number;
}

export type LiveViewFrameEvent = ScreencastFrame;

/** A minted live-view token; `interactive` tokens may also POST input. */
export type LiveViewToken = ScopedLiveViewToken & { readonly mode: LiveViewMode };

export class LiveViewTokenStore {
  private readonly tokensByLease = new Map<string, StoredLiveViewToken[]>();

  issue(
    lease: LiveViewLeaseRef,
    ttlMs?: number,
    options: { mode?: LiveViewMode; nowMs?: number } = {},
  ): LiveViewToken {
    const nowMs = options.nowMs ?? Date.now();
    const defaultTtlMs = Math.min(60_000, Math.max(1, lease.deadlineMs - nowMs));
    const effectiveTtl = ttlMs !== undefined ? ttlMs : defaultTtlMs;
    const expiresAtMs = Math.min(lease.deadlineMs, nowMs + effectiveTtl);

    const { token, tokenHash } = generateScopedTokenSecret("live_view");
    const tokenId = randomUUID();

    const stored: StoredLiveViewToken = {
      tokenId,
      leaseId: lease.leaseId,
      generation: lease.generation,
      principalId: lease.principalId,
      scope: "live_view_read_only",
      mode: options.mode ?? "watch",
      tokenHash,
      issuedAtMs: nowMs,
      expiresAtMs,
    };

    const existing = this.tokensByLease.get(lease.leaseId);
    if (existing) {
      existing.push(stored);
    } else {
      this.tokensByLease.set(lease.leaseId, [stored]);
    }

    return {
      ...stored,
      token,
    };
  }

  verify(
    rawToken: string | undefined,
    leaseId: string,
    generation: number,
    nowMs = Date.now(),
  ): { ok: true; record: StoredLiveViewToken } | { ok: false; reason: string } {
    if (!rawToken || rawToken.trim().length === 0) {
      return { ok: false, reason: "missing_live_view_token" };
    }
    const records = this.tokensByLease.get(leaseId);
    if (!records || records.length === 0) {
      return { ok: false, reason: "invalid_live_view_token" };
    }

    const candidateHash = hashScopedToken(rawToken);
    let matched: StoredLiveViewToken | undefined;
    for (const record of records) {
      if (safeTokenHashEqual(record.tokenHash, candidateHash)) {
        matched = record;
        break;
      }
    }
    if (!matched) {
      return { ok: false, reason: "invalid_live_view_token" };
    }
    if (matched.generation !== generation) {
      return { ok: false, reason: "stale_generation" };
    }
    if (matched.revokedAtMs !== undefined) {
      return { ok: false, reason: "token_revoked" };
    }
    if (nowMs > matched.expiresAtMs) {
      return { ok: false, reason: "token_expired" };
    }
    return { ok: true, record: matched };
  }

  revokeToken(leaseId: string, tokenIdOrHash: string, nowMs = Date.now()): boolean {
    const records = this.tokensByLease.get(leaseId);
    if (!records) return false;
    let revoked = false;
    for (const record of records) {
      if (record.tokenId === tokenIdOrHash || safeTokenHashEqual(record.tokenHash, tokenIdOrHash)) {
        if (record.revokedAtMs === undefined) {
          record.revokedAtMs = nowMs;
        }
        revoked = true;
      }
    }
    return revoked;
  }

  revokeLease(leaseId: string, nowMs = Date.now()): void {
    const records = this.tokensByLease.get(leaseId);
    if (!records) return;
    for (const record of records) {
      if (record.revokedAtMs === undefined) {
        record.revokedAtMs = nowMs;
      }
    }
  }

  listMetadata(leaseId: string): readonly StoredLiveViewToken[] {
    return (this.tokensByLease.get(leaseId) ?? []).map((r) => ({ ...r }));
  }
}
