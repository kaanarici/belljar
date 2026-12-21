// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { isLoopbackHost } from "./http-security.ts";
import {
  checkAllowedKeys,
  type DecodeResult,
  fail,
  isIntIn,
  isNonEmptyStr,
  isPlainObject,
  type WireErrorCode,
} from "./http-types.ts";
import { HTTP_V1_ROUTES } from "./http-v1.ts";
import { canonicalWireJson } from "./router-assertion.ts";

/** Structurally identical to the runtime's `JsonShapeDescriptor`. */
export type GraduatedReadJsonShape =
  | { readonly type: "null" | "boolean" | "number" | "string" | "unknown" }
  | { readonly type: "array"; readonly items: GraduatedReadJsonShape }
  | { readonly type: "object"; readonly properties: Readonly<Record<string, GraduatedReadJsonShape>> };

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

/** A saved browser profile whose cookies a plan may send, only to `cookieOrigins` (a subset of the allowlist). */
export type GraduatedReadAuthBinding = Readonly<{ profileId: string; cookieOrigins: readonly string[] }>;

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
  auth?: GraduatedReadAuthBinding;
}>;

/** A qualified plan's policy: every bound is resolved. */
export type GraduatedReadPlanPolicy = Required<
  Pick<GraduatedReadPolicy, "maxResponseBytes" | "timeoutMs" | "maxRedirects">
> &
  Pick<GraduatedReadPolicy, "allowedOrigins" | "allowLoopbackOrigins" | "auth">;

export type GraduatedReadStep = Readonly<{
  seq: number;
  urlTemplate: string;
  origin: string;
  expectedStatus: number;
  expectedSchema: GraduatedReadJsonShape;
  predicate: GraduatedReadPredicate;
  paramNames: readonly string[];
}>;

export type GraduatedReadPlan = Readonly<{
  version: 1;
  planId: string;
  traceId: string;
  /** SHA-256 of the canonical JSON of every other plan field. */
  planDigest: string;
  steps: readonly GraduatedReadStep[];
  policy: GraduatedReadPlanPolicy;
  createdAtIso: string;
}>;

export type GraduatedReadStepResult = Readonly<{
  seq: number;
  url: string;
  status: number;
  durationMs: number;
  data: unknown;
}>;

/** `quarantine`: the plan must not run again until requalified. */
export type GraduatedReadFailure = Readonly<{
  ok: false;
  reason: string;
  detail: string;
  quarantine: boolean;
  status?: number;
}>;

export type GraduatedReadFailureResult = GraduatedReadFailure &
  Readonly<{ planDigest: string; durationMs: number }>;

export type GraduatedReadExecutionResult =
  | Readonly<{
      ok: true;
      planDigest: string;
      durationMs: number;
      bytesReceived: number;
      steps: readonly GraduatedReadStepResult[];
      /** Set on every `auditEveryN`th hit of a plan: verify this result independently in a browser. */
      auditRequested: boolean;
    }>
  | GraduatedReadFailureResult;

export type GraduatedReadPlanSummary = Readonly<{
  planId: string;
  planDigest: string;
  traceId: string;
  createdAtIso: string;
  quarantined: boolean;
  quarantineReason?: string;
  hits: number;
  auditEveryN: number;
  allowedOrigins: readonly string[];
  /** The bound profile when the plan is authenticated; cookies are never exposed. */
  profileId?: string;
}>;

export type RegisterGraduatedReadRequest = Readonly<{ plan: GraduatedReadPlan; auditEveryN?: number }>;
export type ExecuteGraduatedReadRequest = Readonly<{
  params?: Readonly<Record<string, string>>;
  concurrency?: number;
}>;
export type RunGraduatedReadRequest = ExecuteGraduatedReadRequest & Readonly<{ plan: GraduatedReadPlan }>;
export type GraduatedReadListReply = Readonly<{ plans: readonly GraduatedReadPlanSummary[] }>;
export type GraduatedReadRegisterReply = Readonly<{ plan: GraduatedReadPlanSummary }>;
export type GraduatedReadDeleteReply = Readonly<{ ok: true; deleted: true; planId: string }>;

export type GraduatedReadErrorCode =
  | WireErrorCode
  | "graduated_read_not_found"
  | "graduated_read_quarantined"
  | "graduated_read_conflict"
  | "graduated_read_upstream_failed"
  | "quota_exceeded";

/** Standard Belljar error shape; execute failures also carry the structured `result`. */
export type GraduatedReadErrorBody = {
  error: { code: GraduatedReadErrorCode; reason?: string; detail?: string; requestId: string };
  result?: GraduatedReadFailureResult;
};

export const GRADUATED_READ_LIMITS = {
  maxConcurrency: 4,
  maxAuditEveryN: 10_000,
  maxParams: 32,
  maxParamLength: 512,
  maxSteps: 32,
  maxPlansPerTenant: 64,
  maxTotalPlans: 1024,
  maxPlanBytes: 64 * 1024,
  maxTenantPlanBytes: 512 * 1024,
  maxConcurrentPerTenant: 16,
  maxTotalExecutionBytes: 8 * 1024 * 1024,
} as const;

const PLAN_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const POLLUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SHAPE_DEPTH = 32;
const MIB = 1024 * 1024;
const PLAN_KEYS = new Set(["version", "planId", "traceId", "planDigest", "steps", "policy", "createdAtIso"]);
const STEP_KEYS = new Set([
  "seq",
  "urlTemplate",
  "origin",
  "expectedStatus",
  "expectedSchema",
  "predicate",
  "paramNames",
]);
const POLICY_KEYS = new Set([
  "allowedOrigins",
  "allowLoopbackOrigins",
  "maxResponseBytes",
  "timeoutMs",
  "maxRedirects",
  "auth",
]);
const AUTH_KEYS = new Set(["profileId", "cookieOrigins"]);
const PREDICATE_KEYS = new Set(["requiredKeys", "nonEmptyArrayPath", "minArrayLength", "equals"]);
const SCALAR_SHAPES = new Set(["null", "boolean", "number", "string", "unknown"]);

export const isGraduatedReadPlanId = (value: unknown): value is string =>
  typeof value === "string" && PLAN_ID.test(value);

const isLoopbackOrigin = (origin: string): boolean => {
  const parsed = URL.parse(origin);
  return parsed !== null && isLoopbackHost(parsed.hostname);
};
export const graduatedReadUsesLoopback = (plan: GraduatedReadPlan): boolean =>
  (plan.policy.allowLoopbackOrigins?.length ?? 0) > 0 || plan.policy.allowedOrigins.some(isLoopbackOrigin);

const digestOf = (body: Omit<GraduatedReadPlan, "planDigest">) =>
  createHash("sha256").update(canonicalWireJson(body)).digest("hex");

/** Adds `planDigest` over the canonical JSON of every other field. */
export function sealGraduatedReadPlan(body: Omit<GraduatedReadPlan, "planDigest">): GraduatedReadPlan {
  return { ...body, planDigest: digestOf(body) };
}

export function verifyGraduatedReadPlanDigest(plan: GraduatedReadPlan): boolean {
  const { planDigest, ...body } = plan;
  return typeof planDigest === "string" && planDigest === digestOf(body);
}

/** Null when `raw` is a plain object with only `allowed`, none of them prototype-polluting. */
function shapeProblem(raw: unknown, allowed: ReadonlySet<string>, name: string): string | null {
  if (!isPlainObject(raw)) return `invalid_${name}`;
  if (Object.keys(raw).some((key) => POLLUTING_KEYS.has(key))) return "forbidden_key";
  return checkAllowedKeys(raw, allowed);
}

const cleanKeys = (raw: Record<string, unknown>) => !Object.keys(raw).some((key) => POLLUTING_KEYS.has(key));
const isStrList = (v: unknown, maxItems: number, maxLen: number): v is string[] =>
  Array.isArray(v) && v.length <= maxItems && v.every((item) => isNonEmptyStr(item, maxLen));
const isPrimitive = (v: unknown) =>
  v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v);

function jsonShapeOk(raw: unknown, depth: number): boolean {
  if (depth > MAX_SHAPE_DEPTH || !isPlainObject(raw) || !cleanKeys(raw)) return false;
  const keys = Object.keys(raw).sort().join(",");
  if (typeof raw.type === "string" && SCALAR_SHAPES.has(raw.type)) return keys === "type";
  if (raw.type === "array") return keys === "items,type" && jsonShapeOk(raw.items, depth + 1);
  if (raw.type !== "object" || keys !== "properties,type") return false;
  const props = raw.properties;
  if (!isPlainObject(props) || !cleanKeys(props)) return false;
  return Object.values(props).every((child) => jsonShapeOk(child, depth + 1));
}

function exactHttpOrigin(raw: string): string | null {
  if (raw.includes("*")) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return null;
  }
  return parsed.origin;
}

function templateOriginMatches(template: string, expectedOrigin: string): boolean {
  const authority = template.split("//", 2)[1]?.split(/[/?#]/, 1)[0] ?? "";
  if (/[{}@\\]/.test(authority)) return false;
  try {
    const parsed = new URL(template.replace(/\{\{[A-Za-z_][A-Za-z0-9_]{0,63}\}\}/g, "x"));
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === expectedOrigin;
  } catch {
    return false;
  }
}

function predicateProblem(raw: unknown): string | null {
  const bad = shapeProblem(raw, PREDICATE_KEYS, "predicate");
  if (bad || !isPlainObject(raw)) return bad ?? "invalid_predicate";
  const keys = raw.requiredKeys;
  if (keys !== undefined && !isStrList(keys, 64, 256)) return "invalid_predicate";
  if (raw.nonEmptyArrayPath !== undefined && !isNonEmptyStr(raw.nonEmptyArrayPath, 512))
    return "invalid_predicate";
  if (raw.minArrayLength !== undefined) {
    if (raw.nonEmptyArrayPath === undefined || !isIntIn(raw.minArrayLength, 1, 1_000_000)) {
      return "invalid_predicate";
    }
  }
  const eq = raw.equals;
  if (eq !== undefined) {
    if (!isPlainObject(eq) || Object.keys(eq).length > 64) return "invalid_predicate";
    if (!cleanKeys(eq) || !Object.values(eq).every(isPrimitive)) return "invalid_predicate";
  }
  const hasKey = Array.isArray(keys) && keys.length > 0;
  const hasArr = raw.nonEmptyArrayPath !== undefined;
  const hasEq = eq !== undefined && Object.keys(eq).length > 0;
  return hasKey || hasArr || hasEq ? null : "invalid_predicate";
}

function stepProblem(raw: unknown): string | null {
  const bad = shapeProblem(raw, STEP_KEYS, "step");
  if (bad || !isPlainObject(raw)) return bad ?? "invalid_step";
  if (!isIntIn(raw.seq, 0, Number.MAX_SAFE_INTEGER)) return "invalid_step_seq";
  if (!isNonEmptyStr(raw.urlTemplate, 8192) || !isNonEmptyStr(raw.origin, 2048)) return "invalid_step_url";
  if (!isIntIn(raw.expectedStatus, 100, 599)) return "invalid_step_status";
  if (!jsonShapeOk(raw.expectedSchema, 0)) return "invalid_step_schema";
  const names = raw.paramNames;
  if (!isStrList(names, GRADUATED_READ_LIMITS.maxParams, 64) || !names.every((n) => PARAM_NAME.test(n)))
    return "invalid_step_params";
  return predicateProblem(raw.predicate);
}

function policyProblem(raw: unknown): string | null {
  const bad = shapeProblem(raw, POLICY_KEYS, "policy");
  if (bad || !isPlainObject(raw)) return bad ?? "invalid_policy";
  if (!isStrList(raw.allowedOrigins, 64, 2048)) return "invalid_policy_origins";
  if (raw.allowLoopbackOrigins !== undefined && !isStrList(raw.allowLoopbackOrigins, 64, 2048))
    return "invalid_policy_origins";
  if (!isIntIn(raw.maxResponseBytes, 1, 8 * MIB)) return "invalid_policy_maxResponseBytes";
  if (!isIntIn(raw.timeoutMs, 1, 30_000)) return "invalid_policy_timeoutMs";
  return isIntIn(raw.maxRedirects, 0, 3) ? null : "invalid_policy_maxRedirects";
}

/** Exact keys, a plan-id-shaped `profileId`, and 1..64 normalized cookie origins all inside `allowSet`. */
function authProblem(raw: unknown, allowSet: ReadonlySet<string>): string | null {
  if (raw === undefined) return null;
  const bad = shapeProblem(raw, AUTH_KEYS, "policy_auth");
  if (bad || !isPlainObject(raw)) return bad ?? "invalid_policy_auth";
  if (!isGraduatedReadPlanId(raw.profileId)) return "invalid_policy_auth_profileId";
  const origins = raw.cookieOrigins;
  if (!isStrList(origins, 64, 2048) || !origins.length) return "invalid_policy_auth_origins";
  const ok = origins.every((origin) => exactHttpOrigin(origin) === origin && allowSet.has(origin));
  return ok ? null : "invalid_policy_auth_origins";
}

/** Strict, fail-closed plan decoder: exact keys at every level, bounded sizes, verified digest. */
export function decodeGraduatedReadPlan(raw: unknown): DecodeResult<GraduatedReadPlan> {
  const bad = shapeProblem(raw, PLAN_KEYS, "plan");
  if (bad || !isPlainObject(raw)) return fail(bad ?? "invalid_plan");
  if (raw.version !== 1) return fail("unsupported_plan_version");
  if (!isGraduatedReadPlanId(raw.planId)) return fail("invalid_planId");
  if (!isNonEmptyStr(raw.traceId, 256)) return fail("invalid_traceId");
  if (!isNonEmptyStr(raw.createdAtIso, 64)) return fail("invalid_createdAtIso");
  if (raw.planDigest === undefined) return fail("missing_planDigest");
  if (typeof raw.planDigest !== "string" || !HEX_DIGEST.test(raw.planDigest))
    return fail("invalid_planDigest");
  const steps = raw.steps;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > GRADUATED_READ_LIMITS.maxSteps)
    return fail("invalid_steps");
  for (const step of steps) {
    const problem = stepProblem(step);
    if (problem) return fail(problem);
  }
  const policy = policyProblem(raw.policy);
  if (policy) return fail(policy);
  const plan = raw as unknown as GraduatedReadPlan;
  const allowSet = new Set<string>();
  for (const origin of plan.policy.allowedOrigins) {
    const normalized = exactHttpOrigin(origin);
    if (!normalized || isLoopbackOrigin(normalized)) return fail("invalid_policy_origins");
    allowSet.add(normalized);
  }
  for (const origin of plan.policy.allowLoopbackOrigins ?? []) {
    const normalized = exactHttpOrigin(origin);
    if (!normalized || !isLoopbackOrigin(normalized)) return fail("invalid_policy_origins");
    allowSet.add(normalized);
  }
  if (allowSet.size === 0) return fail("invalid_policy_origins");
  for (const step of plan.steps) {
    if (!allowSet.has(step.origin) || !templateOriginMatches(step.urlTemplate, step.origin)) {
      return fail("invalid_step_url");
    }
  }
  const auth = authProblem(plan.policy.auth, allowSet);
  if (auth) return fail(auth);
  return verifyGraduatedReadPlanDigest(plan) ? { ok: true, value: plan } : fail("plan_digest_mismatch");
}

function paramsProblem(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) return "invalid_params";
  const entries = Object.entries(raw);
  if (entries.length > GRADUATED_READ_LIMITS.maxParams) return "too_many_params";
  if (!cleanKeys(raw)) return "forbidden_key";
  const ok = entries.every(
    ([key, value]) =>
      PARAM_NAME.test(key) &&
      typeof value === "string" &&
      value.length <= GRADUATED_READ_LIMITS.maxParamLength,
  );
  return ok ? null : "invalid_params";
}

function executeOptions(raw: Record<string, unknown>): DecodeResult<ExecuteGraduatedReadRequest> {
  const problem = paramsProblem(raw.params);
  if (problem) return fail(problem);
  const { concurrency, params } = raw;
  if (concurrency !== undefined && !isIntIn(concurrency, 1, GRADUATED_READ_LIMITS.maxConcurrency))
    return fail("invalid_concurrency");
  return {
    ok: true,
    value: {
      ...(params !== undefined ? { params: params as Record<string, string> } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
    },
  };
}

export function decodeRegisterGraduatedRead(raw: unknown): DecodeResult<RegisterGraduatedReadRequest> {
  const bad = shapeProblem(raw, new Set(["plan", "auditEveryN"]), "body");
  if (bad || !isPlainObject(raw)) return fail(bad ?? "body_must_be_object");
  const { auditEveryN } = raw;
  if (auditEveryN !== undefined && !isIntIn(auditEveryN, 0, GRADUATED_READ_LIMITS.maxAuditEveryN))
    return fail("invalid_auditEveryN");
  const plan = decodeGraduatedReadPlan(raw.plan);
  if (!plan.ok) return plan;
  return { ok: true, value: { plan: plan.value, ...(auditEveryN !== undefined ? { auditEveryN } : {}) } };
}

export function decodeExecuteGraduatedRead(raw: unknown): DecodeResult<ExecuteGraduatedReadRequest> {
  const bad = shapeProblem(raw, new Set(["params", "concurrency"]), "body");
  if (bad || !isPlainObject(raw)) return fail(bad ?? "body_must_be_object");
  return executeOptions(raw);
}

export function decodeRunGraduatedRead(raw: unknown): DecodeResult<RunGraduatedReadRequest> {
  const bad = shapeProblem(raw, new Set(["plan", "params", "concurrency"]), "body");
  if (bad || !isPlainObject(raw)) return fail(bad ?? "body_must_be_object");
  const options = executeOptions(raw);
  if (!options.ok) return options;
  const plan = decodeGraduatedReadPlan(raw.plan);
  if (!plan.ok) return plan;
  return { ok: true, value: { ...options.value, plan: plan.value } };
}

export function summarizeGraduatedReadPlan(
  plan: GraduatedReadPlan,
  state: Readonly<{ hits: number; auditEveryN: number; quarantineReason?: string | undefined }>,
): GraduatedReadPlanSummary {
  const { planId, planDigest, traceId, createdAtIso } = plan;
  return {
    planId,
    planDigest,
    traceId,
    createdAtIso,
    quarantined: state.quarantineReason !== undefined,
    ...(state.quarantineReason !== undefined ? { quarantineReason: state.quarantineReason } : {}),
    hits: state.hits,
    auditEveryN: state.auditEveryN,
    allowedOrigins: [...plan.policy.allowedOrigins, ...(plan.policy.allowLoopbackOrigins ?? [])],
    ...(plan.policy.auth ? { profileId: plan.policy.auth.profileId } : {}),
  };
}

/** HTTP status and code for a failed execution: 403 egress, 409 quarantine, 502 upstream, else 400. */
export function graduatedReadFailureStatus(result: GraduatedReadFailureResult): {
  status: 400 | 403 | 409 | 502;
  code: GraduatedReadErrorCode;
} {
  if (result.reason === "egress_refused") return { status: 403, code: "egress_refused" };
  if (result.quarantine) return { status: 409, code: "graduated_read_quarantined" };
  if (result.reason === "timeout" || result.reason === "transport_failed")
    return { status: 502, code: "graduated_read_upstream_failed" };
  return { status: 400, code: "bad_request" };
}

export function graduatedReadErrorBody(
  code: GraduatedReadErrorCode,
  requestId: string,
  options: Readonly<{ reason?: string; detail?: string; result?: GraduatedReadFailureResult }> = {},
): GraduatedReadErrorBody {
  const { reason, detail, result } = options;
  return {
    error: {
      code,
      ...(reason !== undefined ? { reason } : {}),
      ...(detail !== undefined ? { detail } : {}),
      requestId,
    },
    ...(result ? { result } : {}),
  };
}

export type GraduatedReadRoute =
  | Readonly<{ op: "list" | "register" | "run" | "unmatched" }>
  | Readonly<{ op: "execute" | "delete"; planId: string }>
  | Readonly<{ op: "invalid_plan_id" }>;

/** Matches `/v1/graduated-reads*`; null for any other path. */
export function matchGraduatedReadRoute(method: string, path: string): GraduatedReadRoute | null {
  const prefix = HTTP_V1_ROUTES.graduatedReads;
  if (path === prefix)
    return { op: method === "GET" ? "list" : method === "POST" ? "register" : "unmatched" };
  if (!path.startsWith(`${prefix}/`)) return null;
  const [rawId = "", action, ...rest] = path.slice(prefix.length + 1).split("/");
  if (rest.length > 0) return { op: "unmatched" };
  if (rawId === "run" && action === undefined && method === "POST") return { op: "run" };
  let planId: string;
  try {
    planId = decodeURIComponent(rawId);
  } catch {
    return { op: "invalid_plan_id" };
  }
  if (!isGraduatedReadPlanId(planId)) return { op: "invalid_plan_id" };
  if (action === "execute" && method === "POST") return { op: "execute", planId };
  if (action === undefined && method === "DELETE") return { op: "delete", planId };
  return { op: "unmatched" };
}
