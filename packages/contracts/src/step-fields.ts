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
  click: aimed(["target"], "expect"),
  hover: aimed(["target"]),
  fill: aimed(["target", "value|secret"], "expect"),
  type: aimed(["target", "text|secret"], "delayMs", "expect"),
  press: aimed(["key"], "target", "expect"),
  select: aimed(["target", "value"], "expect"),
  scroll: aimed([], "target", "y", "deltaY"),
  back: shape([], "timeoutMs"),
  forward: shape([], "timeoutMs"),
  upload: aimed(["target", "files"], "expect"),
  waitFor: shape(["selector|text|networkIdle"], "idleMs", "timeoutMs"),
  extract: shape([], "selector", "schema", "all"),
  eval: shape(["fn"]),
};
const KINDS: Readonly<Record<string, readonly string[]>> = {
  string: ["url", "value", "text", "secret", "key", "selector", "fn", "waitUntil"],
  number: ["timeoutMs", "snapshotId", "delayMs", "idleMs", "y", "deltaY"],
  boolean: ["networkIdle", "all"],
};
const TARGETS = "{ role, name }, a ref such as @e7, a CSS selector or { x, y }";
const quoted = (names: readonly string[]) => names.map((name) => JSON.stringify(name)).join(", ");
const either = (need: string) => need.split("|");

function wrongTarget(target: unknown): string | undefined {
  if (typeof target === "string") return target.trim() ? undefined : `"target" is empty; it is ${TARGETS}`;
  if (!isPlainObject(target)) return `"target" must be ${TARGETS}`;
  if (typeof target.ref === "string") return undefined;
  const given = Object.keys(target).filter((name) => target[name] !== undefined);
  const known = given.includes("x") || given.includes("y") ? ["x", "y"] : ["role", "name", "exact"];
  const stranger = given.find((name) => !known.includes(name));
  if (stranger) return `"target" has no field ${JSON.stringify(stranger)}; it is ${TARGETS}`;
  if (known.length === 2)
    return [target.x, target.y].every((at) => typeof at === "number")
      ? undefined
      : `"target" needs "x" and "y" as numbers`;
  const isNamed = [target.role, target.name].some((word) => typeof word === "string" && word.trim());
  const isText = [target.role, target.name].every((word) => word === undefined || typeof word === "string");
  return isNamed && isText ? undefined : `"target" needs a "role" or a "name", as text`;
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
      if (names.includes(name) && typeof fields[name] !== kind)
        return wrong(`${JSON.stringify(name)} of ${op} must be a ${kind}, not a ${typeof fields[name]}`);
  const target = given.includes("target") && wrongTarget(fields.target);
  return target ? wrong(`${op}: ${target}`) : undefined;
}
