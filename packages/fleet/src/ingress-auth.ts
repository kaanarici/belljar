// SPDX-License-Identifier: Apache-2.0
import { hashScopedToken, safeTokenHashEqual } from "@belljar/contracts";
import type { AuthenticatedPrincipal } from "./node-client.ts";

export interface FleetAuthTokenConfig {
  readonly key: string;
  readonly tenantId?: string;
  readonly principalId?: string;
  readonly keyId?: string;
}

export interface IngressAuthOptions {
  /** Explicit API keys hashed at startup for constant-time ingress auth. */
  authTokens?: ReadonlyArray<FleetAuthTokenConfig>;
  /** Alias for authTokens: explicit raw API key -> principal metadata. */
  apiKeyPrincipals?: ReadonlyArray<{ key: string; principalId: string; keyId: string }>;
  /** Optional custom verifier mapping a bearer token to an AuthenticatedPrincipal (or null to reject). */
  verifyToken?: (rawToken: string) => AuthenticatedPrincipal | null;
}

/** Scans every hash (no early exit) so match position never leaks through timing. */
function matchHash<T>(entries: ReadonlyArray<{ keyHash: string; value: T }>, rawToken: string): T | null {
  const candidateHash = hashScopedToken(rawToken);
  let matched: T | null = null;
  for (const entry of entries) {
    if (safeTokenHashEqual(entry.keyHash, candidateHash)) matched = entry.value;
  }
  return matched;
}

export function createIngressAuthenticator(
  options: IngressAuthOptions,
): (rawToken: string | undefined) => AuthenticatedPrincipal | null {
  const hashedEntries: Array<{ keyHash: string; value: AuthenticatedPrincipal }> = [];

  for (const entry of options.apiKeyPrincipals ?? []) {
    if (!entry.key || entry.key.trim().length === 0) continue;
    hashedEntries.push({
      keyHash: hashScopedToken(entry.key),
      value: { principalId: entry.principalId, credentialId: entry.keyId },
    });
  }

  for (const [i, entry] of (options.authTokens ?? []).entries()) {
    if (!entry.key || entry.key.trim().length === 0) continue;
    const principalId = (entry.tenantId ?? entry.principalId)?.trim();
    if (!principalId) {
      throw new Error(`authTokens[${i}] requires tenantId or principalId`);
    }
    hashedEntries.push({
      keyHash: hashScopedToken(entry.key),
      value: { principalId, credentialId: entry.keyId?.trim() || `key-${i + 1}` },
    });
  }

  if (hashedEntries.length === 0 && !options.verifyToken) {
    throw new Error(
      "createFleetRouterServer requires explicit authTokens, apiKeyPrincipals, or verifyToken (fail-closed ingress auth)",
    );
  }

  return (rawToken: string | undefined): AuthenticatedPrincipal | null => {
    if (!rawToken || rawToken.length === 0) return null;
    if (hashedEntries.length > 0) {
      const matched = matchHash(hashedEntries, rawToken);
      if (matched) return matched;
    }
    return options.verifyToken ? options.verifyToken(rawToken) : null;
  };
}

/** Admin bearer check; with no configured admin tokens every token is rejected. */
export function createAdminAuthenticator(adminTokens: readonly string[] | undefined): {
  readonly enabled: boolean;
  verify(rawToken: string | undefined): boolean;
} {
  const entries = (adminTokens ?? [])
    .filter((key) => key.trim().length > 0)
    .map((key) => ({ keyHash: hashScopedToken(key.trim()), value: true }));
  return {
    enabled: entries.length > 0,
    verify(rawToken) {
      if (!rawToken || entries.length === 0) return false;
      return matchHash(entries, rawToken) === true;
    },
  };
}
