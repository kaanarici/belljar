// SPDX-License-Identifier: Apache-2.0
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  type CdpCompatibilityMode,
  type ControlCapability,
  constantTimeEqualUtf8,
  extractBearerToken,
  findConstantTimeMatch,
  type GrantScope,
  type GrantWire,
  hashScopedToken,
  ROUTER_PRINCIPAL_HEADER,
  verifyRouterPrincipalAssertion,
} from "@belljar/contracts";
import * as ActorPolicy from "./actor-policy.ts";
import { CdpTicketStore, type VerifyCdpTicketResult } from "./cdp-tickets.ts";

export type { StoredGrantRecord } from "./actor-policy.ts";

export { extractBearerToken };

export interface RouterServiceTokenConfig extends ActorPolicy.ActorPolicyConfig {
  tokenId?: string;
  token: string;
}

interface StoredRouterServiceToken extends ActorPolicy.NormalizedActorPolicy {
  readonly tokenId: string;
  readonly rawToken: string;
  readonly tokenHash: string;
}

export type GrantEvictionReason = "revoked" | "expired";

export type GrantEvictionListener = (
  grantId: string,
  leaseId: string,
  reason: GrantEvictionReason,
  compacted: boolean,
) => void;

interface GrantMeta {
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
  issuerGrantId?: string;
}

export class DaemonAuthStore {
  private readonly bootSecret: Buffer;
  private readonly tickets: CdpTicketStore;
  private readonly apiKeys: ActorPolicy.AuthenticatedApiKey[] = [];
  private readonly apiKeysById = new Map<string, ActorPolicy.AuthenticatedApiKey>();
  private readonly routerServiceTokens: StoredRouterServiceToken[] = [];
  private readonly capacityReaderHashes: string[] = [];
  private readonly adminTokenHashes: string[] = [];
  private readonly grantsById = new Map<string, ActorPolicy.StoredGrantRecord>();
  private readonly grantsByLease = new Map<string, Set<string>>();
  private readonly grantEvictionListeners = new Set<GrantEvictionListener>();

  constructor(options: {
    apiKeys: readonly ActorPolicy.DaemonApiKeyConfig[];
    routerServiceTokens?: readonly (string | RouterServiceTokenConfig)[];
    capacityReaderKeys?: readonly string[];
    adminTokens?: readonly string[];
    bootSecret?: Buffer;
    onGrantEvicted?: GrantEvictionListener;
  }) {
    this.bootSecret = options.bootSecret ?? randomBytes(32);
    this.tickets = new CdpTicketStore(this.bootSecret);
    if (options.onGrantEvicted) {
      this.grantEvictionListeners.add(options.onGrantEvicted);
    }
    for (const [i, cfg] of options.apiKeys.entries()) {
      const keyId = cfg.keyId?.trim() || `key-${i + 1}`;
      const record: ActorPolicy.AuthenticatedApiKey = {
        keyId,
        keyHash: hashScopedToken(cfg.key),
        principalId: cfg.principalId,
        ...ActorPolicy.normalizeActorPolicy(cfg),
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
        ...ActorPolicy.normalizeActorPolicy(cfg),
      });
    }
    for (const key of options.capacityReaderKeys ?? []) {
      if (key.trim().length > 0) this.capacityReaderHashes.push(hashScopedToken(key));
    }
    for (const key of options.adminTokens ?? []) {
      if (key.trim().length > 0) this.adminTokenHashes.push(hashScopedToken(key));
    }
  }

  onGrantEvicted(listener: GrantEvictionListener): () => void {
    this.grantEvictionListeners.add(listener);
    return () => {
      this.grantEvictionListeners.delete(listener);
    };
  }

  get grantCount(): number {
    return this.grantsById.size;
  }

  private notifyGrantEvicted(
    grantId: string,
    leaseId: string,
    reason: GrantEvictionReason,
    compacted: boolean,
  ): void {
    for (const listener of this.grantEvictionListeners) {
      listener(grantId, leaseId, reason, compacted);
    }
  }

  authenticateApiKey(rawToken: string | undefined): ActorPolicy.AuthenticatedApiKey | null {
    if (!rawToken) return null;
    const matched = findConstantTimeMatch(hashScopedToken(rawToken), this.apiKeys, (r) => r.keyHash);
    if (!matched || matched.revoked) return null;
    return matched;
  }

  /** Identifies a revoked API key for authenticated-denial auditing without granting access. */
  identifyRevokedApiKey(rawToken: string | undefined): { principalId: string; keyId: string } | null {
    if (!rawToken) return null;
    const matched = findConstantTimeMatch(hashScopedToken(rawToken), this.apiKeys, (r) => r.keyHash);
    if (!matched?.revoked) return null;
    return { principalId: matched.principalId, keyId: matched.keyId };
  }

  authenticateRouterPrincipal(
    rawServiceToken: string | undefined,
    principalHeader: string | null | undefined,
    nowMs = Date.now(),
  ): ActorPolicy.AuthenticatedApiKey | null {
    if (!rawServiceToken || !principalHeader || this.routerServiceTokens.length === 0) return null;
    const matched = findConstantTimeMatch(
      hashScopedToken(rawServiceToken),
      this.routerServiceTokens,
      (entry) => entry.tokenHash,
    );
    if (!matched) return null;
    const verified = verifyRouterPrincipalAssertion(matched.rawToken, principalHeader, nowMs);
    if (!verified) return null;
    const effectiveCeiling = verified.capabilityCeiling
      ? ActorPolicy.minCapability(verified.capabilityCeiling, matched.capabilityCeiling)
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

  authenticateRequestActor(req: Request, nowMs = Date.now()): ActorPolicy.AuthenticatedApiKey | null {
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
    return (
      findConstantTimeMatch(hashScopedToken(rawToken), this.capacityReaderHashes, (h) => h) !== undefined
    );
  }

  hasAdminTokens(): boolean {
    return this.adminTokenHashes.length > 0;
  }

  authenticateAdmin(rawToken: string | undefined): boolean {
    if (!rawToken || this.adminTokenHashes.length === 0) return false;
    return findConstantTimeMatch(hashScopedToken(rawToken), this.adminTokenHashes, (h) => h) !== undefined;
  }

  revokeApiKey(keyId: string): boolean {
    const rec = this.apiKeysById.get(keyId);
    if (!rec) return false;
    rec.revoked = true;
    rec.keyVersion += 1;
    return true;
  }

  private deriveGrantToken(meta: GrantMeta): string {
    const compatPart = meta.compatibility ? `|${meta.compatibility}` : "";
    const mac = createHmac("sha256", this.bootSecret)
      .update(
        `belljar-daemon-grant-v1|${meta.grantId}|${meta.leaseId}|${meta.generation}|${meta.principalId}|${meta.scope}|${meta.capability}|${meta.creatorKeyId}|${meta.creatorKeyVersion}${compatPart}`,
      )
      .digest("base64url");
    return `belljar_g1_${meta.grantId}_${mac}`;
  }

  private toGrantWire(rec: ActorPolicy.StoredGrantRecord, token = this.deriveGrantToken(rec)): GrantWire {
    return {
      grantId: rec.grantId,
      token,
      generation: rec.generation,
      scope: rec.scope,
      capability: rec.capability,
      expiresAtMs: rec.expiresAtMs,
    };
  }

  issueGrant(params: Omit<GrantMeta, "grantId"> & { grantId?: string }): GrantWire {
    const grantId = params.grantId ?? `gr_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const existing = this.grantsById.get(grantId);
    if (existing) {
      return this.toGrantWire(existing);
    }

    const token = this.deriveGrantToken({ ...params, grantId });
    const record: ActorPolicy.StoredGrantRecord = {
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
      ...(params.issuerGrantId ? { issuerGrantId: params.issuerGrantId } : {}),
      revoked: false,
    };
    this.grantsById.set(grantId, record);
    let set = this.grantsByLease.get(params.leaseId);
    if (!set) {
      set = new Set();
      this.grantsByLease.set(params.leaseId, set);
    }
    set.add(grantId);
    return this.toGrantWire(record, token);
  }

  /** Session and owner grants that end with their lease follow it to its new deadline. */
  extendLeaseGrants(leaseId: string, fromMs: number, toMs: number): void {
    for (const id of this.grantsByLease.get(leaseId) ?? []) {
      const rec = this.grantsById.get(id);
      if (rec && rec.expiresAtMs === fromMs && (rec.scope === "session" || rec.scope === "owner_bootstrap"))
        rec.expiresAtMs = toMs;
    }
  }

  /**
   * Re-derives an existing active grant wire object without storing plaintext tokens.
   * Never reinstates a revoked or expired grant, or one whose creator API key was revoked/rotated.
   */
  replayGrant(grantId: string, nowMs = Date.now()): GrantWire | null {
    const rec = this.grantsById.get(grantId);
    if (!rec || rec.revoked) return null;
    if (nowMs > rec.expiresAtMs) {
      this.notifyGrantEvicted(rec.grantId, rec.leaseId, "expired", false);
      return null;
    }
    const creator = this.apiKeysById.get(rec.creatorKeyId);
    if (creator && (creator.revoked || creator.keyVersion !== rec.creatorKeyVersion)) {
      return null;
    }
    return this.toGrantWire(rec);
  }

  verifyGrant(
    rawToken: string | undefined,
    expected: {
      leaseId?: string;
      generation?: number;
      scopes?: readonly GrantScope[];
      nowMs?: number;
    } = {},
  ):
    | { ok: true; grant: ActorPolicy.StoredGrantRecord }
    | {
        ok: false;
        status: 401 | 403 | 410;
        reason: string;
        principalId?: string;
        credentialId?: string;
      } {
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
    if (!constantTimeEqualUtf8(rec.tokenHash, candidateHash)) {
      return { ok: false, status: 401, reason: "invalid_grant_token" };
    }
    const authMeta = { principalId: rec.principalId, credentialId: rec.grantId };
    if (rec.revoked) {
      return { ok: false, status: 403, reason: "grant_revoked", ...authMeta };
    }
    const creator = this.apiKeysById.get(rec.creatorKeyId);
    if (creator && (creator.revoked || creator.keyVersion !== rec.creatorKeyVersion)) {
      return { ok: false, status: 403, reason: "creator_key_revoked", ...authMeta };
    }
    const nowMs = expected.nowMs ?? Date.now();
    if (nowMs > rec.expiresAtMs) {
      this.notifyGrantEvicted(rec.grantId, rec.leaseId, "expired", false);
      return { ok: false, status: 410, reason: "grant_expired", ...authMeta };
    }
    if (expected.leaseId !== undefined && rec.leaseId !== expected.leaseId) {
      return { ok: false, status: 403, reason: "grant_lease_mismatch", ...authMeta };
    }
    if (expected.generation !== undefined && rec.generation !== expected.generation) {
      return { ok: false, status: 403, reason: "grant_generation_mismatch", ...authMeta };
    }
    if (expected.scopes && !expected.scopes.includes(rec.scope)) {
      return { ok: false, status: 403, reason: "insufficient_scope", ...authMeta };
    }
    return { ok: true, grant: rec };
  }

  issueCdpTicket(
    grantId: string,
    ttlMs = 30_000,
    nowMs = Date.now(),
  ): { ticketId: string; token: string; expiresAtMs: number } | null {
    const rec = this.grantsById.get(grantId);
    if (!rec) return null;
    const creator = this.apiKeysById.get(rec.creatorKeyId);
    if (creator && (creator.revoked || creator.keyVersion !== rec.creatorKeyVersion)) return null;
    return this.tickets.issue(rec, ttlMs, nowMs);
  }

  verifyCdpTicket(
    rawTicket: string | undefined,
    expected: { leaseId?: string; nowMs?: number } = {},
  ): VerifyCdpTicketResult {
    return this.tickets.verify(rawTicket, expected, (grantId) => {
      const grant = this.grantsById.get(grantId);
      const creator = grant ? this.apiKeysById.get(grant.creatorKeyId) : undefined;
      return {
        grant,
        creatorRevoked: Boolean(
          grant && creator && (creator.revoked || creator.keyVersion !== grant.creatorKeyVersion),
        ),
        deriveToken: (g) => this.deriveGrantToken(g),
        onGrantExpired: (g) => this.notifyGrantEvicted(g.grantId, g.leaseId, "expired", false),
      };
    });
  }

  getGrant(grantId: string): ActorPolicy.StoredGrantRecord | undefined {
    return this.grantsById.get(grantId);
  }

  revokeGrant(leaseId: string, grantId: string): boolean {
    const rec = this.grantsById.get(grantId);
    if (!rec || rec.leaseId !== leaseId) return false;
    rec.revoked = true;
    this.tickets.revokeForGrant(grantId);
    this.notifyGrantEvicted(grantId, leaseId, "revoked", false);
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
        this.tickets.revokeForGrant(id);
        count += 1;
        this.notifyGrantEvicted(id, leaseId, "revoked", false);
      }
    }
    return count;
  }

  compactExpired(nowMs = Date.now()): number {
    let removed = 0;
    this.tickets.compactExpired(nowMs);
    for (const [id, rec] of this.grantsById) {
      if (rec.revoked || nowMs > rec.expiresAtMs) {
        this.grantsById.delete(id);
        this.tickets.purgeForGrant(id);
        const set = this.grantsByLease.get(rec.leaseId);
        if (set) {
          set.delete(id);
          if (set.size === 0) this.grantsByLease.delete(rec.leaseId);
        }
        this.notifyGrantEvicted(id, rec.leaseId, rec.revoked ? "revoked" : "expired", true);
        removed += 1;
      }
    }
    return removed;
  }
}
