// SPDX-License-Identifier: Apache-2.0
import type { ExportedApiEndpoint, ObservedActionRequest, PageSnapshot } from "@belljar/contracts";
import { replayApiEndpoint } from "./api-exporter.ts";
import { scrubTraceUrl, type TraceTargetDescriptor } from "./trace-format.ts";
import * as Workflow from "./workflow-model.ts";
import { bindStep, normalizeOrigin, parseUrl } from "./workflow-params.ts";

const MAX_DRIFT_RETRIES = 2;
export const POSITIONAL_REF = /^@e\d+$/;
const ABORT: Workflow.DriftDecision = { action: "abort" };
/** Refusals raised before anything was dispatched to the page, so re-running cannot repeat a write. */
const PRE_DISPATCH_REFUSALS = new Set(
  (
    "stale_snapshot ambiguous_ref node_detached target_not_found target_disabled target_invisible " +
    "target_unstable target_occluded human_activity_yield unsupported_op unknown_key hook_denied controller_busy " +
    "secret_origin_refused upload_path_refused"
  ).split(" "),
);
const READ_ONLY_METHODS = new Set(["GET", "HEAD"]);
/** Ops that only read, or set state to an absolute value, when no non-GET request is proven. */
const IDEMPOTENT_OPS = new Set<string>(["goto", "hover", "fill", "select", "scroll", "waitFor", "extract"]);
/** Refusals and drifts that mean "the element is not there", which an optional step skips. */
const ABSENT_REFUSALS = new Set<string>(["target_not_found", "target_invisible", "node_detached"]);

function replayEndpoint(step: Extract<Workflow.CompiledStep, { kind: "http_replay" }>): ExportedApiEndpoint {
  return {
    id: `seq_${step.seq}`,
    method: step.method,
    urlTemplate: step.url,
    origin: new URL(step.url).origin,
    sampleUrl: step.url,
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

function refusalReason(error: unknown): string | undefined {
  return error instanceof Error && "reason" in error && typeof error.reason === "string"
    ? error.reason
    : undefined;
}

/** True when executing the step again cannot repeat a remote write. */
function replaySafe(step: Workflow.CompiledStep, observed?: ObservedActionRequest): boolean {
  if (step.kind !== "browser_action") return true;
  if (observed !== undefined && !READ_ONLY_METHODS.has(observed.method.toUpperCase())) return false;
  const method = step.expectedRequest?.method.toUpperCase();
  return method === undefined ? IDEMPOTENT_OPS.has(step.step.op) : READ_ONLY_METHODS.has(method);
}

/** Exact role and name: substring hits (`"Delete"` vs `"Delete all"`) do not count. */
function resolveTarget(snapshot: Pick<PageSnapshot, "findAll">, descriptor: TraceTargetDescriptor) {
  const { role, name } = descriptor;
  return snapshot.findAll({ role, name: name ?? "", exact: true, caseSensitive: true });
}

/** Same URL once credential params are stripped (recorded URLs never carry their values). */
function sameUrl(expected: string, actual: string): boolean {
  return scrubTraceUrl(expected, "strip") === scrubTraceUrl(actual, "strip");
}

function verifyExpectedRequest(
  expected: Workflow.ExpectedActionRequest,
  observed: ObservedActionRequest | undefined,
): DriftDetail | undefined {
  if (!observed) return { kind: "missing_request_evidence", expected };
  const parsed = parseUrl(observed.url);
  const expectedOrigin = normalizeOrigin(expected.origin) ?? expected.origin;
  if (
    !parsed ||
    observed.method.toUpperCase() !== expected.method.toUpperCase() ||
    parsed.origin !== expectedOrigin ||
    parsed.pathname !== expected.pathname
  )
    return { kind: "request_drift", expected, actual: observed };
  return observed.status === expected.status
    ? undefined
    : { kind: "http_status_drift", expectedStatus: expected.status, actualStatus: observed.status };
}

type StepOutcome =
  | { readonly ok: true; readonly result: Workflow.CompiledStepResult }
  | { readonly ok: false; readonly drift: Workflow.CompiledWorkflowDrift };

type DriftDetail = Workflow.CompiledWorkflowDrift extends infer D
  ? D extends Workflow.CompiledWorkflowDrift
    ? Omit<D, "stepIndex" | "step" | "retryable">
    : never
  : never;

async function executeStep(
  step: Workflow.CompiledStep,
  stepIndex: number,
  options: Workflow.RunCompiledWorkflowOptions,
): Promise<StepOutcome> {
  const { session, signal } = options;
  const drift = (detail: DriftDetail, retryable = replaySafe(step)): StepOutcome => ({
    ok: false,
    drift: { ...detail, stepIndex, step, retryable },
  });
  if (step.kind === "http_replay") {
    // Replays are read-only by construction; a hand-edited step with any other method never runs.
    if (step.method !== "GET") throw new TypeError(`http_replay step ${stepIndex} is not a GET`);
    const origin = new URL(step.url).origin;
    const cookieOrigins = new Set((options.cookieOrigins ?? []).flatMap((o) => normalizeOrigin(o) ?? []));
    const withCookies = options.includeSessionCookies === true && cookieOrigins.has(origin);
    if (withCookies && !session?.cookieHeader)
      throw new TypeError("includeSessionCookies needs a session with cookieHeader()");
    const cookie = withCookies ? await session?.cookieHeader?.(step.url) : undefined;
    if (step.credentialed && !cookie)
      return drift({
        kind: "action_refused",
        reason: "session_cookies_required",
        detail: `${origin} was recorded with credentials; pass includeSessionCookies and list it in cookieOrigins`,
      });
    let res: Awaited<ReturnType<typeof replayApiEndpoint>>;
    try {
      res = await replayApiEndpoint(replayEndpoint(step), {
        egressPolicy: options.egressPolicy,
        ...(cookie ? { headers: { cookie } } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return drift({ kind: "schema_drift", diffs: [`$: response is not valid JSON (${error.message})`] });
    }
    if (res.status !== step.expectedStatus)
      return drift({
        kind: "http_status_drift",
        expectedStatus: step.expectedStatus,
        actualStatus: res.status,
      });
    const diffs = Workflow.diffJsonShape(step.expectedSchema, res.body);
    if (diffs.length > 0) return drift({ kind: "schema_drift", diffs });
    return { ok: true, result: { kind: "http_replay", seq: step.seq, status: res.status, body: res.body } };
  }

  if (!session) throw new TypeError(`step ${stepIndex} (${step.kind}) needs a browser session`);

  if (step.kind === "navigate") {
    const nav = await session.goto(step.url, { signal });
    if (step.expectedFinalUrl !== undefined && !sameUrl(step.expectedFinalUrl, nav.finalUrl))
      return drift({ kind: "url_mismatch", expected: step.expectedFinalUrl, actual: nav.finalUrl });
    return { ok: true, result: { kind: "navigate", seq: step.seq, finalUrl: nav.finalUrl } };
  }

  let action = step.step;
  if (step.targetDescriptor && "target" in action && action.target !== undefined) {
    if (!session.snapshot)
      throw new TypeError(`step ${stepIndex} has a semantic target; the session must support snapshot()`);
    const snapshot = await session.snapshot();
    const hits = resolveTarget(snapshot, step.targetDescriptor);
    const [hit] = hits;
    if (!hit || hits.length > 1)
      return drift({ kind: "target_drift", descriptor: step.targetDescriptor, matches: hits.length }, true);
    action = { ...action, target: hit.ref, snapshotId: snapshot.snapshotId };
  } else if (
    session.snapshot &&
    "target" in action &&
    typeof action.target === "string" &&
    POSITIONAL_REF.test(action.target)
  ) {
    await session.snapshot();
  }

  let receipt: Awaited<ReturnType<Workflow.CompiledWorkflowSession["act"]>>;
  try {
    receipt = await session.act(action, { signal });
  } catch (error) {
    const reason = refusalReason(error);
    if (reason === undefined || !(error instanceof Error)) throw error;
    const retryable = PRE_DISPATCH_REFUSALS.has(reason) || (reason !== "expect_unmet" && replaySafe(step));
    return drift({ kind: "action_refused", reason, detail: error.message }, retryable);
  }
  const observed = receipt.evidence.requestMatched ?? receipt.evidence.serverRejected;
  if (!receipt.ok || receipt.effect === "refused") {
    const reason = receipt.evidence.reason ?? receipt.effect;
    const detail = receipt.error ? { detail: receipt.error } : {};
    const retryable =
      PRE_DISPATCH_REFUSALS.has(reason) ||
      ((reason !== "expect_unmet" || observed !== undefined) && replaySafe(step, observed));
    return drift({ kind: "action_refused", reason, ...detail }, retryable);
  }
  if (step.expectedUrlAfter !== undefined && !sameUrl(step.expectedUrlAfter, receipt.url))
    return drift(
      { kind: "url_mismatch", expected: step.expectedUrlAfter, actual: receipt.url },
      replaySafe(step, observed),
    );
  const reqDrift =
    step.expectedRequest && verifyExpectedRequest(step.expectedRequest, receipt.evidence.requestMatched);
  if (reqDrift)
    return drift(
      reqDrift,
      reqDrift.kind !== "missing_request_evidence" && replaySafe(step, receipt.evidence.requestMatched),
    );
  const value = receipt.value === undefined ? {} : { value: receipt.value };
  return {
    ok: true,
    result: { kind: "browser_action", seq: step.seq, effect: receipt.effect, url: receipt.url, ...value },
  };
}

/**
 * Runs compiled steps in order. Drift aborts unless `onDrift` decides otherwise; `retry` re-runs a step
 * at most twice more and only when `drift.retryable`, so a submitted write is never sent again.
 */
export async function runCompiledWorkflow(
  workflow: Pick<Workflow.CompiledWorkflow, "traceId" | "steps">,
  options: Workflow.RunCompiledWorkflowOptions,
): Promise<Workflow.CompiledWorkflowResult> {
  if (!options.session && workflow.steps.some((step) => step.kind !== "http_replay"))
    throw new TypeError("This compiled workflow has browser steps; pass `session`.");
  const params = options.params ?? {};
  // Every placeholder is checked before the first step runs, so a missing param never leaves a half-run workflow.
  const bound = workflow.steps.map((step) => bindStep(step, params));
  if (options.forbidSecrets) {
    for (const [stepIndex, step] of bound.entries()) {
      if (step.kind === "browser_action" && "secret" in step.step && step.step.secret !== undefined) {
        throw new Workflow.CompiledWorkflowDriftError({
          kind: "action_refused",
          stepIndex,
          step,
          retryable: false,
          reason: "secret_replay_forbidden",
          detail: `step ${stepIndex} (${step.step.op}) references secret ${JSON.stringify(step.step.secret)}; secret replay is forbidden`,
        });
      }
    }
  }
  const started = performance.now();
  const results: Workflow.CompiledStepResult[] = [];
  let httpReplayCount = 0;
  let browserStepCount = 0;
  for (const [stepIndex, step] of bound.entries()) {
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      if (step.kind === "http_replay") httpReplayCount++;
      else browserStepCount++;
      const outcome = await executeStep(step, stepIndex, options);
      if (outcome.ok) {
        results.push(outcome.result);
        break;
      }
      const { drift } = outcome;
      if (step.kind === "browser_action" && step.optional && isAbsentDrift(drift)) {
        results.push({ kind: "skipped", seq: step.seq, drift });
        break;
      }
      const decision = options.onDrift ? await options.onDrift(drift) : ABORT;
      if (decision.action === "retry" && drift.retryable && attempt < MAX_DRIFT_RETRIES) continue;
      if (decision.action === "skip") results.push({ kind: "skipped", seq: step.seq, drift });
      else if (decision.action === "override")
        results.push({ kind: "overridden", seq: step.seq, drift, value: decision.value });
      else throw new Workflow.CompiledWorkflowDriftError(drift);
      break;
    }
  }
  return {
    ok: true,
    traceId: workflow.traceId,
    stepsExecuted: results.filter((result) => result.kind !== "skipped").length,
    httpReplayCount,
    browserStepCount,
    results,
    durationMs: Math.max(1, Math.round(performance.now() - started)),
  };
}

/** The step's target is simply not on the page (not ambiguous, not refused for another reason). */
function isAbsentDrift(drift: Workflow.CompiledWorkflowDrift): boolean {
  return drift.kind === "target_drift"
    ? drift.matches === 0
    : drift.kind === "action_refused" && ABSENT_REFUSALS.has(drift.reason);
}
