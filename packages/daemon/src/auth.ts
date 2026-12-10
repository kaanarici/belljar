// SPDX-License-Identifier: Apache-2.0
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  type CdpCompatibilityMode,
  type ControlCapability,
  type CreateLeaseEgress,
  type EgressPolicy,
  type GrantScope,
  type GrantWire,
  hashScopedToken,
  ROUTER_PRINCIPAL_HEADER,
  safeTokenHashEqual,
  verifyRouterPrincipalAssertion,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { isLoopbackIp, parseTargetUrl } from "@belljar/engine";

export interface DaemonApiKeyConfig {
  keyId?: string;
  key: string;
  principalId: string;
  capabilityCeiling?: ControlCapability;
  allowPublicInternet?: boolean;
  allowedOrigins?: readonly string[];
  allowLoopbackOrigins?: readonly string[];
  allowAnyLoopback?: boolean;
  maxTtlMs?: number;
  keyVersion?: number;
}

export interface AuthenticatedApiKey {
  readonly keyId: string;
  readonly keyHash: string;
  readonly principalId: string;
  readonly capabilityCeiling: ControlCapability;
  readonly allowPublicInternet: boolean;
  readonly allowedOrigins?: ReadonlySet<string>;
  readonly allowLoopbackOrigins?: ReadonlySet<string>;
  readonly allowAnyLoopback: boolean;
  readonly maxTtlMs: number;
  keyVersion: number;
  revoked: boolean;
}

export interface StoredGrantRecord {
  readonly grantId: string;
  readonly tokenHash: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly scope: GrantScope;
  readonly capability: ControlCapability;
  readonly expiresAtMs: number;
  readonly creatorKeyId: string;
  readonly creatorKeyVersion: number;
  readonly compatibility?: CdpCompatibilityMode;
  revoked: boolean;
}

const CAPABILITY_RANK: Record<ControlCapability, number> = {
  read: 1,
  interact: 2,
  full: 3,
};

export function capabilityExceeds(requested: ControlCapability, ceiling: ControlCapability): boolean {
  return CAPABILITY_RANK[requested] > CAPABILITY_RANK[ceiling];
}

export function minCapability(a: ControlCapability, b: ControlCapability): ControlCapability {
  return CAPABILITY_RANK[a] <= CAPABILITY_RANK[b] ? a : b;
}

export interface RouterServiceTokenConfig {
  tokenId?: string;
  token: string;
  capabilityCeiling?: ControlCapability;
  allowPublicInternet?: boolean;
  allowedOrigins?: readonly string[];
  allowLoopbackOrigins?: readonly string[];
  allowAnyLoopback?: boolean;
  maxTtlMs?: number;
}

interface StoredRouterServiceToken {
  readonly tokenId: string;
  readonly rawToken: string;
  readonly tokenHash: string;
  readonly capabilityCeiling: ControlCapability;
  readonly allowPublicInternet: boolean;
  readonly allowedOrigins?: ReadonlySet<string>;
  readonly allowLoopbackOrigins?: ReadonlySet<string>;
  readonly allowAnyLoopback: boolean;
  readonly maxTtlMs: number;
}

export class DaemonAuthStore {
  private readonly bootSecret: Buffer;
  private readonly apiKeys: AuthenticatedApiKey[] = [];
  private readonly apiKeysById = new Map<string, AuthenticatedApiKey>();
  private readonly routerServiceTokens: StoredRouterServiceToken[] = [];
  private readonly capacityReaderHashes: string[] = [];
  private readonly adminTokenHashes: string[] = [];
  private readonly grantsById = new Map<string, StoredGrantRecord>();
  private readonly grantsByLease = new Map<string, Set<string>>();

  constructor(options: {
    apiKeys: readonly DaemonApiKeyConfig[];
    routerServiceTokens?: readonly (string | RouterServiceTokenConfig)[];
    capacityReaderKeys?: readonly string[];
    adminTokens?: readonly string[];
    bootSecret?: Buffer;
  }) {
    this.bootSecret = options.bootSecret ?? randomBytes(32);
    for (const [i, cfg] of options.apiKeys.entries()) {
      const keyId = cfg.keyId?.trim() || `key-${i + 1}`;
      const record: AuthenticatedApiKey = {
        keyId,
        keyHash: hashScopedToken(cfg.key),
        principalId: cfg.principalId,
        capabilityCeiling: cfg.capabilityCeiling ?? "full",
        allowPublicInternet: cfg.allowPublicInternet ?? true,
        ...(cfg.allowedOrigins ? { allowedOrigins: new Set(cfg.allowedOrigins) } : {}),
        ...(cfg.allowLoopbackOrigins ? { allowLoopbackOrigins: new Set(cfg.allowLoopbackOrigins) } : {}),
        allowAnyLoopback: cfg.allowAnyLoopback ?? false,
        maxTtlMs: Math.min(
          WIRE_LIMITS.MAX_TTL_MS,
          Math.max(WIRE_LIMITS.MIN_TTL_MS, cfg.maxTtlMs ?? WIRE_LIMITS.MAX_TTL_MS),
        ),
        keyVersion: cfg.keyVersion ?? 1,
        revoked: false,
      };
      this.apiKeys.push(record);
      this.apiKeysById.set(keyId, record);
    }
    for (const [i, entry] of (options.routerServiceTokens ?? []).entries()) {
      const cfg: RouterServiceTokenConfig = typeof entry === "string" ? { token: entry } : entry;
      const trimmed = cfg.token.trim();
      if (trimmed.length === 0) continue;
      this.routerServiceTokens.push({
        tokenId: cfg.tokenId?.trim() || `router-svc-${i + 1}`,
        rawToken: trimmed,
        tokenHash: hashScopedToken(trimmed),
        capabilityCeiling: cfg.capabilityCeiling ?? "full",
        allowPublicInternet: cfg.allowPublicInternet ?? true,
        ...(cfg.allowedOrigins ? { allowedOrigins: new Set(cfg.allowedOrigins) } : {}),
        ...(cfg.allowLoopbackOrigins ? { allowLoopbackOrigins: new Set(cfg.allowLoopbackOrigins) } : {}),
        allowAnyLoopback: cfg.allowAnyLoopback ?? false,
        maxTtlMs: Math.min(
          WIRE_LIMITS.MAX_TTL_MS,
          Math.max(WIRE_LIMITS.MIN_TTL_MS, cfg.maxTtlMs ?? WIRE_LIMITS.MAX_TTL_MS),
        ),
      });
    }
    for (const key of options.capacityReaderKeys ?? []) {
      if (key.trim().length > 0) {
        this.capacityReaderHashes.push(hashScopedToken(key));
      }
    }
    for (const key of options.adminTokens ?? []) {
      if (key.trim().length > 0) {
        this.adminTokenHashes.push(hashScopedToken(key));
      }
    }
  }

  authenticateApiKey(rawToken: string | undefined): AuthenticatedApiKey | null {
    if (!rawToken) return null;
    const candidateHash = hashScopedToken(rawToken);
    let matched: AuthenticatedApiKey | null = null;
    for (const record of this.apiKeys) {
      if (safeTokenHashEqual(record.keyHash, candidateHash)) {
        matched = record;
      }
    }
    if (!matched || matched.revoked) return null;
    return matched;
  }

  authenticateRouterPrincipal(
    rawServiceToken: string | undefined,
    principalHeader: string | null | undefined,
    nowMs = Date.now(),
  ): AuthenticatedApiKey | null {
    if (!rawServiceToken || !principalHeader || this.routerServiceTokens.length === 0) return null;
    const candidateHash = hashScopedToken(rawServiceToken);
    let matched: StoredRouterServiceToken | null = null;
    for (const entry of this.routerServiceTokens) {
      if (safeTokenHashEqual(entry.tokenHash, candidateHash)) {
        matched = entry;
      }
    }
    if (!matched) return null;
    const verified = verifyRouterPrincipalAssertion(matched.rawToken, principalHeader, nowMs);
    if (!verified) return null;
    const effectiveCeiling = verified.capabilityCeiling
      ? minCapability(verified.capabilityCeiling, matched.capabilityCeiling)
      : matched.capabilityCeiling;
    return {
      keyId: verified.credentialId,
      keyHash: matched.tokenHash,
      principalId: verified.principalId,
      capabilityCeiling: effectiveCeiling,
      allowPublicInternet: matched.allowPublicInternet,
      ...(matched.allowedOrigins ? { allowedOrigins: matched.allowedOrigins } : {}),
      ...(matched.allowLoopbackOrigins ? { allowLoopbackOrigins: matched.allowLoopbackOrigins } : {}),
      allowAnyLoopback: matched.allowAnyLoopback,
      maxTtlMs: matched.maxTtlMs,
      keyVersion: 1,
      revoked: false,
    };
  }

  authenticateRequestActor(req: Request, nowMs = Date.now()): AuthenticatedApiKey | null {
    const token = extractBearerToken(req);
    if (!token) return null;
    const principalHeader = req.headers.get(ROUTER_PRINCIPAL_HEADER);
    if (principalHeader !== null) {
      return this.authenticateRouterPrincipal(token, principalHeader, nowMs);
    }
    return this.authenticateApiKey(token);
  }

  authenticateCapacityReader(rawToken: string | undefined): boolean {
    if (!rawToken || this.capacityReaderHashes.length === 0) return false;
    const candidateHash = hashScopedToken(rawToken);
    let ok = false;
    for (const hash of this.capacityReaderHashes) {
      if (safeTokenHashEqual(hash, candidateHash)) {
        ok = true;
      }
    }
    return ok;
  }

  hasAdminTokens(): boolean {
    return this.adminTokenHashes.length > 0;
  }

  authenticateAdmin(rawToken: string | undefined): boolean {
    if (!rawToken || this.adminTokenHashes.length === 0) return false;
    const candidateHash = hashScopedToken(rawToken);
    let ok = false;
    for (const hash of this.adminTokenHashes) {
      if (safeTokenHashEqual(hash, candidateHash)) {
        ok = true;
      }
    }
    return ok;
  }

  revokeApiKey(keyId: string): boolean {
    const rec = this.apiKeysById.get(keyId);
    if (!rec) return false;
    rec.revoked = true;
    rec.keyVersion += 1;
    return true;
  }

  private deriveGrantToken(meta: {
    grantId: string;
    leaseId: string;
    generation: number;
    principalId: string;
    scope: GrantScope;
    capability: ControlCapability;
    expiresAtMs: number;
    creatorKeyId: string;
    creatorKeyVersion: number;
    compatibility?: CdpCompatibilityMode;
  }): string {
    const compatPart = meta.compatibility ? `|${meta.compatibility}` : "";
    const mac = createHmac("sha256", this.bootSecret)
      .update(
        `belljar-daemon-grant-v1|${meta.grantId}|${meta.leaseId}|${meta.generation}|${meta.principalId}|${meta.scope}|${meta.capability}|${meta.expiresAtMs}|${meta.creatorKeyId}|${meta.creatorKeyVersion}${compatPart}`,
      )
      .digest("base64url");
    return `belljar_g1_${meta.grantId}_${mac}`;
  }

  issueGrant(params: {
    grantId?: string;
    leaseId: string;
    generation: number;
    principalId: string;
    scope: GrantScope;
    capability: ControlCapability;
    expiresAtMs: number;
    creatorKeyId: string;
    creatorKeyVersion: number;
    compatibility?: CdpCompatibilityMode;
  }): GrantWire {
    const grantId = params.grantId ?? `gr_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const existing = this.grantsById.get(grantId);
    if (existing) {
      const token = this.deriveGrantToken(existing);
      return {
        grantId: existing.grantId,
        token,
        generation: existing.generation,
        scope: existing.scope,
        capability: existing.capability,
        expiresAtMs: existing.expiresAtMs,
      };
    }

    const token = this.deriveGrantToken({ ...params, grantId });
    const record: StoredGrantRecord = {
      grantId,
      tokenHash: hashScopedToken(token),
      leaseId: params.leaseId,
      generation: params.generation,
      principalId: params.principalId,
      scope: params.scope,
      capability: params.capability,
      expiresAtMs: params.expiresAtMs,
      creatorKeyId: params.creatorKeyId,
      creatorKeyVersion: params.creatorKeyVersion,
      ...(params.compatibility ? { compatibility: params.compatibility } : {}),
      revoked: false,
    };
    this.grantsById.set(grantId, record);
    let set = this.grantsByLease.get(params.leaseId);
    if (!set) {
      set = new Set();
      this.grantsByLease.set(params.leaseId, set);
    }
    set.add(grantId);

    return {
      grantId,
      token,
      generation: record.generation,
      scope: record.scope,
      capability: record.capability,
      expiresAtMs: record.expiresAtMs,
    };
  }

  /**
   * Re-derives an existing active grant wire object without storing plaintext tokens.
   * Never reinstates a revoked or expired grant, or one whose creator API key was revoked/rotated.
   */
  replayGrant(grantId: string, nowMs = Date.now()): GrantWire | null {
    const rec = this.grantsById.get(grantId);
    if (!rec || rec.revoked || nowMs > rec.expiresAtMs) return null;
    const creator = this.apiKeysById.get(rec.creatorKeyId);
    if (creator && (creator.revoked || creator.keyVersion !== rec.creatorKeyVersion)) {
      return null;
    }
    return {
      grantId: rec.grantId,
      token: this.deriveGrantToken(rec),
      generation: rec.generation,
      scope: rec.scope,
      capability: rec.capability,
      expiresAtMs: rec.expiresAtMs,
    };
  }

  verifyGrant(
    rawToken: string | undefined,
    expected: {
      leaseId?: string;
      generation?: number;
      scopes?: readonly GrantScope[];
      nowMs?: number;
    } = {},
  ): { ok: true; grant: StoredGrantRecord } | { ok: false; status: 401 | 403 | 410; reason: string } {
    if (!rawToken) {
      return { ok: false, status: 401, reason: "missing_bearer" };
    }
    const prefix = "belljar_g1_";
    if (!rawToken.startsWith(prefix)) {
      return { ok: false, status: 401, reason: "invalid_bearer_format" };
    }
    const rest = rawToken.slice(prefix.length);
    const sep = rest.indexOf("_", 3);
    if (sep <= 0) {
      return { ok: false, status: 401, reason: "invalid_bearer_format" };
    }
    const grantId = rest.slice(0, sep);
    const rec = this.grantsById.get(grantId);
    if (!rec) {
      return { ok: false, status: 401, reason: "unknown_grant" };
    }
    const candidateHash = hashScopedToken(rawToken);
    if (!safeTokenHashEqual(rec.tokenHash, candidateHash)) {
      return { ok: false, status: 401, reason: "invalid_grant_token" };
    }
    if (rec.revoked) {
      return { ok: false, status: 403, reason: "grant_revoked" };
    }
    const creator = this.apiKeysById.get(rec.creatorKeyId);
    if (creator && (creator.revoked || creator.keyVersion !== rec.creatorKeyVersion)) {
      return { ok: false, status: 403, reason: "creator_key_revoked" };
    }
    const nowMs = expected.nowMs ?? Date.now();
    if (nowMs > rec.expiresAtMs) {
      return { ok: false, status: 410, reason: "grant_expired" };
    }
    if (expected.leaseId !== undefined && rec.leaseId !== expected.leaseId) {
      return { ok: false, status: 403, reason: "grant_lease_mismatch" };
    }
    if (expected.generation !== undefined && rec.generation !== expected.generation) {
      return { ok: false, status: 403, reason: "grant_generation_mismatch" };
    }
    if (expected.scopes && !expected.scopes.includes(rec.scope)) {
      return { ok: false, status: 403, reason: "insufficient_scope" };
    }
    return { ok: true, grant: rec };
  }

  getGrant(grantId: string): StoredGrantRecord | undefined {
    return this.grantsById.get(grantId);
  }

  revokeGrant(leaseId: string, grantId: string): boolean {
    const rec = this.grantsById.get(grantId);
    if (!rec || rec.leaseId !== leaseId) return false;
    rec.revoked = true;
    return true;
  }

  revokeLeaseGrants(leaseId: string): number {
    const ids = this.grantsByLease.get(leaseId);
    if (!ids) return 0;
    let count = 0;
    for (const id of ids) {
      const rec = this.grantsById.get(id);
      if (rec && !rec.revoked) {
        rec.revoked = true;
        count += 1;
      }
    }
    return count;
  }

  compactExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [id, rec] of this.grantsById) {
      if (rec.revoked || nowMs > rec.expiresAtMs) {
        this.grantsById.delete(id);
        const set = this.grantsByLease.get(rec.leaseId);
        if (set) {
          set.delete(id);
          if (set.size === 0) this.grantsByLease.delete(rec.leaseId);
        }
        removed += 1;
      }
    }
    return removed;
  }
}

export function buildPolicyEnforcedEgress(
  requested: CreateLeaseEgress | undefined,
  actor: AuthenticatedApiKey,
): { ok: true; policy: EgressPolicy } | { ok: false; reason: string } {
  if (!requested) {
    return { ok: true, policy: {} };
  }
  const policy: EgressPolicy = {};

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
      if (parsed.hostname === "localhost" || isLoopbackIp(parsed.hostname)) {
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
      if (!parsed || (parsed.hostname !== "localhost" && !isLoopbackIp(parsed.hostname))) {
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

export function extractBearerToken(req: Request): string | undefined {
  const auth = req.headers.get("authorization");
  if (!auth) return undefined;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : undefined;
}
