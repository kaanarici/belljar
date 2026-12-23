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
  /** As the model reads it. */
  readonly doc: string;
}
const step = (doc: string, needs: string[], ...takes: string[]): StepKind => ({ doc, needs, takes });
const onTarget = (doc: string, needs: string[], ...takes: string[]) =>
  step(doc, needs, ...takes, "snapshotId", "timeoutMs");
const STEPS = {
  goto: step("url (required), waitUntil?", ["url"], "waitUntil", "timeoutMs"),
  reload: step("waitUntil?", [], "waitUntil", "timeoutMs"),
  click: onTarget(
    'target, button? ("right" opens the page\'s menu), count? (2 is a double click), modifiers?',
    ["target"],
    ...["button", "count", "modifiers"],
  ),
  drag: onTarget("target + to (where to drop it)", ["target", "to"]),
  hover: onTarget("target", ["target"]),
  fill: onTarget("target + value", ["target", "value"]),
  type: onTarget("text, target? (default: what has the focus), delayMs?", ["text"], "target", "delayMs"),
  press: onTarget('key (e.g. "Enter", "Control+a"), target?', ["key"], "target"),
  select: onTarget("target + value (option value or label; a list for several)", ["target", "value"]),
  scroll: onTarget(
    "deltaY or deltaX (relative px) or y (absolute), target?",
    [],
    ...["target", "y", "deltaY", "deltaX"],
  ),
  back: step("no fields (history back)", [], "timeoutMs"),
  forward: step("no fields (history forward)", [], "timeoutMs"),
  upload: onTarget("target (file input) + files (paths that browser_upload returned)", [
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
  target: loose(
    `@eN ref, or { role?, name?, exact? } to find a control on the page as it is now, or a CSS selector; for click, hover, drag and scroll also { x, y }, a point in the screenshot. ${usedBy("target")}`,
    ...["string", "object"],
  ),
  to: loose(`Where to drop it, named like target. ${usedBy("to")}`, "string", "object"),
  button: oneOf(["left", "right", "middle"], usedBy("button")),
  count: whole(1, 3, `Clicks in a row. ${usedBy("count")}`),
  modifiers: {
    type: "array",
    items: oneOf(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]),
    description: `Keys held down; ControlOrMeta is Cmd on a Mac. ${usedBy("modifiers")}`,
  },
  value: {
    type: ["string", "array"],
    items: { type: "string" },
    description: `Literal value; for select also a list of them. ${usedBy("value")}`,
  },
  text: text(`Text to type, or text to wait for. ${usedBy("text")}`),
  key: text(`Key name such as Enter, Tab, ArrowDown, or keys together such as Control+a. ${usedBy("key")}`),
  url: text(`Absolute URL. ${usedBy("url")}`),
  waitUntil: oneOf(["commit", "domcontentloaded", "load"], usedBy("waitUntil")),
  selector: text(`CSS selector. ${usedBy("selector")}`),
  files: texts(`Paths that browser_upload returned, or of the session's downloads. ${usedBy("files")}`, {
    minItems: 1,
  }),
  deltaY: pixels("Relative scroll in px (negative scrolls up).", "deltaY"),
  deltaX: pixels("Relative sideways scroll in px.", "deltaX"),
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
      description: `One action; set op plus only that op's fields. ${guide}. Targets are @eN refs from browser_snapshot, { "role": "button", "name": "Send" }, or CSS selectors. snapshotId and timeoutMs are optional on every targeted op.`,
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
    // Its steps say what to do about them.
    hint: receipt.steps.length ? undefined : hintFor({ ok, outcome, effect, evidence, error: detail }),
    steps: receipt.steps.map(({ index, op, target, value, error, openedTab, ...rest }) => ({
      index,
      op,
      ok: rest.ok,
      target,
      hit: rest.evidence?.hit,
      effect: rest.effect,
      outcome: rest.outcome,
      refusalReason: refusalOf(rest),
      error,
      hint: hintFor({ ...rest, error }, target, op === "goto" ? target : rest.url),
      openedTab,
      value,
    })),
    extracted,
    handoff: handoff?.needed ? handoff : undefined,
    dialogs,
  };
}
