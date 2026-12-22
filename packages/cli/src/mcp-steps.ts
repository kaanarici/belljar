// SPDX-License-Identifier: Apache-2.0
// The steps of `browser_act`: what each takes, told to the model and checked before any of them runs.
import { isPlainObject } from "@belljar/contracts";
import type { ActionStep, BatchActionReceipt } from "@belljar/sdk";
import { bool, invalid, type JsonSchema, misfit, oneOf, text, texts, whole } from "./mcp-tool.ts";

interface StepKind {
  /** As the model reads it. */
  readonly doc: string;
  readonly needs: readonly string[];
  readonly takes: readonly string[];
}
const step = (doc: string, needs: string[], ...takes: string[]): StepKind => ({ doc, needs, takes });
const onTarget = (doc: string, needs: string[], ...takes: string[]) =>
  step(doc, needs, ...takes, "snapshotId", "timeoutMs");
const STEPS = {
  goto: step("url (required), waitUntil?", ["url"], "waitUntil", "timeoutMs"),
  click: onTarget("target", ["target"]),
  hover: onTarget("target", ["target"]),
  fill: onTarget("target + value", ["target", "value"]),
  type: onTarget("target + text, delayMs?", ["target", "text"], "delayMs"),
  press: onTarget('key (e.g. "Enter"), target?', ["key"], "target"),
  select: onTarget("target + value (option value)", ["target", "value"]),
  scroll: onTarget("deltaY (relative px) or y (absolute), target?", [], "target", "y", "deltaY"),
  back: step("no fields (history back)", [], "timeoutMs"),
  forward: step("no fields (history forward)", [], "timeoutMs"),
  upload: onTarget("target (file input) + files (absolute paths inside an allowed upload root)", [
    ...["target", "files"],
  ]),
  waitFor: step(
    "one of selector, text, networkIdle; idleMs?",
    [],
    ...["selector", "text", "networkIdle", "idleMs", "timeoutMs"],
  ),
  extract: step("selector?, all? (text of matching nodes)", [], "selector", "all"),
  eval: step("fn (JS function source; needs --allow-eval)", ["fn"]),
} satisfies Record<ActionStep["op"], StepKind>;

const usedBy = (field: string) => {
  const ops = Object.entries<StepKind>(STEPS).filter(([, kind]) =>
    [...kind.needs, ...kind.takes].includes(field),
  );
  return `Used by ${ops.map(([op]) => op).join(", ")}.`;
};
const pixels = (what: string, field: string): JsonSchema => ({
  type: "number",
  description: `${what} ${usedBy(field)}`,
});
const FIELDS: Readonly<Record<string, JsonSchema>> = {
  target: text(`@eN ref or CSS selector. ${usedBy("target")}`),
  value: text(`Literal value. ${usedBy("value")}`),
  text: text(`Text to type, or text to wait for. ${usedBy("text")}`),
  key: text(`Key name such as Enter, Tab, ArrowDown. ${usedBy("key")}`),
  url: text(`Absolute URL. ${usedBy("url")}`),
  waitUntil: oneOf(["commit", "domcontentloaded", "load"], usedBy("waitUntil")),
  selector: text(`CSS selector. ${usedBy("selector")}`),
  files: texts(`Absolute file paths inside an allowed upload root. ${usedBy("files")}`, { minItems: 1 }),
  deltaY: pixels("Relative scroll in px (negative scrolls up).", "deltaY"),
  y: pixels("Absolute scroll position in px.", "y"),
  delayMs: whole(0, undefined, `Per-key delay. ${usedBy("delayMs")}`),
  networkIdle: bool(usedBy("networkIdle")),
  idleMs: whole(0, undefined, usedBy("idleMs")),
  all: bool(`Return every match. ${usedBy("all")}`),
  fn: text(`JS function source. ${usedBy("fn")}`),
  snapshotId: whole(0, undefined, "Snapshot the @eN refs came from"),
  timeoutMs: whole(0),
};

export function stepsSchema(allowEval: boolean): JsonSchema {
  const { fn, ...fields } = FIELDS;
  const kinds = Object.entries<StepKind>(STEPS).filter(([op]) => allowEval || op !== "eval");
  const guide = kinds.map(([op, { doc }]) => `${op}: ${doc}`).join("; ");
  return {
    type: "array",
    items: {
      type: "object",
      description: `One action; set op plus only that op's fields. ${guide}. Targets are @eN refs from browser_snapshot (or CSS selectors). snapshotId and timeoutMs are optional on every targeted op.`,
      properties: { op: oneOf(kinds.map(([op]) => op)), ...fields, ...(fn && allowEval && { fn }) },
      required: ["op"],
      additionalProperties: false,
    },
  };
}

export function parseStep(raw: unknown, index: number, allowEval: boolean): ActionStep {
  const at = `steps[${index}]`;
  if (!isPlainObject(raw)) throw invalid(`${at} must be an object`);
  const { op, ...fields } = raw;
  const kind: StepKind | undefined = Object.entries<StepKind>(STEPS).find(([name]) => name === op)?.[1];
  if (!kind) throw invalid(`${at}.op must be one of ${Object.keys(STEPS).join(", ")}`);
  if (op === "eval" && !allowEval)
    throw invalid(`${at}: op "eval" is disabled; start the server with --allow-eval to enable it`);
  for (const [name, value] of Object.entries(fields)) {
    const field = FIELDS[name];
    if (!field || ![...kind.needs, ...kind.takes].includes(name))
      throw invalid(`${at}: unknown field "${name}" for op "${op}"`);
    const isEmpty = value === "" ? `${at}.${name} must be a non-empty string` : undefined;
    const why = isEmpty ?? misfit(`${at}.${name}`, field, value);
    if (why) throw invalid(why);
  }
  const missing = kind.needs.find((name) => fields[name] === undefined);
  if (missing) throw invalid(`${at}.${missing} is required for op "${op}"`);
  return raw as unknown as ActionStep;
}

/** A receipt without what a model has no use for. */
export function compactRun(receipt: BatchActionReceipt): Record<string, unknown> {
  const { ok, outcome, url, title, detail, effect, evidence, extracted, handoff, dialogs } = receipt;
  const refusalOf = (it: Pick<BatchActionReceipt, "effect" | "evidence">) =>
    it.effect === "refused" ? it.evidence?.reason : undefined;
  return {
    ok,
    outcome,
    url,
    title,
    detail: detail || undefined,
    refusalReason: refusalOf({ effect, evidence }),
    steps: receipt.steps.map(({ index, op, target, value, error, ...rest }) => ({
      index,
      op,
      ok: rest.ok,
      target,
      effect: rest.effect,
      outcome: rest.outcome,
      refusalReason: refusalOf(rest),
      error,
      value,
    })),
    extracted,
    handoff: handoff?.needed ? handoff : undefined,
    dialogs,
  };
}
