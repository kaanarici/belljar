// SPDX-License-Identifier: Apache-2.0
// `POST /v1/fetch`: one policy-bound, no-browser page fetch through a per-request `HostEgressBroker`.
import { debuglog } from "node:util";
import { type RemoteFetchReply, type RemoteFetchRequest, WIRE_LIMITS } from "@belljar/contracts";
import { decodeRemoteFetchRequest } from "@belljar/contracts/proxy";
import {
  type EncryptedProfileStore,
  type FetchPageOptions,
  FetchPolicyError,
  type FetchPolicyErrorCode,
  fetchPage,
  ProfileAuthError,
} from "@belljar/runtime";
import { type AuthenticatedApiKey, buildPolicyEnforcedEgress } from "./actor-policy.ts";
import type { DaemonAuthStore } from "./auth.ts";
import { assertAllowedRequestOrigin, badRequest, makeJsonResponse, readBoundedJson } from "./http-request.ts";
import { profileHttpError } from "./lease-model.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

const log = debuglog("belljar");
export const DEFAULT_FETCH_MAX_IN_FLIGHT_PER_TENANT = 16;

export interface RemoteFetchRouteOptions {
  readonly manager: DaemonLeaseManager;
  readonly auth: DaemonAuthStore;
  readonly profileStore?: EncryptedProfileStore;
  /** Lets callers name `allowLoopbackOrigins`. Default false (403 `loopback_origin_forbidden`). */
  readonly allowLoopbackFetch?: boolean;
  readonly maxInFlightPerTenant?: number;
}

/** A refusal answered with the standard error body; `quota_exceeded` and `fetch_failed` are fetch-only codes. */
class FetchRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reason: string,
  ) {
    super(reason);
  }
}

const FETCH_ERROR_STATUS: Readonly<Record<FetchPolicyErrorCode, [number, string]>> = {
  origin_not_allowed: [403, "forbidden"],
  ssrf_blocked: [403, "forbidden"],
  policy_blocked: [403, "forbidden"],
  read_only_blocked: [403, "forbidden"],
  redirect_blocked: [403, "forbidden"],
  invalid_url: [400, "bad_request"],
  response_too_large: [413, "payload_too_large"],
  fetch_failed: [502, "fetch_failed"],
};

function toRefusal(error: unknown): FetchRefusal {
  if (error instanceof FetchRefusal) return error;
  if (error instanceof FetchPolicyError) {
    const [status, code] = FETCH_ERROR_STATUS[error.code];
    return new FetchRefusal(status, code, error.code);
  }
  if (error instanceof ProfileAuthError) return profileRefusal(error);
  log("fetch: unexpected failure: %s", error instanceof Error ? error.name : typeof error);
  return new FetchRefusal(500, "internal_error", "unexpected_error");
}

function profileRefusal(error: ProfileAuthError): FetchRefusal {
  // Another tenant's profile answers exactly like a missing one.
  if (error.reason === "tenant_mismatch") return new FetchRefusal(404, "not_found", "profile_not_found");
  return new FetchRefusal(403, "forbidden", `profile_${error.reason}`);
}

/** Caller allow-lists capped by the actor's policy; naming none denies every origin. */
function navigationPolicy(
  body: RemoteFetchRequest,
  actor: AuthenticatedApiKey,
  allowLoopbackFetch: boolean,
): Pick<FetchPageOptions, "allowedOrigins" | "allowLoopbackOrigins"> {
  const deny = (reason: string) => new FetchRefusal(403, "forbidden", reason);
  const origins = body.allowedOrigins ?? [];
  const loopback = body.allowLoopbackOrigins ?? [];
  if (loopback.length > 0 && !allowLoopbackFetch) throw deny("loopback_origin_forbidden");
  if (!body.allowPublicInternet && origins.length === 0 && loopback.length === 0) {
    throw deny("origin_not_allowed");
  }
  // An actor origin ceiling rules out the open internet; a closed actor needs a ceiling for any origin.
  const publicBlocked = body.allowPublicInternet && (!actor.allowPublicInternet || actor.allowedOrigins);
  if (publicBlocked || (origins.length > 0 && !actor.allowPublicInternet && !actor.allowedOrigins)) {
    throw deny("public_internet_forbidden_by_policy");
  }
  const checked = buildPolicyEnforcedEgress(
    {
      ...(body.allowPublicInternet ? { allowPublicInternet: true } : {}),
      ...(origins.length > 0 ? { allowedOrigins: [...origins] } : {}),
      ...(loopback.length > 0 ? { allowLoopbackOrigins: [...loopback] } : {}),
    },
    actor,
  );
  if (!checked.ok) throw deny(checked.reason);
  const { policy } = checked;
  return {
    allowedOrigins: [...(policy.allowPublicInternet ? ["*"] : []), ...(policy.allowedOrigins ?? [])],
    allowLoopbackOrigins: policy.allowLoopbackOrigins ?? [],
  };
}

/** Confirms the caller's own profile decrypts before any request leaves; never echoes cookies. */
async function checkProfile(
  store: EncryptedProfileStore | undefined,
  principalId: string,
  profileId: string,
): Promise<void> {
  if (!store) throw new FetchRefusal(400, "bad_request", "profile_store_unavailable");
  let loaded: Awaited<ReturnType<EncryptedProfileStore["loadAsync"]>>;
  try {
    loaded = await store.loadAsync({ principalId, profileId });
  } catch (error) {
    if (error instanceof ProfileAuthError) throw profileRefusal(error);
    const { status, code, reason = code } = profileHttpError(error);
    throw new FetchRefusal(status, code, reason);
  }
  if (!loaded) throw new FetchRefusal(404, "not_found", "profile_not_found");
}

async function runFetch(
  req: Request,
  body: RemoteFetchRequest,
  actor: AuthenticatedApiKey,
  options: RemoteFetchRouteOptions,
): Promise<RemoteFetchReply> {
  const allow = navigationPolicy(body, actor, options.allowLoopbackFetch === true);
  const {
    url,
    profileId,
    allowedOrigins: _a,
    allowLoopbackOrigins: _l,
    allowPublicInternet: _p,
    ...rest
  } = body;
  const store = options.profileStore;
  const { manager } = options;
  if (profileId !== undefined) {
    await checkProfile(store, actor.principalId, profileId);
    manager.audit?.resource("profile.loaded", actor.principalId, profileId, { meta: { route: "fetch" } });
  }
  return fetchPage(url, {
    ...rest,
    ...allow,
    useEgressBroker: true,
    ...(manager.defaultUpstreamProxy ? { upstreamProxy: manager.defaultUpstreamProxy } : {}),
    ...(manager.defaultFallbackUpstreamProxies?.length
      ? { fallbackUpstreamProxies: manager.defaultFallbackUpstreamProxies }
      : {}),
    ...(manager.caBundlePem ? { caBundlePem: manager.caBundlePem } : {}),
    ...(profileId !== undefined && store
      ? { profile: { store, profileId, principalId: actor.principalId } }
      : {}),
    signal: req.signal,
  });
}

function refusalResponse(refusal: FetchRefusal, requestId: string): Response {
  const error = { code: refusal.code, reason: refusal.reason, retryable: refusal.status >= 500, requestId };
  return makeJsonResponse(refusal.status, { error }, requestId);
}

/** Builds the route handler; it keeps the per-tenant in-flight counts. */
export function createRemoteFetchRoute(options: RemoteFetchRouteOptions) {
  const inFlight = new Map<string, number>();
  const maxInFlight = Math.max(1, options.maxInFlightPerTenant ?? DEFAULT_FETCH_MAX_IN_FLIGHT_PER_TENANT);
  return async (req: Request, requestId: string, origin: string): Promise<Response> => {
    if (req.method !== "POST") throw new DaemonHttpError(404, "not_found", "route_not_found");
    assertAllowedRequestOrigin(req, origin);
    const actor = options.auth.authenticateRequestActor(req);
    if (!actor) {
      await req.body
        ?.cancel("unauthorized")
        .catch((e: unknown) => log("fetch: body cancel failed: %s", String(e)));
      throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
    }
    const decoded = decodeRemoteFetchRequest(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!decoded.ok) throw badRequest(decoded.reason);
    const body = decoded.value;
    const tenant = actor.principalId;
    const audit = (outcome: "ok" | "denied" | "error", reason: string | undefined, meta: object) =>
      options.manager.audit?.record({
        event: "fetch.executed",
        principalId: tenant,
        credentialId: actor.keyId,
        outcome,
        ...(reason ? { reason } : {}),
        meta: { format: body.format ?? "markdown", ...meta },
      });
    const active = inFlight.get(tenant) ?? 0;
    if (active >= maxInFlight) {
      audit("denied", "fetch_concurrency_limit", { status: 429, bytes: 0 });
      return refusalResponse(new FetchRefusal(429, "quota_exceeded", "fetch_concurrency_limit"), requestId);
    }
    inFlight.set(tenant, active + 1);
    try {
      const reply = await runFetch(req, body, actor, options);
      audit("ok", undefined, { status: reply.status, bytes: reply.bytes });
      return makeJsonResponse(200, reply, requestId);
    } catch (error) {
      const refusal = toRefusal(error);
      audit(refusal.status === 403 || refusal.status === 404 ? "denied" : "error", refusal.reason, {
        status: refusal.status,
        bytes: 0,
      });
      return refusalResponse(refusal, requestId);
    } finally {
      const next = (inFlight.get(tenant) ?? 1) - 1;
      if (next <= 0) inFlight.delete(tenant);
      else inFlight.set(tenant, next);
    }
  };
}
