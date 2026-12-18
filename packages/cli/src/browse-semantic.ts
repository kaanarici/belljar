// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, readFileSync } from "node:fs";
import type * as Contracts from "@belljar/contracts";
import {
  type ActionStep,
  createSemanticSession,
  modelFromEnv,
  replaySteps,
  SemanticError,
  type SemanticSession,
  type SemanticTranscriptEntry,
} from "@belljar/sdk";
import { getTrimmedString } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import type { BrowseSessionCursor } from "./browse-state.ts";

export const SEMANTIC_SUBCOMMANDS = new Set(["do", "observe", "extract", "replay"]);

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
function cliDriver(runOp: RunOp, cursor: BrowseSessionCursor) {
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

/** `browse do|observe|extract` (needs a model) and `browse replay` (never calls one). */
export async function runSemanticCommand(
  command: BrowseRequest,
  runOp: RunOp,
  cursor: BrowseSessionCursor,
): Promise<number> {
  const { sub, pos, values, badRequest, success, fail } = command;
  const driver = cliDriver(runOp, cursor);
  const transcriptPath = getTrimmedString(values.transcript);
  try {
    if (sub === "replay") {
      const [file] = pos;
      if (!file || pos.length > 1) return badRequest("Usage: belljar browse replay <transcript.jsonl>");
      const steps = readRecordedSteps(file);
      if (!steps?.length) return badRequest(`No readable successful do steps in ${file}`);
      const receipts = await replaySteps(driver, steps);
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
    const url = getTrimmedString(values["model-url"]);
    const name = getTrimmedString(values.model);
    const model = modelFromEnv(process.env, { ...(url ? { url } : {}), ...(name ? { model: name } : {}) });
    if (!model)
      return fail(
        "model_not_configured",
        "Set --model-url and --model (or BELLJAR_MODEL_URL and BELLJAR_MODEL)",
      );
    const nl = createSemanticSession(driver, model);
    try {
      return await runInstruction(command, nl, instruction);
    } finally {
      if (transcriptPath) writeTranscript(transcriptPath, nl.transcript);
    }
  } catch (error) {
    if (error instanceof ReportedFailure) return error.exitCode;
    if (error instanceof SemanticError) {
      const refs = error.candidates.length > 0 ? ` (candidates: ${error.candidates.join(", ")})` : "";
      return fail(error.code, `${error.message}${refs}`);
    }
    throw error;
  }
}

async function runInstruction(command: BrowseRequest, nl: SemanticSession, instruction: string) {
  const { sub, values, badRequest, success, fail } = command;
  if (sub === "do") {
    const { ref, step, receipt } = await nl.act(instruction);
    const shown = redactReadback(receipt);
    if (!receipt.ok)
      return fail(receipt.evidence.reason ?? "action_failed", `${step.op} ${ref} failed (${receipt.effect})`);
    return success(
      { ref, step, receipt: shown },
      `${step.op} ${ref} (effect=${receipt.effect}, url=${receipt.url})`,
    );
  }
  if (sub === "observe") {
    const candidates = await nl.observe(instruction);
    return success(
      { candidates },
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
  return success({ data }, JSON.stringify(data, null, 2));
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
