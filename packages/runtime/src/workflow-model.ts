// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";
import type { JsonValue, TraceTargetDescriptor } from "./trace-format.ts";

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
      readonly step: Contracts.ActionStep;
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
      readonly actual: Contracts.ObservedActionRequest;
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
      readonly effect: Contracts.ActionEffect;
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
    step: Contracts.ActionStep,
    options?: { signal?: AbortSignal },
  ): Promise<{
    readonly ok: boolean;
    readonly effect: Contracts.ActionEffect;
    readonly url: string;
    readonly evidence: Contracts.ActionEvidence;
    readonly value?: unknown;
    readonly error?: string;
  }>;
  /** Required for steps with a semantic target: each such step re-finds its element on a fresh snapshot. */
  snapshot?(): Promise<Pick<Contracts.PageSnapshot, "snapshotId" | "findAll">>;
  /** The live session's `Cookie` header for `url`; required only for `includeSessionCookies`. */
  cookieHeader?(url: string): Promise<string | undefined>;
}

export interface RunCompiledWorkflowOptions {
  /** Required only when the workflow has browser steps. */
  readonly session?: CompiledWorkflowSession;
  /** Applied to every `http_replay` request and redirect hop (SSRF and DNS pinning). */
  readonly egressPolicy: Contracts.EgressPolicy;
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
  /** When true, fail closed before executing step 0 if any browser step references a `secret` handle. */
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
  | "incomplete_trace"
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

/** A recording that begins on an open page never says which one, so its first step may be on the wrong one. */
function noStartPage(drift: CompiledWorkflowDrift): string {
  const lost =
    drift.kind === "target_drift"
      ? drift.matches === 0
      : drift.kind === "action_refused" && drift.reason === "target_not_found";
  if (drift.stepIndex !== 0 || drift.step.kind !== "browser_action" || !lost) return "";
  return ". The recording has no page load before this step: if its page is not open, open it first, or start recording before the first goto";
}

export class CompiledWorkflowDriftError extends BelljarError {
  readonly code = "COMPILED_WORKFLOW_DRIFT" as const;
  readonly drift: CompiledWorkflowDrift;
  constructor(drift: CompiledWorkflowDrift) {
    const kind = drift.kind === "action_refused" ? `${drift.kind}: ${drift.reason}` : drift.kind;
    super(
      `Compiled workflow drift (${kind}) at step ${drift.stepIndex} (trace seq ${drift.step.seq})${noStartPage(drift)}`,
    );
    this.name = "CompiledWorkflowDriftError";
    this.drift = drift;
  }
}

export const compileFail = (code: TraceCompileErrorCode, detail: string) =>
  new TraceCompileError(code, detail);

const MAX_SHAPE_DEPTH = 8;
const MAX_SHAPE_DIFFS = 20;
const UNKNOWN_SHAPE: JsonShapeDescriptor = { type: "unknown" };

type ValueKind = "null" | "boolean" | "number" | "string" | "array" | "object" | "other";

function kindOf(value: unknown): ValueKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  return t === "boolean" || t === "number" || t === "string" || t === "object" ? t : "other";
}

export const isRecord = (value: unknown): value is Record<string, unknown> => kindOf(value) === "object";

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
