// SPDX-License-Identifier: Apache-2.0
import {
  EgressRefusedError,
  type ExportedApiEndpoint,
  type GraduatedReadExecutionResult,
  type GraduatedReadFailure,
  type GraduatedReadPlan,
  type GraduatedReadPlanPolicy,
  type GraduatedReadPlanSummary,
  type GraduatedReadPolicy,
  type GraduatedReadPredicate,
  type GraduatedReadStep,
  type GraduatedReadStepResult,
  isPlainObject,
  type SessionCookieState,
  sealGraduatedReadPlan,
  summarizeGraduatedReadPlan,
  verifyGraduatedReadPlanDigest,
} from "@belljar/contracts";
import { replayApiEndpoint } from "./api-exporter.ts";
import { buildGraduatedReadCookieHeader, normalizeGraduatedReadAuth } from "./graduated-read-cookies.ts";
import * as Workflow from "./workflow-model.ts";
import { bindStep, normalizeOrigin, parseUrl } from "./workflow-params.ts";

export type {
  GraduatedReadAuthBinding,
  GraduatedReadExecutionResult,
  GraduatedReadPlan,
  GraduatedReadPlanSummary,
  GraduatedReadPolicy,
  GraduatedReadPredicate,
  GraduatedReadStep,
  GraduatedReadStepResult,
} from "@belljar/contracts";
export { verifyGraduatedReadPlanDigest } from "@belljar/contracts";

type PlanPolicy = GraduatedReadPlanPolicy;
type Refusal = Readonly<{ reason: string; detail: string }>;
export type GraduatedReadQualificationResult =
  | Readonly<{ ok: true; plan: GraduatedReadPlan }>
  | ({ ok: false } & Refusal);
type StepFailure = GraduatedReadFailure;
type StepOutcome = Readonly<{ ok: true; result: GraduatedReadStepResult; bytes: number }> | StepFailure;

export type QualifyGraduatedReadOptions = Readonly<{
  policy: GraduatedReadPolicy;
  /** Predicate per compiled step `seq`; every step needs one. */
  predicates: Readonly<Record<number, GraduatedReadPredicate>>;
  planId?: string;
  now?: () => Date;
}>;

export type ExecuteGraduatedReadOptions = Readonly<{
  /** A value for every `{{name}}` the plan uses, and nothing else. */
  params?: Readonly<Record<string, string>>;
  /** Steps in flight at once, 1 (default) to 4. */
  concurrency?: number;
  signal?: AbortSignal;
  /** Session cookies for authenticated plans (`plan.policy.auth`); never logged or returned. */
  cookies?: readonly SessionCookieState[];
  /** Current Unix timestamp in seconds for deterministic cookie expiry checks. */
  nowSec?: number;
}>;

const MIB = 1024 * 1024;
const MAX_CONCURRENCY = 4;
const MAX_PARAM_LENGTH = 512;
const PLACEHOLDER = /\{\{([A-Za-z_][A-Za-z0-9_]{0,63})\}\}/g;
const UNSAFE_PARAM = /[/\\?#@\p{Cc}]/u;
const DOT_PATH = /^[^.\s]+(?:\.[^.\s]+)*$/;
const MISSING = Symbol("missing");

const ms = (since: number) => Math.round((performance.now() - since) * 1000) / 1000;
const show = (value: unknown) => (JSON.stringify(value) ?? String(value)).slice(0, 80);
const refusal = (reason: string, detail: string): Refusal => ({ reason, detail });
const isPrimitive = (v: unknown) =>
  v === null || ["string", "boolean"].includes(typeof v) || Number.isFinite(v);
const failure = (reason: string, detail: string, quarantine: boolean, status?: number): StepFailure =>
  status === undefined
    ? { ok: false, reason, detail, quarantine }
    : { ok: false, reason, detail, quarantine, status };
const allowSet = (p: PlanPolicy) => new Set([...p.allowedOrigins, ...(p.allowLoopbackOrigins ?? [])]);

/** The template's origin, or null when a placeholder, userinfo or backslash touches the authority. */
function templateOrigin(template: string): string | null {
  const authority = template.split("//", 2)[1]?.split(/[/?#]/, 1)[0] ?? "";
  return /[{}@\\]/.test(authority) ? null : normalizeOrigin(template);
}

function exactOrigins(list: readonly string[] | undefined): string[] | string {
  const out = new Set<string>();
  for (const raw of list ?? []) {
    const url = raw.includes("*") ? null : parseUrl(raw);
    const origin = url && normalizeOrigin(raw);
    if (!url || !origin || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      return `not an exact http(s) origin: ${show(raw)}`;
    out.add(origin);
  }
  return [...out].sort();
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number, name: string) {
  const v = value ?? fallback;
  return Number.isInteger(v) && v >= min && v <= max ? v : `${name} must be an integer in [${min}, ${max}]`;
}

function normalizePolicy(policy: GraduatedReadPolicy): PlanPolicy | string {
  const allowedOrigins = exactOrigins(policy.allowedOrigins);
  const allowLoopbackOrigins = exactOrigins(policy.allowLoopbackOrigins);
  const maxResponseBytes = boundedInt(policy.maxResponseBytes, 2 * MIB, 1, 8 * MIB, "maxResponseBytes");
  const timeoutMs = boundedInt(policy.timeoutMs, 10_000, 1, 30_000, "timeoutMs");
  const maxRedirects = boundedInt(policy.maxRedirects, 0, 0, 3, "maxRedirects");
  if (typeof allowedOrigins === "string") return allowedOrigins;
  if (typeof allowLoopbackOrigins === "string") return allowLoopbackOrigins;
  if (typeof maxResponseBytes === "string") return maxResponseBytes;
  if (typeof timeoutMs === "string") return timeoutMs;
  if (typeof maxRedirects === "string") return maxRedirects;
  if (allowedOrigins.length + allowLoopbackOrigins.length === 0) return "no allowed origins";
  const auth = normalizeGraduatedReadAuth(
    policy.auth,
    new Set([...allowedOrigins, ...allowLoopbackOrigins]),
    exactOrigins,
  );
  if (typeof auth === "string") return auth;
  return {
    allowedOrigins,
    allowLoopbackOrigins,
    maxResponseBytes,
    timeoutMs,
    maxRedirects,
    ...(auth ? { auth } : {}),
  };
}

/** Why the predicate cannot prove anything, else undefined. */
function predicateProblem(p: GraduatedReadPredicate | undefined): Refusal | undefined {
  const keys = p?.requiredKeys ?? [];
  const equals = Object.entries(p?.equals ?? {});
  if (!p || (keys.length === 0 && p.nonEmptyArrayPath === undefined && equals.length === 0))
    return refusal("missing_predicate", "a requiredKeys, nonEmptyArrayPath or equals check is required");
  const paths = Object.keys(p.equals ?? {}).concat(p.nonEmptyArrayPath ?? []);
  if (keys.some((k) => typeof k !== "string" || !k) || paths.some((path) => !DOT_PATH.test(path)))
    return refusal("invalid_predicate", "keys and dot paths must be non-empty");
  const min = p.minArrayLength;
  if (min !== undefined && (p.nonEmptyArrayPath === undefined || !Number.isInteger(min) || min < 1))
    return refusal("invalid_predicate", "minArrayLength needs nonEmptyArrayPath and an integer >= 1");
  if (!equals.every(([, v]) => isPrimitive(v)))
    return refusal("invalid_predicate", "equals takes primitives");
  return undefined;
}

function resolvePath(value: unknown, path: string): unknown {
  let at = value;
  for (const seg of path.split(".")) {
    if (Array.isArray(at) && /^\d+$/.test(seg) && Number(seg) < at.length) at = at[Number(seg)];
    else if (isPlainObject(at) && Object.hasOwn(at, seg)) at = at[seg];
    else return MISSING;
  }
  return at;
}

/** Why `body` fails the predicate, or undefined. */
function predicateDrift(p: GraduatedReadPredicate, body: unknown): string | undefined {
  for (const key of p.requiredKeys ?? [])
    if (!isPlainObject(body) || !Object.hasOwn(body, key) || body[key] === undefined)
      return `missing key ${key}`;
  if (p.nonEmptyArrayPath !== undefined) {
    const items = resolvePath(body, p.nonEmptyArrayPath);
    const min = p.minArrayLength ?? 1;
    if (!Array.isArray(items)) return `${p.nonEmptyArrayPath} is not an array`;
    if (items.length < min) return `${p.nonEmptyArrayPath} has ${items.length} items, need >= ${min}`;
  }
  for (const [path, want] of Object.entries(p.equals ?? {})) {
    const got = resolvePath(body, path);
    if (got !== want) return `${path} expected ${show(want)}, got ${got === MISSING ? "nothing" : show(got)}`;
  }
  return undefined;
}

/** Fail-closed gate: only anonymous GET replays on allowlisted origins, each with a value predicate. */
export function qualifyGraduatedRead(
  workflow: Pick<Workflow.CompiledWorkflow, "traceId" | "steps">,
  options: QualifyGraduatedReadOptions,
): GraduatedReadQualificationResult {
  const refuse = (reason: string, detail: string) => ({ ok: false as const, reason, detail });
  if (workflow.steps.length === 0) return refuse("empty_workflow", "the workflow has no steps");
  const policy = normalizePolicy(options.policy);
  if (typeof policy === "string") return refuse("invalid_policy", policy);
  const steps: GraduatedReadStep[] = [];
  for (const step of workflow.steps) {
    const at = `seq ${step.seq}`;
    if (step.kind !== "http_replay")
      return refuse("browser_step", `${at} is ${step.kind}; only http_replay graduates`);
    const method: string = step.method;
    if (method !== "GET") return refuse("non_get_step", `${at} is ${method}; only GET graduates`);
    if (step.credentialed && !policy.auth)
      return refuse("credentialed_step", `${at} was recorded with session credentials`);
    const origin = templateOrigin(step.url);
    if (!origin) return refuse("invalid_url", `${at} has no fixed http(s) origin`);
    if (step.credentialed && !policy.auth?.cookieOrigins.includes(origin))
      return refuse("auth_origin_not_allowed", `${at} targets ${origin}, not in policy.auth.cookieOrigins`);
    if (!allowSet(policy).has(origin))
      return refuse("origin_not_allowed", `${at} targets ${origin}, not allowlisted`);
    const predicate = options.predicates[step.seq];
    const problem = predicateProblem(predicate);
    if (problem || !predicate)
      return refuse(problem?.reason ?? "missing_predicate", `${at}: ${problem?.detail}`);
    const paramNames = [...new Set([...step.url.matchAll(PLACEHOLDER)].flatMap((m) => m[1] ?? []))].sort();
    const { url: urlTemplate, expectedStatus, expectedSchema, seq } = step;
    steps.push({ seq, urlTemplate, origin, expectedStatus, expectedSchema, predicate, paramNames });
  }
  const { traceId } = workflow;
  const [createdAtIso, planId] = [
    (options.now?.() ?? new Date()).toISOString(),
    options.planId ?? `gr_${traceId}`,
  ];
  return {
    ok: true,
    plan: sealGraduatedReadPlan({ version: 1, planId, traceId, steps, policy, createdAtIso }),
  };
}

/** Re-checks the invariants qualification established, so a re-digested hand edit cannot widen a plan. */
function graduatedReadPlanProblem(plan: GraduatedReadPlan): string | undefined {
  const policy = normalizePolicy(plan.policy);
  if (plan.version !== 1 || plan.steps.length === 0) return "unsupported plan version or no steps";
  if (typeof policy === "string") return policy;
  const allowed = allowSet(policy);
  const fits = (s: GraduatedReadStep) => s.origin === templateOrigin(s.urlTemplate) && allowed.has(s.origin);
  const bad = plan.steps.find((s) => !fits(s) || predicateProblem(s.predicate));
  return bad && `seq ${bad.seq} breaks its origin allowlist or predicate`;
}

/** Bound URLs for every step, or why binding refuses; runs before any request. */
function bindAll(plan: GraduatedReadPlan, params: Readonly<Record<string, string>>): string[] | Refusal {
  const known = new Set(plan.steps.flatMap((s) => s.paramNames));
  const unknown = Object.keys(params).find((name) => !known.has(name));
  if (unknown !== undefined) return refusal("unknown_param", `the plan has no param ${show(unknown)}`);
  const urls: string[] = [];
  for (const step of plan.steps) {
    for (const name of step.paramNames) {
      const value = params[name];
      if (typeof value !== "string") return refusal("missing_param", `missing param ${name}`);
      if (value.length > MAX_PARAM_LENGTH || UNSAFE_PARAM.test(value))
        return refusal("param_rejected", `param ${name} has URL-structural or control characters`);
    }
    const { seq, urlTemplate: url, expectedStatus, expectedSchema } = step;
    const replay = { kind: "http_replay", method: "GET", seq, url, expectedStatus, expectedSchema } as const;
    const bound = bindStep(replay, params);
    const boundUrl = bound.kind === "http_replay" ? bound.url : "";
    if (normalizeOrigin(boundUrl) !== step.origin)
      return refusal("origin_escape", `seq ${seq} left its origin`);
    urls.push(boundUrl);
  }
  return urls;
}

function replayFailure(error: unknown): StepFailure {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof EgressRefusedError) return failure("egress_refused", detail, true);
  if (error instanceof SyntaxError) return failure("json_parse_failed", detail, true);
  if (/exceeded \d+ (bytes|redirects)/.test(detail)) return failure("response_limit", detail, true);
  const timeout = error instanceof Error && error.name === "TimeoutError";
  return failure(timeout ? "timeout" : "transport_failed", detail, false);
}

/** A GET-only endpoint for `replayApiEndpoint`: the bound URL, JSON accept header, nothing else. */
function endpointFor(url: string, step: GraduatedReadStep): ExportedApiEndpoint {
  return {
    id: `graduated_${step.seq}`,
    method: "GET",
    urlTemplate: url,
    origin: step.origin,
    sampleUrl: url,
    pathParams: [],
    queryParams: {},
    responseSchema: { type: "mixed" },
    contentType: "application/json",
    authRequired: false,
    statusCodes: [step.expectedStatus],
    sampleCount: 1,
    replayHeaders: { accept: "application/json" },
  };
}

async function runStep(
  plan: GraduatedReadPlan,
  step: GraduatedReadStep,
  url: string,
  signal: AbortSignal,
  cookies?: readonly SessionCookieState[],
  nowSec?: number,
) {
  const t0 = performance.now();
  const { allowedOrigins, allowLoopbackOrigins = [], maxResponseBytes, timeoutMs, auth } = plan.policy;
  // No allowPublicInternet: every hop, redirects included, must hit an allowlisted origin.
  const egressPolicy = {
    allowedOrigins: [...allowedOrigins],
    allowLoopbackOrigins: [...allowLoopbackOrigins],
  };
  const cookieHeaderForUrl =
    cookies && auth
      ? (target: URL) =>
          auth.cookieOrigins.includes(target.origin)
            ? buildGraduatedReadCookieHeader(cookies, target, nowSec)
            : undefined
      : undefined;
  let res: Awaited<ReturnType<typeof replayApiEndpoint>>;
  try {
    const limits = { maxResponseBytes, timeoutMs, signal };
    res = await replayApiEndpoint(endpointFor(url, step), {
      egressPolicy: { ...egressPolicy, readOnly: true },
      ...(cookieHeaderForUrl ? { cookieHeaderForUrl } : {}),
      ...limits,
    });
  } catch (error) {
    return replayFailure(error);
  }
  const { status, body } = res;
  const { seq, expectedStatus } = step;
  const drift = (reason: string, detail: string) => failure(reason, detail, true, status);
  if (status !== expectedStatus) return drift("status_drift", `expected ${expectedStatus}, got ${status}`);
  if (plan.policy.maxRedirects === 0 && res.url !== new URL(url).toString())
    return drift("redirect_refused", `to ${res.url}`);
  if (!(res.headers["content-type"] ?? "").includes("json"))
    return drift("json_parse_failed", "response is not JSON");
  const diffs = Workflow.diffJsonShape(step.expectedSchema, body);
  if (diffs.length > 0) return drift("schema_drift", diffs.slice(0, 5).join("; "));
  const mismatch = predicateDrift(step.predicate, body);
  if (mismatch) return drift("predicate_drift", mismatch);
  const length = Number(res.headers["content-length"]);
  const bytes = Number.isFinite(length) && length >= 0 ? length : Buffer.byteLength(JSON.stringify(body));
  const result = { seq, url, status, durationMs: ms(t0), data: body };
  return { ok: true, bytes, result } satisfies StepOutcome;
}

/** Runs a qualified plan over pinned-IP HTTP with no browser; any drift fails closed with `quarantine: true`. */
export async function executeGraduatedRead(
  plan: GraduatedReadPlan,
  options: ExecuteGraduatedReadOptions = {},
): Promise<GraduatedReadExecutionResult> {
  const started = performance.now();
  const { planDigest } = plan;
  const fail = (f: StepFailure) => ({ ...f, planDigest, durationMs: ms(started) });
  if (!verifyGraduatedReadPlanDigest(plan))
    return fail(failure("plan_digest_mismatch", "plan contents do not match planDigest", true));
  const invalid = graduatedReadPlanProblem(plan);
  if (invalid) return fail(failure("plan_invalid", invalid, true));
  const concurrency = boundedInt(options.concurrency, 1, 1, MAX_CONCURRENCY, "concurrency");
  if (typeof concurrency === "string") return fail(failure("invalid_options", concurrency, false));
  if (plan.policy.auth && options.cookies === undefined)
    return fail(
      failure("auth_cookies_required", `cookies required for profile ${plan.policy.auth.profileId}`, false),
    );
  const urls = bindAll(plan, options.params ?? {});
  if (!Array.isArray(urls)) return fail(failure(urls.reason, urls.detail, false));

  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  const steps: GraduatedReadStepResult[] = [];
  let bytesReceived = 0;
  let failed: StepFailure | undefined;
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < plan.steps.length && !failed; i = next++) {
      const [step, url] = [plan.steps[i], urls[i]];
      if (!step || url === undefined) return;
      const outcome = await runStep(plan, step, url, signal, options.cookies, options.nowSec);
      if (outcome.ok) {
        steps[i] = outcome.result;
        bytesReceived += outcome.bytes;
        if (bytesReceived > 8 * MIB) {
          failed ??= failure("response_limit", `total response exceeded ${8 * MIB} bytes`, true);
          stop.abort(new Error("total graduated-read response exceeded byte cap"));
        }
      } else {
        failed ??= outcome;
        stop.abort(new Error(`sibling step failed: ${outcome.reason}`));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, plan.steps.length) }, worker));
  if (failed) return fail(failed);
  return { ok: true, planDigest, durationMs: ms(started), bytesReceived, steps, auditRequested: false };
}

export type GraduatedReadRegistryStats = Readonly<
  Record<"hits" | "quarantines" | "totalBytesReceived" | "auditsRequested", number>
>;

type RegistryEntry = { plan: GraduatedReadPlan; quarantined?: string; hits: number; auditEveryN: number };

/** Holds qualified plans; a plan that drifts is quarantined and refused until `requalify`. */
export class GraduatedReadRegistry {
  readonly #plans = new Map<string, RegistryEntry>();
  readonly #auditEveryN: number;
  readonly #concurrency: number;
  readonly #stats = { hits: 0, quarantines: 0, totalBytesReceived: 0, auditsRequested: 0 };

  /** `auditEveryN` (0 = off) flags every Nth success of a plan for independent browser verification. */
  constructor(options: Readonly<{ auditEveryN?: number; concurrency?: number }> = {}) {
    this.#auditEveryN = auditOrThrow(options.auditEveryN, 0);
    const concurrency = boundedInt(options.concurrency, 1, 1, MAX_CONCURRENCY, "concurrency");
    if (typeof concurrency === "string") throw new RangeError(concurrency);
    this.#concurrency = concurrency;
  }

  /** Adds a plan; an id already registered with another digest must go through `requalify`. */
  register(plan: GraduatedReadPlan, options: Readonly<{ auditEveryN?: number }> = {}): void {
    const existing = this.#plans.get(plan.planId);
    if (existing && existing.plan.planDigest !== plan.planDigest)
      throw new TypeError(`plan ${plan.planId} is registered with another digest; use requalify()`);
    if (!existing) this.requalify(plan, options);
  }

  /** Replaces the plan with a freshly qualified one and lifts its quarantine. */
  requalify(plan: GraduatedReadPlan, options: Readonly<{ auditEveryN?: number }> = {}): void {
    if (!verifyGraduatedReadPlanDigest(plan)) throw new TypeError(`plan ${plan.planId} fails its digest`);
    const invalid = graduatedReadPlanProblem(plan);
    if (invalid) throw new TypeError(`plan ${plan.planId} is invalid: ${invalid}`);
    const auditEveryN = auditOrThrow(options.auditEveryN, this.#auditEveryN);
    this.#plans.set(plan.planId, { plan: structuredClone(plan), hits: 0, auditEveryN });
  }

  has(planId: string): boolean {
    return this.#plans.has(planId);
  }

  get(planId: string): GraduatedReadPlan | undefined {
    return this.#plans.get(planId)?.plan;
  }

  get size(): number {
    return this.#plans.size;
  }

  delete(planId: string): boolean {
    return this.#plans.delete(planId);
  }

  summaries(): GraduatedReadPlanSummary[] {
    return [...this.#plans.values()].map((e) =>
      summarizeGraduatedReadPlan(e.plan, { ...e, quarantineReason: e.quarantined }),
    );
  }

  quarantineReason(planId: string): string | undefined {
    return this.#plans.get(planId)?.quarantined;
  }

  get stats(): GraduatedReadRegistryStats {
    return { ...this.#stats };
  }

  /** `concurrency` defaults to the registry's. */
  async execute(
    planId: string,
    options: ExecuteGraduatedReadOptions = {},
  ): Promise<GraduatedReadExecutionResult> {
    const entry = this.#plans.get(planId);
    const planDigest = entry?.plan.planDigest ?? "";
    if (!entry || entry.quarantined) {
      const detail = entry ? `quarantined after ${entry.quarantined}; requalify it` : `no plan ${planId}`;
      const reason = entry ? "plan_quarantined" : "plan_not_registered";
      return { ok: false, quarantine: Boolean(entry), reason, detail, planDigest, durationMs: 0 };
    }
    const concurrency = options.concurrency ?? this.#concurrency;
    const result = await executeGraduatedRead(entry.plan, { ...options, concurrency });
    if (!result.ok) {
      if (result.quarantine) {
        entry.quarantined = result.reason;
        this.#stats.quarantines++;
      }
      return result;
    }
    entry.hits++;
    this.#stats.hits++;
    this.#stats.totalBytesReceived += result.bytesReceived;
    const auditRequested = entry.auditEveryN > 0 && entry.hits % entry.auditEveryN === 0;
    if (auditRequested) this.#stats.auditsRequested++;
    return { ...result, auditRequested };
  }
}

function auditOrThrow(value: number | undefined, fallback: number): number {
  const audit = boundedInt(value, fallback, 0, Number.MAX_SAFE_INTEGER, "auditEveryN");
  if (typeof audit === "string") throw new RangeError(audit);
  return audit;
}
