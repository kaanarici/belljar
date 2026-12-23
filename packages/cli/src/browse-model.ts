// SPDX-License-Identifier: Apache-2.0
// `browse do`, `observe`, `extract` and `task`: a model picks the steps, and the daemon takes them.
import { appendFileSync, readFileSync } from "node:fs";
import type * as Contracts from "@belljar/contracts";
import { hasFailed, isValidSecretName, messageOf } from "@belljar/contracts";
import { ActionCache, createModelJudge, type ModelPort } from "@belljar/sdk";
import {
  type AgentDriver,
  type AgentOnDriver,
  checkExtractSchema,
  createAgentOn,
  modelFromEnv,
  type SecretAuthorization,
  type SemanticTranscriptEntry,
} from "@belljar/sdk/internal";
import type { OpenSession, SessionVerb } from "./browse-session.ts";
import {
  type Answer,
  badRequest,
  CliError,
  exitCodeOf,
  type Flags,
  flag,
  option,
  repeated,
} from "./command.ts";
import { costLimits } from "./model-costs.ts";

const MODEL_OPTIONS = {
  "model-url": option("<url>", "Where the model answers"),
  model: option("<name>", "Its name there"),
  transcript: option("<path>", "Append each request, reply and receipt to this file, as JSON lines"),
  "max-tokens": option("<n>", "Stop at so many tokens"),
  "max-cost-usd": option(
    "<x>",
    "Stop at this cost, by the prices in BELLJAR_PRICE_INPUT_PER_M and _OUTPUT_PER_M",
  ),
};
const SECRET_OPTIONS = {
  "allow-secret": repeated("<name>", "A secret it may fill on the site that is open now (repeatable)"),
};

const driverOf = (session: OpenSession): AgentDriver => ({
  snapshot: async () => (await session.call("snapshot", { diff: false, resetDiff: true })).value,
  act: (step) => session.act(step),
  detectHandoff: async () => (await session.call("handoffDetect", {})).value,
});

const NO_MODEL: ModelPort = {
  id: "none",
  complete: () => Promise.reject(new Error("a replay asks no model")),
};

function modelFrom(flags: Flags) {
  const model = modelFromEnv(process.env, { url: flags.text("model-url"), model: flags.text("model") });
  const limits = costLimits(
    { maxTokens: flags.whole("max-tokens", 0), maxCostUsd: flags.text("max-cost-usd") },
    process.env,
  );
  if (model) return { model, limits };
  throw new CliError(
    "model_not_configured",
    "Set --model-url and --model (or BELLJAR_MODEL_URL and BELLJAR_MODEL)",
  );
}

function schemaFrom(flags: Flags) {
  const path = flags.text("schema");
  try {
    return path && checkExtractSchema(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    throw badRequest(`Cannot load --schema: ${messageOf(error)}`);
  }
}

/** The secrets that may be filled on the site that is open now, and only there. */
async function authorized(session: OpenSession, flags: Flags) {
  const names = flags.list("allow-secret");
  const bad = names.find((name) => !isValidSecretName(name));
  if (bad) throw badRequest(`Invalid --allow-secret ${JSON.stringify(bad)}`);
  if (!names.length) return undefined;
  const { value: tabs } = await session.call("tabList", {});
  const origin = URL.parse(tabs.find(({ active }) => active)?.url ?? "")?.origin;
  return Object.fromEntries(names.map((name): [string, SecretAuthorization] => [name, { origin }]));
}

/** A line of JSON for each call to the model. */
function appendTranscript(flags: Flags, entries: readonly object[]): void {
  const path = flags.text("transcript");
  const lines = entries.map((entry) => JSON.stringify(entry));
  if (path && lines.length) appendFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
}

const asking = (
  usage: string,
  options: SessionVerb["options"],
  ask: (agent: AgentOnDriver, instruction: string, session: OpenSession, flags: Flags) => Promise<Answer>,
): SessionVerb => ({
  usage,
  takes: [1, 1],
  options: { ...MODEL_OPTIONS, ...options },
  async run(session, [instruction = ""], flags) {
    const { model, limits } = modelFrom(flags);
    const agent = createAgentOn(driverOf(session), model, limits);
    try {
      const { payload, text } = await ask(agent, instruction, session, flags);
      return { payload: { ...(payload as object), metrics: agent.metrics() }, text };
    } finally {
      appendTranscript(flags, agent.transcript);
    }
  },
});

/** The steps that `do` took and that worked, from its transcript. */
function recordedSteps(path: string): Contracts.ActionStep[] {
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    const entries: Partial<SemanticTranscriptEntry>[] = lines
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    const steps = entries.flatMap(({ kind, step, receipt }) =>
      kind === "act" && step && receipt?.ok ? [step] : [],
    );
    if (steps.length) return steps;
  } catch (error) {
    throw badRequest(`No readable successful do steps in ${path}: ${messageOf(error)}`);
  }
  throw badRequest(`No readable successful do steps in ${path}`);
}

async function runTask(session: OpenSession, goal: string, flags: Flags): Promise<Answer> {
  const { model, limits } = modelFrom(flags);
  const onDrift = flags.oneOf("on-drift", ["fail", "replan"]);
  const filePath = flags.text("cache");
  // What was typed gets into that file only if the user says so.
  const allowLiteralValues = process.env.BELLJAR_CACHE_LITERAL_VALUES === "1";
  const agent = createAgentOn(driverOf(session), model, {
    ...limits,
    maxSteps: flags.whole("max-steps"),
    cache: filePath ? new ActionCache({ filePath, onDrift, allowLiteralValues }) : undefined,
    onDrift,
    judge: flags.on("judge") ? createModelJudge(model) : undefined,
    authorizeSecrets: await authorized(session, flags),
  });
  const stopping = new AbortController();
  const interrupt = () => stopping.abort("interrupted");
  const asked = { schema: schemaFrom(flags), signal: stopping.signal };
  process.once("SIGINT", interrupt).once("SIGTERM", interrupt);
  const { transcript, ...payload } = await agent
    .run(goal, asked)
    .finally(() => process.off("SIGINT", interrupt).off("SIGTERM", interrupt));
  appendTranscript(flags, transcript);
  const { status, output, summary, steps, metrics, cacheHits, error } = payload;
  if (status !== "completed") {
    const { code = status, message = `Agent task ended with status ${status}` } = error ?? {};
    throw new CliError(code, message, exitCodeOf({ code }), { session: session.name, ...payload });
  }
  const counts = `(steps=${steps.length}, calls=${metrics.calls}, cacheHits=${cacheHits})`;
  const text = output === undefined ? summary || `${status} ${counts}` : JSON.stringify(output, null, 2);
  return { payload, text };
}

export const MODEL_VERBS: Readonly<Record<string, SessionVerb>> = {
  do: asking('do "<instruction>"', SECRET_OPTIONS, async (agent, instruction, session, flags) => {
    const authorizeSecrets = await authorized(session, flags);
    const { ref, step, receipt } = await agent.act(instruction, { authorizeSecrets });
    const { effect, evidence, url } = receipt;
    if (hasFailed(receipt))
      throw new CliError(evidence.reason ?? "action_failed", `${step.op} ${ref} failed (${effect})`);
    return { payload: { ref, step, receipt }, text: `${step.op} ${ref} (effect=${effect}, url=${url})` };
  }),
  observe: asking('observe "<instruction>"', {}, async (agent, instruction) => {
    const candidates = await agent.observe(instruction);
    const lines = candidates.map(
      ({ ref, step, description = "" }) => `${ref || "(page)"} ${JSON.stringify(step)} ${description}`,
    );
    return { payload: { candidates }, text: lines.join("\n") };
  }),
  extract: asking(
    'extract "<instruction>" --schema <file>',
    { schema: option("<file>", "The JSON schema") },
    async (agent, instruction, _session, flags) => {
      const schema = schemaFrom(flags);
      if (!schema) throw badRequest('Usage: belljar browse extract "<instruction>" --schema <file>');
      const data = await agent.extract(instruction, schema);
      return { payload: { data }, text: JSON.stringify(data, null, 2) };
    },
  ),
  /** Needs no model. */
  replay: {
    usage: "replay <transcript.jsonl>",
    takes: [1, 1],
    options: SECRET_OPTIONS,
    async run(session, [path = ""], flags) {
      const steps = recordedSteps(path);
      const authorizeSecrets = await authorized(session, flags);
      const receipts = await createAgentOn(driverOf(session), NO_MODEL).replay(steps, { authorizeSecrets });
      if (receipts.length < steps.length || !receipts.every(({ ok }) => ok))
        throw new CliError("replay_failed", `Replay stopped at step ${receipts.length} of ${steps.length}`);
      return {
        payload: { steps, receipts },
        text: `Replayed ${steps.length} step(s) with no model calls`,
      };
    },
  },
  task: {
    usage: 'task "<goal>" --model-url URL --model NAME [options]',
    takes: [1, 1],
    options: {
      ...MODEL_OPTIONS,
      ...SECRET_OPTIONS,
      schema: option("<file>", "JSON schema that the result has to match"),
      "max-steps": option("<n>", "Stop after so many steps"),
      cache: option("<file>", "Keep the steps that worked here, and repeat them for the same goal"),
      "on-drift": option("<fail|replan>", "When such a step no longer fits (default: fail)"),
      judge: flag("Have the model check the end against the page"),
    },
    run: (session, [goal = ""], flags) => runTask(session, goal, flags),
  },
};
