// SPDX-License-Identifier: Apache-2.0
// Reading the web without a browser: `POST /v1/fetch` and stored reads.
import { debuglog } from "node:util";
import {
  type AuditEventType,
  type AuditLog,
  badRequest,
  decodeRemoteFetchRequest,
  type ExecuteGraduatedReadRequest,
  type GraduatedReadExecutionResult,
  type GraduatedReadPlan,
  type GraduatedReads,
  graduatedReadUsesLoopback,
  HttpError,
  isDnsFailure,
  jsonReply,
  noSiteAt,
  readJson,
  type UpstreamProxyConfig,
  WIRE_LIMITS,
  type WireErrorCode,
} from "@belljar/contracts";
import {
  type EncryptedProfileStore,
  executeGraduatedRead,
  FetchPolicyError,
  type FetchPolicyErrorCode,
  fetchPage,
} from "@belljar/runtime";
import { type Actor, egressFor, forbidden } from "./auth.ts";
import { requireProfile } from "./profiles.ts";

const MAX_PER_TENANT = 16;

export interface ReadOptions {
  readonly audit: AuditLog;
  readonly profiles?: EncryptedProfileStore;
  readonly upstreamProxy?: UpstreamProxyConfig;
  readonly fallbackUpstreamProxies?: readonly UpstreamProxyConfig[];
  readonly caBundlePem?: string | readonly string[];
  readonly allowLoopbackFetch?: boolean;
  readonly allowLoopbackGraduatedReads?: boolean;
}

/** Runs work while the tenant has fewer than its share of it running. */
function perTenant(reason: string) {
  const running = new Map<string, number>();
  return async <T>(tenant: string, work: () => Promise<T>): Promise<T> => {
    const count = running.get(tenant) ?? 0;
    if (count >= MAX_PER_TENANT) throw new HttpError(429, "quota_exceeded", reason);
    running.set(tenant, count + 1);
    try {
      return await work();
    } finally {
      const left = (running.get(tenant) ?? 1) - 1;
      if (left) running.set(tenant, left);
      else running.delete(tenant);
    }
  };
}

const FETCH_ERRORS: Readonly<Record<FetchPolicyErrorCode, [number, WireErrorCode]>> = {
  origin_not_allowed: [403, "forbidden"],
  ssrf_blocked: [403, "forbidden"],
  read_only_blocked: [403, "forbidden"],
  redirect_blocked: [403, "forbidden"],
  invalid_url: [400, "bad_request"],
  response_too_large: [413, "payload_too_large"],
  fetch_failed: [502, "fetch_failed"],
};

export function fetchRoute(options: ReadOptions) {
  const limited = perTenant("fetch_concurrency_limit");
  return async (req: Request, actor: Actor, requestId: string): Promise<Response> => {
    const { principalId, keyId: credentialId } = actor;
    const asked = decodeRemoteFetchRequest(await readJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!asked.ok) throw badRequest(asked.reason);
    const {
      url,
      profileId,
      allowedOrigins = [],
      allowLoopbackOrigins = [],
      allowPublicInternet,
      ...rest
    } = asked.value;
    const record = (outcome: "ok" | "denied" | "error", meta: object, reason?: string) =>
      options.audit.record({
        event: "fetch.executed",
        principalId,
        credentialId,
        outcome,
        reason,
        meta: { format: rest.format ?? "markdown", ...meta },
      });
    try {
      const reply = await limited(principalId, async () => {
        if (allowLoopbackOrigins.length && !options.allowLoopbackFetch)
          throw forbidden("loopback_origin_forbidden");
        const egress = {
          allowPublicInternet,
          allowedOrigins: [...allowedOrigins],
          allowLoopbackOrigins: [...allowLoopbackOrigins],
        };
        const policy = egressFor(egress, actor);
        const { profiles: store, audit } = options;
        // Opened first: a profile that cannot be used must not cost a request.
        if (profileId) await requireProfile(store, audit, principalId, profileId);
        return fetchPage(url, {
          ...rest,
          allowedOrigins: [...(policy.allowPublicInternet ? ["*"] : []), ...(policy.allowedOrigins ?? [])],
          allowLoopbackOrigins: policy.allowLoopbackOrigins ?? [],
          upstreamProxy: options.upstreamProxy,
          fallbackUpstreamProxies: options.fallbackUpstreamProxies,
          caBundlePem: options.caBundlePem,
          profile: profileId && store ? { store, profileId, principalId } : undefined,
          signal: req.signal,
        });
      });
      record("ok", { status: reply.status, bytes: reply.bytes });
      return jsonReply(200, reply, requestId);
    } catch (error) {
      const refusal =
        error instanceof FetchPolicyError
          ? new HttpError(
              ...FETCH_ERRORS[error.code],
              isDnsFailure(error.detail) ? noSiteAt(asked.value.url, `${error.detail}`) : error.code,
            )
          : error;
      if (!(refusal instanceof HttpError)) {
        debuglog("belljar")(`fetch: ${error}`);
        record("error", {}, "unexpected_error");
        throw error;
      }
      record(
        [403, 404, 429].includes(refusal.status) ? "denied" : "error",
        { status: refusal.status },
        refusal.reason,
      );
      const { status, code, reason, extra } = refusal;
      throw new HttpError(status, code, reason, undefined, { ...extra, retryable: status >= 500 });
    }
  };
}

export function graduatedReadRoute(reads: GraduatedReads, options: ReadOptions) {
  const limited = perTenant("graduated_read_concurrency_limit");
  return (req: Request, actor: Actor, requestId: string): Promise<Response> => {
    const { principalId } = actor;
    const record = (event: AuditEventType, plan: GraduatedReadPlan, result: GraduatedReadExecutionResult) =>
      options.audit.record({
        event,
        principalId,
        credentialId: actor.keyId,
        resourceId: plan.planId,
        outcome: result.ok ? "ok" : result.quarantine ? "denied" : "error",
        reason: result.ok ? undefined : result.reason,
        meta: { planDigest: result.planDigest, durationMs: result.durationMs },
      });
    const permits = (plan: GraduatedReadPlan) => {
      if (!options.allowLoopbackGraduatedReads && graduatedReadUsesLoopback(plan))
        throw forbidden("loopback_origin_forbidden");
      const { allowedOrigins, allowLoopbackOrigins = [] } = plan.policy;
      egressFor(
        { allowedOrigins: [...allowedOrigins], allowLoopbackOrigins: [...allowLoopbackOrigins] },
        actor,
      );
    };
    const run = ({ plan, ...given }: ExecuteGraduatedReadRequest & { plan: GraduatedReadPlan }) =>
      limited(principalId, async () => {
        const { auth } = plan.policy;
        const profile =
          auth && (await requireProfile(options.profiles, options.audit, principalId, auth.profileId));
        // The plan sends cookies only where it was told to, and never beyond what the profile was saved for.
        if (auth?.cookieOrigins.some((origin) => !profile?.metadata.allowedOrigins.includes(origin)))
          throw forbidden("profile_origin_not_allowed");
        const cookies = profile?.data.cookies;
        const result = await executeGraduatedRead(plan, { ...given, cookies, signal: req.signal });
        const isStopped = !result.ok && result.quarantine;
        record(isStopped ? "graduated_read.quarantined" : "graduated_read.executed", plan, result);
        return result;
      });
    return reads.serve(req, principalId, requestId, { run, permits });
  };
}
