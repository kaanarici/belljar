// SPDX-License-Identifier: Apache-2.0
// A recording made into steps that run again without a model, and stop as soon as something is not as it was.
import {
  type ActionEffect,
  type ActionEvidence,
  type ActionStep,
  BelljarError,
  type EgressPolicy,
  isPlainObject,
  type JsonSchemaSummary,
  type ObservedActionRequest,
  type PageSnapshot,
  type SnapshotOptions,
} from "@belljar/contracts";
import { inferJsonSchema, jsonDifferences } from "./json-schema.ts";
import { asRefusal, type RequestOptions, request } from "./request.ts";
import {
  isKnownTrace,
  parseAndVerifyTrace,
  type SignedTrace,
  scrubTraceUrl,
  type TraceActionEntry,
  type TraceEntry,
  type TraceHttpEntry,
  type TraceTargetDescriptor,
  type VerifiedTrace,
} from "./trace.ts";

const MAX_REPLAY_BYTES = 4 * 1024 * 1024;
const REPLAY_TIMEOUT_MS = 30_000;
const POSITIONAL_REF = /^@(?:f\d+)?e\d+$/;
/** What the vault and `redactUrl` leave behind, raw or percent-encoded. */
const REDACTED = /\[REDACTED|%5BREDACTED/i;
const PARAM_NAME = /^[A-Za-z_]\w{0,63}$/;
const PLACEHOLDER = /\{\{([A-Za-z_]\w{0,63})\}\}/g;

export interface ExpectedActionRequest {
  readonly method: string;
  readonly origin: string;
  readonly pathname: string;
  readonly status: number;
}

export type CompiledStep =
  | {
      readonly kind: "navigate";
      readonly seq: number;
      readonly url: string;
      readonly expectedFinalUrl?: string;
    }
  | {
      readonly kind: "browser_action";
      readonly seq: number;
      readonly step: ActionStep;
      /** The target is found by this role and exact name on a fresh snapshot, never by the recorded ref. */
      readonly targetDescriptor?: TraceTargetDescriptor;
      readonly toDescriptor?: TraceTargetDescriptor;
      readonly expectedUrlAfter?: string;
      readonly expectedRequest?: ExpectedActionRequest;
    }
  | {
      readonly kind: "http_replay";
      readonly seq: number;
      readonly method: "GET";
      readonly url: string;
      readonly expectedStatus: number;
      readonly expectedSchema: JsonSchemaSummary;
      /** The page sent its cookies: a replay needs `includeSessionCookies` for this origin. */
      readonly credentialed?: true;
    };

type Difference =
  | { readonly kind: "action_refused"; readonly reason: string; readonly detail?: string }
  | { readonly kind: "url_mismatch"; readonly expected: string; readonly actual: string }
  | { readonly kind: "http_status_drift"; readonly expectedStatus: number; readonly actualStatus: number }
  | { readonly kind: "missing_request_evidence"; readonly expected: ExpectedActionRequest }
  | {
      readonly kind: "request_drift";
      readonly expected: ExpectedActionRequest;
      readonly actual: ObservedActionRequest;
    }
  | { readonly kind: "schema_drift"; readonly diffs: readonly string[] }
  /** How many elements have the recorded role and name: none, or more than one. */
  | { readonly kind: "target_drift"; readonly descriptor: TraceTargetDescriptor; readonly matches: number };

export type CompiledWorkflowDrift = Difference & { readonly stepIndex: number; readonly step: CompiledStep };

export class CompiledWorkflowDriftError extends BelljarError {
  readonly code = "COMPILED_WORKFLOW_DRIFT" as const;
  constructor(readonly drift: CompiledWorkflowDrift) {
    const { kind, stepIndex, step } = drift;
    const what = kind === "action_refused" ? `${kind}: ${drift.reason}` : kind;
    const isLost =
      kind === "target_drift"
        ? !drift.matches
        : kind === "action_refused" && drift.reason === "target_not_found";
    // A recording that begins on an open page never says which, so its first step may be on the wrong one.
    const hint =
      isLost && stepIndex === 0
        ? ". The recording has no page load before this step: if its page is not open, open it first, or start recording before the first goto"
        : "";
    super(`Compiled workflow drift (${what}) at step ${stepIndex} (trace seq ${step.seq})${hint}`);
    this.name = "CompiledWorkflowDriftError";
  }
}

export type TraceCompileErrorCode =
  | "unsupported_step"
  | "redacted_value"
  | "empty_workflow"
  | "incomplete_trace"
  | "unpinned_trace_key"
  | "ungrounded_ref"
  | "invalid_function_name"
  | "invalid_param";

export class TraceCompileError extends BelljarError {
  constructor(
    readonly code: TraceCompileErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "TraceCompileError";
  }
}

export type CompiledStepResult =
  | { readonly kind: "navigate"; readonly seq: number; readonly finalUrl: string }
  | {
      readonly kind: "browser_action";
      readonly seq: number;
      readonly effect: ActionEffect;
      readonly url: string;
      readonly value?: unknown;
    }
  | { readonly kind: "http_replay"; readonly seq: number; readonly status: number; readonly body: unknown };

/** What a workflow needs of a browser session. */
export interface CompiledWorkflowSession {
  goto(url: string, options?: { signal?: AbortSignal }): Promise<{ readonly finalUrl: string }>;
  act(
    step: ActionStep,
    options?: { signal?: AbortSignal; throwOnRefusal?: boolean },
  ): Promise<{
    readonly ok: boolean;
    readonly effect: ActionEffect;
    readonly url: string;
    readonly evidence: ActionEvidence;
    readonly value?: unknown;
    readonly error?: string;
  }>;
  snapshot(options?: SnapshotOptions): Promise<Pick<PageSnapshot, "snapshotId" | "findAll">>;
  cookieHeader?(url: string): Promise<string | undefined>;
}

export interface RunCompiledWorkflowOptions {
  /** Needed when the workflow has browser steps. */
  readonly session?: CompiledWorkflowSession;
  /** For the steps that run over plain HTTP, redirects included. */
  readonly egressPolicy: EgressPolicy;
  readonly signal?: AbortSignal;
  /** A value for every `{{name}}` in the workflow. */
  readonly params?: Readonly<Record<string, string>>;
  /** Sends the session's cookies with plain HTTP steps to the `cookieOrigins`, and to no others. */
  readonly includeSessionCookies?: boolean;
  readonly cookieOrigins?: readonly string[];
  /** Refuses to start a workflow that fills a registered secret. */
  readonly forbidSecrets?: boolean;
}

export interface CompiledWorkflowResult {
  readonly ok: true;
  readonly traceId: string;
  readonly stepsExecuted: number;
  readonly httpReplayCount: number;
  readonly browserStepCount: number;
  readonly results: readonly CompiledStepResult[];
  readonly durationMs: number;
}

export interface CompileTraceOptions {
  /** Takes a recording whose signer was not named. Anyone can have signed it. */
  readonly allowUnpinnedKey?: boolean;
  /**
   * Recorded values to replace, by name: each one, in typed text and in URL paths and queries, becomes
   * `{{name}}`, and `run({ params })` gives the new value.
   */
  readonly params?: Readonly<Record<string, string>>;
}

export interface CompiledWorkflow {
  readonly traceId: string;
  readonly traceSha256: string;
  readonly steps: readonly CompiledStep[];
  /** Names that `run` needs a value for. */
  readonly params: readonly string[];
  readonly requiresBrowser: boolean;
  run(options: RunCompiledWorkflowOptions): Promise<CompiledWorkflowResult>;
  /** The same steps as a module. What was recorded appears in it only as data. */
  toTypeScript(options?: { readonly functionName?: string }): string;
}

// Parameters

const URL_FIELDS = new Set([
  "url",
  "expectedFinalUrl",
  "expectedUrlAfter",
  "pathname",
  "path",
  "urlContains",
]);
const TEXT_FIELDS = new Set(["value", "text"]);

/** Changes a step's typed text, and its URLs from the path on: a parameter must never pick the site. */
function mapFields<T>(step: T, change: (text: string, isUrl: boolean) => string): T {
  return JSON.parse(JSON.stringify(step), (field, value) => {
    if (typeof value !== "string") return value;
    if (TEXT_FIELDS.has(field)) return change(value, false);
    if (!URL_FIELDS.has(field)) return value;
    const [site = ""] = /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*/i.exec(value) ?? [];
    return site + change(value.slice(site.length), true);
  });
}

function parameterize(step: CompiledStep, params: Readonly<Record<string, string>>): CompiledStep {
  // Longest first, so that "new york city" is not taken for "new york".
  const bindings = Object.entries(params).sort(([, a], [, b]) => b.length - a.length);
  return mapFields(step, (text, isUrl) => {
    let out = text;
    for (const [name, value] of bindings) {
      const plus = new URLSearchParams({ v: value }).toString().slice(2);
      const forms = isUrl ? [encodeURIComponent(value), plus, encodeURI(value)] : [value];
      for (const form of forms) out = out.replaceAll(form, `{{${name}}}`);
    }
    return out;
  });
}

/** The step with every `{{name}}` filled in. */
export const bindParams = <T>(step: T, params: Readonly<Record<string, string>>): T =>
  mapFields(step, (text, isUrl) =>
    text.replace(PLACEHOLDER, (_, name: string) => {
      const value = params[name];
      if (typeof value !== "string") throw new TypeError(`missing workflow param "${name}"`);
      return isUrl ? encodeURIComponent(value) : value;
    }),
  );

export const paramNames = (steps: readonly CompiledStep[]): string[] =>
  [...new Set(Array.from(JSON.stringify(steps).matchAll(PLACEHOLDER), ([, name = ""]) => name))].sort();

// Compiling

/** Without credentials; whatever else was redacted cannot be asked for again. */
function replayableUrl(url: string, seq: number): string {
  const stripped = scrubTraceUrl(url, "strip");
  if (REDACTED.test(stripped))
    throw new TraceCompileError("redacted_value", `seq ${seq}: a recorded URL was redacted`);
  return stripped;
}

function compileAction(entry: TraceActionEntry): CompiledStep {
  const { seq, targetDescriptor, toDescriptor, requestMatched: matched } = entry;
  const { snapshotId: _, ...step } = entry.step as Record<string, unknown> & { op: string };
  const fail = (code: TraceCompileErrorCode, detail: string) =>
    new TraceCompileError(code, `seq ${seq} (${step.op}): ${detail}`);
  if (step.op === "eval") throw fail("unsupported_step", "page code does not run the same way twice");
  if (typeof step.url === "string") step.url = replayableUrl(step.url, seq);
  const typed = step.op === "fill" ? "value" : "text";
  const secret = /^\[REDACTED:([^\]]+)\]$/.exec(String(step[typed]))?.[1];
  if (secret) {
    delete step[typed];
    step.secret = secret;
  }
  const { expect } = step;
  const wanted = isPlainObject(expect) && isPlainObject(expect.request) ? expect.request : undefined;
  const pattern = /^\/(.+)\/([dgimsuvy]*)$/.exec(String(wanted?.path));
  if (wanted && pattern) {
    const [, pathPattern, pathFlags] = pattern;
    step.expect = { ...(expect as object), request: { ...wanted, path: undefined, pathPattern, pathFlags } };
  }
  if (REDACTED.test(JSON.stringify([step, targetDescriptor, toDescriptor])))
    throw fail("redacted_value", "a recorded value was redacted; record it as a `secret` step");
  for (const [target, descriptor] of [
    [step.target, targetDescriptor],
    [step.to, toDescriptor],
  ])
    if (!descriptor && POSITIONAL_REF.test(String(target)))
      throw fail("ungrounded_ref", `${target} was never seen in a snapshot; record one first`);
  const asked = matched && new URL(matched.url);
  return {
    kind: "browser_action",
    seq,
    step: step as unknown as ActionStep,
    targetDescriptor,
    toDescriptor,
    expectedUrlAfter: replayableUrl(entry.urlAfter, seq),
    expectedRequest: asked && {
      method: matched.method,
      origin: asked.origin,
      pathname: asked.pathname,
      status: matched.status,
    },
  };
}

/** A whole JSON answer to a GET is asked for again directly, when its URL has nothing in it that was redacted. */
function compileHttp({ seq, url, status, credentialed, ...entry }: TraceHttpEntry): CompiledStep[] {
  const { responseBody, responseBodyTruncated } = entry;
  const isWhole = status >= 200 && status < 300 && responseBody !== undefined && !responseBodyTruncated;
  if (!isWhole || scrubTraceUrl(url) !== url || REDACTED.test(url)) return [];
  const expectedSchema = inferJsonSchema(responseBody);
  if (REDACTED.test(JSON.stringify(expectedSchema))) return [];
  const step = {
    kind: "http_replay",
    seq,
    method: "GET",
    url,
    expectedStatus: status,
    expectedSchema,
  } as const;
  return [credentialed ? { ...step, credentialed } : step];
}

function compileEntry(entry: TraceEntry): CompiledStep[] {
  if (entry.kind === "http") return compileHttp(entry);
  if (entry.kind === "action") return entry.effect === "refused" ? [] : [compileAction(entry)];
  if (entry.kind !== "navigate") return [];
  const { seq, url, finalUrl } = entry;
  const expectedFinalUrl = replayableUrl(finalUrl, seq);
  return [{ kind: "navigate", seq, url: replayableUrl(url, seq), expectedFinalUrl }];
}

/** As JavaScript, where these two characters end a line even inside a string for some parsers. */
const asCode = (value: unknown, indent?: number) =>
  JSON.stringify(value, null, indent).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

/** Makes a recording runnable: one that `stop()` returned, or a file opened with its signer's key. */
export function compileTrace(
  trace: VerifiedTrace | SignedTrace,
  { allowUnpinnedKey = false, params = {} }: CompileTraceOptions = {},
): CompiledWorkflow {
  const key = "ndjson" in trace && isKnownTrace(trace) ? trace.publicKeyPem : undefined;
  const { header, entries, sha256, keyPinned } =
    "ndjson" in trace ? parseAndVerifyTrace(trace.ndjson, key) : trace;
  const { traceId } = header;
  const fail = (code: TraceCompileErrorCode, detail: string) =>
    new TraceCompileError(code, `trace ${JSON.stringify(traceId)} ${detail}`);
  if (!keyPinned && !allowUnpinnedKey)
    throw fail(
      "unpinned_trace_key",
      "was not verified against a pinned key: pass the signer's public key, or allow an unpinned one",
    );
  const cut = entries.find((entry) => entry.kind === "gap" && entry.reason === "size_limit");
  if (cut?.kind === "gap")
    throw fail("incomplete_trace", `reached its size limit and is missing its last ${cut.dropped} entries`);
  for (const [name, value] of Object.entries(params))
    if (!PARAM_NAME.test(name) || !value)
      throw new TraceCompileError("invalid_param", `${JSON.stringify(name)} needs a plain name and a value`);
  const steps = entries.flatMap(compileEntry).map((step) => parameterize(step, params));
  if (steps.length === 0) throw fail("empty_workflow", "has no executable steps");
  return {
    traceId,
    traceSha256: sha256,
    steps,
    params: paramNames(steps),
    requiresBrowser: steps.some(({ kind }) => kind !== "http_replay"),
    run: (options) => runCompiledWorkflow({ traceId, steps }, options),
    toTypeScript: ({ functionName = "runCompiledTrace" } = {}) => {
      if (!/^[A-Za-z_$][\w$]{0,63}$/.test(functionName))
        throw new TraceCompileError("invalid_function_name", JSON.stringify(functionName));
      return `// Generated by compileTrace(). Deterministic replay with no LLM calls; secrets are vault names.
import {
  type CompiledStep,
  type CompiledWorkflowResult,
  type RunCompiledWorkflowOptions,
  runCompiledWorkflow,
} from ${asCode("@belljar/sdk")};

export const TRACE_ID: string = ${asCode(traceId)};
export const TRACE_SHA256: string = ${asCode(sha256)};
export const STEPS: readonly CompiledStep[] = ${asCode(steps, 2)};

export function ${functionName}(options: RunCompiledWorkflowOptions): Promise<CompiledWorkflowResult> {
  return runCompiledWorkflow({ traceId: TRACE_ID, steps: STEPS }, options);
}
`;
    },
  };
}

// Running

const isSameUrl = (expected: string, actual: string) =>
  scrubTraceUrl(expected, "strip") === scrubTraceUrl(actual, "strip");

type StepOf<Kind> = Extract<CompiledStep, { kind: Kind }>;
type Fail = (difference: Difference) => Error;

/** Asks for a recorded JSON answer again. Another status or shape than it had is a failure. */
export async function replayGet(
  {
    url,
    expectedStatus,
    expectedSchema,
  }: Pick<StepOf<"http_replay">, "url" | "expectedStatus" | "expectedSchema">,
  options: Omit<RequestOptions, "headers">,
  fail: Fail,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const headers = { accept: "application/json" };
  const reply = await request(url, { ...options, headers }).catch((error: unknown) => {
    throw asRefusal(url, error);
  });
  const { status } = reply;
  if (status !== expectedStatus)
    throw fail({ kind: "http_status_drift", expectedStatus, actualStatus: status });
  let body: unknown;
  try {
    body = JSON.parse(reply.body.toString());
  } catch {
    throw fail({ kind: "schema_drift", diffs: ["$: the answer is not JSON"] });
  }
  const diffs = jsonDifferences(expectedSchema, body);
  if (diffs.length > 0) throw fail({ kind: "schema_drift", diffs });
  return { status, body };
}

async function replayHttp(
  step: StepOf<"http_replay">,
  { session, egressPolicy, includeSessionCookies, cookieOrigins = [], signal }: RunCompiledWorkflowOptions,
  fail: Fail,
): Promise<CompiledStepResult> {
  const { origin } = new URL(step.url);
  const isTrusted =
    includeSessionCookies && cookieOrigins.some((entry) => URL.parse(entry)?.origin === origin);
  const cookie = isTrusted ? await session?.cookieHeader?.(step.url) : undefined;
  if (step.credentialed && !cookie)
    throw fail({
      kind: "action_refused",
      reason: "session_cookies_required",
      detail: `${origin} was recorded with credentials; pass includeSessionCookies and list it in cookieOrigins`,
    });
  const reply = await replayGet(
    step,
    {
      policy: egressPolicy,
      cookiesFor: (url) => (url.origin === origin ? cookie : undefined),
      maxBytes: MAX_REPLAY_BYTES,
      timeoutMs: REPLAY_TIMEOUT_MS,
      signal,
    },
    fail,
  );
  return { kind: "http_replay", seq: step.seq, ...reply };
}

/** The caller does not get to see these pages, so no later one is told as a difference to them. */
const UNSEEN = { diff: false, resetDiff: true };

async function replayAction(
  {
    seq,
    step,
    targetDescriptor,
    toDescriptor,
    expectedUrlAfter,
    expectedRequest: expected,
  }: StepOf<"browser_action">,
  session: CompiledWorkflowSession,
  signal: AbortSignal | undefined,
  fail: Fail,
): Promise<CompiledStepResult> {
  let action = step;
  const named = Object.entries({ target: targetDescriptor, to: toDescriptor });
  const page = named.some(([, descriptor]) => descriptor) ? await session.snapshot(UNSEEN) : undefined;
  for (const [field, descriptor] of named) {
    if (!page || !descriptor) continue;
    const { role, name = "" } = descriptor;
    // "Delete" must not find "Delete all".
    const [hit, ...others] = page.findAll({ role, name, exact: true, caseSensitive: true });
    const matches = hit ? 1 + others.length : 0;
    if (!hit || others.length) throw fail({ kind: "target_drift", descriptor, matches });
    action = { ...action, [field]: hit.ref, snapshotId: page.snapshotId } as ActionStep;
  }
  const receipt = await session
    .act(action, { signal, throwOnRefusal: false })
    .catch((error: Error & { reason?: unknown }) => {
      if (typeof error.reason !== "string") throw error;
      throw fail({ kind: "action_refused", reason: error.reason, detail: error.message });
    });
  const { ok, effect, url, evidence, value, error: detail } = receipt;
  if (!ok || effect === "refused")
    throw fail({ kind: "action_refused", reason: evidence.reason ?? effect, detail });
  if (expectedUrlAfter !== undefined && !isSameUrl(expectedUrlAfter, url))
    throw fail({ kind: "url_mismatch", expected: expectedUrlAfter, actual: url });
  if (expected) {
    const actual = evidence.requestMatched;
    if (!actual) throw fail({ kind: "missing_request_evidence", expected });
    const asked = URL.parse(actual.url);
    const isSame =
      asked?.origin === new URL(expected.origin).origin &&
      asked.pathname === expected.pathname &&
      actual.method.toUpperCase() === expected.method.toUpperCase();
    if (!isSame) throw fail({ kind: "request_drift", expected, actual });
    const { status: expectedStatus } = expected;
    if (actual.status !== expectedStatus)
      throw fail({ kind: "http_status_drift", expectedStatus, actualStatus: actual.status });
  }
  return { kind: "browser_action", seq, effect, url, value };
}

/** Runs the steps in order. The first thing that is not as it was recorded ends the run. */
export async function runCompiledWorkflow(
  { traceId, steps }: Pick<CompiledWorkflow, "traceId" | "steps">,
  options: RunCompiledWorkflowOptions,
): Promise<CompiledWorkflowResult> {
  const { session, signal, params = {}, forbidSecrets } = options;
  const failAt =
    (stepIndex: number, step: CompiledStep): Fail =>
    (difference) =>
      new CompiledWorkflowDriftError({ ...difference, stepIndex, step });
  // Everything that can be known before the first step is, so that nothing is left half done over it.
  const bound = steps.map((step) => bindParams(step, params));
  for (const [index, step] of bound.entries()) {
    if (step.kind !== "http_replay" && !session)
      throw new TypeError("This compiled workflow has browser steps; pass `session`.");
    if (forbidSecrets && step.kind === "browser_action" && "secret" in step.step)
      throw failAt(
        index,
        step,
      )({
        kind: "action_refused",
        reason: "secret_replay_forbidden",
        detail: `step ${index} (${step.step.op}) fills secret ${JSON.stringify(step.step.secret)}`,
      });
  }
  const startedAtMs = performance.now();
  const results: CompiledStepResult[] = [];
  for (const [index, step] of bound.entries()) {
    signal?.throwIfAborted();
    const fail = failAt(index, step);
    if (step.kind === "http_replay") results.push(await replayHttp(step, options, fail));
    else if (step.kind === "browser_action" && session)
      results.push(await replayAction(step, session, signal, fail));
    else if (step.kind === "navigate" && session) {
      const { seq, url, expectedFinalUrl: expected } = step;
      const { finalUrl } = await session.goto(url, { signal });
      if (expected !== undefined && !isSameUrl(expected, finalUrl))
        throw fail({ kind: "url_mismatch", expected, actual: finalUrl });
      results.push({ kind: "navigate", seq, finalUrl });
    }
  }
  const httpReplayCount = results.filter(({ kind }) => kind === "http_replay").length;
  return {
    ok: true,
    traceId,
    stepsExecuted: results.length,
    httpReplayCount,
    results,
    browserStepCount: results.length - httpReplayCount,
    durationMs: Math.max(1, Math.round(performance.now() - startedAtMs)),
  };
}
