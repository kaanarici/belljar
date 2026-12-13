// SPDX-License-Identifier: Apache-2.0

import type {
  ActionEffect,
  ActionEvidence,
  ActionStep,
  EgressPolicy,
  ExportedApiEndpoint,
  ObservedActionRequest,
  PageSnapshot,
} from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";
import { replayApiEndpoint } from "./api-exporter.ts";
import {
  type JsonValue,
  scrubTraceUrl,
  type TraceActionEntry,
  type TraceEntry,
  type TraceHttpEntry,
  type TraceTargetDescriptor,
  type VerifiedTrace,
} from "./trace.ts";

/** Structural schema of a recorded JSON body. Extra object keys are allowed; missing keys and kind changes are drift. */
export type JsonShapeDescriptor =
  | { readonly type: "null" | "boolean" | "number" | "string" | "unknown" }
  | { readonly type: "array"; readonly items: JsonShapeDescriptor }
  | { readonly type: "object"; readonly properties: Readonly<Record<string, JsonShapeDescriptor>> };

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
      /** Compared after stripping credential params on both sides. */
      readonly expectedFinalUrl?: string;
    }
  | {
      readonly kind: "browser_action";
      readonly seq: number;
      readonly step: ActionStep;
      /** When set, the target is re-found by role and exact name on a fresh snapshot; `step.target` is never used blindly. */
      readonly targetDescriptor?: TraceTargetDescriptor;
      readonly expectedUrlAfter?: string;
      readonly expectedRequest?: ExpectedActionRequest;
      /** Skipped cleanly (no drift) when its target is absent at replay, e.g. a cookie banner. */
      readonly optional?: true;
    }
  | {
      readonly kind: "http_replay";
      readonly seq: number;
      readonly method: "GET";
      readonly url: string;
      readonly expectedStatus: number;
      readonly expectedSchema: JsonShapeDescriptor;
      /** Recorded with the page's credentials; replays only with `includeSessionCookies` for its origin. */
      readonly credentialed?: true;
    };

export type CompiledWorkflowDrift = {
  readonly stepIndex: number;
  readonly step: CompiledStep;
  /**
   * True when re-running the step cannot repeat a remote write: nothing was dispatched, or the step is
   * read-only (navigation, HTTP GET replay, scroll/wait/extract, or a click/press proven to issue a GET).
   * `retry` on a non-retryable drift aborts instead.
   */
  readonly retryable: boolean;
} & (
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
  /** Elements with the recorded role and exact name on the fresh snapshot (0 = gone, >1 = ambiguous). */
  | { readonly kind: "target_drift"; readonly descriptor: TraceTargetDescriptor; readonly matches: number }
);

export type DriftDecision =
  | { readonly action: "abort" }
  | { readonly action: "skip" }
  /** Honoured only when `drift.retryable`; otherwise the workflow aborts. */
  | { readonly action: "retry" }
  | { readonly action: "override"; readonly value: unknown };

export type CompiledStepResult =
  | { readonly kind: "navigate"; readonly seq: number; readonly finalUrl: string }
  | {
      readonly kind: "browser_action";
      readonly seq: number;
      readonly effect: ActionEffect;
      readonly url: string;
      readonly value?: unknown;
    }
  | { readonly kind: "http_replay"; readonly seq: number; readonly status: number; readonly body: unknown }
  | { readonly kind: "skipped"; readonly seq: number; readonly drift: CompiledWorkflowDrift }
  | {
      readonly kind: "overridden";
      readonly seq: number;
      readonly drift: CompiledWorkflowDrift;
      readonly value: unknown;
    };

/** The slice of a browser session a compiled workflow drives; runtime and SDK sessions both fit. */
export interface CompiledWorkflowSession {
  goto(url: string, options?: { signal?: AbortSignal }): Promise<{ readonly finalUrl: string }>;
  act(
    step: ActionStep,
    options?: { signal?: AbortSignal },
  ): Promise<{
    readonly ok: boolean;
    readonly effect: ActionEffect;
    readonly url: string;
    readonly evidence: ActionEvidence;
    readonly value?: unknown;
    readonly error?: string;
  }>;
  /** Required for steps with a semantic target: each such step re-finds its element on a fresh snapshot. */
  snapshot?(): Promise<Pick<PageSnapshot, "snapshotId" | "findAll">>;
  /** The live session's `Cookie` header for `url`; required only for `includeSessionCookies`. */
  cookieHeader?(url: string): Promise<string | undefined>;
}

export interface RunCompiledWorkflowOptions {
  /** Required only when the workflow has browser steps. */
  readonly session?: CompiledWorkflowSession;
  /** Applied to every `http_replay` request and redirect hop (SSRF and DNS pinning). */
  readonly egressPolicy: EgressPolicy;
  /** Resolves drift; without it every drift throws `CompiledWorkflowDriftError`. */
  readonly onDrift?: (drift: CompiledWorkflowDrift) => DriftDecision | Promise<DriftDecision>;
  readonly signal?: AbortSignal;
  /** Values for the workflow's `{{name}}` placeholders; every placeholder must be given. URL slots are percent-encoded. */
  readonly params?: Readonly<Record<string, string>>;
  /**
   * Attach the live session's cookies to `http_replay` GETs whose origin is in `cookieOrigins`. Other origins
   * replay anonymously, and a step recorded with credentials refuses to replay without them.
   */
  readonly includeSessionCookies?: boolean;
  /** Exact origins (`https://app.example.com`) whose replays may carry session cookies. */
  readonly cookieOrigins?: readonly string[];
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
  /** `"skip"` (default) drops refused actions; `"fail"` refuses to compile a trace that has any. */
  readonly refusedActions?: "skip" | "fail";
  /** Compile a trace verified only against its own embedded key. Off by default: anyone can self-sign. */
  readonly allowUnpinnedKey?: boolean;
  /** Replay bare `@eN` refs that have no recorded role/name by position. Off by default: it can hit the wrong element. */
  readonly allowPositionalRefs?: boolean;
  /**
   * Binds recorded literals to named parameters: each occurrence in `fill`/`type` text and in URL paths and
   * queries (never origins) becomes `{{name}}`, supplied again through `RunCompiledWorkflowOptions.params`.
   */
  readonly params?: Readonly<Record<string, string>>;
  /** Trace `seq`s of browser steps to skip cleanly when their target is absent at replay. */
  readonly optionalSeqs?: readonly number[];
}

export interface CompiledWorkflow {
  readonly traceId: string;
  readonly traceSha256: string;
  readonly steps: readonly CompiledStep[];
  /** `{{name}}` placeholders the steps use, sorted; `run` needs a value for each. */
  readonly params: readonly string[];
  readonly requiresBrowser: boolean;
  run(options: RunCompiledWorkflowOptions): Promise<CompiledWorkflowResult>;
  /** A typed module whose function calls the SDK's `runCompiledWorkflow`; trace strings appear only as JSON data. */
  toTypeScript(options?: { readonly functionName?: string }): string;
}

export type TraceCompileErrorCode =
  | "refused_action"
  | "unsupported_step"
  | "redacted_value"
  | "empty_workflow"
  | "unpinned_trace_key"
  | "ungrounded_ref"
  | "invalid_function_name"
  | "invalid_param";

export class TraceCompileError extends BelljarError {
  readonly code: TraceCompileErrorCode;
  constructor(code: TraceCompileErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "TraceCompileError";
    this.code = code;
  }
}

export class CompiledWorkflowDriftError extends BelljarError {
  readonly code = "COMPILED_WORKFLOW_DRIFT" as const;
  readonly drift: CompiledWorkflowDrift;
  constructor(drift: CompiledWorkflowDrift) {
    super(`Compiled workflow drift (${drift.kind}) at step ${drift.stepIndex} (trace seq ${drift.step.seq})`);
    this.name = "CompiledWorkflowDriftError";
    this.drift = drift;
  }
}

const compileFail = (code: TraceCompileErrorCode, detail: string) => new TraceCompileError(code, detail);

const MAX_SHAPE_DEPTH = 8;
const MAX_SHAPE_DIFFS = 20;
const MAX_DRIFT_RETRIES = 2;
/** Vault and URL redaction markers, raw or percent-encoded by `redactUrl`. */
const REDACTION_MARK = /\[REDACTED|%5BREDACTED/i;
const EXACT_REDACTION = /^\[REDACTED:([^\]]+)\]$/;
const REGEX_LITERAL = /^\/(.+)\/([dgimsuvy]*)$/;
const POSITIONAL_REF = /^@e\d+$/;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
/** Reserved words plus the names the emitted module itself declares or imports. */
const UNUSABLE_NAMES = new Set(
  (
    "await break case catch class const continue debugger default delete do else enum export extends false " +
    "finally for function if implements import in instanceof interface let new null package private " +
    "protected public return static super switch this throw true try typeof var void while with yield " +
    "arguments eval undefined NaN Infinity TRACE_ID TRACE_SHA256 STEPS CompiledStep CompiledWorkflowResult " +
    "RunCompiledWorkflowOptions runCompiledWorkflow"
  ).split(" "),
);
const UNKNOWN_SHAPE: JsonShapeDescriptor = { type: "unknown" };
const ABORT: DriftDecision = { action: "abort" };
/** Emitted modules import the SDK; runtime itself never does. */
const SDK_MODULE = "@belljar/sdk";
/** Refusals raised before anything was dispatched to the page, so re-running cannot repeat a write. */
const PRE_DISPATCH_REFUSALS = new Set(
  (
    "stale_snapshot ambiguous_ref node_detached target_not_found target_disabled target_invisible " +
    "target_unstable target_occluded human_activity_yield unsupported_op hook_denied controller_busy " +
    "secret_origin_refused upload_path_refused"
  ).split(" "),
);
const READ_ONLY_METHODS = new Set(["GET", "HEAD"]);
/** Ops that only read, or set state to an absolute value, when no non-GET request is proven. */
const IDEMPOTENT_OPS = new Set<string>(["goto", "hover", "fill", "select", "scroll", "waitFor", "extract"]);
/** Refusals and drifts that mean "the element is not there", which an optional step skips. */
const ABSENT_REFUSALS = new Set<string>(["target_not_found", "target_invisible", "node_detached"]);
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PLACEHOLDER = /\{\{([A-Za-z_][A-Za-z0-9_]{0,63})\}\}/g;

/** Fields each op needs; `eval` is never compiled because arbitrary page code is not a deterministic step. */
const STEP_FIELDS = new Map<string, readonly string[]>([
  ["goto", ["url"]],
  ["press", ["key"]],
  ["select", ["target", "value"]],
  ...["click", "hover", "upload", "fill", "type"].map((op) => [op, ["target"]] as const),
  ...["back", "forward", "scroll", "waitFor", "extract"].map((op) => [op, []] as const),
]);

type ValueKind = "null" | "boolean" | "number" | "string" | "array" | "object" | "other";

function kindOf(value: unknown): ValueKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  return t === "boolean" || t === "number" || t === "string" || t === "object" ? t : "other";
}

const isRecord = (value: unknown): value is Record<string, unknown> => kindOf(value) === "object";

export function inferJsonShape(value: JsonValue, depth = 0): JsonShapeDescriptor {
  if (depth >= MAX_SHAPE_DEPTH) return UNKNOWN_SHAPE;
  // A recorded null says nothing about the field's real type (`next: null` becomes a cursor later).
  if (value === null) return UNKNOWN_SHAPE;
  if (Array.isArray(value)) {
    const shapes = value.map((item) => inferJsonShape(item, depth + 1));
    const [first, ...rest] = shapes;
    return { type: "array", items: first ? rest.reduce(mergeShapes, first) : UNKNOWN_SHAPE };
  }
  if (typeof value === "object") {
    const properties: Record<string, JsonShapeDescriptor> = {};
    for (const [key, child] of Object.entries(value)) properties[key] = inferJsonShape(child, depth + 1);
    return { type: "object", properties };
  }
  if (typeof value === "string") return { type: "string" };
  return typeof value === "number" ? { type: "number" } : { type: "boolean" };
}

function mergeShapes(a: JsonShapeDescriptor, b: JsonShapeDescriptor): JsonShapeDescriptor {
  if (a.type === "array" && b.type === "array")
    return { type: "array", items: mergeShapes(a.items, b.items) };
  if (a.type === "object" && b.type === "object") {
    const properties: Record<string, JsonShapeDescriptor> = {};
    for (const [key, shape] of Object.entries(a.properties)) {
      const other = b.properties[key];
      if (other) properties[key] = mergeShapes(shape, other);
    }
    return { type: "object", properties };
  }
  return a.type === b.type ? a : UNKNOWN_SHAPE;
}

/** Human-readable differences between `value` and `shape`; empty when the value conforms. */
export function diffJsonShape(shape: JsonShapeDescriptor, value: unknown, path = "$"): string[] {
  const diffs: string[] = [];
  const walk = (s: JsonShapeDescriptor, v: unknown, at: string): void => {
    if (diffs.length >= MAX_SHAPE_DIFFS || s.type === "unknown") return;
    const actual = kindOf(v);
    if (s.type === "array") {
      if (!Array.isArray(v)) diffs.push(`${at}: expected array, got ${actual}`);
      else for (const [i, item] of v.entries()) walk(s.items, item, `${at}[${i}]`);
    } else if (s.type === "object") {
      if (!isRecord(v)) diffs.push(`${at}: expected object, got ${actual}`);
      else
        for (const [key, child] of Object.entries(s.properties)) {
          if (Object.hasOwn(v, key)) walk(child, v[key], `${at}.${key}`);
          else diffs.push(`${at}.${key}: missing`);
        }
    } else if (actual !== s.type) {
      diffs.push(`${at}: expected ${s.type}, got ${actual}`);
    }
  };
  walk(shape, value, path);
  return diffs;
}

/** A replayable target: a ref or selector, a point, or a role/name query. */
function isTargetValue(value: unknown): boolean {
  return (
    typeof value === "string" ||
    (isRecord(value) &&
      ((typeof value.x === "number" && typeof value.y === "number") ||
        typeof value.role === "string" ||
        typeof value.name === "string"))
  );
}

function isActionStep(value: unknown): value is ActionStep {
  if (!isRecord(value) || typeof value.op !== "string") return false;
  const fields = STEP_FIELDS.get(value.op);
  if (!fields?.every((f) => (f === "target" ? isTargetValue(value[f]) : typeof value[f] === "string")))
    return false;
  if (
    value.op === "upload" &&
    !(Array.isArray(value.files) && value.files.every((f) => typeof f === "string"))
  )
    return false;
  const literal = value.op === "fill" ? "value" : value.op === "type" ? "text" : undefined;
  return literal === undefined || (typeof value[literal] === "string") !== (typeof value.secret === "string");
}

function compileActionStep(entry: TraceActionEntry): ActionStep {
  const where = `seq ${entry.seq} (${entry.step.op})`;
  if (entry.step.op === "eval") throw compileFail("unsupported_step", `${where}: eval is not compiled`);
  const step: Record<string, JsonValue> = Object.fromEntries(
    Object.entries(entry.step).filter(([key]) => key !== "snapshotId"),
  );
  if (step.op === "goto" && typeof step.url === "string") step.url = scrubTraceUrl(step.url, "strip");

  const literal = step.op === "fill" ? "value" : step.op === "type" ? "text" : undefined;
  const vaulted = literal === undefined ? undefined : EXACT_REDACTION.exec(String(step[literal]))?.[1];
  if (literal !== undefined && vaulted !== undefined) {
    delete step[literal];
    step.secret = vaulted;
  }

  const expectation = step.expect;
  const request = isRecord(expectation) ? expectation.request : undefined;
  const pattern =
    isRecord(request) && typeof request.path === "string" ? REGEX_LITERAL.exec(request.path) : null;
  if (isRecord(expectation) && isRecord(request) && pattern) {
    const { path: _path, ...rest } = request;
    step.expect = {
      ...expectation,
      request: { ...rest, pathPattern: pattern[1] ?? "", pathFlags: pattern[2] ?? "" },
    };
  }

  if (REDACTION_MARK.test(JSON.stringify([step, entry.targetDescriptor ?? null])))
    throw compileFail(
      "redacted_value",
      `${where}: a recorded value was redacted; re-record it as a vault \`secret\` step`,
    );
  if (!isActionStep(step)) throw compileFail("unsupported_step", `${where}: not a replayable step`);
  return step;
}

function expectedRequest(observed: ObservedActionRequest): ExpectedActionRequest {
  const url = new URL(observed.url);
  return { method: observed.method, origin: url.origin, pathname: url.pathname, status: observed.status };
}

/** Read-only, untruncated 2xx JSON GETs graduate to direct HTTP; replay never carries cookies or credentials. */
function compileHttp(entry: TraceHttpEntry): CompiledStep | undefined {
  const ok =
    entry.method === "GET" &&
    entry.status >= 200 &&
    entry.status < 300 &&
    /json/i.test(entry.contentType ?? "") &&
    entry.responseBody !== undefined &&
    entry.responseBodyTruncated !== true &&
    /^https?:\/\//.test(entry.url) &&
    scrubTraceUrl(entry.url) === entry.url &&
    !REDACTION_MARK.test(entry.url);
  if (!ok || entry.responseBody === undefined) return undefined;
  return {
    kind: "http_replay",
    seq: entry.seq,
    method: "GET",
    url: entry.url,
    expectedStatus: entry.status,
    expectedSchema: inferJsonShape(entry.responseBody),
    ...(entry.credentialed ? { credentialed: true as const } : {}),
  };
}

/** Credential params are stripped; any other redacted text left in a URL cannot be replayed. */
function replayableUrl(url: string, seq: number): string {
  const stripped = scrubTraceUrl(url, "strip");
  if (REDACTION_MARK.test(stripped))
    throw compileFail("redacted_value", `seq ${seq}: a recorded URL was redacted`);
  return stripped;
}

function compileEntry(entry: TraceEntry, options: CompileTraceOptions): CompiledStep | undefined {
  if (entry.kind === "snapshot") return undefined;
  if (entry.kind === "http") return compileHttp(entry);
  if (entry.kind === "navigate") {
    return {
      kind: "navigate",
      seq: entry.seq,
      url: replayableUrl(entry.url, entry.seq),
      expectedFinalUrl: replayableUrl(entry.finalUrl, entry.seq),
    };
  }
  if (entry.effect === "refused") {
    if (options.refusedActions !== "fail") return undefined;
    throw compileFail(
      "refused_action",
      `seq ${entry.seq} (${entry.step.op}) was refused: ${entry.refusalReason ?? "unknown"}`,
    );
  }
  const step = compileActionStep(entry);
  const target = "target" in step ? step.target : undefined;
  const descriptor = target === undefined ? undefined : entry.targetDescriptor;
  if (
    typeof target === "string" &&
    POSITIONAL_REF.test(target) &&
    !descriptor &&
    !options.allowPositionalRefs
  )
    throw compileFail(
      "ungrounded_ref",
      `seq ${entry.seq} (${step.op}) targets ${target} with no recorded role/name; record a snapshot first`,
    );
  const matched = entry.requestMatched;
  return {
    kind: "browser_action",
    seq: entry.seq,
    step,
    ...(descriptor ? { targetDescriptor: descriptor } : {}),
    expectedUrlAfter: replayableUrl(entry.urlAfter, entry.seq),
    ...(matched ? { expectedRequest: expectedRequest(matched) } : {}),
  };
}

/** Compiles a verified trace into a zero-LLM workflow of navigations, browser steps, and direct HTTP replays. */
export function compileTrace(trace: VerifiedTrace, options: CompileTraceOptions = {}): CompiledWorkflow {
  const { traceId } = trace.header;
  if (!trace.keyPinned && !options.allowUnpinnedKey)
    throw compileFail(
      "unpinned_trace_key",
      `trace ${JSON.stringify(traceId)} was not verified against a pinned key; pass the signer's public key to parseAndVerifyTrace`,
    );
  const bindings = validateParamBindings(options.params);
  const optional = new Set(options.optionalSeqs ?? []);
  const steps = trace.entries.flatMap((entry) => {
    const step = compileEntry(entry, options);
    if (!step) return [];
    const marked = optional.delete(step.seq) ? markOptional(step) : step;
    return [bindings.length > 0 ? parameterizeStep(marked, bindings) : marked];
  });
  if (optional.size > 0)
    throw compileFail(
      "unsupported_step",
      `optionalSeqs ${[...optional].join(", ")} name no compiled browser step`,
    );
  if (steps.length === 0)
    throw compileFail("empty_workflow", `trace ${JSON.stringify(traceId)} has no executable steps`);
  const workflow: CompiledWorkflow = {
    traceId,
    traceSha256: trace.sha256,
    steps,
    params: workflowParams(steps),
    requiresBrowser: steps.some((step) => step.kind !== "http_replay"),
    run: (runOptions) => runCompiledWorkflow(workflow, runOptions),
    toTypeScript: (emitOptions) => emitTypeScript(workflow, emitOptions?.functionName ?? "runCompiledTrace"),
  };
  return workflow;
}

type ParamBinding = { readonly name: string; readonly literal: string };

function validateParamBindings(params: CompileTraceOptions["params"]): ParamBinding[] {
  const bindings = Object.entries(params ?? {}).map(([name, literal]) => {
    if (!PARAM_NAME.test(name))
      throw compileFail("invalid_param", `not a usable param name: ${jsLiteral(name)}`);
    if (typeof literal !== "string" || literal.length === 0)
      throw compileFail("invalid_param", `param ${name} needs a non-empty recorded value`);
    return { name, literal };
  });
  // Longest literal first, so "new york city" binds before "new york".
  return bindings.sort((a, b) => b.literal.length - a.literal.length);
}

function markOptional(step: CompiledStep): CompiledStep {
  if (step.kind !== "browser_action" || !("target" in step.step))
    throw compileFail(
      "unsupported_step",
      `seq ${step.seq} cannot be optional: only targeted browser steps can`,
    );
  return { ...step, optional: true };
}

/** Splits an absolute URL into its origin prefix (never parameterized) and the rest. */
function splitOrigin(url: string): [string, string] {
  const schemeEnd = url.indexOf("//");
  const pathStart = schemeEnd === -1 ? -1 : url.slice(schemeEnd + 2).search(/[/?#]/);
  if (pathStart === -1) return [url, ""];
  const cut = schemeEnd + 2 + pathStart;
  return [url.slice(0, cut), url.slice(cut)];
}

function parameterizePath(rest: string, bindings: readonly ParamBinding[]): string {
  let out = rest;
  for (const { name, literal } of bindings)
    for (const form of new Set([
      encodeURIComponent(literal),
      new URLSearchParams({ v: literal }).toString().slice(2),
      encodeURI(literal),
    ]))
      if (form) out = out.split(form).join(`{{${name}}}`);
  return out;
}

function parameterizeUrl(url: string, bindings: readonly ParamBinding[]): string {
  const [origin, rest] = splitOrigin(url);
  return origin + parameterizePath(rest, bindings);
}

type StrMap = (value: string) => string;
const HAS_ORIGIN = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const PATH_PREFIX = /^[/?#]/;

function withMappedExpect(action: ActionStep, mapUrl: StrMap, mapPath: StrMap): ActionStep {
  if (!("expect" in action) || !action.expect) return action;
  const { request, urlContains, ...rest } = action.expect;
  const nextReq =
    request && typeof request.path === "string" ? { ...request, path: mapPath(request.path) } : request;
  const nextUrl =
    urlContains === undefined
      ? undefined
      : HAS_ORIGIN.test(urlContains)
        ? mapUrl(urlContains)
        : PATH_PREFIX.test(urlContains)
          ? mapPath(urlContains)
          : urlContains;
  return {
    ...action,
    expect: {
      ...rest,
      ...(nextReq && { request: nextReq }),
      ...(nextUrl !== undefined && { urlContains: nextUrl }),
    },
  };
}

function mapStepStrings(step: CompiledStep, mapUrl: StrMap, mapText: StrMap, mapPath: StrMap): CompiledStep {
  if (step.kind === "http_replay") return { ...step, url: mapUrl(step.url) };
  if (step.kind === "navigate")
    return {
      ...step,
      url: mapUrl(step.url),
      ...(step.expectedFinalUrl !== undefined ? { expectedFinalUrl: mapUrl(step.expectedFinalUrl) } : {}),
    };
  const a = step.step;
  const baseNext: ActionStep =
    a.op === "goto"
      ? { ...a, url: mapUrl(a.url) }
      : a.op === "fill" && a.value !== undefined
        ? { ...a, value: mapText(a.value) }
        : a.op === "type" && a.text !== undefined
          ? { ...a, text: mapText(a.text) }
          : a;
  const expectedRequest = step.expectedRequest
    ? { ...step.expectedRequest, pathname: mapPath(step.expectedRequest.pathname) }
    : undefined;
  return {
    ...step,
    step: withMappedExpect(baseNext, mapUrl, mapPath),
    ...(step.expectedUrlAfter !== undefined ? { expectedUrlAfter: mapUrl(step.expectedUrlAfter) } : {}),
    ...(expectedRequest !== undefined ? { expectedRequest } : {}),
  };
}

function parameterizeStep(step: CompiledStep, bindings: readonly ParamBinding[]): CompiledStep {
  return mapStepStrings(
    step,
    (u) => parameterizeUrl(u, bindings),
    (t) => bindings.reduce((out, { name, literal }) => out.split(literal).join(`{{${name}}}`), t),
    (p) => parameterizePath(p, bindings),
  );
}

/** Placeholders a step list uses. */
function workflowParams(steps: readonly CompiledStep[]): string[] {
  const names = new Set<string>();
  for (const match of JSON.stringify(steps).matchAll(PLACEHOLDER)) if (match[1]) names.add(match[1]);
  return [...names].sort();
}

function fillPlaceholders(
  template: string,
  params: Readonly<Record<string, string>>,
  encode: boolean,
): string {
  return template.replace(PLACEHOLDER, (_m, name: string) => {
    const value = params[name];
    if (typeof value !== "string") throw new TypeError(`missing workflow param "${name}"`);
    return encode ? encodeURIComponent(value) : value;
  });
}

function fillUrl(template: string, params: Readonly<Record<string, string>>): string {
  const [origin, rest] = splitOrigin(template);
  // A placeholder in the origin could redirect the replay to another host; only paths and queries bind.
  if (origin.includes("{{")) throw new TypeError(`workflow URL has a placeholder in its origin: ${template}`);
  return origin + fillPlaceholders(rest, params, true);
}

/** The step with every `{{name}}` replaced; URL slots are percent-encoded, typed text is literal. */
function bindStep(step: CompiledStep, params: Readonly<Record<string, string>>): CompiledStep {
  if (!JSON.stringify(step).includes("{{")) return step;
  if (step.kind === "browser_action") {
    const exp = "expect" in step.step ? step.step.expect : undefined;
    const u = exp?.urlContains;
    const bare = u && !HAS_ORIGIN.test(u) && !PATH_PREFIX.test(u) ? u : undefined;
    const bad = [step.expectedRequest?.origin, exp?.request?.origin, bare].find((v) => v?.includes("{{"));
    if (bad) throw new TypeError(`workflow URL has a placeholder in its origin: ${bad}`);
  }
  return mapStepStrings(
    step,
    (u) => fillUrl(u, params),
    (t) => fillPlaceholders(t, params, false),
    (p) => fillPlaceholders(p, params, true),
  );
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function normalizeOrigin(raw: string): string | null {
  const url = parseUrl(raw);
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.origin : null;
}

function replayEndpoint(step: Extract<CompiledStep, { kind: "http_replay" }>): ExportedApiEndpoint {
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
function replaySafe(step: CompiledStep, observed?: ObservedActionRequest): boolean {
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
  expected: ExpectedActionRequest,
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
  | { readonly ok: true; readonly result: CompiledStepResult }
  | { readonly ok: false; readonly drift: CompiledWorkflowDrift };

type DriftDetail = CompiledWorkflowDrift extends infer D
  ? D extends CompiledWorkflowDrift
    ? Omit<D, "stepIndex" | "step" | "retryable">
    : never
  : never;

async function executeStep(
  step: CompiledStep,
  stepIndex: number,
  options: RunCompiledWorkflowOptions,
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
    const diffs = diffJsonShape(step.expectedSchema, res.body);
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

  let receipt: Awaited<ReturnType<CompiledWorkflowSession["act"]>>;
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
  workflow: Pick<CompiledWorkflow, "traceId" | "steps">,
  options: RunCompiledWorkflowOptions,
): Promise<CompiledWorkflowResult> {
  if (!options.session && workflow.steps.some((step) => step.kind !== "http_replay"))
    throw new TypeError("This compiled workflow has browser steps; pass `session`.");
  const params = options.params ?? {};
  // Every placeholder is checked before the first step runs, so a missing param never leaves a half-run workflow.
  const bound = workflow.steps.map((step) => bindStep(step, params));
  const started = performance.now();
  const results: CompiledStepResult[] = [];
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
      else throw new CompiledWorkflowDriftError(drift);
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
function isAbsentDrift(drift: CompiledWorkflowDrift): boolean {
  return drift.kind === "target_drift"
    ? drift.matches === 0
    : drift.kind === "action_refused" && ABSENT_REFUSALS.has(drift.reason);
}

/** JSON is a JS expression; escaping U+2028/U+2029 keeps it one line under any parser or editor. */
function jsLiteral(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function emitTypeScript(workflow: CompiledWorkflow, functionName: string): string {
  if (!IDENTIFIER.test(functionName) || UNUSABLE_NAMES.has(functionName))
    throw compileFail("invalid_function_name", `not a usable identifier: ${jsLiteral(functionName)}`);
  return `// Generated by compileTrace(). Deterministic replay with no LLM calls; secrets are vault names.
import {
  type CompiledStep,
  type CompiledWorkflowResult,
  type RunCompiledWorkflowOptions,
  runCompiledWorkflow,
} from ${jsLiteral(SDK_MODULE)};

export const TRACE_ID: string = ${jsLiteral(workflow.traceId)};
export const TRACE_SHA256: string = ${jsLiteral(workflow.traceSha256)};
export const STEPS: readonly CompiledStep[] = ${jsLiteral(workflow.steps, 2)};

export function ${functionName}(options: RunCompiledWorkflowOptions): Promise<CompiledWorkflowResult> {
  return runCompiledWorkflow({ traceId: TRACE_ID, steps: STEPS }, options);
}
`;
}
