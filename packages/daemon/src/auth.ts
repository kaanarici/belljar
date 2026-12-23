// SPDX-License-Identifier: Apache-2.0
// Who may call this daemon, and how much of the web that caller's sessions may reach.
import {
  type ControlCapability,
  type CreateLeaseEgress,
  type EgressPolicy,
  extractBearerToken,
  findConstantTimeMatch,
  HttpError,
  isLoopbackHost,
  ROUTER_PRINCIPAL_HEADER,
  verifyRouterPrincipalAssertion,
} from "@belljar/contracts";
import { parseTargetUrl } from "@belljar/engine";

/** The most a credential's sessions may do. Loopback origins are refused unless listed here. */
export interface ActorPolicy {
  readonly capabilityCeiling?: ControlCapability;
  readonly allowPublicInternet?: boolean;
  readonly allowedOrigins?: readonly string[];
  readonly allowLoopbackOrigins?: readonly string[];
  readonly allowAnyLoopback?: boolean;
  readonly maxTtlMs?: number;
}
export interface DaemonApiKey extends ActorPolicy {
  readonly keyId?: string;
  readonly key: string;
  readonly principalId: string;
}
export interface RouterServiceToken extends ActorPolicy {
  readonly token: string;
}
export interface Actor extends ActorPolicy {
  readonly principalId: string;
  readonly keyId: string;
  readonly capability: ControlCapability;
}
export interface DaemonCredentials {
  readonly apiKeys: readonly DaemonApiKey[];
  readonly routerServiceTokens?: readonly RouterServiceToken[];
  readonly capacityReaderKeys?: readonly string[];
  readonly adminTokens?: readonly string[];
}

const RANKS = ["read", "interact", "full"] as const;
export const exceeds = (asked: ControlCapability, ceiling: ControlCapability): boolean =>
  RANKS.indexOf(asked) > RANKS.indexOf(ceiling);
export const lower = (a: ControlCapability, b: ControlCapability): ControlCapability =>
  exceeds(a, b) ? b : a;

export const unauthorized = (reason = "invalid_api_key") => new HttpError(401, "unauthorized", reason);
export const forbidden = (reason: string) => new HttpError(403, "forbidden", reason);

/** The tenant calling, by its API key or through a router that vouches for it. */
export function actorOf(req: Request, credentials: DaemonCredentials): Actor | undefined {
  const token = extractBearerToken(req);
  if (!token) return undefined;
  const vouched = req.headers.get(ROUTER_PRINCIPAL_HEADER);
  if (vouched === null) {
    const found = findConstantTimeMatch(token, credentials.apiKeys, ({ key }) => key);
    if (!found) return undefined;
    const { key: _key, keyId = `key-${credentials.apiKeys.indexOf(found) + 1}`, ...policy } = found;
    return { ...policy, keyId, capability: policy.capabilityCeiling ?? "full" };
  }
  const router = findConstantTimeMatch(token, credentials.routerServiceTokens ?? [], (entry) => entry.token);
  const tenant = router && verifyRouterPrincipalAssertion(router.token, vouched);
  if (!tenant) return undefined;
  const { token: _token, capabilityCeiling = "full", ...policy } = router;
  const { principalId, credentialId: keyId } = tenant;
  return {
    ...policy,
    principalId,
    keyId,
    capability: lower(tenant.capabilityCeiling ?? "full", capabilityCeiling),
  };
}

export function requireActor(req: Request, credentials: DaemonCredentials): Actor {
  const actor = actorOf(req, credentials);
  if (!actor) throw unauthorized();
  return actor;
}

export const holdsToken = (req: Request, tokens: readonly string[] = []): boolean => {
  const token = extractBearerToken(req);
  return token !== undefined && findConstantTimeMatch(token, tokens, (known) => known) !== undefined;
};

/** What was asked for, checked against the actor's policy. Nothing asked for is nothing allowed. */
export function egressFor(asked: CreateLeaseEgress, actor: ActorPolicy): EgressPolicy {
  const { allowedOrigins = [], allowLoopbackOrigins = [], allowPublicInternet, ...rest } = asked;
  // A list of allowed origins rules out the open internet; without one, a closed actor reaches nothing public.
  const isOpen = actor.allowPublicInternet !== false && !actor.allowedOrigins;
  if (allowPublicInternet ? !isOpen : allowedOrigins.length > 0 && !isOpen && !actor.allowedOrigins)
    throw forbidden("public_internet_forbidden_by_policy");
  const policy: EgressPolicy = { ...rest };
  if (allowPublicInternet) policy.allowPublicInternet = true;
  if (allowedOrigins.length)
    policy.allowedOrigins = allowedOrigins.map((entry) => {
      const target = parseTargetUrl(entry);
      if (!target) throw forbidden("invalid_allowed_origin");
      if (isLoopbackHost(target.hostname)) throw forbidden("loopback_must_use_allowLoopbackOrigins");
      if (actor.allowedOrigins && !actor.allowedOrigins.includes(target.origin))
        throw forbidden("origin_exceeds_policy_ceiling");
      return target.origin;
    });
  if (allowLoopbackOrigins.length)
    policy.allowLoopbackOrigins = allowLoopbackOrigins.map((entry) => {
      const target = parseTargetUrl(entry);
      if (!target || !isLoopbackHost(target.hostname)) throw forbidden("invalid_loopback_origin");
      if (!actor.allowAnyLoopback && !actor.allowLoopbackOrigins?.includes(target.origin))
        throw forbidden("loopback_forbidden_by_policy");
      return target.origin;
    });
  return policy;
}
