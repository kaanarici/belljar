import { randomUUID } from "node:crypto";
import { BelljarError } from "./errors.ts";
import type { ActionRefusalReason } from "./runtime.ts";
import { generateScopedTokenSecret, hashScopedToken, safeTokenHashEqual } from "./scoped-token.ts";
import { StaleGenerationError } from "./state-machine.ts";
import type { ControlCapability, ControlRole, ReadyLease, ScopedControlToken } from "./types.ts";

export type ControlAuthErrorReason =
  | "missing_control_token"
  | "invalid_control_token"
  | "token_expired"
  | "token_revoked"
  | "principal_mismatch"
  | "role_mismatch"
  | "capability_exceeded"
  | "observer_mutation_forbidden"
  | "owner_already_attached";

export class ControlAuthError extends BelljarError {
  readonly code = "CONTROL_AUTH_FAILED";
  readonly reason: ControlAuthErrorReason;
  readonly leaseId: string;

  constructor(reason: ControlAuthErrorReason, leaseId: string, detail?: string) {
    super(
      detail
        ? `Control auth failed (${reason}) for lease ${leaseId}: ${detail}`
        : `Control auth failed (${reason}) for lease ${leaseId}`,
    );
    this.name = "ControlAuthError";
    this.reason = reason;
    this.leaseId = leaseId;
  }
}

export class ActionRefusalError extends BelljarError {
  readonly code = "ACTION_REFUSED";
  readonly reason: ActionRefusalReason;

  constructor(reason: ActionRefusalReason, detail: string) {
    super(detail);
    this.name = "ActionRefusalError";
    this.reason = reason;
  }
}

export class ActionUnknownAfterDispatchError extends BelljarError {
  readonly code = "ACTION_UNKNOWN_AFTER_DISPATCH";
  readonly outcome = "action_unknown_after_dispatch" as const;
  readonly verb: string;
  readonly actionId: string;
  readonly nonIdempotent = true;

  constructor(verb: string, actionId: string, causeMessage: string) {
    super(
      `Control channel broke after dispatching non-idempotent "${verb}" (${actionId}); outcome is unknown and must not be auto-retried: ${causeMessage}`,
    );
    this.name = "ActionUnknownAfterDispatchError";
    this.verb = verb;
    this.actionId = actionId;
  }
}

const CAPABILITY_RANK: Record<ControlCapability, number> = {
  read: 1,
  interact: 2,
  full: 3,
};

const INTERNAL_READY_TOKEN_SYMBOL = Symbol.for("@belljar/internal-ready-token");
const DEFAULT_OBSERVER_TOKEN_TTL_MS = 60_000;

export function attachInternalReadyToken(lease: ReadyLease, rawToken: string): ReadyLease {
  Object.defineProperty(lease, INTERNAL_READY_TOKEN_SYMBOL, {
    value: rawToken,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return lease;
}

export function readInternalReadyToken(lease: ReadyLease): string | undefined {
  const holder = lease as ReadyLease & { [INTERNAL_READY_TOKEN_SYMBOL]?: unknown };
  const value = holder[INTERNAL_READY_TOKEN_SYMBOL];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function generateControlTokenSecret(role: ControlRole = "owner"): {
  token: string;
  tokenHash: string;
} {
  const { token, tokenHash } = generateScopedTokenSecret(role === "observer" ? "observer" : "control");
  return { token, tokenHash };
}

export interface StoredControlToken {
  readonly tokenId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly role: ControlRole;
  readonly capability: ControlCapability;
  readonly tokenHash: string;
  readonly issuedAtMs: number;
  expiresAtMs: number;
  revokedAtMs?: number;
}

export interface IssueControlTokenParams {
  leaseId: string;
  generation: number;
  principalId: string;
  role: ControlRole;
  capability?: ControlCapability;
  ttlMs?: number;
  leaseDeadlineMs: number;
  nowMs?: number;
}

export interface VerifyControlTokenParams {
  leaseId: string;
  generation: number;
  principalId: string;
  rawToken: string | undefined;
  requestedCapability: ControlCapability;
  requestedRole?: ControlRole;
  nowMs?: number;
}

export class ControlTokenStore {
  private readonly tokensByLease = new Map<string, StoredControlToken[]>();

  issue(params: IssueControlTokenParams): ScopedControlToken {
    const now = params.nowMs ?? Date.now();
    const effectiveCapability: ControlCapability =
      params.role === "observer" ? "read" : (params.capability ?? "full");
    if (params.role === "observer" && params.capability && params.capability !== "read") {
      throw new ControlAuthError(
        "capability_exceeded",
        params.leaseId,
        `observer role cannot be issued capability "${params.capability}"`,
      );
    }

    // Owner tokens default to the lease deadline: the store is stateful so revoke/expiry fences them
    // immediately, and attached owner controls hold one verified record for the life of the lease.
    const defaultExpiresAtMs =
      params.role === "owner"
        ? params.leaseDeadlineMs
        : Math.min(params.leaseDeadlineMs, now + DEFAULT_OBSERVER_TOKEN_TTL_MS);
    const expiresAtMs =
      params.ttlMs !== undefined ? Math.min(params.leaseDeadlineMs, now + params.ttlMs) : defaultExpiresAtMs;
    const { token, tokenHash } = generateControlTokenSecret(params.role);
    const tokenId = randomUUID();

    const stored: StoredControlToken = {
      tokenId,
      leaseId: params.leaseId,
      generation: params.generation,
      principalId: params.principalId,
      role: params.role,
      capability: effectiveCapability,
      tokenHash,
      issuedAtMs: now,
      expiresAtMs,
    };

    const existing = this.tokensByLease.get(params.leaseId);
    if (existing) {
      existing.push(stored);
    } else {
      this.tokensByLease.set(params.leaseId, [stored]);
    }

    return {
      ...stored,
      token,
    };
  }

  verify(params: VerifyControlTokenParams): StoredControlToken {
    const now = params.nowMs ?? Date.now();
    if (!params.rawToken || params.rawToken.trim().length === 0) {
      throw new ControlAuthError(
        "missing_control_token",
        params.leaseId,
        "opaque leaseId alone confers zero connect authority; provide a scoped control token",
      );
    }

    const records = this.tokensByLease.get(params.leaseId);
    if (!records || records.length === 0) {
      throw new ControlAuthError("invalid_control_token", params.leaseId, "no tokens issued for lease");
    }

    const candidateHash = hashScopedToken(params.rawToken);
    let matched: StoredControlToken | undefined;
    for (const record of records) {
      if (safeTokenHashEqual(record.tokenHash, candidateHash)) {
        matched = record;
        break;
      }
    }

    if (!matched) {
      throw new ControlAuthError("invalid_control_token", params.leaseId, "token digest mismatch");
    }

    if (matched.generation !== params.generation) {
      throw new StaleGenerationError(params.leaseId, params.generation, matched.generation);
    }

    if (matched.principalId !== params.principalId) {
      throw new ControlAuthError("principal_mismatch", params.leaseId, "token principal mismatch");
    }

    if (matched.revokedAtMs !== undefined) {
      throw new ControlAuthError("token_revoked", params.leaseId, `token ${matched.tokenId} was revoked`);
    }

    if (now > matched.expiresAtMs) {
      throw new ControlAuthError("token_expired", params.leaseId, `token ${matched.tokenId} expired`);
    }

    if (params.requestedRole && matched.role !== params.requestedRole) {
      throw new ControlAuthError(
        "role_mismatch",
        params.leaseId,
        `requested role "${params.requestedRole}" does not match token role "${matched.role}"`,
      );
    }

    if (matched.role === "observer" && params.requestedCapability !== "read") {
      throw new ControlAuthError(
        "capability_exceeded",
        params.leaseId,
        `observer token cannot open "${params.requestedCapability}" capability`,
      );
    }

    if (CAPABILITY_RANK[params.requestedCapability] > CAPABILITY_RANK[matched.capability]) {
      throw new ControlAuthError(
        "capability_exceeded",
        params.leaseId,
        `requested capability "${params.requestedCapability}" exceeds grant "${matched.capability}"`,
      );
    }

    return matched;
  }

  assertActiveRecord(record: StoredControlToken, nowMs = Date.now()): void {
    if (record.revokedAtMs !== undefined) {
      throw new ControlAuthError("token_revoked", record.leaseId, `token ${record.tokenId} was revoked`);
    }
    if (nowMs > record.expiresAtMs) {
      throw new ControlAuthError("token_expired", record.leaseId, `token ${record.tokenId} expired`);
    }
  }

  /** Tokens that last as long as their lease follow it to its new deadline. */
  extendLease(leaseId: string, fromMs: number, toMs: number): void {
    for (const record of this.tokensByLease.get(leaseId) ?? [])
      if (record.expiresAtMs === fromMs) record.expiresAtMs = toMs;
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

  listMetadata(leaseId: string): readonly StoredControlToken[] {
    return (this.tokensByLease.get(leaseId) ?? []).map((r) => ({ ...r }));
  }
}
