// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { isLoopbackHost } from "./http-security.ts";
import { HTTP_V1_ROUTES, type WireErrorCode } from "./http-types.ts";
import { canonicalWireJson } from "./router-assertion.ts";
import { exactHttpOrigin } from "./secrets.ts";
import {
  type Check,
  decode,
  dict,
  int,
  isPlainObject,
  list,
  map,
  object,
  oneOf,
  refuse,
  text,
} from "./shape.ts";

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

const MIB = 1024 * 1024;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const DOT_PATH = /^[^.\s]+(?:\.[^.\s]+)*$/;
const planId = text(128, /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/);

const isLoopbackOrigin = (origin: string) => isLoopbackHost(new URL(origin).hostname);
export const graduatedReadOrigins = ({ allowedOrigins, allowLoopbackOrigins = [] }: GraduatedReadPolicy) => [
  ...allowedOrigins,
  ...allowLoopbackOrigins,
];
export const graduatedReadUsesLoopback = (plan: GraduatedReadPlan): boolean =>
  graduatedReadOrigins(plan.policy).some(isLoopbackOrigin);

const digestOf = ({
  planDigest: _,
  ...body
}: Omit<GraduatedReadPlan, "planDigest"> & { planDigest?: string }) =>
  createHash("sha256").update(canonicalWireJson(body)).digest("hex");

/** Adds `planDigest` over the canonical JSON of every other field. */
export const sealGraduatedReadPlan = (body: Omit<GraduatedReadPlan, "planDigest">): GraduatedReadPlan => ({
  ...body,
  planDigest: digestOf(body),
});
export const verifyGraduatedReadPlanDigest = (plan: GraduatedReadPlan): boolean =>
  plan.planDigest === digestOf(plan);

/** The template's origin, or undefined when a placeholder, userinfo or backslash touches the authority. */
export function templateOrigin(template: string): string | undefined {
  const authority = template.split("//", 2)[1]?.split(/[/?#]/, 1)[0] ?? "";
  const url = /[{}@\\]/.test(authority) ? null : URL.parse(template);
  return url && /^https?:$/.test(url.protocol) ? url.origin : undefined;
}

const jsonShape =
  (depth: number): Check<GraduatedReadJsonShape> =>
  (raw) => {
    if (depth > 32 || !isPlainObject(raw)) return undefined;
    const { type, ...rest } = raw;
    const child = jsonShape(depth + 1);
    const nested =
      type === "array"
        ? object({ items: child }, { required: "all" })(rest)
        : type === "object"
          ? object({ properties: dict(child, Number.MAX_VALUE) }, { required: "all" })(rest)
          : oneOf("null", "boolean", "number", "string", "unknown")(type) && object({})(rest);
    return nested && (raw as GraduatedReadJsonShape);
  };

const primitive: Check<string | number | boolean | null> = (raw) =>
  raw === null || typeof raw === "string" || typeof raw === "boolean" || typeof raw === "number"
    ? raw
    : undefined;
const predicate = map(
  object<GraduatedReadPredicate>(
    {
      requiredKeys: list(text(256), 64),
      nonEmptyArrayPath: text(512, DOT_PATH),
      minArrayLength: int(1, 1_000_000),
      equals: dict(primitive, 64, DOT_PATH),
    },
    { name: "predicate" },
  ),
  (checks) => {
    const { requiredKeys = [], nonEmptyArrayPath, minArrayLength, equals = {} } = checks;
    if (minArrayLength !== undefined && !nonEmptyArrayPath) return undefined;
    return requiredKeys.length || nonEmptyArrayPath || Object.keys(equals).length ? checks : undefined;
  },
);

const origins = map(list(map(text(2048), exactHttpOrigin), 64), (all) => [...new Set(all)]);
const policy = map(
  object<GraduatedReadPolicy>(
    {
      allowedOrigins: origins,
      allowLoopbackOrigins: origins,
      maxResponseBytes: int(1, 8 * MIB),
      timeoutMs: int(1, 30_000),
      maxRedirects: int(0, 3),
      auth: object<GraduatedReadAuthBinding>(
        { profileId: planId, cookieOrigins: origins },
        { name: "policy_auth", required: "all" },
      ),
    },
    { name: "policy", required: ["allowedOrigins"] },
  ),
  (raw): GraduatedReadPlanPolicy => {
    const allowed = graduatedReadOrigins(raw);
    const misplaced =
      raw.allowedOrigins.some(isLoopbackOrigin) || !(raw.allowLoopbackOrigins ?? []).every(isLoopbackOrigin);
    if (!allowed.length || misplaced) refuse("invalid_policy_origins");
    const cookieOrigins = raw.auth?.cookieOrigins;
    if (cookieOrigins && !(cookieOrigins.length && cookieOrigins.every((origin) => allowed.includes(origin))))
      refuse("invalid_policy_auth_origins");
    return { maxResponseBytes: 2 * MIB, timeoutMs: 10_000, maxRedirects: 0, ...raw };
  },
);
export const decodeGraduatedReadPredicate = (raw: unknown) => decode(predicate, raw, "invalid_predicate");
export const decodeGraduatedReadPolicy = (raw: unknown) => decode(policy, raw, "invalid_policy");

const plan = map(
  object<GraduatedReadPlan>(
    {
      version: (raw) => (raw === 1 ? raw : refuse("unsupported_plan_version")),
      planId,
      traceId: text(256),
      planDigest: text(64, /^[0-9a-f]{64}$/),
      steps: list(
        object<GraduatedReadStep>(
          {
            seq: int(0, Number.MAX_SAFE_INTEGER),
            urlTemplate: text(8192),
            origin: text(2048),
            expectedStatus: int(100, 599),
            expectedSchema: jsonShape(0),
            predicate,
            paramNames: list(text(64, PARAM_NAME), GRADUATED_READ_LIMITS.maxParams),
          },
          { name: "step", required: "all" },
        ),
        GRADUATED_READ_LIMITS.maxSteps,
        1,
      ),
      policy,
      createdAtIso: text(64),
    },
    { required: "all" },
  ),
  (sealed) => {
    const allowed = graduatedReadOrigins(sealed.policy);
    const fits = ({ origin, urlTemplate }: GraduatedReadStep) =>
      allowed.includes(origin) && templateOrigin(urlTemplate) === origin;
    if (!sealed.steps.every(fits)) refuse("invalid_step_url");
    return verifyGraduatedReadPlanDigest(sealed) ? sealed : refuse("plan_digest_mismatch");
  },
);
/** Fail-closed: exact keys at every level, bounded sizes, every step inside the allowlist, a matching digest. */
export const decodeGraduatedReadPlan = (raw: unknown) => decode(plan, raw, "invalid_plan");

const call = {
  params: dict(
    text(GRADUATED_READ_LIMITS.maxParamLength, undefined, 0),
    GRADUATED_READ_LIMITS.maxParams,
    PARAM_NAME,
  ),
  concurrency: int(1, GRADUATED_READ_LIMITS.maxConcurrency),
};
export const decodeExecuteGraduatedRead = (raw: unknown) =>
  decode(object<ExecuteGraduatedReadRequest>(call), raw);
export const decodeRunGraduatedRead = (raw: unknown) =>
  decode(object<RunGraduatedReadRequest>({ ...call, plan }, { required: ["plan"] }), raw);
export const decodeRegisterGraduatedRead = (raw: unknown) =>
  decode(
    object<RegisterGraduatedReadRequest>(
      { plan, auditEveryN: int(0, GRADUATED_READ_LIMITS.maxAuditEveryN) },
      { required: ["plan"] },
    ),
    raw,
  );

export function summarizeGraduatedReadPlan(
  { planId, planDigest, traceId, createdAtIso, policy }: GraduatedReadPlan,
  {
    hits,
    auditEveryN,
    quarantineReason,
  }: Readonly<{ hits: number; auditEveryN: number; quarantineReason?: string }>,
): GraduatedReadPlanSummary {
  return {
    planId,
    planDigest,
    traceId,
    createdAtIso,
    quarantined: quarantineReason !== undefined,
    quarantineReason,
    hits,
    auditEveryN,
    allowedOrigins: graduatedReadOrigins(policy),
    profileId: policy.auth?.profileId,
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

export const graduatedReadErrorBody = (
  code: GraduatedReadErrorCode,
  requestId: string,
  {
    reason,
    detail,
    result,
  }: Readonly<{ reason?: string; detail?: string; result?: GraduatedReadFailureResult }> = {},
): GraduatedReadErrorBody => ({ error: { code, reason, detail, requestId }, result });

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
  if (planId(rawId) === undefined) return { op: "invalid_plan_id" };
  if (action === "execute" && method === "POST") return { op: "execute", planId: rawId };
  if (action === undefined && method === "DELETE") return { op: "delete", planId: rawId };
  return { op: "unmatched" };
}
