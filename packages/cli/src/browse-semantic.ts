// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, readFileSync } from "node:fs";
import type * as Contracts from "@belljar/contracts";
import {
  type ActionStep,
  BudgetExceededError,
  BudgetLedgerError,
  createSemanticSession,
  type ModelPricing,
  modelFromEnv,
  parseUsdToMicroUsd,
  replaySteps,
  type SecretAuthorization,
  type SemanticActOptions,
  type SemanticBudgetOptions,
  type SemanticDriver,
  SemanticError,
  type SemanticSession,
  type SemanticTranscriptEntry,
  SpendingCapLedger,
} from "@belljar/sdk";
import { getStringList, getTrimmedString, parsePositiveIntOption } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import type { BrowseSessionCursor } from "./browse-state.ts";

export const SEMANTIC_SUBCOMMANDS = new Set(["do", "observe", "extract", "replay"]);
const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

type RunOp = <K extends Contracts.OpName>(
  op: K,
  args: Contracts.OpMap[K]["args"],
  isMutation: boolean,
) => Promise<{ ok: true; reply: Contracts.OpReply<K> } | { ok: false; exitCode: number }>;

/** A wire failure runOp already reported; carries its exit code out of the semantic layer. */
class ReportedFailure extends Error {
  constructor(readonly exitCode: number) {
    super("reported");
  }
}

/** The same daemon ops `browse snapshot` and `browse act` use, so receipts come from Belljar's executor. */
function cliDriver(runOp: RunOp, cursor: BrowseSessionCursor): SemanticDriver {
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
  };
}

function parseAllowSecretNames(
  values: BrowseRequest["values"],
): { ok: true; names: string[] } | { ok: false; error: string } {
  const names = getStringList(values["allow-secret"]).map((s) => s.trim());
  for (const name of names) {
    if (!SECRET_NAME_RE.test(name)) {
      return { ok: false, error: `Invalid --allow-secret ${JSON.stringify(name)}` };
    }
  }
  return { ok: true, names };
}

export const PRICE_ENV = {
  input: "BELLJAR_PRICE_INPUT_PER_M",
  output: "BELLJAR_PRICE_OUTPUT_PER_M",
} as const;

export type CostBudgetCheck =
  | { readonly ok: true; readonly budget?: SemanticBudgetOptions; readonly pricing?: ModelPricing }
  | { readonly ok: false; readonly code: string; readonly error: string };

const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Explicit pricing from `BELLJAR_PRICE_INPUT_PER_M` and `BELLJAR_PRICE_OUTPUT_PER_M` (USD per 1M tokens). */
function pricingFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): { ok: true; pricing?: ModelPricing } | { ok: false; error: string } {
  const input = env[PRICE_ENV.input]?.trim();
  const output = env[PRICE_ENV.output]?.trim();
  if (!input && !output) return { ok: true };
  if (!input || !output) return { ok: false, error: `Set both ${PRICE_ENV.input} and ${PRICE_ENV.output}` };
  try {
    return {
      ok: true,
      pricing: {
        promptPerMillionMicroUsd: parseUsdToMicroUsd(input),
        completionPerMillionMicroUsd: parseUsdToMicroUsd(output),
      },
    };
  } catch (error) {
    return { ok: false, error: `Invalid model price: ${describeError(error)}` };
  }
}

/** Token and USD caps shared by `browse do|observe|extract`, `browse task` and MCP `browser_agent_run`. */
export function parseCostBudget(
  maxTokens: number | undefined,
  rawCost: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): CostBudgetCheck {
  let maxMicroUsd: number | undefined;
  if (rawCost !== undefined) {
    try {
      maxMicroUsd = parseUsdToMicroUsd(rawCost);
    } catch (error) {
      return { ok: false, code: "bad_request", error: `Invalid --max-cost-usd: ${describeError(error)}` };
    }
  }
  const priced = pricingFromEnv(env);
  if (!priced.ok) return { ok: false, code: "bad_request", error: priced.error };
  const { pricing } = priced;
  if (maxMicroUsd !== undefined && !pricing)
    return {
      ok: false,
      code: "pricing_required_for_cost_cap",
      error: `A USD cap needs explicit model prices: set ${PRICE_ENV.input} and ${PRICE_ENV.output} (USD per 1M tokens)`,
    };
  if (maxTokens === undefined && maxMicroUsd === undefined)
    return { ok: true, ...(pricing ? { pricing } : {}) };
  const ledger = new SpendingCapLedger({
    ...(maxMicroUsd !== undefined ? { maxMicroUsd } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  });
  return { ok: true, budget: { ledger, ...(pricing ? { pricing } : {}) } };
}

function parseBudgetOptions(values: BrowseRequest["values"]): CostBudgetCheck {
  const maxTokensCheck = parsePositiveIntOption("--max-tokens", getTrimmedString(values["max-tokens"]), 0);
  if (!maxTokensCheck.ok) return { ok: false, code: "bad_request", error: maxTokensCheck.error };
  return parseCostBudget(maxTokensCheck.value, getTrimmedString(values["max-cost-usd"]));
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

/** Binds explicit `--allow-secret NAME` flags to the session's current http(s) origin before acting. */
async function bindAllowedSecrets(
  driver: SemanticDriver,
  names: readonly string[],
): Promise<{ driver: SemanticDriver; actOptions?: SemanticActOptions }> {
  if (names.length === 0) return { driver };
  let initial: Awaited<ReturnType<SemanticDriver["snapshot"]>> | undefined = await driver.snapshot();
  const origin = parseHttpOrigin(initial.url);
  if (!origin) {
    throw new SemanticError(
      "secret_not_authorized",
      `cannot authorize secrets on non-http(s) page ${JSON.stringify(initial.url)}`,
    );
  }
  const authorizeSecrets: Record<string, SecretAuthorization> = {};
  for (const name of names) authorizeSecrets[name] = { origin };
  const cachedDriver: SemanticDriver = {
    snapshot: async () => {
      if (initial !== undefined) {
        const snap = initial;
        initial = undefined;
        return snap;
      }
      return driver.snapshot();
    },
    act: (step) => driver.act(step),
  };
  return { driver: cachedDriver, actOptions: { authorizeSecrets } };
}

/** `browse do|observe|extract` (needs a model) and `browse replay` (never calls one). */
export async function runSemanticCommand(
  command: BrowseRequest,
  runOp: RunOp,
  cursor: BrowseSessionCursor,
): Promise<number> {
  const { sub, pos, values, badRequest, success, fail } = command;
  const driver = cliDriver(runOp, cursor);
  const transcriptPath = getTrimmedString(values.transcript);
  const secretsCheck = parseAllowSecretNames(values);
  if (!secretsCheck.ok) return badRequest(secretsCheck.error);
  try {
    if (sub === "replay") {
      const [file] = pos;
      if (!file || pos.length > 1) return badRequest("Usage: belljar browse replay <transcript.jsonl>");
      const steps = readRecordedSteps(file);
      if (!steps?.length) return badRequest(`No readable successful do steps in ${file}`);
      const bound = await bindAllowedSecrets(driver, secretsCheck.names);
      const receipts = await replaySteps(bound.driver, steps, bound.actOptions);
      const ok = receipts.length === steps.length && receipts.every((r) => r.ok);
      const shown = receipts.map(redactReadback);
      if (!ok) return fail("replay_failed", `Replay stopped at step ${receipts.length} of ${steps.length}`);
      return success({ steps, receipts: shown }, `Replayed ${steps.length} step(s) with no model calls`);
    }
    const [instruction] = pos;
    if (!instruction || pos.length > 1)
      return badRequest(
        `Usage: belljar browse ${sub} "<instruction>"${sub === "extract" ? " --schema <file>" : ""}`,
      );
    const budgetCheck = parseBudgetOptions(values);
    if (!budgetCheck.ok) return fail(budgetCheck.code, budgetCheck.error);
    const url = getTrimmedString(values["model-url"]);
    const name = getTrimmedString(values.model);
    const model = modelFromEnv(process.env, { ...(url ? { url } : {}), ...(name ? { model: name } : {}) });
    if (!model)
      return fail(
        "model_not_configured",
        "Set --model-url and --model (or BELLJAR_MODEL_URL and BELLJAR_MODEL)",
      );
    const bound = await bindAllowedSecrets(driver, secretsCheck.names);
    const nl = createSemanticSession(bound.driver, model, {
      ...(budgetCheck.budget ? { budget: budgetCheck.budget } : {}),
      ...(budgetCheck.pricing ? { pricing: budgetCheck.pricing } : {}),
    });
    try {
      return await runInstruction(command, nl, instruction, bound.actOptions);
    } finally {
      if (transcriptPath) writeTranscript(transcriptPath, nl.transcript);
    }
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

async function runInstruction(
  command: BrowseRequest,
  nl: SemanticSession,
  instruction: string,
  actOptions?: SemanticActOptions,
) {
  const { sub, values, badRequest, success, fail } = command;
  if (sub === "do") {
    const { ref, step, receipt } = await nl.act(instruction, actOptions);
    const shown = redactReadback(receipt);
    if (!receipt.ok)
      return fail(receipt.evidence.reason ?? "action_failed", `${step.op} ${ref} failed (${receipt.effect})`);
    return success(
      { ref, step, receipt: shown, metrics: nl.metrics() },
      `${step.op} ${ref} (effect=${receipt.effect}, url=${receipt.url})`,
    );
  }
  if (sub === "observe") {
    const candidates = await nl.observe(instruction);
    return success(
      { candidates, metrics: nl.metrics() },
      candidates
        .map((c) => `${c.ref || "(page)"} ${JSON.stringify(c.step)} ${c.description ?? ""}`)
        .join("\n"),
    );
  }
  const schemaArg = getTrimmedString(values.schema);
  if (!schemaArg) return badRequest('Usage: belljar browse extract "<instruction>" --schema <file>');
  let schema: unknown;
  try {
    schema = JSON.parse(readFileSync(schemaArg, "utf8"));
  } catch (error) {
    return badRequest(`Cannot read --schema: ${error instanceof Error ? error.message : String(error)}`);
  }
  const data = await nl.extract(instruction, schema);
  return success({ data, metrics: nl.metrics() }, JSON.stringify(data, null, 2));
}

/** fill/type readback never reaches stdout, same as `browse fill`. */
function redactReadback(receipt: Contracts.ActReceipt): Contracts.ActReceipt {
  if ((receipt.op !== "fill" && receipt.op !== "type") || receipt.evidence.valueReadback === undefined)
    return receipt;
  const readback = receipt.evidence.valueReadback;
  return readback.startsWith("[REDACTED")
    ? receipt
    : { ...receipt, evidence: { ...receipt.evidence, valueReadback: "[REDACTED]" } };
}

/** JSON lines, one per model call, appended with owner-only permissions. */
function writeTranscript(path: string, entries: readonly SemanticTranscriptEntry[]): void {
  const lines = entries.map((e) => JSON.stringify({ ...e, receipt: e.receipt && redactReadback(e.receipt) }));
  if (lines.length > 0) appendFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
}

/** Steps of successful `do` entries, in order; null when the file is missing or not JSON lines. */
function readRecordedSteps(path: string): ActionStep[] | null {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Partial<SemanticTranscriptEntry>)
      .flatMap((e) => (e.kind === "act" && e.step && e.receipt?.ok === true ? [e.step] : []));
  } catch {
    return null;
  }
}
