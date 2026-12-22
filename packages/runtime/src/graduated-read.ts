// SPDX-License-Identifier: Apache-2.0
// Reads that a recorded workflow proved, run again as plain GETs. Every answer is checked, and a site that
// changed stops the plan.
import {
  decodeGraduatedReadPlan,
  decodeGraduatedReadPolicy,
  EgressRefusedError,
  type ExecuteGraduatedReadRequest,
  type GraduatedReadExecutionResult,
  type GraduatedReadFailure,
  type GraduatedReadPlan,
  type GraduatedReadPolicy,
  type GraduatedReadPredicate,
  type GraduatedReadStep,
  type GraduatedReadStepResult,
  isPlainObject,
  type SessionCookieState,
  sealGraduatedReadPlan,
  templateOrigin,
} from "@belljar/contracts";
import { replayApiEndpoint } from "./api-exporter.ts";
import { selectCookiesForRequest } from "./fetch/transport.ts";
import { type CompiledWorkflow, diffJsonShape } from "./workflow-model.ts";
import { bindStep, workflowParams } from "./workflow-params.ts";

export type GraduatedReadQualificationResult =
  | Readonly<{ ok: true; plan: GraduatedReadPlan }>
  | Readonly<{ ok: false; reason: string; detail: string }>;

export type QualifyGraduatedReadOptions = Readonly<{
  policy: GraduatedReadPolicy;
  /** A check for the answer of each step, by its `seq`. */
  predicates: Readonly<Record<number, GraduatedReadPredicate>>;
  planId?: string;
}>;

/** Only GETs to allowed origins qualify, each with a check that a page saying "ok" would not pass. */
export function qualifyGraduatedRead(
  { traceId, steps: recorded }: Pick<CompiledWorkflow, "traceId" | "steps">,
  { policy: wanted, predicates, planId = `gr_${traceId}` }: QualifyGraduatedReadOptions,
): GraduatedReadQualificationResult {
  const refuse = (reason: string, detail: string) => ({ ok: false as const, reason, detail });
  const policy = decodeGraduatedReadPolicy(wanted);
  if (!policy.ok) return refuse("invalid_policy", policy.reason);
  const steps: GraduatedReadStep[] = [];
  for (const step of recorded) {
    const at = `seq ${step.seq}`;
    if (step.kind !== "http_replay")
      return refuse("browser_step", `${at} is ${step.kind}: it needs a browser`);
    const { seq, url: urlTemplate, expectedStatus, expectedSchema, credentialed } = step;
    const origin = templateOrigin(urlTemplate) ?? "";
    if (credentialed && !policy.value.auth?.cookieOrigins.includes(origin))
      return refuse("credentialed_step", `${at} sent cookies: policy.auth has to name ${origin}`);
    const predicate = predicates[seq];
    if (!predicate) return refuse("missing_predicate", `${at} has no check for its answer`);
    const paramNames = workflowParams([step]);
    steps.push({ seq, urlTemplate, origin, expectedStatus, expectedSchema, predicate, paramNames });
  }
  const createdAtIso = new Date().toISOString();
  const sealed = sealGraduatedReadPlan({
    version: 1,
    planId,
    traceId,
    steps,
    policy: policy.value,
    createdAtIso,
  });
  const plan = decodeGraduatedReadPlan(sealed);
  return plan.ok ? { ok: true, plan: plan.value } : refuse(plan.reason, "the steps do not make a valid plan");
}

function valueAt(body: unknown, path: string): unknown {
  let at = body;
  for (const name of path.split(".")) {
    if (!(isPlainObject(at) || Array.isArray(at)) || !Object.hasOwn(at, name)) return undefined;
    at = (at as Record<string, unknown>)[name];
  }
  return at;
}

/** What about `body` is not as the plan says, if anything. */
function driftOf(
  { requiredKeys = [], nonEmptyArrayPath, minArrayLength = 1, equals = {} }: GraduatedReadPredicate,
  body: unknown,
): string | undefined {
  const missing = requiredKeys.find((key) => !isPlainObject(body) || body[key] === undefined);
  if (missing) return `${missing} is missing`;
  if (nonEmptyArrayPath) {
    const items = valueAt(body, nonEmptyArrayPath);
    const count = Array.isArray(items) ? items.length : 0;
    if (count < minArrayLength) return `${nonEmptyArrayPath} has ${count} items, not ${minArrayLength}`;
  }
  const changed = Object.entries(equals).find(([path, value]) => valueAt(body, path) !== value);
  return changed && `${changed[0]} is not ${JSON.stringify(changed[1])}`;
}

export interface ExecuteGraduatedReadOptions extends ExecuteGraduatedReadRequest {
  readonly signal?: AbortSignal;
  /** Of the profile the plan names. Sent only where the plan says, and never shown. */
  readonly cookies?: readonly SessionCookieState[];
}

/** `isDrift`: the site is not what it was, so running the plan again would not help. */
class ReadFailure extends Error {
  constructor(
    readonly reason: string,
    detail: string,
    readonly isDrift = true,
    readonly status?: number,
  ) {
    super(detail);
  }
}

function failureOf(error: unknown): GraduatedReadFailure {
  const { message: detail, name } = error as Error;
  const fail = (reason: string, quarantine: boolean, status?: number) =>
    ({ ok: false, reason, detail, quarantine, status }) as const;
  if (error instanceof ReadFailure) return fail(error.reason, error.isDrift, error.status);
  if (error instanceof EgressRefusedError) return fail("egress_refused", true);
  if (error instanceof SyntaxError) return fail("json_parse_failed", true);
  if (/exceeded \d+ (bytes|redirects)/.test(detail)) return fail("response_limit", true);
  return fail(name === "TimeoutError" ? "timeout" : "transport_failed", false);
}

/** The URL of each step, before any is asked. */
function urlsOf({ steps }: GraduatedReadPlan, params: Readonly<Record<string, string>>): string[] {
  const known = new Set(steps.flatMap(({ paramNames }) => paramNames));
  const refuse = (reason: string, name: string) => new ReadFailure(reason, `param ${name}`, false);
  for (const name of Object.keys(params)) if (!known.has(name)) throw refuse("unknown_param", name);
  for (const name of known) {
    const value = params[name];
    if (value === undefined) throw refuse("missing_param", name);
    if (/[/\\?#@\p{Cc}]|^\.\.?$/u.test(value)) throw refuse("param_rejected", name);
  }
  return steps.map(({ seq, urlTemplate: url, expectedStatus, expectedSchema }) => {
    const step = { kind: "http_replay", method: "GET", seq, url, expectedStatus, expectedSchema } as const;
    return (bindStep(step, params) as typeof step).url;
  });
}

async function runStep(
  { policy }: GraduatedReadPlan,
  { seq, origin, expectedStatus, expectedSchema, predicate }: GraduatedReadStep,
  url: string,
  { signal, cookies = [] }: ExecuteGraduatedReadOptions,
): Promise<GraduatedReadStepResult> {
  const { allowedOrigins, allowLoopbackOrigins, maxResponseBytes, maxRedirects, timeoutMs, auth } = policy;
  const endpoint = {
    ...{ id: `graduated_${seq}`, method: "GET", origin, urlTemplate: url, sampleUrl: url, sampleCount: 1 },
    ...{ pathParams: [], queryParams: {}, statusCodes: [expectedStatus], authRequired: false },
    ...{ contentType: "application/json", replayHeaders: { accept: "application/json" } },
    responseSchema: { type: "mixed" },
  } as const;
  const { status, body, headers, durationMs, ...reply } = await replayApiEndpoint(endpoint, {
    // Every hop, redirects included, has to be allowed.
    egressPolicy: { allowedOrigins, allowLoopbackOrigins, readOnly: true },
    cookieHeaderForUrl: (target) =>
      auth?.cookieOrigins.includes(target.origin) ? selectCookiesForRequest(cookies, target) : undefined,
    maxResponseBytes,
    timeoutMs,
    signal,
  });
  const fail = (reason: string, detail: string) => new ReadFailure(reason, detail, true, status);
  if (status !== expectedStatus) throw fail("status_drift", `answered ${status}, not ${expectedStatus}`);
  if (maxRedirects === 0 && reply.url !== new URL(url).href)
    throw fail("redirect_refused", `went to ${reply.url}`);
  if (!headers["content-type"]?.includes("json")) throw fail("json_parse_failed", "the answer is not JSON");
  const [change] = diffJsonShape(expectedSchema, body);
  if (change) throw fail("schema_drift", change);
  const drift = driftOf(predicate, body);
  if (drift) throw fail("predicate_drift", drift);
  return { seq, url, status, durationMs, data: body };
}

/** Runs a plan without a browser. Anything that is not as it was fails the whole run. */
export async function executeGraduatedRead(
  plan: GraduatedReadPlan,
  { params = {}, concurrency = 1, ...options }: ExecuteGraduatedReadOptions = {},
): Promise<GraduatedReadExecutionResult> {
  const startedAtMs = performance.now();
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, ...(options.signal ? [options.signal] : [])]);
  const { planDigest } = plan;
  const about = () => ({ planDigest, durationMs: Math.round(performance.now() - startedAtMs) });
  try {
    const checked = decodeGraduatedReadPlan(plan);
    if (!checked.ok) throw new ReadFailure(checked.reason, "this is not the plan that qualified");
    const { profileId } = plan.policy.auth ?? {};
    if (profileId && !options.cookies)
      throw new ReadFailure("auth_cookies_required", `the plan needs profile ${profileId}`, false);
    const urls = urlsOf(plan, params);
    const steps: GraduatedReadStepResult[] = [];
    let next = 0;
    const work = async () => {
      for (let i = next++; i < urls.length; i = next++)
        steps[i] = await runStep(plan, plan.steps[i] as GraduatedReadStep, urls[i] ?? "", {
          ...options,
          signal,
        });
    };
    await Promise.all(Array.from({ length: concurrency }, work));
    const bytesReceived = steps.reduce((sum, { data }) => sum + Buffer.byteLength(JSON.stringify(data)), 0);
    return { ok: true, ...about(), bytesReceived, steps, auditRequested: false };
  } catch (error) {
    // One step failed: the others need not go on.
    stop.abort();
    return { ...failureOf(error), ...about() };
  }
}
