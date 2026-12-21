// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import {
  decodeExecuteGraduatedRead,
  decodeRegisterGraduatedRead,
  decodeRunGraduatedRead,
  GRADUATED_READ_LIMITS,
  type GraduatedReadErrorCode,
  type GraduatedReadExecutionResult,
  type GraduatedReadFailureResult,
  type GraduatedReadPlan,
  graduatedReadErrorBody,
  graduatedReadFailureStatus,
  graduatedReadUsesLoopback,
  matchGraduatedReadRoute,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { executeGraduatedRead, GraduatedReadRegistry } from "@belljar/runtime";
import { type AuthenticatedApiKey, buildPolicyEnforcedEgress } from "./actor-policy.ts";
import type { DaemonAudit } from "./audit-wiring.ts";
import type { DaemonAuthStore } from "./auth.ts";
import { readBoundedJson } from "./http-request.ts";

const log = debuglog("belljar");
/** Cancels an unread body; a failed cancel only means the stream already ended. */
const discardBody = (msg: Request | Response, why: string): Promise<void> | undefined =>
  msg.body
    ?.cancel(why)
    .catch((error: unknown) => log("graduated-reads: body cancel failed: %s", String(error)));

export interface DaemonGraduatedReadStoreOptions {
  /** Plans naming loopback origins are refused with 403 unless this is true. Default false. */
  allowLoopback?: boolean;
  maxPlansPerTenant?: number;
  maxTotalPlans?: number;
  maxTenantPlanBytes?: number;
  maxConcurrentPerTenant?: number;
}

export type DaemonGraduatedReadCounters = Readonly<
  Record<"registered" | "executedOk" | "executedQuarantined" | "executedFailed", number>
>;

function json(status: number, payload: unknown, requestId: string): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": requestId,
      "cache-control": "no-store",
    },
  });
}

function errorResponse(
  status: number,
  code: GraduatedReadErrorCode,
  requestId: string,
  options: Readonly<{ reason?: string; detail?: string; result?: GraduatedReadFailureResult }> = {},
): Response {
  return json(status, graduatedReadErrorBody(code, requestId, options), requestId);
}

/**
 * Tenant-scoped graduated reads served before any lease route: no browser, no admission slot.
 * Another tenant's plan id answers exactly like a missing one.
 */
export class DaemonGraduatedReadStore {
  readonly allowLoopback: boolean;
  readonly #maxPerTenant: number;
  readonly #maxTotal: number;
  readonly #maxTenantBytes: number;
  readonly #maxConcurrentPerTenant: number;
  readonly #tenants = new Map<string, GraduatedReadRegistry>();
  readonly #tenantPlanBytes = new Map<string, Map<string, number>>();
  readonly #inFlightByTenant = new Map<string, number>();
  readonly #counters = { registered: 0, executedOk: 0, executedQuarantined: 0, executedFailed: 0 };
  #audit: DaemonAudit | undefined;

  constructor(options: DaemonGraduatedReadStoreOptions = {}) {
    this.allowLoopback = options.allowLoopback === true;
    this.#maxPerTenant = options.maxPlansPerTenant ?? GRADUATED_READ_LIMITS.maxPlansPerTenant;
    this.#maxTotal = options.maxTotalPlans ?? GRADUATED_READ_LIMITS.maxTotalPlans;
    this.#maxTenantBytes = options.maxTenantPlanBytes ?? GRADUATED_READ_LIMITS.maxTenantPlanBytes;
    this.#maxConcurrentPerTenant =
      options.maxConcurrentPerTenant ?? GRADUATED_READ_LIMITS.maxConcurrentPerTenant;
  }

  get counters(): DaemonGraduatedReadCounters {
    return { ...this.#counters };
  }

  get totalPlans(): number {
    let total = 0;
    for (const registry of this.#tenants.values()) total += registry.size;
    return total;
  }

  formatPrometheusMetrics(): string {
    const c = this.#counters;
    return [
      "# HELP belljar_daemon_graduated_reads_plans Graduated-read plans registered on this daemon.",
      "# TYPE belljar_daemon_graduated_reads_plans gauge",
      `belljar_daemon_graduated_reads_plans ${this.totalPlans}`,
      "# HELP belljar_daemon_graduated_reads_total Graduated-read registrations and executions by outcome.",
      "# TYPE belljar_daemon_graduated_reads_total counter",
      `belljar_daemon_graduated_reads_total{outcome="registered"} ${c.registered}`,
      `belljar_daemon_graduated_reads_total{outcome="executed_ok"} ${c.executedOk}`,
      `belljar_daemon_graduated_reads_total{outcome="executed_quarantined"} ${c.executedQuarantined}`,
      `belljar_daemon_graduated_reads_total{outcome="executed_failed"} ${c.executedFailed}`,
      "",
    ].join("\n");
  }

  /** Records registrations and executions on the serving daemon's audit log; the first daemon wins. */
  bindAudit(audit: DaemonAudit | undefined): void {
    this.#audit ??= audit;
  }

  /** Serves `/v1/graduated-reads*`; null for every other path. */
  async handle(
    req: Request,
    path: string,
    auth: DaemonAuthStore,
    requestId: string,
  ): Promise<Response | null> {
    const route = matchGraduatedReadRoute(req.method, path);
    if (!route) return null;
    const actor = auth.authenticateRequestActor(req);
    if (!actor) {
      await discardBody(req, "unauthorized");
      return errorResponse(401, "unauthorized", requestId, { reason: "invalid_api_key" });
    }
    const tenantId = actor.principalId;
    switch (route.op) {
      case "list":
        return json(200, { plans: this.#tenants.get(tenantId)?.summaries() ?? [] }, requestId);
      case "register":
        return this.#register(req, actor, requestId);
      case "run":
        return this.#run(req, actor, requestId);
      case "execute":
        return this.#execute(req, actor, route.planId, requestId);
      case "delete":
        return this.#delete(tenantId, route.planId, requestId);
      case "invalid_plan_id":
        return errorResponse(400, "bad_request", requestId, { reason: "invalid_planId" });
      default:
        return errorResponse(404, "not_found", requestId, { reason: "route_not_found" });
    }
  }

  #policyRefusal(plan: GraduatedReadPlan, actor: AuthenticatedApiKey, requestId: string): Response | null {
    if (!this.allowLoopback && graduatedReadUsesLoopback(plan)) {
      return errorResponse(403, "forbidden", requestId, { reason: "loopback_origin_forbidden" });
    }
    const { allowedOrigins, allowLoopbackOrigins } = plan.policy;
    if (allowedOrigins.length > 0 && !actor.allowPublicInternet && !actor.allowedOrigins) {
      return errorResponse(403, "forbidden", requestId, { reason: "public_internet_forbidden_by_policy" });
    }
    const checked = buildPolicyEnforcedEgress(
      {
        allowedOrigins: [...allowedOrigins],
        ...(allowLoopbackOrigins && allowLoopbackOrigins.length > 0
          ? { allowLoopbackOrigins: [...allowLoopbackOrigins] }
          : {}),
      },
      actor,
    );
    if (!checked.ok) {
      return errorResponse(403, "forbidden", requestId, { reason: checked.reason });
    }
    return null;
  }

  #tenantBytes(tenantId: string): number {
    let total = 0;
    for (const size of this.#tenantPlanBytes.get(tenantId)?.values() ?? []) total += size;
    return total;
  }

  #acquireSlot(tenantId: string): (() => void) | null {
    const active = this.#inFlightByTenant.get(tenantId) ?? 0;
    if (active >= this.#maxConcurrentPerTenant) return null;
    this.#inFlightByTenant.set(tenantId, active + 1);
    return () => {
      const next = (this.#inFlightByTenant.get(tenantId) ?? 1) - 1;
      if (next <= 0) this.#inFlightByTenant.delete(tenantId);
      else this.#inFlightByTenant.set(tenantId, next);
    };
  }

  async #register(req: Request, actor: AuthenticatedApiKey, requestId: string): Promise<Response> {
    const tenantId = actor.principalId;
    const decoded = decodeRegisterGraduatedRead(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!decoded.ok) return errorResponse(400, "bad_request", requestId, { reason: decoded.reason });
    const { plan, auditEveryN } = decoded.value;
    const planBytes = Buffer.byteLength(JSON.stringify(plan), "utf8");
    if (planBytes > GRADUATED_READ_LIMITS.maxPlanBytes) {
      return errorResponse(413, "payload_too_large", requestId, { reason: "plan_too_large" });
    }
    const refused = this.#policyRefusal(plan, actor, requestId);
    if (refused) return refused;
    const registry = this.#tenants.get(tenantId) ?? new GraduatedReadRegistry();
    const existing = registry.summaries().find((s) => s.planId === plan.planId);
    if (existing) {
      if (existing.planDigest === plan.planDigest) return json(200, { plan: existing }, requestId);
      return errorResponse(409, "graduated_read_conflict", requestId, {
        reason: "plan_digest_conflict",
        detail: "delete the plan before registering a requalified one",
      });
    }
    if (
      registry.size >= this.#maxPerTenant ||
      this.totalPlans >= this.#maxTotal ||
      this.#tenantBytes(tenantId) + planBytes > this.#maxTenantBytes
    ) {
      return errorResponse(429, "quota_exceeded", requestId, { reason: "graduated_read_plan_quota" });
    }
    try {
      registry.register(plan, auditEveryN !== undefined ? { auditEveryN } : {});
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return errorResponse(400, "bad_request", requestId, { reason: "plan_invalid", detail });
    }
    this.#tenants.set(tenantId, registry);
    const bytesMap = this.#tenantPlanBytes.get(tenantId) ?? new Map<string, number>();
    bytesMap.set(plan.planId, planBytes);
    this.#tenantPlanBytes.set(tenantId, bytesMap);
    this.#counters.registered++;
    this.#audit?.record({
      event: "graduated_read.registered",
      principalId: tenantId,
      credentialId: actor.keyId,
      resourceId: plan.planId,
      outcome: "ok",
      meta: { planDigest: plan.planDigest, bytes: planBytes },
    });
    const summary = registry.summaries().find((s) => s.planId === plan.planId);
    return json(201, { plan: summary }, requestId);
  }

  async #run(req: Request, actor: AuthenticatedApiKey, requestId: string): Promise<Response> {
    const decoded = decodeRunGraduatedRead(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!decoded.ok) return errorResponse(400, "bad_request", requestId, { reason: decoded.reason });
    const { plan, ...options } = decoded.value;
    const refused = this.#policyRefusal(plan, actor, requestId);
    if (refused) return refused;
    const release = this.#acquireSlot(actor.principalId);
    if (!release) {
      return errorResponse(429, "quota_exceeded", requestId, { reason: "graduated_read_concurrency_limit" });
    }
    try {
      const result = await executeGraduatedRead(plan, { ...options, signal: req.signal });
      this.#count(result, actor, plan.planId);
      // Stateless worker route: the caller (fleet router) owns quarantine, so every outcome is a 200.
      return json(200, result, requestId);
    } finally {
      release();
    }
  }

  async #execute(
    req: Request,
    actor: AuthenticatedApiKey,
    planId: string,
    requestId: string,
  ): Promise<Response> {
    const tenantId = actor.principalId;
    const registry = this.#tenants.get(tenantId);
    if (!registry?.has(planId)) {
      await discardBody(req, "not_found");
      return errorResponse(404, "graduated_read_not_found", requestId, { reason: "plan_not_found" });
    }
    const decoded = decodeExecuteGraduatedRead(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!decoded.ok) return errorResponse(400, "bad_request", requestId, { reason: decoded.reason });
    const plan = registry.get(planId);
    const refused = plan ? this.#policyRefusal(plan, actor, requestId) : null;
    if (refused) return refused;
    const release = this.#acquireSlot(tenantId);
    if (!release) {
      return errorResponse(429, "quota_exceeded", requestId, { reason: "graduated_read_concurrency_limit" });
    }
    try {
      const result = await registry.execute(planId, { ...decoded.value, signal: req.signal });
      if (result.ok || result.reason !== "plan_quarantined") this.#count(result, actor, planId);
      if (result.ok) return json(200, result, requestId);
      const { status, code } = graduatedReadFailureStatus(result);
      return errorResponse(status, code, requestId, { reason: result.reason, detail: result.detail, result });
    } finally {
      release();
    }
  }

  #delete(tenantId: string, planId: string, requestId: string): Response {
    const registry = this.#tenants.get(tenantId);
    if (!registry?.delete(planId)) {
      return errorResponse(404, "graduated_read_not_found", requestId, { reason: "plan_not_found" });
    }
    const bytesMap = this.#tenantPlanBytes.get(tenantId);
    bytesMap?.delete(planId);
    if (registry.size === 0) {
      this.#tenants.delete(tenantId);
      this.#tenantPlanBytes.delete(tenantId);
    }
    return json(200, { ok: true, deleted: true, planId }, requestId);
  }

  #count(result: GraduatedReadExecutionResult, actor: AuthenticatedApiKey, planId: string): void {
    if (result.ok) this.#counters.executedOk++;
    else if (result.quarantine) this.#counters.executedQuarantined++;
    else this.#counters.executedFailed++;
    const quarantined = !result.ok && result.quarantine;
    this.#audit?.record({
      event: quarantined ? "graduated_read.quarantined" : "graduated_read.executed",
      principalId: actor.principalId,
      credentialId: actor.keyId,
      resourceId: planId,
      outcome: result.ok ? "ok" : quarantined ? "denied" : "error",
      ...(result.ok ? {} : { reason: result.reason }),
      meta: { planDigest: result.planDigest, durationMs: result.durationMs },
    });
  }
}
