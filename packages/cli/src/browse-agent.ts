// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, readFileSync } from "node:fs";
import type * as Contracts from "@belljar/contracts";
import {
  ActionCache,
  type ActionCacheDriftPolicy,
  type ActionStep,
  type AgentDriver,
  type AgentRunnerOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentStepRecord,
  type AgentTranscriptEntry,
  type AgentTurnResult,
  BudgetExceededError,
  BudgetLedgerError,
  checkExtractSchema,
  createAgentRunner,
  createModelJudge,
  MAX_AGENT_MAX_STEPS,
  modelFromEnv,
  parseUsdToMicroUsd,
  redactActReceipt,
  type SecretAuthorization,
  SemanticError,
  SpendingCapLedger,
} from "@belljar/sdk";
import { emitOutput, getStringList, getTrimmedString, parsePositiveIntOption } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import { type BrowseSessionCursor, EXIT_ERROR } from "./browse-state.ts";

const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export type AgentRunOp = <K extends Contracts.OpName>(
  op: K,
  args: Contracts.OpMap[K]["args"],
  isMutation: boolean,
) => Promise<{ ok: true; reply: Contracts.OpReply<K> } | { ok: false; exitCode: number }>;

class ReportedFailure extends Error {
  constructor(readonly exitCode: number) {
    super("reported");
  }
}

function cliAgentDriver(runOp: AgentRunOp, cursor: BrowseSessionCursor): AgentDriver {
  let snapshotId = 0;
  return {
    async snapshot() {
      const res = await runOp("snapshot", { diff: false }, false);
      if (!res.ok) throw new ReportedFailure(res.exitCode);
      snapshotId = res.reply.value.snapshotId;
      return res.reply.value;
    },
    async act(step: ActionStep) {
      const options: Contracts.ActOptions = {
        ...(snapshotId > 0 ? { snapshotId } : {}),
        expectedHumanInteractionSeq: cursor.humanInteractionSeq,
        ...(cursor.turn !== undefined ? { expectedTurn: cursor.turn } : {}),
        throwOnRefusal: false,
      };
      const res = await runOp("act", { step, options }, true);
      if (!res.ok) throw new ReportedFailure(res.exitCode);
      return res.reply.value;
    },
    async detectHandoff() {
      const res = await runOp("handoffDetect", {}, false);
      if (!res.ok) throw new ReportedFailure(res.exitCode);
      const det = res.reply.value;
      return {
        needed: det.needed,
        ...(det.reason ? { reason: det.reason } : {}),
        ...(det.kind ? { kind: det.kind } : {}),
        ...(det.signal ? { signal: det.signal } : {}),
      };
    },
  };
}

function parseHttpOrigin(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === "null") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

async function bindAllowedSecrets(
  driver: AgentDriver,
  names: readonly string[],
): Promise<{ driver: AgentDriver; authorizeSecrets?: Readonly<Record<string, SecretAuthorization>> }> {
  if (names.length === 0) return { driver };
  let initial: Awaited<ReturnType<AgentDriver["snapshot"]>> | undefined = await driver.snapshot();
  const origin = parseHttpOrigin(initial.url);
  if (!origin) {
    throw new SemanticError(
      "secret_not_authorized",
      `cannot authorize secrets on non-http(s) page ${JSON.stringify(initial.url)}`,
    );
  }
  const authorizeSecrets: Record<string, SecretAuthorization> = {};
  for (const name of names) authorizeSecrets[name] = { origin };
  const cachedDriver: AgentDriver = {
    snapshot: async () => {
      if (initial !== undefined) {
        const snap = initial;
        initial = undefined;
        return snap;
      }
      return driver.snapshot();
    },
    act: (step) => driver.act(step),
    ...(driver.detectHandoff
      ? { detectHandoff: () => driver.detectHandoff?.() ?? Promise.resolve({ needed: false }) }
      : {}),
  };
  return { driver: cachedDriver, authorizeSecrets };
}

interface ParsedAgentFlags {
  readonly maxSteps?: number;
  readonly ledger?: SpendingCapLedger;
  readonly schema?: unknown;
  readonly cachePath?: string;
  readonly onDrift: ActionCacheDriftPolicy;
  readonly transcriptPath?: string;
  readonly allowSecrets: readonly string[];
  readonly useJudge: boolean;
}

function parseAgentTaskFlags(
  values: BrowseRequest["values"],
): { ok: true; flags: ParsedAgentFlags } | { ok: false; error: string } {
  const maxStepsCheck = parsePositiveIntOption("--max-steps", getTrimmedString(values["max-steps"]), 1);
  if (!maxStepsCheck.ok) return { ok: false, error: maxStepsCheck.error };
  if (maxStepsCheck.value !== undefined && maxStepsCheck.value > MAX_AGENT_MAX_STEPS) {
    return { ok: false, error: `Invalid --max-steps: must be <= ${MAX_AGENT_MAX_STEPS}` };
  }
  const maxTokensCheck = parsePositiveIntOption("--max-tokens", getTrimmedString(values["max-tokens"]), 0);
  if (!maxTokensCheck.ok) return { ok: false, error: maxTokensCheck.error };
  const rawCost = getTrimmedString(values["max-cost-usd"]);
  let maxMicroUsd: number | undefined;
  if (rawCost !== undefined) {
    try {
      maxMicroUsd = parseUsdToMicroUsd(rawCost);
    } catch (error) {
      return {
        ok: false,
        error: `Invalid --max-cost-usd: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const rawDrift = getTrimmedString(values["on-drift"]) ?? "fail";
  if (rawDrift !== "fail" && rawDrift !== "replan") {
    return { ok: false, error: `Invalid --on-drift: "${rawDrift}" (expected fail|replan)` };
  }
  const allowSecrets = getStringList(values["allow-secret"]).map((s) => s.trim());
  for (const name of allowSecrets) {
    if (!SECRET_NAME_RE.test(name)) {
      return { ok: false, error: `Invalid --allow-secret ${JSON.stringify(name)}` };
    }
  }
  let schema: unknown;
  const schemaPath = getTrimmedString(values.schema);
  if (schemaPath !== undefined) {
    try {
      schema = checkExtractSchema(JSON.parse(readFileSync(schemaPath, "utf8")));
    } catch (error) {
      return {
        ok: false,
        error: `Cannot load --schema: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const ledger =
    maxMicroUsd !== undefined || maxTokensCheck.value !== undefined
      ? new SpendingCapLedger({
          ...(maxMicroUsd !== undefined ? { maxMicroUsd } : {}),
          ...(maxTokensCheck.value !== undefined ? { maxTokens: maxTokensCheck.value } : {}),
        })
      : undefined;
  const cachePath = getTrimmedString(values.cache);
  const transcriptPath = getTrimmedString(values.transcript);
  return {
    ok: true,
    flags: {
      ...(maxStepsCheck.value !== undefined ? { maxSteps: maxStepsCheck.value } : {}),
      ...(ledger ? { ledger } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(cachePath ? { cachePath } : {}),
      onDrift: rawDrift,
      ...(transcriptPath ? { transcriptPath } : {}),
      allowSecrets,
      useJudge: values.judge === true,
    },
  };
}

function redactStep(step: AgentStepRecord): AgentStepRecord {
  return { ...step, receipt: redactActReceipt(step.receipt) };
}

function redactTurn(turn: AgentTurnResult): AgentTurnResult {
  return { ...turn, steps: turn.steps.map(redactStep) };
}

function writeAgentTranscript(path: string, entries: readonly AgentTranscriptEntry[]): void {
  const lines = entries.map((e) =>
    JSON.stringify({ ...e, ...(e.receipt ? { receipt: redactActReceipt(e.receipt) } : {}) }),
  );
  if (lines.length > 0) appendFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
}

function formatPlainResult(res: AgentRunResult): string {
  if (res.output !== undefined) return JSON.stringify(res.output, null, 2);
  if (res.summary) return res.summary;
  return `${res.status} (steps=${res.steps.length}, calls=${res.metrics.calls}, cacheHits=${res.cacheHits})`;
}

/** Runs `belljar browse task "<goal>"` as a bounded agent run over the active daemon session. */
export async function runAgentCommand(
  command: BrowseRequest,
  runOp: AgentRunOp,
  cursor: BrowseSessionCursor,
): Promise<number> {
  const { pos, values, badRequest, success, fail, sessionName } = command;
  const [goal] = pos;
  if (!goal || pos.length > 1) {
    return badRequest('Usage: belljar browse task "<goal>" --model-url URL --model NAME [options]');
  }
  const parsed = parseAgentTaskFlags(values);
  if (!parsed.ok) return badRequest(parsed.error);
  const { flags } = parsed;
  try {
    const url = getTrimmedString(values["model-url"]);
    const name = getTrimmedString(values.model);
    const model = modelFromEnv(process.env, { ...(url ? { url } : {}), ...(name ? { model: name } : {}) });
    if (!model) {
      return fail(
        "model_not_configured",
        "Set --model-url and --model (or BELLJAR_MODEL_URL and BELLJAR_MODEL)",
      );
    }
    const baseDriver = cliAgentDriver(runOp, cursor);
    const bound = await bindAllowedSecrets(baseDriver, flags.allowSecrets);
    const cache = flags.cachePath
      ? new ActionCache({ filePath: flags.cachePath, onDrift: flags.onDrift })
      : undefined;
    const runnerOptions: AgentRunnerOptions = {
      ...(flags.maxSteps !== undefined ? { maxSteps: flags.maxSteps } : {}),
      ...(flags.ledger ? { budget: { ledger: flags.ledger } } : {}),
      ...(cache ? { cache, onDrift: flags.onDrift } : {}),
      ...(flags.useJudge ? { judge: createModelJudge(model) } : {}),
      ...(bound.authorizeSecrets ? { authorizeSecrets: bound.authorizeSecrets } : {}),
    };
    const runOptions: AgentRunOptions = {
      ...(flags.schema !== undefined ? { schema: flags.schema } : {}),
    };
    const runner = createAgentRunner(bound.driver, model, runnerOptions);
    const handle = runner.start(goal, runOptions);
    const onSignal = (): void => handle.stop("interrupted");
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    let result: AgentRunResult;
    try {
      result = await handle.result;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    if (flags.transcriptPath) writeAgentTranscript(flags.transcriptPath, result.transcript);
    const payload = {
      status: result.status,
      ...(result.output !== undefined ? { output: result.output } : {}),
      ...(result.summary !== undefined ? { summary: result.summary } : {}),
      ...(result.judge ? { judge: result.judge } : {}),
      steps: result.steps.map(redactStep),
      turns: result.turns.map(redactTurn),
      metrics: result.metrics,
      cacheHits: result.cacheHits,
      ...(result.error ? { error: result.error } : {}),
    };
    if (result.status === "completed") return success(payload, formatPlainResult(result));
    const code = result.error?.code ?? result.status;
    const message = result.error?.message ?? `Agent task ended with status ${result.status}`;
    if (values.json === true) {
      emitOutput(true, { ok: false, session: sessionName, code, error: message, ...payload });
      return EXIT_ERROR;
    }
    return fail(code, message);
  } catch (error) {
    if (error instanceof ReportedFailure) return error.exitCode;
    if (error instanceof SemanticError) {
      const refs = error.candidates.length > 0 ? ` (candidates: ${error.candidates.join(", ")})` : "";
      return fail(error.code, `${error.message}${refs}`);
    }
    if (error instanceof BudgetExceededError || error instanceof BudgetLedgerError) {
      return fail(error.code, error.message);
    }
    throw error;
  }
}
