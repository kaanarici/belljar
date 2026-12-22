// SPDX-License-Identifier: Apache-2.0

import type { ActionStep, ObservedActionRequest } from "@belljar/contracts";
import { isPlainObject } from "@belljar/contracts";
import * as Trace from "./trace-format.ts";
import { parseAndVerifyTrace } from "./trace-reader.ts";
import {
  type CompiledStep,
  type CompiledWorkflow,
  type CompileTraceOptions,
  compileFail,
  type ExpectedActionRequest,
  inferJsonShape,
} from "./workflow-model.ts";
import * as WorkflowParams from "./workflow-params.ts";
import { POSITIONAL_REF, runCompiledWorkflow } from "./workflow-replay.ts";

export {
  type CompiledStep,
  type CompiledWorkflowDrift,
  CompiledWorkflowDriftError,
  type CompiledWorkflowSession,
  TraceCompileError,
} from "./workflow-model.ts";
export { runCompiledWorkflow } from "./workflow-replay.ts";

/** Vault and URL redaction markers, raw or percent-encoded by `redactUrl`. */
const REDACTION_MARK = /\[REDACTED|%5BREDACTED/i;
const EXACT_REDACTION = /^\[REDACTED:([^\]]+)\]$/;
const REGEX_LITERAL = /^\/(.+)\/([dgimsuvy]*)$/;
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
/** Emitted modules import the SDK; runtime itself never does. */
const SDK_MODULE = "@belljar/sdk";

/** Fields each op needs; `eval` is never compiled because arbitrary page code is not a deterministic step. */
const STEP_FIELDS = new Map<string, readonly string[]>([
  ["goto", ["url"]],
  ["press", ["key"]],
  ["select", ["target", "value"]],
  ...["click", "hover", "upload", "fill", "type"].map((op) => [op, ["target"]] as const),
  ...["back", "forward", "scroll", "waitFor", "extract"].map((op) => [op, []] as const),
]);

/** A replayable target: a ref or selector, a point, or a role/name query. */
function isTargetValue(value: unknown): boolean {
  return (
    typeof value === "string" ||
    (isPlainObject(value) &&
      ((typeof value.x === "number" && typeof value.y === "number") ||
        typeof value.role === "string" ||
        typeof value.name === "string"))
  );
}

function isActionStep(value: unknown): value is ActionStep {
  if (!isPlainObject(value) || typeof value.op !== "string") return false;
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

function compileActionStep(entry: Trace.TraceActionEntry): ActionStep {
  const where = `seq ${entry.seq} (${entry.step.op})`;
  if (entry.step.op === "eval") throw compileFail("unsupported_step", `${where}: eval is not compiled`);
  const step: Record<string, Trace.JsonValue> = Object.fromEntries(
    Object.entries(entry.step).filter(([key]) => key !== "snapshotId"),
  );
  if (step.op === "goto" && typeof step.url === "string") step.url = Trace.scrubTraceUrl(step.url, "strip");

  const literal = step.op === "fill" ? "value" : step.op === "type" ? "text" : undefined;
  const vaulted = literal === undefined ? undefined : EXACT_REDACTION.exec(String(step[literal]))?.[1];
  if (literal !== undefined && vaulted !== undefined) {
    delete step[literal];
    step.secret = vaulted;
  }

  const expectation = step.expect;
  const request = isPlainObject(expectation) ? expectation.request : undefined;
  const pattern =
    isPlainObject(request) && typeof request.path === "string" ? REGEX_LITERAL.exec(request.path) : null;
  if (isPlainObject(expectation) && isPlainObject(request) && pattern) {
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

export function expectedRequest(observed: ObservedActionRequest): ExpectedActionRequest {
  const url = new URL(observed.url);
  return { method: observed.method, origin: url.origin, pathname: url.pathname, status: observed.status };
}

/** Read-only, untruncated 2xx JSON GETs graduate to direct HTTP; replay never carries cookies or credentials. */
function compileHttp(entry: Trace.TraceHttpEntry): CompiledStep | undefined {
  const ok =
    entry.method === "GET" &&
    entry.status >= 200 &&
    entry.status < 300 &&
    /json/i.test(entry.contentType ?? "") &&
    entry.responseBody !== undefined &&
    entry.responseBodyTruncated !== true &&
    /^https?:\/\//.test(entry.url) &&
    Trace.scrubTraceUrl(entry.url) === entry.url &&
    !REDACTION_MARK.test(entry.url);
  if (!ok || entry.responseBody === undefined) return undefined;
  const expectedSchema = inferJsonShape(entry.responseBody);
  // A property name was redacted, so the live response can never match the recorded shape.
  if (REDACTION_MARK.test(JSON.stringify(expectedSchema))) return undefined;
  return {
    kind: "http_replay",
    seq: entry.seq,
    method: "GET",
    url: entry.url,
    expectedStatus: entry.status,
    expectedSchema,
    ...(entry.credentialed ? { credentialed: true as const } : {}),
  };
}

/** Credential params are stripped; any other redacted text left in a URL cannot be replayed. */
function replayableUrl(url: string, seq: number): string {
  const stripped = Trace.scrubTraceUrl(url, "strip");
  if (REDACTION_MARK.test(stripped))
    throw compileFail("redacted_value", `seq ${seq}: a recorded URL was redacted`);
  return stripped;
}

function compileEntry(entry: Trace.TraceEntry, options: CompileTraceOptions): CompiledStep | undefined {
  if (entry.kind === "snapshot" || entry.kind === "gap") return undefined;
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

/** Compiles a verified trace (or an in-process `SignedTrace` returned by `rec.stop()` / `finalize()`) into a zero-LLM workflow. */
export function compileTrace(
  trace: Trace.VerifiedTrace | Trace.SignedTrace,
  options: CompileTraceOptions = {},
): CompiledWorkflow {
  // Only a `SignedTrace` produced in this process by `TraceRecorder.finalize()` may pin its own key;
  // deserialized or forged `{ ndjson, publicKeyPem }` objects fail closed as `unpinned_trace_key`.
  const verified =
    "ndjson" in trace
      ? Trace.isInProcessSignedTrace(trace)
        ? parseAndVerifyTrace(trace.ndjson, trace.publicKeyPem)
        : parseAndVerifyTrace(trace.ndjson)
      : trace;
  const { traceId } = verified.header;
  if (!verified.keyPinned && !options.allowUnpinnedKey)
    throw compileFail(
      "unpinned_trace_key",
      `trace ${JSON.stringify(traceId)} was not verified against a pinned key; pass the signer's public key to parseAndVerifyTrace`,
    );
  const cut = verified.entries.find((entry) => entry.kind === "gap" && entry.reason === "size_limit");
  if (cut?.kind === "gap")
    throw compileFail(
      "incomplete_trace",
      `trace ${JSON.stringify(traceId)} reached its size limit and is missing its last ${cut.dropped} entries`,
    );
  const bindings = WorkflowParams.validateParamBindings(options.params);
  const optional = new Set(options.optionalSeqs ?? []);
  const steps = verified.entries.flatMap((entry) => {
    const step = compileEntry(entry, options);
    if (!step) return [];
    const marked = optional.delete(step.seq) ? WorkflowParams.markOptional(step) : step;
    return [bindings.length > 0 ? WorkflowParams.parameterizeStep(marked, bindings) : marked];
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
    traceSha256: verified.sha256,
    steps,
    params: WorkflowParams.workflowParams(steps),
    requiresBrowser: steps.some((step) => step.kind !== "http_replay"),
    run: (runOptions) => runCompiledWorkflow(workflow, runOptions),
    toTypeScript: (emitOptions) => emitTypeScript(workflow, emitOptions?.functionName ?? "runCompiledTrace"),
  };
  return workflow;
}

function emitTypeScript(workflow: CompiledWorkflow, functionName: string): string {
  if (!WorkflowParams.IDENTIFIER.test(functionName) || UNUSABLE_NAMES.has(functionName))
    throw compileFail(
      "invalid_function_name",
      `not a usable identifier: ${WorkflowParams.jsLiteral(functionName)}`,
    );
  return `// Generated by compileTrace(). Deterministic replay with no LLM calls; secrets are vault names.
import {
  type CompiledStep,
  type CompiledWorkflowResult,
  type RunCompiledWorkflowOptions,
  runCompiledWorkflow,
} from ${WorkflowParams.jsLiteral(SDK_MODULE)};

export const TRACE_ID: string = ${WorkflowParams.jsLiteral(workflow.traceId)};
export const TRACE_SHA256: string = ${WorkflowParams.jsLiteral(workflow.traceSha256)};
export const STEPS: readonly CompiledStep[] = ${WorkflowParams.jsLiteral(workflow.steps, 2)};

export function ${functionName}(options: RunCompiledWorkflowOptions): Promise<CompiledWorkflowResult> {
  return runCompiledWorkflow({ traceId: TRACE_ID, steps: STEPS }, options);
}
`;
}
