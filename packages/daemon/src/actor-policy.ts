import type * as Contracts from "@belljar/contracts";
import { isLoopbackHost, WIRE_LIMITS } from "@belljar/contracts";
import { parseTargetUrl } from "@belljar/engine";

export interface ActorPolicyConfig {
  capabilityCeiling?: Contracts.ControlCapability;
  allowPublicInternet?: boolean;
  allowedOrigins?: readonly string[];
  allowLoopbackOrigins?: readonly string[];
  allowAnyLoopback?: boolean;
  maxTtlMs?: number;
}

export interface NormalizedActorPolicy {
  readonly capabilityCeiling: Contracts.ControlCapability;
  readonly allowPublicInternet: boolean;
  readonly allowedOrigins?: ReadonlySet<string>;
  readonly allowLoopbackOrigins?: ReadonlySet<string>;
  readonly allowAnyLoopback: boolean;
  readonly maxTtlMs: number;
}

export function normalizeActorPolicy(cfg: ActorPolicyConfig): NormalizedActorPolicy {
  return {
    capabilityCeiling: cfg.capabilityCeiling ?? "full",
    allowPublicInternet: cfg.allowPublicInternet ?? true,
    ...(cfg.allowedOrigins ? { allowedOrigins: new Set(cfg.allowedOrigins) } : {}),
    ...(cfg.allowLoopbackOrigins ? { allowLoopbackOrigins: new Set(cfg.allowLoopbackOrigins) } : {}),
    allowAnyLoopback: cfg.allowAnyLoopback ?? false,
    maxTtlMs: Math.min(
      WIRE_LIMITS.MAX_TTL_MS,
      Math.max(WIRE_LIMITS.MIN_TTL_MS, cfg.maxTtlMs ?? WIRE_LIMITS.MAX_TTL_MS),
    ),
  };
}

export interface DaemonApiKeyConfig extends ActorPolicyConfig {
  keyId?: string;
  key: string;
  principalId: string;
  keyVersion?: number;
}

export interface AuthenticatedApiKey extends NormalizedActorPolicy {
  readonly keyId: string;
  readonly keyHash: string;
  readonly principalId: string;
  keyVersion: number;
  revoked: boolean;
}

export interface StoredGrantRecord {
  readonly grantId: string;
  readonly tokenHash: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly scope: Contracts.GrantScope;
  readonly capability: Contracts.ControlCapability;
  readonly expiresAtMs: number;
  readonly creatorKeyId: string;
  readonly creatorKeyVersion: number;
  readonly compatibility?: Contracts.CdpCompatibilityMode;
  /** The grant that issued this one (server-side only; never part of the token). */
  readonly issuerGrantId?: string;
  revoked: boolean;
}

const CAPABILITY_RANK: Record<Contracts.ControlCapability, number> = {
  read: 1,
  interact: 2,
  full: 3,
};

export function capabilityExceeds(
  requested: Contracts.ControlCapability,
  ceiling: Contracts.ControlCapability,
): boolean {
  return CAPABILITY_RANK[requested] > CAPABILITY_RANK[ceiling];
}

export function minCapability(
  a: Contracts.ControlCapability,
  b: Contracts.ControlCapability,
): Contracts.ControlCapability {
  return CAPABILITY_RANK[a] <= CAPABILITY_RANK[b] ? a : b;
}

export function buildPolicyEnforcedEgress(
  requested: Contracts.CreateLeaseEgress | undefined,
  actor: AuthenticatedApiKey,
): { ok: true; policy: Contracts.EgressPolicy } | { ok: false; reason: string } {
  if (!requested) {
    return { ok: true, policy: {} };
  }
  const policy: Contracts.EgressPolicy = {};

  if (requested.allowPublicInternet) {
    if (!actor.allowPublicInternet) {
      return { ok: false, reason: "public_internet_forbidden_by_policy" };
    }
    policy.allowPublicInternet = true;
  }

  if (requested.allowedOrigins && requested.allowedOrigins.length > 0) {
    const allowed: string[] = [];
    for (const entry of requested.allowedOrigins) {
      const parsed = parseTargetUrl(entry);
      if (!parsed) return { ok: false, reason: "invalid_allowed_origin" };
      if (isLoopbackHost(parsed.hostname)) {
        return { ok: false, reason: "loopback_must_use_allowLoopbackOrigins" };
      }
      if (actor.allowedOrigins && !actor.allowedOrigins.has(parsed.origin)) {
        return { ok: false, reason: "origin_exceeds_policy_ceiling" };
      }
      allowed.push(parsed.origin);
    }
    policy.allowedOrigins = allowed;
  }

  if (requested.allowLoopbackOrigins && requested.allowLoopbackOrigins.length > 0) {
    const loopbackAllowed: string[] = [];
    for (const entry of requested.allowLoopbackOrigins) {
      const parsed = parseTargetUrl(entry);
      if (!parsed || !isLoopbackHost(parsed.hostname)) {
        return { ok: false, reason: "invalid_loopback_origin" };
      }
      if (!actor.allowAnyLoopback && !actor.allowLoopbackOrigins?.has(parsed.origin)) {
        return { ok: false, reason: "loopback_forbidden_by_policy" };
      }
      loopbackAllowed.push(parsed.origin);
    }
    policy.allowLoopbackOrigins = loopbackAllowed;
  }

  if (requested.followOffsiteRedirects !== undefined) {
    policy.followOffsiteRedirects = requested.followOffsiteRedirects;
  }
  if (requested.stripResourceTypes !== undefined) {
    policy.stripResourceTypes = [...requested.stripResourceTypes];
  }
  if (requested.maxBytes !== undefined) {
    policy.maxBytes = requested.maxBytes;
  }
  if (requested.readOnly !== undefined) {
    policy.readOnly = requested.readOnly;
  }

  return { ok: true, policy };
}
