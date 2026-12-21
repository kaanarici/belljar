// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import {
  decodeExecuteGraduatedRead,
  decodeGraduatedReadPlan,
  decodeRegisterGraduatedRead,
  GRADUATED_READ_LIMITS,
  type GraduatedReadErrorCode,
  type GraduatedReadExecutionResult,
  type GraduatedReadFailureResult,
  type GraduatedReadPlan,
  graduatedReadErrorBody,
  graduatedReadFailureStatus,
  graduatedReadUsesLoopback,
  HTTP_V1_ROUTES,
  matchGraduatedReadRoute,
  type RunGraduatedReadRequest,
  summarizeGraduatedReadPlan,
} from "@belljar/contracts";
import type { AuditService } from "@belljar/contracts/audit";
import type { ControlStore, StoredGraduatedPlanRecord } from "@belljar/contracts/control-store";
import type { AuthenticatedPrincipal } from "./node-client.ts";
import { extractBearer, jsonResponse, readBodyCapped } from "./proxy.ts";

/** A daemon the router may send stateless `POST /v1/graduated-reads/run` to. */

const log = debuglog("belljar");
/** Cancels an unread body; a failed cancel only means the stream already ended. */
const discardBody = (msg: Request | Response, why: string): Promise<void> | undefined =>
  msg.body
    ?.cancel(why)
    .catch((error: unknown) => log("graduated-reads: body cancel failed: %s", String(error)));

export interface GraduatedReadTarget {
  readonly nodeId: string;
  readonly origin: URL;
}

export interface FleetGraduatedReadServiceOptions {
  /** Healthy daemons, in a stable order; the service round-robins across them. */
  targets: () => readonly GraduatedReadTarget[];
  authHeaders: (actor: AuthenticatedPrincipal, rawClientBearer?: string) => Record<string, string>;
  /** Plans naming loopback origins are refused with 403 unless this is true. Default false. */
  allowLoopback?: boolean;
  maxBodyBytes: number;
  fetch: typeof globalThis.fetch;
  onTransportFailure?: (nodeId: string) => void;
  onTransportSuccess?: (nodeId: string) => void;
  auditService?: AuditService;
  controlStore?: ControlStore;
}

type PlanEntry = {
  plan: GraduatedReadPlan;
  bytes: number;
  auditEveryN: number;
  hits: number;
  quarantineReason?: string;
};
type Counters = Record<
  "registered" | "executedOk" | "executedQuarantined" | "executedFailed" | "failovers" | "refusedQuarantined",
  number
>;
type ParsedBody = { ok: true; value: unknown } | { ok: false; response: Response };

const NODE_FAILOVER_STATUSES = new Set([500, 502, 503, 504]);

function errorResponse(
  status: number,
  code: GraduatedReadErrorCode,
  requestId: string,
  options: Readonly<{ reason?: string; detail?: string; result?: GraduatedReadFailureResult }> = {},
): Response {
  return jsonResponse(status, graduatedReadErrorBody(code, requestId, options), requestId);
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
 * Router-side graduated reads: tenant plans, fleet-wide quarantine and audit counters live here;
 * daemons only run stateless plans. No placement lock, no intent row, no browser lease.
 */
export class FleetGraduatedReadService {
  readonly #options: FleetGraduatedReadServiceOptions;
  readonly #tenants = new Map<string, Map<string, PlanEntry>>();
  readonly #inFlightByTenant = new Map<string, number>();
  readonly #counters: Counters = {
    registered: 0,
    executedOk: 0,
    executedQuarantined: 0,
    executedFailed: 0,
    failovers: 0,
    refusedQuarantined: 0,
  };
  #cursor = 0;
  #hydration?: Promise<void>;

  constructor(options: FleetGraduatedReadServiceOptions) {
    this.#options = options;
  }

  /** Loads persisted plans into memory once; retries on a subsequent call if loading fails. */
  hydrate(): Promise<void> {
    const store = this.#options.controlStore;
    if (!store) return Promise.resolve();
    this.#hydration ??= store
      .listGraduatedPlans()
      .then((rows) => {
        for (const row of rows) {
          const entry = this.#toEntry(row);
          if (!entry) continue;
          const plans = this.#tenants.get(row.principalId) ?? new Map<string, PlanEntry>();
          plans.set(row.planId, entry);
          this.#tenants.set(row.principalId, plans);
        }
      })
      .catch((error: unknown) => {
        this.#hydration = undefined;
        throw error;
      });
    return this.#hydration;
  }

  #toEntry(row: StoredGraduatedPlanRecord): PlanEntry | null {
    try {
      const decoded = decodeGraduatedReadPlan(JSON.parse(row.planJson));
      const mismatch = decoded.ok
        ? decoded.value.planId !== row.planId || decoded.value.planDigest !== row.planDigest
        : false;
      if (!decoded.ok || mismatch) {
        const why = decoded.ok ? "metadata_mismatch" : decoded.reason;
        log("graduated-reads: skipping corrupt stored plan %s: %s", row.planId, why);
        return null;
      }
      return {
        plan: decoded.value,
        bytes: Buffer.byteLength(row.planJson, "utf8"),
        auditEveryN: row.auditEveryN,
        hits: row.hits,
        ...(row.quarantineReason !== undefined ? { quarantineReason: row.quarantineReason } : {}),
      };
    } catch (error) {
      log("graduated-reads: skipping corrupt stored plan %s: %s", row.planId, String(error));
      return null;
    }
  }

  async #refreshTenant(tenantId: string): Promise<Map<string, PlanEntry> | undefined> {
    const store = this.#options.controlStore;
    if (!store) return this.#tenants.get(tenantId);
    const next = new Map<string, PlanEntry>();
    for (const row of await store.listGraduatedPlans(tenantId)) {
      const entry = this.#toEntry(row);
      if (entry) next.set(row.planId, entry);
    }
    if (next.size > 0) this.#tenants.set(tenantId, next);
    else this.#tenants.delete(tenantId);
    return next.size > 0 ? next : undefined;
  }

  #forget(tenantId: string, planId: string): void {
    const plans = this.#tenants.get(tenantId);
    plans?.delete(planId);
    if (plans?.size === 0) this.#tenants.delete(tenantId);
  }

  async #syncPlan(tenantId: string, planId: string): Promise<PlanEntry | undefined> {
    const row = await this.#options.controlStore?.getGraduatedPlan(tenantId, planId);
    const entry = row ? this.#toEntry(row) : null;
    if (!entry) {
      this.#forget(tenantId, planId);
      return undefined;
    }
    const target = this.#tenants.get(tenantId) ?? new Map<string, PlanEntry>();
    target.set(planId, entry);
    this.#tenants.set(tenantId, target);
    return entry;
  }

  get counters(): Readonly<Counters> {
    return { ...this.#counters };
  }
  get totalPlans(): number {
    let total = 0;
    for (const plans of this.#tenants.values()) total += plans.size;
    return total;
  }

  formatPrometheusMetrics(): string[] {
    const c = this.#counters;
    const metric = "belljar_router_graduated_reads_total";
    return [
      "# HELP belljar_router_graduated_reads_plans Graduated-read plans registered at the router.",
      "# TYPE belljar_router_graduated_reads_plans gauge",
      `belljar_router_graduated_reads_plans ${this.totalPlans}`,
      "# HELP belljar_router_graduated_reads_total Graduated-read registrations, executions and failovers.",
      `# TYPE ${metric} counter`,
      `${metric}{outcome="registered"} ${c.registered}`,
      `${metric}{outcome="executed_ok"} ${c.executedOk}`,
      `${metric}{outcome="executed_quarantined"} ${c.executedQuarantined}`,
      `${metric}{outcome="executed_failed"} ${c.executedFailed}`,
      `${metric}{outcome="refused_quarantined"} ${c.refusedQuarantined}`,
      `${metric}{outcome="node_failover"} ${c.failovers}`,
    ];
  }

  /** Serves `/v1/graduated-reads*` (except the daemon-only `/run`); null for every other path. */
  async handle(
    req: Request,
    path: string,
    authenticate: (rawToken: string | undefined) => AuthenticatedPrincipal | null,
    requestId: string,
  ): Promise<Response | null> {
    const route = matchGraduatedReadRoute(req.method, path);
    if (!route) return null;
    const bearer = extractBearer(req);
    const actor = authenticate(bearer);
    if (!actor) {
      await discardBody(req, "unauthorized");
      return errorResponse(401, "unauthorized", requestId, { reason: "invalid_api_key" });
    }
    const store = this.#options.controlStore;
    if (store) await this.hydrate();
    const plans = this.#tenants.get(actor.principalId);
    switch (route.op) {
      case "list": {
        const current = store ? await this.#refreshTenant(actor.principalId) : plans;
        const summaries = [...(current?.values() ?? [])].map((e) => summarizeGraduatedReadPlan(e.plan, e));
        return jsonResponse(200, { plans: summaries }, requestId);
      }
      case "register":
        return this.#register(req, actor, requestId);
      case "execute": {
        const entry = store
          ? await this.#syncPlan(actor.principalId, route.planId)
          : plans?.get(route.planId);
        if (!entry) {
          await discardBody(req, "not_found");
          return errorResponse(404, "graduated_read_not_found", requestId, { reason: "plan_not_found" });
        }
        return this.#execute(req, actor, bearer, entry, requestId);
      }
      case "delete": {
        const deleted = store
          ? await store.deleteGraduatedPlan(actor.principalId, route.planId)
          : Boolean(plans?.has(route.planId));
        this.#forget(actor.principalId, route.planId);
        if (!deleted) {
          return errorResponse(404, "graduated_read_not_found", requestId, { reason: "plan_not_found" });
        }
        return jsonResponse(200, { ok: true, deleted: true, planId: route.planId }, requestId);
      }
      case "invalid_plan_id":
        return errorResponse(400, "bad_request", requestId, { reason: "invalid_planId" });
      default:
        return errorResponse(404, "not_found", requestId, { reason: "route_not_found" });
    }
  }

  async #readJson(req: Request, requestId: string): Promise<ParsedBody> {
    const fail = (status: number, code: GraduatedReadErrorCode, reason: string): ParsedBody => ({
      ok: false,
      response: errorResponse(status, code, requestId, { reason }),
    });
    const ct = req.headers.get("content-type") ?? "";
    if (!ct.toLowerCase().includes("application/json")) {
      await discardBody(req, "unsupported_media_type");
      return fail(415, "unsupported_media_type", "expected_application_json");
    }
    const read = await readBodyCapped(req, this.#options.maxBodyBytes);
    if (!read.ok) return fail(413, "payload_too_large", read.reason);
    try {
      return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes)) };
    } catch {
      return fail(400, "bad_request", "invalid_json");
    }
  }

  #conflict(requestId: string): Response {
    return errorResponse(409, "graduated_read_conflict", requestId, {
      reason: "plan_digest_conflict",
      detail: "delete the plan before registering a requalified one",
    });
  }

  async #register(req: Request, actor: AuthenticatedPrincipal, requestId: string): Promise<Response> {
    const tenantId = actor.principalId;
    const body = await this.#readJson(req, requestId);
    if (!body.ok) return body.response;
    const decoded = decodeRegisterGraduatedRead(body.value);
    if (!decoded.ok) return errorResponse(400, "bad_request", requestId, { reason: decoded.reason });
    const { plan, auditEveryN = 0 } = decoded.value;
    const planJson = JSON.stringify(plan);
    const planBytes = Buffer.byteLength(planJson, "utf8");
    if (planBytes > GRADUATED_READ_LIMITS.maxPlanBytes)
      return errorResponse(413, "payload_too_large", requestId, { reason: "plan_too_large" });
    if (!this.#options.allowLoopback && graduatedReadUsesLoopback(plan))
      return errorResponse(403, "forbidden", requestId, { reason: "loopback_origin_forbidden" });
    const store = this.#options.controlStore;
    const plans =
      (store ? await this.#refreshTenant(tenantId) : this.#tenants.get(tenantId)) ??
      new Map<string, PlanEntry>();
    const existing = plans.get(plan.planId);
    if (existing) {
      return existing.plan.planDigest === plan.planDigest
        ? jsonResponse(200, { plan: summarizeGraduatedReadPlan(existing.plan, existing) }, requestId)
        : this.#conflict(requestId);
    }
    let tenantBytes = 0;
    for (const p of plans.values()) tenantBytes += p.bytes;
    if (
      plans.size >= GRADUATED_READ_LIMITS.maxPlansPerTenant ||
      this.totalPlans >= GRADUATED_READ_LIMITS.maxTotalPlans ||
      tenantBytes + planBytes > GRADUATED_READ_LIMITS.maxTenantPlanBytes
    ) {
      return errorResponse(429, "quota_exceeded", requestId, { reason: "graduated_read_plan_quota" });
    }
    const nowMs = Date.now();
    if (store) {
      const { planId, planDigest } = plan;
      const base = { principalId: tenantId, planId, planJson, planDigest, auditEveryN, hits: 0 };
      const saved = await store.saveGraduatedPlan({ ...base, createdAtMs: nowMs, updatedAtMs: nowMs });
      if (!saved.inserted) {
        const kept = this.#toEntry(saved.record);
        if (kept) {
          const fresh = this.#tenants.get(tenantId) ?? new Map<string, PlanEntry>();
          fresh.set(planId, kept);
          this.#tenants.set(tenantId, fresh);
        }
        return saved.record.planDigest === planDigest && kept
          ? jsonResponse(200, { plan: summarizeGraduatedReadPlan(kept.plan, kept) }, requestId)
          : this.#conflict(requestId);
      }
    }
    const entry: PlanEntry = { plan: structuredClone(plan), bytes: planBytes, auditEveryN, hits: 0 };
    const fresh = this.#tenants.get(tenantId) ?? new Map<string, PlanEntry>();
    fresh.set(plan.planId, entry);
    this.#tenants.set(tenantId, fresh);
    this.#counters.registered++;
    this.#options.auditService?.recordAsync({
      event: "graduated_read.registered",
      principalId: tenantId,
      ...(actor.credentialId ? { credentialId: actor.credentialId } : {}),
      resourceId: plan.planId,
      outcome: "ok",
      meta: { planDigest: plan.planDigest, steps: plan.steps.length },
    });
    return jsonResponse(201, { plan: summarizeGraduatedReadPlan(entry.plan, entry) }, requestId);
  }

  async #execute(
    req: Request,
    actor: AuthenticatedPrincipal,
    bearer: string | undefined,
    entry: PlanEntry,
    requestId: string,
  ): Promise<Response> {
    if (entry.quarantineReason !== undefined) {
      await discardBody(req, "quarantined");
      this.#counters.refusedQuarantined++;
      const result = quarantinedResult(entry);
      return errorResponse(409, "graduated_read_quarantined", requestId, {
        reason: result.reason,
        detail: result.detail,
        result,
      });
    }
    const body = await this.#readJson(req, requestId);
    if (!body.ok) return body.response;
    const decoded = decodeExecuteGraduatedRead(body.value);
    if (!decoded.ok) return errorResponse(400, "bad_request", requestId, { reason: decoded.reason });
    const run: RunGraduatedReadRequest = { plan: entry.plan, ...decoded.value };
    const active = this.#inFlightByTenant.get(actor.principalId) ?? 0;
    if (active >= GRADUATED_READ_LIMITS.maxConcurrentPerTenant) {
      return errorResponse(429, "quota_exceeded", requestId, { reason: "graduated_read_concurrency_limit" });
    }
    this.#inFlightByTenant.set(actor.principalId, active + 1);
    let dispatched: Response | { result: GraduatedReadExecutionResult } | { reason: string };
    try {
      dispatched = await this.#dispatch(run, this.#options.authHeaders(actor, bearer), req.signal);
    } finally {
      const next = (this.#inFlightByTenant.get(actor.principalId) ?? 1) - 1;
      if (next <= 0) this.#inFlightByTenant.delete(actor.principalId);
      else this.#inFlightByTenant.set(actor.principalId, next);
    }
    if (dispatched instanceof Response) return dispatched;
    if (!("result" in dispatched)) {
      const status = dispatched.reason === "request_aborted" ? 499 : 503;
      return errorResponse(status, "service_unavailable", requestId, { reason: dispatched.reason });
    }
    return this.#settle(entry, actor, dispatched.result, requestId);
  }

  async #settle(
    entry: PlanEntry,
    actor: AuthenticatedPrincipal,
    result: GraduatedReadExecutionResult,
    requestId: string,
  ): Promise<Response> {
    const store = this.#options.controlStore;
    const base = {
      principalId: actor.principalId,
      ...(actor.credentialId ? { credentialId: actor.credentialId } : {}),
      resourceId: entry.plan.planId,
    };
    const meta = { planDigest: entry.plan.planDigest, durationMs: result.durationMs };
    if (result.ok) {
      if (store) {
        const persisted = await store.recordGraduatedPlanHit(actor.principalId, entry.plan.planId);
        if (persisted > 0) entry.hits = persisted;
        else this.#forget(actor.principalId, entry.plan.planId);
      } else {
        entry.hits += 1;
      }
      this.#counters.executedOk++;
      const auditRequested = entry.auditEveryN > 0 && entry.hits % entry.auditEveryN === 0;
      this.#options.auditService?.recordAsync({
        ...base,
        event: "graduated_read.executed",
        outcome: "ok",
        meta: { ...meta, auditRequested },
      });
      return jsonResponse(200, { ...result, auditRequested }, requestId);
    }
    if (result.quarantine) {
      entry.quarantineReason ??= result.reason;
      if (store) await store.quarantineGraduatedPlan(actor.principalId, entry.plan.planId, result.reason);
      this.#counters.executedQuarantined++;
    } else {
      this.#counters.executedFailed++;
    }
    this.#options.auditService?.recordAsync({
      ...base,
      event: result.quarantine ? "graduated_read.quarantined" : "graduated_read.executed",
      outcome: result.quarantine ? "denied" : "error",
      reason: result.reason,
      meta,
    });
    const { status, code } = graduatedReadFailureStatus(result);
    return errorResponse(status, code, requestId, { reason: result.reason, detail: result.detail, result });
  }

  /** Round-robins healthy daemons; an unreachable or failing node fails over to the next. */
  async #dispatch(
    run: RunGraduatedReadRequest,
    auth: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Response | { result: GraduatedReadExecutionResult } | { reason: string }> {
    const targets = this.#options.targets();
    if (targets.length === 0) return { reason: "no_healthy_node" };
    const start = this.#cursor++ % targets.length;
    const waves = Math.ceil(run.plan.steps.length / (run.concurrency ?? 1));
    const budgetMs = Math.min(300_000, waves * run.plan.policy.timeoutMs + 5_000);
    for (let i = 0; i < targets.length; i++) {
      if (signal.aborted) return { reason: "request_aborted" };
      const target = targets[(start + i) % targets.length];
      if (!target) continue;
      if (i > 0) this.#counters.failovers++;
      const timeout = AbortSignal.timeout(budgetMs);
      let res: Response;
      try {
        res = await this.#options.fetch(new URL(HTTP_V1_ROUTES.graduatedReadRun, target.origin), {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify(run),
          redirect: "error",
          signal: AbortSignal.any([signal, timeout]),
        });
      } catch {
        // Never trip the shared browser-lease placement circuit breaker from client aborts or slow public URLs.
        if (signal.aborted) return { reason: "request_aborted" };
        if (timeout.aborted) return { reason: "graduated_read_timeout" };
        continue;
      }
      if (NODE_FAILOVER_STATUSES.has(res.status)) {
        await discardBody(res, "discarded");
        continue;
      }
      if (res.status !== 200) return passThrough(res);
      return { result: (await res.json()) as GraduatedReadExecutionResult };
    }
    return { reason: "no_graduated_read_node_available" };
  }
}

/** Daemon 4xx (auth, loopback policy, bad request) reaches the caller unchanged. */
async function passThrough(res: Response): Promise<Response> {
  const headers = new Headers({ "content-type": res.headers.get("content-type") ?? "application/json" });
  headers.set("cache-control", "no-store");
  const requestId = res.headers.get("x-request-id");
  if (requestId) headers.set("x-request-id", requestId);
  return new Response(await res.arrayBuffer(), { status: res.status, headers });
}
