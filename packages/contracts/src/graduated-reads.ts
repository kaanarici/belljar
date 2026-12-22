// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { Db } from "./db.ts";
import { badRequest, errorReply, HttpError, jsonReply, readJson } from "./http-server.ts";
import { HTTP_V1_ROUTES, WIRE_LIMITS, type WireErrorCode } from "./http-types.ts";
import { isLoopbackHost } from "./ip.ts";
import { canonicalWireJson } from "./router-assertion.ts";
import { exactHttpOrigin } from "./secrets.ts";
import {
  type Check,
  type DecodeResult,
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

/** Where a plan may read, and how much it may take. */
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

export const GRADUATED_READ_LIMITS = {
  maxConcurrency: 4,
  maxAuditEveryN: 10_000,
  maxParams: 32,
  maxParamLength: 512,
  maxSteps: 32,
  maxPlansPerTenant: 64,
  maxPlanBytes: 64 * 1024,
  maxConcurrentPerTenant: 16,
} as const;

const MIB = 1024 * 1024;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const DOT_PATH = /^[^.\s]+(?:\.[^.\s]+)*$/;
const planId = text(128, /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/);
const isPlanId = (raw: string) => planId(raw) !== undefined;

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

/** Undefined when a placeholder, userinfo or backslash could move it. */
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

export interface StoredRead {
  readonly plan: GraduatedReadPlan;
  readonly auditEveryN: number;
  readonly hits: number;
  readonly quarantineReason?: string;
}

/** Where registered plans live: SQL on servers, a map in the SDK's own process. */
export interface ReadStore {
  /** One tenant's plans, or only `planId`, oldest first. */
  list(principalId: string, planId?: string): Promise<StoredRead[]>;
  /** False when the id is taken. */
  add(principalId: string, read: StoredRead): Promise<boolean>;
  remove(principalId: string, planId: string): Promise<boolean>;
  /** Counts a good run; the new total. */
  hit(principalId: string, planId: string): Promise<number>;
  quarantine(principalId: string, planId: string, reason: string): Promise<void>;
}

export const READ_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_reads (principal_id TEXT NOT NULL, plan_id TEXT NOT NULL, plan TEXT NOT NULL,
    audit_every_n INTEGER NOT NULL, hits INTEGER NOT NULL, quarantine_reason TEXT,
    created_at_ms DOUBLE PRECISION NOT NULL, PRIMARY KEY (principal_id, plan_id))`,
];

export class SqlReads implements ReadStore {
  constructor(private readonly db: Promise<Db>) {}

  async list(principalId: string, planId?: string): Promise<StoredRead[]> {
    const db = await this.db;
    const rows = await db`SELECT * FROM belljar_reads WHERE principal_id = ${principalId}
      ${planId === undefined ? db`` : db`AND plan_id = ${planId}`} ORDER BY created_at_ms, plan_id`;
    return rows.map(
      (row: {
        plan: string;
        audit_every_n: number;
        hits: number;
        quarantine_reason: string | null;
      }): StoredRead => ({
        plan: JSON.parse(row.plan),
        auditEveryN: row.audit_every_n,
        hits: row.hits,
        quarantineReason: row.quarantine_reason ?? undefined,
      }),
    );
  }
  async add(principalId: string, { plan, auditEveryN, hits }: StoredRead): Promise<boolean> {
    const db = await this.db;
    const row = {
      principal_id: principalId,
      plan_id: plan.planId,
      plan: JSON.stringify(plan),
      audit_every_n: auditEveryN,
      hits,
      created_at_ms: Date.now(),
    };
    return (await db`INSERT INTO belljar_reads ${db(row)} ON CONFLICT DO NOTHING`).count > 0;
  }
  async remove(principalId: string, planId: string): Promise<boolean> {
    const db = await this.db;
    const { count } =
      await db`DELETE FROM belljar_reads WHERE principal_id = ${principalId} AND plan_id = ${planId}`;
    return count > 0;
  }
  async hit(principalId: string, planId: string): Promise<number> {
    const db = await this.db;
    const [row] = await db`UPDATE belljar_reads SET hits = hits + 1
      WHERE principal_id = ${principalId} AND plan_id = ${planId} RETURNING hits`;
    return row?.hits ?? 0;
  }
  async quarantine(principalId: string, planId: string, reason: string): Promise<void> {
    const db = await this.db;
    await db`UPDATE belljar_reads SET quarantine_reason = ${reason}
      WHERE principal_id = ${principalId} AND plan_id = ${planId}`;
  }
}

export class MemoryReads implements ReadStore {
  readonly #reads = new Map<string, StoredRead>();

  async list(_principalId: string, planId?: string): Promise<StoredRead[]> {
    return [...this.#reads.values()].filter((read) => planId === undefined || read.plan.planId === planId);
  }
  async add(_principalId: string, read: StoredRead): Promise<boolean> {
    if (this.#reads.has(read.plan.planId)) return false;
    this.#reads.set(read.plan.planId, read);
    return true;
  }
  remove = async (_principalId: string, planId: string): Promise<boolean> => this.#reads.delete(planId);
  async hit(_principalId: string, planId: string): Promise<number> {
    return this.#change(planId, ({ hits }) => ({ hits: hits + 1 }))?.hits ?? 0;
  }
  async quarantine(_principalId: string, planId: string, quarantineReason: string): Promise<void> {
    this.#change(planId, () => ({ quarantineReason }));
  }
  #change(planId: string, change: (read: StoredRead) => Partial<StoredRead>): StoredRead | undefined {
    const read = this.#reads.get(planId);
    const changed = read && { ...read, ...change(read) };
    if (changed) this.#reads.set(planId, changed);
    return changed;
  }
}

type RunPlan = (request: RunGraduatedReadRequest) => Promise<GraduatedReadExecutionResult>;
const failureStatus = ({ reason, quarantine }: GraduatedReadFailureResult): [number, WireErrorCode] => {
  if (reason === "egress_refused") return [403, "egress_refused"];
  if (quarantine) return [409, "graduated_read_quarantined"];
  if (reason === "timeout" || reason === "transport_failed") return [502, "graduated_read_upstream_failed"];
  return [400, "bad_request"];
};

/** Registered plans, whoever runs them: a plan that drifts is quarantined until it is deleted and requalified. */
export class GraduatedReads {
  constructor(private readonly store: ReadStore) {}

  async list(principalId: string): Promise<GraduatedReadPlanSummary[]> {
    return (await this.store.list(principalId)).map((read) => summarizeGraduatedReadPlan(read.plan, read));
  }

  /** Registering the same plan again changes nothing; another plan under its id is a conflict. */
  async register(
    principalId: string,
    { plan, auditEveryN = 0 }: RegisterGraduatedReadRequest,
  ): Promise<{ summary: GraduatedReadPlanSummary; isNew: boolean }> {
    const { maxPlanBytes, maxPlansPerTenant } = GRADUATED_READ_LIMITS;
    if (Buffer.byteLength(JSON.stringify(plan)) > maxPlanBytes)
      throw new HttpError(413, "payload_too_large", "plan_too_large");
    const read = { plan, auditEveryN, hits: 0 };
    const stored = await this.store.list(principalId);
    const isTaken = stored.some((other) => other.plan.planId === plan.planId);
    if (!isTaken && stored.length >= maxPlansPerTenant)
      throw new HttpError(429, "quota_exceeded", "graduated_read_plan_quota");
    const isNew = !isTaken && (await this.store.add(principalId, read));
    const [kept = read] = isNew ? [] : await this.store.list(principalId, plan.planId);
    if (kept.plan.planDigest !== plan.planDigest)
      throw new HttpError(409, "graduated_read_conflict", "plan_digest_conflict");
    return { summary: summarizeGraduatedReadPlan(plan, kept), isNew };
  }

  async execute(
    principalId: string,
    planId: string,
    request: ExecuteGraduatedReadRequest,
    run: RunPlan,
  ): Promise<GraduatedReadExecutionResult> {
    const [read] = await this.store.list(principalId, planId);
    if (!read) throw new HttpError(404, "graduated_read_not_found", "plan_not_found");
    const { plan, auditEveryN, quarantineReason } = read;
    if (quarantineReason !== undefined) {
      const detail = `quarantined after ${quarantineReason}; requalify it`;
      const refused = { ok: false, reason: "plan_quarantined", detail, quarantine: true } as const;
      return { ...refused, planDigest: plan.planDigest, durationMs: 0 };
    }
    const result = await run({ ...request, plan });
    if (!result.ok) {
      if (result.quarantine) await this.store.quarantine(principalId, planId, result.reason);
      return result;
    }
    const hits = await this.store.hit(principalId, planId);
    return { ...result, auditRequested: auditEveryN > 0 && hits % auditEveryN === 0 };
  }

  delete = (principalId: string, planId: string): Promise<boolean> => this.store.remove(principalId, planId);

  /** `/v1/graduated-reads`. `run` runs a plan on this server's terms; `permits` throws when it may not. */
  async serve(
    req: Request,
    principalId: string,
    requestId: string,
    { run, permits }: { run: RunPlan; permits: (plan: GraduatedReadPlan) => void },
  ): Promise<Response> {
    const path = new URL(req.url).pathname;
    const [, planId = "", action] = /^\/v1\/graduated-reads(?:\/([^/]+)(\/execute)?)?$/.exec(path) ?? [];
    const body = async <T>(check: (raw: unknown) => DecodeResult<T>): Promise<T> => {
      const decoded = check(await readJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
      if (!decoded.ok) throw badRequest(decoded.reason);
      return decoded.value;
    };
    if (req.method === "GET" && path === HTTP_V1_ROUTES.graduatedReads)
      return jsonReply(200, { plans: await this.list(principalId) }, requestId);
    if (req.method === "POST" && path === HTTP_V1_ROUTES.graduatedReads) {
      const request = await body(decodeRegisterGraduatedRead);
      permits(request.plan);
      const { summary, isNew } = await this.register(principalId, request);
      return jsonReply(isNew ? 201 : 200, { plan: summary }, requestId);
    }
    // For routers, which keep the plans themselves: every outcome is an answer.
    if (req.method === "POST" && path === HTTP_V1_ROUTES.graduatedReadRun) {
      const request = await body(decodeRunGraduatedRead);
      permits(request.plan);
      return jsonReply(200, await run(request), requestId);
    }
    if (planId && !isPlanId(planId)) throw badRequest("invalid_planId");
    if (req.method === "POST" && action) {
      const result = await this.execute(principalId, planId, await body(decodeExecuteGraduatedRead), run);
      if (result.ok) return jsonReply(200, result, requestId);
      const error = new HttpError(...failureStatus(result), result.reason);
      return errorReply(error, requestId, { result });
    }
    if (req.method === "DELETE" && planId && !action) {
      if (!(await this.delete(principalId, planId)))
        throw new HttpError(404, "graduated_read_not_found", "plan_not_found");
      return jsonReply(200, { ok: true, deleted: true, planId }, requestId);
    }
    throw new HttpError(404, "not_found", "route_not_found");
  }
}
