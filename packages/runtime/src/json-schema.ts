// SPDX-License-Identifier: Apache-2.0
// The shape of JSON seen before, to describe an endpoint and to notice when its answers change.
import { isPlainObject, type JsonSchemaSummary } from "@belljar/contracts";

const MAX_DEPTH = 8;
const MAX_DIFFERENCES = 20;
const MIXED: JsonSchemaSummary = { type: "mixed" };

export function inferJsonSchema(value: unknown, depth = 0): JsonSchemaSummary {
  if (depth > MAX_DEPTH) return MIXED;
  if (value === null || value === undefined) return { type: "null", nullable: true };
  if (Array.isArray(value)) return { type: "array", items: commonJsonSchema(value, depth + 1) };
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    const required = entries.filter(([, entry]) => entry !== null && entry !== undefined).map(([key]) => key);
    const properties = Object.fromEntries(
      entries.map(([key, entry]) => [key, inferJsonSchema(entry, depth + 1)]),
    );
    return { type: "object", properties, ...(required.length ? { required: required.sort() } : {}) };
  }
  const type = typeof value;
  return type === "string" || type === "number" || type === "boolean" ? { type } : MIXED;
}

/** What all the values have in common. */
export function commonJsonSchema(values: readonly unknown[], depth = 0): JsonSchemaSummary {
  const [first = MIXED, ...rest] = values.map((value) => inferJsonSchema(value, depth));
  return rest.reduce(merge, first);
}

function merge(a: JsonSchemaSummary, b: JsonSchemaSummary): JsonSchemaSummary {
  const nullable = a.nullable || b.nullable ? { nullable: true } : {};
  if (a.type === "null") return { ...b, ...nullable };
  if (b.type === "null") return { ...a, ...nullable };
  if (a.type !== b.type) return { ...MIXED, ...nullable };
  if (a.type === "array")
    return { type: "array", items: merge(a.items ?? MIXED, b.items ?? MIXED), ...nullable };
  if (a.type !== "object") return { ...a, ...nullable };
  const [left = {}, right = {}] = [a.properties, b.properties];
  const properties = Object.fromEntries(
    [...new Set([...Object.keys(left), ...Object.keys(right)])].map((key) => {
      const [one, other] = [left[key], right[key]];
      return [key, one && other ? merge(one, other) : { ...MIXED, ...one, ...other, nullable: true }];
    }),
  );
  const required = a.required?.filter((key) => b.required?.includes(key));
  return { type: "object", properties, ...(required?.length ? { required } : {}), ...nullable };
}

/** What about `value` is not as it was; empty when nothing is. */
export function jsonDifferences(schema: JsonSchemaSummary, value: unknown): string[] {
  const found: string[] = [];
  const compare = (expected: JsonSchemaSummary, actual: unknown, at: string): void => {
    const { type, nullable, items = MIXED, properties = {}, required = [] } = expected;
    // A null says nothing about the type a field can have.
    if (found.length >= MAX_DIFFERENCES || type === "mixed" || type === "null") return;
    if (nullable && (actual === null || actual === undefined)) return;
    const kind = actual === null ? "null" : Array.isArray(actual) ? "array" : typeof actual;
    if (kind !== type) found.push(`${at}: expected ${type}, got ${kind}`);
    else if (Array.isArray(actual))
      for (const [index, item] of actual.entries()) compare(items, item, `${at}[${index}]`);
    else if (isPlainObject(actual)) {
      for (const key of required) if (!Object.hasOwn(actual, key)) found.push(`${at}.${key}: missing`);
      for (const [key, child] of Object.entries(properties))
        if (Object.hasOwn(actual, key)) compare(child, actual[key], `${at}.${key}`);
    }
  };
  compare(schema, value, "$");
  return found;
}
