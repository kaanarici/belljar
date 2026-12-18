// SPDX-License-Identifier: Apache-2.0
import { SemanticError } from "./model.ts";

/**
 * The JSON Schema subset extract accepts. Validation is strict: objects refuse undeclared keys unless
 * `additionalProperties: true`, numbers are never parsed from strings, and nothing is coerced or dropped.
 * `format: "uri"` / `"uri-reference"` strings must equal an href on the page byte for byte.
 */
export interface ExtractSchema {
  readonly type: ExtractSchemaType | readonly ExtractSchemaType[];
  readonly description?: string;
  readonly title?: string;
  readonly properties?: Readonly<Record<string, ExtractSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: ExtractSchema;
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly format?: "uri" | "uri-reference";
}

export type ExtractSchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

const TYPES = new Set<string>(["object", "array", "string", "number", "integer", "boolean", "null"]);
const KEYWORDS = new Set([
  "type",
  "description",
  "title",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "format",
]);
const MAX_DEPTH = 16;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Refuses schemas with keywords the validator would silently ignore. */
export function checkExtractSchema(raw: unknown, path = "$", depth = 0): ExtractSchema {
  const bad = (why: string) => new SemanticError("invalid_schema", `schema ${path}: ${why}`);
  if (depth > MAX_DEPTH) throw bad(`nested deeper than ${MAX_DEPTH}`);
  if (!isRecord(raw)) throw bad("must be an object");
  for (const key of Object.keys(raw)) if (!KEYWORDS.has(key)) throw bad(`unsupported keyword "${key}"`);
  const types = Array.isArray(raw.type) ? raw.type : [raw.type];
  if (types.length === 0 || !types.every((t) => typeof t === "string" && TYPES.has(t)))
    throw bad(`type must be one of ${[...TYPES].join(", ")}`);
  if (raw.format !== undefined && raw.format !== "uri" && raw.format !== "uri-reference")
    throw bad('format must be "uri" or "uri-reference"');
  if (raw.properties !== undefined) {
    if (!isRecord(raw.properties)) throw bad("properties must be an object");
    for (const [k, v] of Object.entries(raw.properties)) checkExtractSchema(v, `${path}.${k}`, depth + 1);
  }
  if (raw.items !== undefined) checkExtractSchema(raw.items, `${path}[]`, depth + 1);
  if (
    raw.required !== undefined &&
    !(Array.isArray(raw.required) && raw.required.every((r) => typeof r === "string"))
  )
    throw bad("required must be a string array");
  if (raw.enum !== undefined && !Array.isArray(raw.enum)) throw bad("enum must be an array");
  if (raw.additionalProperties !== undefined && typeof raw.additionalProperties !== "boolean")
    throw bad("additionalProperties must be a boolean");
  for (const k of ["minItems", "maxItems", "minimum", "maximum", "minLength", "maxLength"] as const)
    if (raw[k] !== undefined && (typeof raw[k] !== "number" || !Number.isFinite(raw[k])))
      throw bad(`${k} must be a finite number`);
  return raw as unknown as ExtractSchema;
}

/** Every violation, by JSON path. Empty means `value` conforms and every uri string is on the page. */
export function validateExtracted(
  schema: ExtractSchema,
  value: unknown,
  pageHrefs: ReadonlySet<string>,
  path = "$",
): string[] {
  const types = (Array.isArray(schema.type) ? schema.type : [schema.type]) as ExtractSchemaType[];
  const type = types.find((t) => matchesType(t, value));
  if (type === undefined) return [`${path} must be ${types.join(" or ")}`];
  const out: string[] = [];
  if (schema.enum && !schema.enum.some((e) => e === value))
    out.push(`${path} must be one of the enum values`);
  if (type === "string") {
    const s = value as string;
    if (schema.minLength !== undefined && s.length < schema.minLength) out.push(`${path} is too short`);
    if (schema.maxLength !== undefined && s.length > schema.maxLength) out.push(`${path} is too long`);
    if (schema.format && !pageHrefs.has(s))
      out.push(`${path} is not an href on the page: ${JSON.stringify(s)}`);
  }
  if (type === "number" || type === "integer") {
    const n = value as number;
    if (schema.minimum !== undefined && n < schema.minimum) out.push(`${path} is below ${schema.minimum}`);
    if (schema.maximum !== undefined && n > schema.maximum) out.push(`${path} is above ${schema.maximum}`);
  }
  if (type === "array") {
    const list = value as unknown[];
    if (schema.minItems !== undefined && list.length < schema.minItems) out.push(`${path} has too few items`);
    if (schema.maxItems !== undefined && list.length > schema.maxItems)
      out.push(`${path} has too many items`);
    if (schema.items)
      list.forEach((item, i) => {
        out.push(...validateExtracted(schema.items as ExtractSchema, item, pageHrefs, `${path}[${i}]`));
      });
  }
  if (type === "object") {
    const obj = value as Record<string, unknown>;
    const props = schema.properties ?? {};
    for (const key of schema.required ?? [])
      if (!Object.hasOwn(obj, key)) out.push(`${path}.${key} is required`);
    for (const [key, child] of Object.entries(obj)) {
      const sub = Object.hasOwn(props, key) ? props[key] : undefined;
      if (sub) out.push(...validateExtracted(sub, child, pageHrefs, `${path}.${key}`));
      else if (schema.additionalProperties !== true) out.push(`${path}.${key} is not in the schema`);
    }
  }
  return out;
}

function matchesType(type: ExtractSchemaType, v: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(v);
    case "array":
      return Array.isArray(v);
    case "string":
      return typeof v === "string";
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "integer":
      return typeof v === "number" && Number.isSafeInteger(v);
    case "boolean":
      return typeof v === "boolean";
    case "null":
      return v === null;
  }
}
