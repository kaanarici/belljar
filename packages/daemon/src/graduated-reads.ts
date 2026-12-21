// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import {
  decodeExecuteGraduatedRead,
  decodeRegisterGraduatedRead,
  decodeRunGraduatedRead,
  type ExecuteGraduatedReadRequest,
  GRADUATED_READ_LIMITS,
  type GraduatedReadErrorCode,
  type GraduatedReadExecutionResult,
  type GraduatedReadFailureResult,
  type GraduatedReadPlan,
  graduatedReadErrorBody,
  graduatedReadFailureStatus,
  graduatedReadUsesLoopback,
  matchGraduatedReadRoute,
  summarizeGraduatedReadPlan,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { ControlStore } from "@belljar/contracts/control-store";
import { type EncryptedProfileStore, executeGraduatedRead } from "@belljar/runtime";
import { type AuthenticatedApiKey, buildPolicyEnforcedEgress } from "./actor-policy.ts";
import type { DaemonAudit } from "./audit-wiring.ts";
import type { DaemonAuthStore } from "./auth.ts";
import { entryFromRow, loadPlanCookies, type PlanEntry, planProblem } from "./graduated-read-persistence.ts";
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
  /** Persists plans, hit counts and quarantines so they survive restarts. Not closed by the store. */
  controlStore?: ControlStore;
  /** Supplies cookies for plans with `policy.auth`; without it those plans fail closed. */
  profileStore?: EncryptedProfileStore;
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

const quarantinedResult = (entry: PlanEntry): GraduatedReadFailureResult => ({
  ok: false,
  reason: "plan_quarantined",
  detail: `quarantined after ${entry.quarantineReason}; requalify it`,
  quarantine: true,
  planDigest: entry.plan.planDigest,
  durationMs: 0,
});

/**
 * Tenant-scoped graduated reads served before any lease route: no browser, no admission slot.
 * Another tenant's plan id answers exactly like a missing one. With a `controlStore`, plans, hits and
 * quarantines persist; authenticated plans read cookies from the caller's own encrypted profile.
 */
export class DaemonGraduatedReadStore {
  readonly allowLoopback: boolean;
  readonly #maxPerTenant: number;
  readonly #maxTotal: number;
  readonly #maxTenantBytes: number;
  readonly #maxConcurrentPerTenant: number;
  readonly #tenants = new Map<string, Map<string, PlanEntry>>();
  readonly #inFlightByTenant = new Map<string, number>();
  readonly #counters = { registered: 0, executedOk: 0, executedQuarantined: 0, executedFailed: 0 };
  #audit: DaemonAudit | undefined;
  #controlStore: ControlStore | undefined;
  #profileStore: EncryptedProfileStore | undefined;
  #hydration: Promise<void> | undefined;

  constructor(options: DaemonGraduatedReadStoreOptions = {}) {
    this.allowLoopback = options.allowLoopback === true;
    this.#maxPerTenant = options.maxPlansPerTenant ?? GRADUATED_READ_LIMITS.maxPlansPerTenant;
    this.#maxTotal = options.maxTotalPlans ?? GRADUATED_READ_LIMITS.maxTotalPlans;
    this.#maxTenantBytes = options.maxTenantPlanBytes ?? GRADUATED_READ_LIMITS.maxTenantPlanBytes;
    this.#maxConcurrentPerTenant =
      options.maxConcurrentPerTenant ?? GRADUATED_READ_LIMITS.maxConcurrentPerTenant;
    this.#controlStore = options.controlStore;
    this.#profileStore = options.profileStore;
  }

  get counters(): DaemonGraduatedReadCounters {
    return { ...this.#counters };
  }

  get totalPlans(): number {
    let total = 0;
    for (const plans of this.#tenants.values()) total += plans.size;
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

  /** Binds the serving daemon's stores when the caller built this store without them; the first wins. */
  bindStores(stores: Readonly<{ controlStore?: ControlStore; profileStore?: EncryptedProfileStore }>): void {
    if (!this.#hydration) this.#controlStore ??= stores.controlStore;
    this.#profileStore ??= stores.profileStore;
  }

  /** Loads persisted plans once; a failed load is retried on the next call. */
  hydrate(): Promise<void> {
    const store = this.#controlStore;
    if (!store) return Promise.resolve();
    this.#hydration ??= store.listGraduatedPlans().then(
      (rows) => {
        for (const row of rows) {
          const entry = entryFromRow(row);
          if (!entry) continue;
          const plans = this.#tenants.get(row.principalId) ?? new Map<string, PlanEntry>();
          plans.set(row.planId, entry);
          this.#tenants.set(row.principalId, plans);
        }
      },
      (error: unknown) => {
        this.#hydration = undefined;
        throw error;
      },
    );
    return this.#hydration;
  }

  async #refreshTenant(tenantId: string): Promise<Map<string, PlanEntry> | undefined> {
    const store = this.#controlStore;
    if (!store) return this.#tenants.get(tenantId);
    const next = new Map<string, PlanEntry>();
    for (const row of await store.listGraduatedPlans(tenantId)) {
      const entry = entryFromRow(row);
      if (entry) next.set(row.planId, entry);
    }
    if (next.size > 0) this.#tenants.set(tenantId, next);
    else this.#tenants.delete(tenantId);
    return next.size > 0 ? next : undefined;
  }

  async #syncPlan(tenantId: string, planId: string): Promise<PlanEntry | undefined> {
    const store = this.#controlStore;
    if (!store) return this.#tenants.get(tenantId)?.get(planId);
    const row = await store.getGraduatedPlan(tenantId, planId);
    const entry = row ? entryFromRow(row) : null;
    if (!entry) {
      this.#forget(tenantId, planId);
      return undefined;
    }
    const plans = this.#tenants.get(tenantId) ?? new Map<string, PlanEntry>();
    plans.set(planId, entry);
    this.#tenants.set(tenantId, plans);
    return entry;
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
    await this.hydrate();
    const tenantId = actor.principalId;
    switch (route.op) {
      case "list": {
        const current = await this.#refreshTenant(tenantId);
        const plans = [...(current?.values() ?? [])];
        return json(200, { plans: plans.map((e) => summarizeGraduatedReadPlan(e.plan, e)) }, requestId);
      }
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
    const { plan, auditEveryN = 0 } = decoded.value;
    const planJson = JSON.stringify(plan);
    const planBytes = Buffer.byteLength(planJson, "utf8");
    if (planBytes > GRADUATED_READ_LIMITS.maxPlanBytes) {
      return errorResponse(413, "payload_too_large", requestId, { reason: "plan_too_large" });
    }
    const refused = this.#policyRefusal(plan, actor, requestId);
    if (refused) return refused;
    const store = this.#controlStore;
    const plans = (await this.#refreshTenant(tenantId)) ?? new Map<string, PlanEntry>();
    const conflict = () =>
      errorResponse(409, "graduated_read_conflict", requestId, {
        reason: "plan_digest_conflict",
        detail: "delete the plan before registering a requalified one",
      });
    const existing = plans.get(plan.planId);
    if (existing) {
      if (existing.plan.planDigest === plan.planDigest)
        return json(200, { plan: summarizeGraduatedReadPlan(existing.plan, existing) }, requestId);
      return conflict();
    }
    let tenantBytes = 0;
    for (const entry of plans.values()) tenantBytes += entry.bytes;
    if (
      plans.size >= this.#maxPerTenant ||
      this.totalPlans >= this.#maxTotal ||
      tenantBytes + planBytes > this.#maxTenantBytes
    ) {
      return errorResponse(429, "quota_exceeded", requestId, { reason: "graduated_read_plan_quota" });
    }
    const invalid = planProblem(plan, auditEveryN);
    if (invalid)
      return errorResponse(400, "bad_request", requestId, { reason: "plan_invalid", detail: invalid });
    const entry: PlanEntry = { plan: structuredClone(plan), bytes: planBytes, hits: 0, auditEveryN };
    if (store) {
      const { planId, planDigest } = plan;
      const nowMs = Date.now();
      const row = { principalId: tenantId, planId, planJson, planDigest, auditEveryN, hits: 0 };
      const saved = await store.saveGraduatedPlan({ ...row, createdAtMs: nowMs, updatedAtMs: nowMs });
      if (!saved.inserted) {
        const kept = entryFromRow(saved.record);
        if (kept) {
          const fresh = this.#tenants.get(tenantId) ?? new Map<string, PlanEntry>();
          fresh.set(planId, kept);
          this.#tenants.set(tenantId, fresh);
        }
        if (saved.record.planDigest === planDigest && kept)
          return json(200, { plan: summarizeGraduatedReadPlan(kept.plan, kept) }, requestId);
        return conflict();
      }
    }
    const fresh = this.#tenants.get(tenantId) ?? new Map<string, PlanEntry>();
    fresh.set(plan.planId, entry);
    this.#tenants.set(tenantId, fresh);
    this.#counters.registered++;
    this.#audit?.record({
      event: "graduated_read.registered",
      principalId: tenantId,
      credentialId: actor.keyId,
      resourceId: plan.planId,
      outcome: "ok",
      meta: { planDigest: plan.planDigest, bytes: planBytes },
    });
    return json(201, { plan: summarizeGraduatedReadPlan(entry.plan, entry) }, requestId);
  }

  /** Loads cookies, then runs the plan inside the tenant's concurrency slot. */
  async #runPlan(
    req: Request,
    actor: AuthenticatedApiKey,
    plan: GraduatedReadPlan,
    options: ExecuteGraduatedReadRequest,
    requestId: string,
  ): Promise<GraduatedReadExecutionResult | Response> {
    const release = this.#acquireSlot(actor.principalId);
    if (!release) {
      return errorResponse(429, "quota_exceeded", requestId, { reason: "graduated_read_concurrency_limit" });
    }
    try {
      const auth = await loadPlanCookies(plan, actor.principalId, this.#profileStore, this.#audit);
      if ("refusal" in auth) {
        const { status, code, reason } = auth.refusal;
        return errorResponse(status, code, requestId, { reason });
      }
      return await executeGraduatedRead(plan, { ...options, ...auth, signal: req.signal });
    } finally {
      release();
    }
  }

  async #run(req: Request, actor: AuthenticatedApiKey, requestId: string): Promise<Response> {
    const decoded = decodeRunGraduatedRead(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!decoded.ok) return errorResponse(400, "bad_request", requestId, { reason: decoded.reason });
    const { plan, ...options } = decoded.value;
    const refused = this.#policyRefusal(plan, actor, requestId);
    if (refused) return refused;
    const result = await this.#runPlan(req, actor, plan, options, requestId);
    if (result instanceof Response) return result;
    this.#count(result, actor, plan.planId);
    // Stateless worker route: the caller (fleet router) owns quarantine, so every outcome is a 200.
    return json(200, result, requestId);
  }

  async #execute(
    req: Request,
    actor: AuthenticatedApiKey,
    planId: string,
    requestId: string,
  ): Promise<Response> {
    const tenantId = actor.principalId;
    const entry = await this.#syncPlan(tenantId, planId);
    if (!entry) {
      await discardBody(req, "not_found");
      return errorResponse(404, "graduated_read_not_found", requestId, { reason: "plan_not_found" });
    }
    const decoded = decodeExecuteGraduatedRead(await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!decoded.ok) return errorResponse(400, "bad_request", requestId, { reason: decoded.reason });
    const refused = this.#policyRefusal(entry.plan, actor, requestId);
    if (refused) return refused;
    if (entry.quarantineReason !== undefined) {
      const result = quarantinedResult(entry);
      const { status, code } = graduatedReadFailureStatus(result);
      return errorResponse(status, code, requestId, { reason: result.reason, detail: result.detail, result });
    }
    const result = await this.#runPlan(req, actor, entry.plan, decoded.value, requestId);
    if (result instanceof Response) return result;
    const store = this.#controlStore;
    if (result.ok) {
      if (store) {
        const persisted = await store.recordGraduatedPlanHit(tenantId, planId);
        if (persisted > 0) entry.hits = persisted;
        else this.#forget(tenantId, planId);
      } else {
        entry.hits += 1;
      }
      const auditRequested = entry.auditEveryN > 0 && entry.hits % entry.auditEveryN === 0;
      this.#count(result, actor, planId);
      return json(200, { ...result, auditRequested }, requestId);
    }
    if (result.quarantine) {
      entry.quarantineReason ??= result.reason;
      // Persist before answering so the quarantine survives a restart.
      if (store) await store.quarantineGraduatedPlan(tenantId, planId, result.reason);
    }
    this.#count(result, actor, planId);
    const { status, code } = graduatedReadFailureStatus(result);
    return errorResponse(status, code, requestId, { reason: result.reason, detail: result.detail, result });
  }

  #forget(tenantId: string, planId: string): boolean {
    const plans = this.#tenants.get(tenantId);
    const had = plans?.delete(planId) ?? false;
    if (plans?.size === 0) this.#tenants.delete(tenantId);
    return had;
  }

  async #delete(tenantId: string, planId: string, requestId: string): Promise<Response> {
    const stored = (await this.#controlStore?.deleteGraduatedPlan(tenantId, planId)) ?? false;
    if (!this.#forget(tenantId, planId) && !stored) {
      return errorResponse(404, "graduated_read_not_found", requestId, { reason: "plan_not_found" });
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
