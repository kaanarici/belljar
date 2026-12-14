// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { EgressRefusedError, type ExportedApiEndpoint } from "@belljar/contracts";
import { replayApiEndpoint } from "./api-exporter.ts";
import * as Workflow from "./workflow-model.ts";
import { bindStep, normalizeOrigin, parseUrl } from "./workflow-params.ts";

/** Checks on the parsed JSON body; at least one is required, since a 200 alone proves nothing. */
export type GraduatedReadPredicate = Readonly<{
  /** Top-level keys that must be present. */
  requiredKeys?: readonly string[];
  /** Dot path (`"rows"`, `"data.items"`) that must hold an array of at least `minArrayLength` (default 1). */
  nonEmptyArrayPath?: string;
  minArrayLength?: number;
  /** Dot path to the exact primitive it must hold, e.g. `{ ok: true }`. */
  equals?: Readonly<Record<string, string | number | boolean | null>>;
}>;

export type GraduatedReadPolicy = Readonly<{
  /** Exact `http(s)://host[:port]` origins; `*`, paths and userinfo are refused. Private IPs stay blocked. */
  allowedOrigins: readonly string[];
  /** Exact loopback origins for local servers; denied by default. */
  allowLoopbackOrigins?: readonly string[];
  /** Default 2 MiB, at most 8 MiB. */
  maxResponseBytes?: number;
  /** Default 10 s, at most 30 s. */
  timeoutMs?: number;
  /** Default 0 (redirects fail closed), at most 3. Hops stay in the allowlist; replay caps hops at 5. */
  maxRedirects?: number;
}>;

export type GraduatedReadStep = Readonly<{
  seq: number;
  urlTemplate: string;
  origin: string;
  expectedStatus: number;
  expectedSchema: Workflow.JsonShapeDescriptor;
  predicate: GraduatedReadPredicate;
  paramNames: readonly string[];
}>;

type PlanPolicy = Required<Pick<GraduatedReadPolicy, "maxResponseBytes" | "timeoutMs" | "maxRedirects">> &
  Pick<GraduatedReadPolicy, "allowedOrigins" | "allowLoopbackOrigins">;

export type GraduatedReadPlan = Readonly<{
  version: 1;
  planId: string;
  traceId: string;
  /** SHA-256 of the canonical JSON of every other plan field. */
  planDigest: string;
  steps: readonly GraduatedReadStep[];
  policy: PlanPolicy;
  createdAtIso: string;
}>;

type Refusal = Readonly<{ reason: string; detail: string }>;
export type GraduatedReadQualificationResult =
  | Readonly<{ ok: true; plan: GraduatedReadPlan }>
  | ({ ok: false } & Refusal);
export type GraduatedReadStepResult = Readonly<{
  seq: number;
  url: string;
  status: number;
  durationMs: number;
  data: unknown;
}>;
/** `quarantine`: the plan must not run again until requalified. */
type StepFailure = Refusal & Readonly<{ ok: false; quarantine: boolean; status?: number }>;
type StepOutcome = Readonly<{ ok: true; result: GraduatedReadStepResult; bytes: number }> | StepFailure;

export type GraduatedReadExecutionResult =
  | Readonly<{
      ok: true;
      planDigest: string;
      durationMs: number;
      bytesReceived: number;
      steps: readonly GraduatedReadStepResult[];
      /** Set on every `auditEveryN`th registry hit: verify this result independently in a browser. */
      auditRequested: boolean;
    }>
  | (StepFailure & Readonly<{ planDigest: string; durationMs: number }>);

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

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!Workflow.isRecord(value)) return JSON.stringify(value) ?? "null";
  const keys = Object.keys(value).filter((key) => value[key] !== undefined);
  return `{${keys
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

const digestOf = (body: Omit<GraduatedReadPlan, "planDigest">) =>
  createHash("sha256").update(canonicalJson(body)).digest("hex");

export function verifyGraduatedReadPlanDigest(plan: GraduatedReadPlan): boolean {
  const { planDigest, ...body } = plan;
  return typeof planDigest === "string" && planDigest === digestOf(body);
}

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
  return { allowedOrigins, allowLoopbackOrigins, maxResponseBytes, timeoutMs, maxRedirects };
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
    else if (Workflow.isRecord(at) && Object.hasOwn(at, seg)) at = at[seg];
    else return MISSING;
  }
  return at;
}

/** Why `body` fails the predicate, or undefined. */
function predicateDrift(p: GraduatedReadPredicate, body: unknown): string | undefined {
  for (const key of p.requiredKeys ?? [])
    if (!Workflow.isRecord(body) || !Object.hasOwn(body, key) || body[key] === undefined)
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
    if (step.credentialed) return refuse("credentialed_step", `${at} was recorded with session credentials`);
    const origin = templateOrigin(step.url);
    if (!origin) return refuse("invalid_url", `${at} has no fixed http(s) origin`);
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
  const body = { version: 1 as const, planId, traceId, steps, policy, createdAtIso };
  return { ok: true, plan: { ...body, planDigest: digestOf(body) } };
}

/** Re-checks the invariants qualification established, so a re-digested hand edit cannot widen a plan. */
function planProblem(plan: GraduatedReadPlan): string | undefined {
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

async function runStep(plan: GraduatedReadPlan, step: GraduatedReadStep, url: string, signal: AbortSignal) {
  const t0 = performance.now();
  const { allowedOrigins, allowLoopbackOrigins = [], maxResponseBytes, timeoutMs } = plan.policy;
  // No allowPublicInternet: every hop, redirects included, must hit an allowlisted origin.
  const egressPolicy = {
    allowedOrigins: [...allowedOrigins],
    allowLoopbackOrigins: [...allowLoopbackOrigins],
  };
  let res: Awaited<ReturnType<typeof replayApiEndpoint>>;
  try {
    const limits = { maxResponseBytes, timeoutMs, signal };
    res = await replayApiEndpoint(endpointFor(url, step), {
      egressPolicy: { ...egressPolicy, readOnly: true },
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
  const invalid = planProblem(plan);
  if (invalid) return fail(failure("plan_invalid", invalid, true));
  const concurrency = boundedInt(options.concurrency, 1, 1, MAX_CONCURRENCY, "concurrency");
  if (typeof concurrency === "string") return fail(failure("invalid_options", concurrency, false));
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
      const outcome = await runStep(plan, step, url, signal);
      if (outcome.ok) {
        steps[i] = outcome.result;
        bytesReceived += outcome.bytes;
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

/** Holds qualified plans; a plan that drifts is quarantined and refused until `requalify`. */
export class GraduatedReadRegistry {
  readonly #plans = new Map<string, { plan: GraduatedReadPlan; quarantined?: string; hits: number }>();
  readonly #auditEveryN: number;
  readonly #concurrency: number;
  readonly #stats = { hits: 0, quarantines: 0, totalBytesReceived: 0, auditsRequested: 0 };

  /** `auditEveryN` (0 = off) flags every Nth success of a plan for independent browser verification. */
  constructor(options: Readonly<{ auditEveryN?: number; concurrency?: number }> = {}) {
    const audit = boundedInt(options.auditEveryN, 0, 0, Number.MAX_SAFE_INTEGER, "auditEveryN");
    const concurrency = boundedInt(options.concurrency, 1, 1, MAX_CONCURRENCY, "concurrency");
    if (typeof audit === "string") throw new RangeError(audit);
    if (typeof concurrency === "string") throw new RangeError(concurrency);
    this.#auditEveryN = audit;
    this.#concurrency = concurrency;
  }

  /** Adds a plan; an id already registered with another digest must go through `requalify`. */
  register(plan: GraduatedReadPlan): void {
    const existing = this.#plans.get(plan.planId);
    if (existing && existing.plan.planDigest !== plan.planDigest)
      throw new TypeError(`plan ${plan.planId} is registered with another digest; use requalify()`);
    if (!existing) this.requalify(plan);
  }

  /** Replaces the plan with a freshly qualified one and lifts its quarantine. */
  requalify(plan: GraduatedReadPlan): void {
    if (!verifyGraduatedReadPlanDigest(plan)) throw new TypeError(`plan ${plan.planId} fails its digest`);
    this.#plans.set(plan.planId, { plan: structuredClone(plan), hits: 0 });
  }

  quarantineReason(planId: string): string | undefined {
    return this.#plans.get(planId)?.quarantined;
  }

  get stats(): GraduatedReadRegistryStats {
    return { ...this.#stats };
  }

  async execute(
    planId: string,
    options: Omit<ExecuteGraduatedReadOptions, "concurrency"> = {},
  ): Promise<GraduatedReadExecutionResult> {
    const entry = this.#plans.get(planId);
    const planDigest = entry?.plan.planDigest ?? "";
    if (!entry || entry.quarantined) {
      const detail = entry ? `quarantined after ${entry.quarantined}; requalify it` : `no plan ${planId}`;
      const reason = entry ? "plan_quarantined" : "plan_not_registered";
      return { ok: false, quarantine: Boolean(entry), reason, detail, planDigest, durationMs: 0 };
    }
    const result = await executeGraduatedRead(entry.plan, { ...options, concurrency: this.#concurrency });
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
    const auditRequested = this.#auditEveryN > 0 && entry.hits % this.#auditEveryN === 0;
    if (auditRequested) this.#stats.auditsRequested++;
    return { ...result, auditRequested };
  }
}
