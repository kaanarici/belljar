// SPDX-License-Identifier: Apache-2.0
// The fields each step takes. A step that has others, or lacks one, is refused before anything runs.
import type { ActionRefusalReason, ActionStep } from "./runtime.ts";
import { isPlainObject } from "./shape.ts";

export interface StepShape {
  /** `value|secret` is one of the two. */
  readonly needs: readonly string[];
  readonly takes: readonly string[];
}
const shape = (needs: string[], ...takes: string[]): StepShape => ({ needs, takes });
const aimed = (needs: string[], ...takes: string[]) => shape(needs, ...takes, "snapshotId", "timeoutMs");

const STEP_SHAPES: Readonly<Record<ActionStep["op"], StepShape>> = {
  goto: shape(["url"], "waitUntil", "timeoutMs"),
  reload: shape([], "waitUntil", "timeoutMs"),
  click: aimed(["target"], "button", "count", "modifiers", "expect"),
  drag: aimed(["target", "to"], "expect"),
  hover: aimed(["target"]),
  fill: aimed(["target", "value|secret"], "expect"),
  type: aimed(["text|secret"], "target", "delayMs", "expect"),
  press: aimed(["key"], "target", "expect"),
  select: aimed(["target", "value"], "expect"),
  scroll: aimed([], "target", "y", "deltaY", "deltaX"),
  back: shape([], "timeoutMs"),
  forward: shape([], "timeoutMs"),
  upload: aimed(["target", "files"], "expect"),
  waitFor: shape(["selector|text|networkIdle"], "idleMs", "timeoutMs"),
  extract: shape([], "selector", "schema", "all"),
  eval: shape(["fn"]),
};
const KINDS: Readonly<Record<string, readonly string[]>> = {
  string: ["url", "value", "text", "secret", "key", "selector", "fn", "waitUntil"],
  number: ["timeoutMs", "snapshotId", "delayMs", "idleMs", "y", "deltaY", "deltaX"],
  boolean: ["networkIdle", "all"],
};
/** The words a field may be, or may be a list of. */
const WORDS = {
  button: ["left", "right", "middle"],
  modifiers: ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"],
};
const MAX_CLICKS = 3;
/** The others need an element: at a point there may be anything. */
const AT_A_POINT = ["click", "hover", "drag", "scroll"];
const TARGETS = "{ role, name }, a ref such as @e7, a CSS selector or { x, y }";
const quoted = (names: readonly string[]) => names.map((name) => JSON.stringify(name)).join(", ");
const either = (need: string) => need.split("|");

const isPoint = (target: unknown) =>
  isPlainObject(target) && typeof target.ref !== "string" && (target.x ?? target.y) !== undefined;

function wrongTarget(field: string, target: unknown): string | undefined {
  if (typeof target === "string") return target.trim() ? undefined : `"${field}" is empty; it is ${TARGETS}`;
  if (!isPlainObject(target)) return `"${field}" must be ${TARGETS}`;
  if (typeof target.ref === "string") return undefined;
  const given = Object.keys(target).filter((name) => target[name] !== undefined);
  const known = isPoint(target) ? ["x", "y"] : ["role", "name", "exact"];
  const stranger = given.find((name) => !known.includes(name));
  if (stranger) return `"${field}" has no field ${JSON.stringify(stranger)}; it is ${TARGETS}`;
  if (known.length === 2)
    return [target.x, target.y].every((at) => typeof at === "number")
      ? undefined
      : `"${field}" needs "x" and "y" as numbers`;
  const isNamed = [target.role, target.name].some((word) => typeof word === "string" && word.trim());
  const isText = [target.role, target.name].every((word) => word === undefined || typeof word === "string");
  return isNamed && isText ? undefined : `"${field}" needs a "role" or a "name", as text`;
}

/** What is wrong with the fields only some steps take. */
function wrongExtra(
  op: unknown,
  { button, count, modifiers, value, target, secret }: Record<string, unknown>,
) {
  const { button: buttons, modifiers: keys } = WORDS;
  const isText = (one: unknown) => typeof one === "string";
  if (button !== undefined && !buttons.includes(button as string))
    return `"button" is one of ${quoted(buttons)}`;
  if (count !== undefined && !(Number.isInteger(count) && Number(count) >= 1 && Number(count) <= MAX_CLICKS))
    return `"count" is 1, 2 or ${MAX_CLICKS}`;
  if (modifiers !== undefined && !(Array.isArray(modifiers) && modifiers.every((key) => keys.includes(key))))
    return `"modifiers" is a list of ${quoted(keys)}`;
  if (op === "select" && !isText(value) && !(Array.isArray(value) && value.every(isText)))
    return `"value" must be a string or a list of strings`;
  if (secret !== undefined && target === undefined) return `a secret needs a "target"`;
  if (isPoint(target) && !AT_A_POINT.includes(String(op)))
    return `it takes no point; click there first, then ${op === "press" || op === "type" ? op : "type"} without a "target"`;
  return undefined;
}

/** What is wrong with a step, in words that name the field, or undefined. */
export function wrongStep(
  step: unknown,
  shapes: Readonly<Record<string, StepShape>> = STEP_SHAPES,
): { readonly reason: ActionRefusalReason; readonly detail: string } | undefined {
  const wrong = (detail: string) => ({ reason: "invalid_step", detail }) as const;
  if (!isPlainObject(step)) return wrong(`a step is an object with an "op", such as { op: "click", target }`);
  const { op, ...fields } = step;
  const ops = Object.keys(shapes).join(", ");
  if (op === undefined) return wrong(`the step has no "op"; it is one of ${ops}`);
  const { needs, takes } = (Object.hasOwn(shapes, String(op)) && shapes[String(op)]) || {};
  if (!needs || !takes)
    return {
      reason: "unsupported_op",
      detail: `there is no step ${JSON.stringify(op)}; "op" is one of ${ops}`,
    };
  const known = [...needs.flatMap(either), ...takes];
  const given = Object.keys(fields).filter((name) => fields[name] !== undefined);
  const stranger = given.find((name) => !known.includes(name));
  if (stranger)
    return wrong(
      `${op} has no field ${JSON.stringify(stranger)}; it takes ${known.length ? quoted(known) : "none"}`,
    );
  const missing = needs.find((need) => !either(need).some((name) => given.includes(name)));
  if (missing) {
    // As when an environment variable is not set.
    const unset = either(missing).find((name) => Object.hasOwn(fields, name));
    const names = either(missing).map((name) => JSON.stringify(name));
    return wrong(
      `${op} needs ${names.join(" or ")}${unset ? `, and ${JSON.stringify(unset)} is undefined` : ""}`,
    );
  }
  for (const [kind, names] of Object.entries(KINDS))
    for (const name of given)
      if (names.includes(name) && typeof fields[name] !== kind && !(op === "select" && name === "value"))
        return wrong(`${JSON.stringify(name)} of ${op} must be a ${kind}, not a ${typeof fields[name]}`);
  const aims = ["target", "to"].filter((name) => given.includes(name));
  const why = aims.map((name) => wrongTarget(name, fields[name])).find(Boolean) ?? wrongExtra(op, fields);
  return why ? wrong(`${op}: ${why}`) : undefined;
}
