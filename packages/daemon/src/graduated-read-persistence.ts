// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import {
  decodeGraduatedReadPlan,
  type GraduatedReadErrorCode,
  type GraduatedReadPlan,
  type SessionCookieState,
} from "@belljar/contracts";
import type { StoredGraduatedPlanRecord } from "@belljar/contracts/control-store";
import { type EncryptedProfileStore, GraduatedReadRegistry, ProfileAuthError } from "@belljar/runtime";
import type { DaemonAudit } from "./audit-wiring.ts";

const log = debuglog("belljar");

export type PlanEntry = {
  plan: GraduatedReadPlan;
  bytes: number;
  hits: number;
  auditEveryN: number;
  quarantineReason?: string;
};

export type PlanRefusal = Readonly<{ status: number; code: GraduatedReadErrorCode; reason: string }>;

/** Re-runs the runtime's qualification invariants; returns why the plan is refused, if it is. */
export function planProblem(plan: GraduatedReadPlan, auditEveryN: number): string | undefined {
  try {
    new GraduatedReadRegistry().register(plan, { auditEveryN });
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A persisted row as a live entry; corrupt or mismatched rows are skipped (logged), never served. */
export function entryFromRow(row: StoredGraduatedPlanRecord): PlanEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(row.planJson);
  } catch (error) {
    log("graduated-reads: skipping corrupt stored plan %s: %s", row.planId, String(error));
    return null;
  }
  const decoded = decodeGraduatedReadPlan(raw);
  const why = !decoded.ok
    ? decoded.reason
    : decoded.value.planId !== row.planId || decoded.value.planDigest !== row.planDigest
      ? "metadata_mismatch"
      : planProblem(decoded.value, row.auditEveryN);
  if (!decoded.ok || why) {
    log("graduated-reads: skipping corrupt stored plan %s: %s", row.planId, why);
    return null;
  }
  return {
    plan: decoded.value,
    bytes: Buffer.byteLength(row.planJson, "utf8"),
    hits: row.hits,
    auditEveryN: row.auditEveryN,
    ...(row.quarantineReason !== undefined ? { quarantineReason: row.quarantineReason } : {}),
  };
}

/**
 * Cookies for an authenticated plan, loaded from the caller's own encrypted profile. The full sealed
 * `allowedOrigins` AAD is verified by `loadAsync`; the plan's `cookieOrigins` must then be a subset of it.
 * Missing and foreign profiles answer the same 404. Cookie values never reach logs, audit or errors.
 */
export async function loadPlanCookies(
  plan: GraduatedReadPlan,
  principalId: string,
  profileStore: EncryptedProfileStore | undefined,
  audit: DaemonAudit | undefined,
): Promise<{ cookies?: readonly SessionCookieState[] } | { refusal: PlanRefusal }> {
  const auth = plan.policy.auth;
  if (!auth) return {};
  if (!profileStore)
    return { refusal: { status: 400, code: "bad_request", reason: "profile_store_unavailable" } };
  let loaded: Awaited<ReturnType<EncryptedProfileStore["loadAsync"]>>;
  try {
    loaded = await profileStore.loadAsync({ principalId, profileId: auth.profileId });
  } catch (error) {
    if (error instanceof ProfileAuthError)
      return { refusal: { status: 403, code: "forbidden", reason: `profile_${error.reason}` } };
    log(
      "graduated-reads: profile load failed for %s: %s",
      auth.profileId,
      error instanceof Error ? error.name : typeof error,
    );
    return { refusal: { status: 500, code: "internal_error", reason: "profile_load_failed" } };
  }
  if (!loaded) return { refusal: { status: 404, code: "not_found", reason: "profile_not_found" } };
  const allowed = new Set(loaded.metadata.allowedOrigins);
  if (!auth.cookieOrigins.every((origin) => allowed.has(origin)))
    return { refusal: { status: 403, code: "forbidden", reason: "profile_origin_not_allowed" } };
  audit?.resource("profile.loaded", principalId, auth.profileId, { meta: { planId: plan.planId } });
  return { cookies: loaded.data.cookies };
}
