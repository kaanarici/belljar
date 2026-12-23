// SPDX-License-Identifier: Apache-2.0
// The steps of `browser_act`: what each takes, told to the model and checked before any of them runs.
import {
  adviceFor,
  hasFailed,
  isPlainObject,
  type StepReceipt,
  type StepShape,
  wrongStep,
} from "@belljar/contracts";
import type { ActionStep, BatchActionReceipt } from "@belljar/sdk";
import {
  bool,
  FIELDS_OF_TOOLS,
  invalid,
  type JsonSchema,
  loose,
  misfit,
  oneOf,
  text,
  texts,
  whole,
} from "./mcp-tool.ts";

interface StepKind extends StepShape {
  /** What it takes, where `needs` does not say. */
  readonly note?: string;
}
const step = (needs: string[], takes: string[] = [], note?: string): StepKind => ({ needs, takes, note });
const onTarget = (needs: string[], takes: string[] = [], note?: string) =>
  step(needs, [...takes, "snapshotId", "timeoutMs"], note);
const STEPS = {
  goto: step(["url"], ["waitUntil", "timeoutMs"]),
  click: onTarget(["target"]),
  hover: onTarget(["target"]),
  fill: onTarget(["target", "value"]),
  select: onTarget(["target", "value"]),
  type: onTarget(["target", "text"], ["delayMs"]),
  press: onTarget(["key"], ["target"]),
  scroll: onTarget([], ["target", "y", "deltaY"], "deltaY or y"),
  back: step([], ["timeoutMs"]),
  forward: step([], ["timeoutMs"]),
  upload: onTarget(["target", "files"]),
  waitFor: step(
    [],
    ["selector", "text", "networkIdle", "idleMs", "timeoutMs"],
    "selector, text or networkIdle",
  ),
  extract: step([], ["selector", "all"], "selector?, all? (text)"),
  eval: step(["fn"], []),
} satisfies Record<ActionStep["op"], StepKind>;

const FIELDS: Readonly<Record<string, JsonSchema>> = {
  target: loose("@eN ref, { role?, name?, exact? } or CSS selector", ...["string", "object"]),
  value: text(),
  text: text(),
  key: text(),
  url: text(),
  waitUntil: oneOf(["commit", "domcontentloaded", "load"]),
  selector: text(),
  files: texts("", { minItems: 1 }),
  deltaY: { type: "number" },
  y: { type: "number" },
  delayMs: whole(0),
  networkIdle: bool(),
  idleMs: whole(0),
  all: bool(),
  fn: text("JavaScript"),
  snapshotId: whole(0),
  timeoutMs: whole(0),
};

export function stepsSchema(allowEval: boolean): JsonSchema {
  const { fn, ...fields } = FIELDS;
  const kinds = Object.entries<StepKind>(STEPS).filter(([op]) => allowEval || op !== "eval");
  const guide = kinds.map(([op, { needs, note = needs.join(", ") }]) => `${op} ${note}`.trim());
  return {
    type: "array",
    items: {
      type: "object",
      description: guide.join("; "),
      properties: { op: text(), ...fields, ...(fn && allowEval && { fn }) },
      required: ["op"],
    },
  };
}

export function parseStep(raw: unknown, index: number, allowEval: boolean): ActionStep {
  const at = `steps[${index}]`;
  if (!isPlainObject(raw)) throw invalid(`${at} must be an object`);
  const { op, ...fields } = raw;
  if (op === "eval" && !allowEval)
    throw invalid(`${at}: op "eval" is disabled; start the server with --allow-eval to enable it`);
  const wrong = wrongStep(raw, STEPS);
  if (wrong) throw invalid(`${at}: ${wrong.detail}`);
  for (const [name, value] of Object.entries(fields)) {
    const field = FIELDS[name];
    if (!field || value === undefined) continue;
    const isEmpty = value === "" ? `${at}.${name} must be a non-empty string` : undefined;
    const why = isEmpty ?? misfit(`${at}.${name}`, field, value);
    if (why) throw invalid(why);
  }
  return raw as unknown as ActionStep;
}

const hintFor = (
  { evidence, error: detail, ...done }: Pick<StepReceipt, "ok" | "outcome" | "effect" | "evidence" | "error">,
  target?: string,
  url?: string,
) =>
  hasFailed(done) ? adviceFor({ reason: evidence?.reason, detail, target, url }, FIELDS_OF_TOOLS) : undefined;

/** A receipt without what a model has no use for, or has just said itself. */
export function compactRun(receipt: BatchActionReceipt): Record<string, unknown> {
  const { ok, outcome, url, title, detail, effect, evidence, handoff, dialogs } = receipt;
  const refusalOf = (it: Pick<BatchActionReceipt, "effect" | "evidence">) =>
    it.effect === "refused" ? it.evidence?.reason : undefined;
  const steps = receipt.steps.map(({ index: _, op, target, value, error, openedTab, ...rest }) => ({
    op,
    ok: rest.ok,
    effect: rest.effect,
    outcome: rest.outcome === "ok" ? undefined : rest.outcome,
    target: rest.ok ? undefined : target,
    refusalReason: refusalOf(rest),
    error,
    hint: hintFor({ ...rest, error }, target, op === "goto" ? target : rest.url),
    openedTab,
    value,
  }));
  // A step that failed says why itself.
  const isTold = steps.some(({ error }) => error !== undefined && error === detail);
  return {
    ok,
    outcome,
    url,
    title,
    detail: (!isTold && detail) || undefined,
    refusalReason: isTold ? undefined : refusalOf({ effect, evidence }),
    hint: steps.length ? undefined : hintFor({ ok, outcome, effect, evidence, error: detail }),
    steps,
    handoff: handoff?.needed ? handoff : undefined,
    dialogs,
  };
}
