// SPDX-License-Identifier: Apache-2.0
// The part of JSON Schema that data from a model is held to. Nothing is converted, filled in or left out.
import { bool, type Check, either, isPlainObject, list, num, oneOf, record, text } from "@belljar/contracts";
import { AgentError } from "./port.ts";

const FITS = {
  object: isPlainObject,
  array: Array.isArray,
  string: (value: unknown) => typeof value === "string",
  number: Number.isFinite,
  integer: Number.isSafeInteger,
  boolean: (value: unknown) => typeof value === "boolean",
  null: (value: unknown) => value === null,
};
export type ExtractSchemaType = keyof typeof FITS;
export interface ExtractSchema {
  readonly type: ExtractSchemaType | readonly ExtractSchemaType[];
  readonly description?: string;
  readonly title?: string;
  readonly properties?: Readonly<Record<string, ExtractSchema>>;
  readonly required?: readonly string[];
  /** Fields that are not listed are refused, unless this is true. */
  readonly additionalProperties?: boolean;
  readonly items?: ExtractSchema;
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  /** The text has to be the address of a link on the page, letter for letter. */
  readonly format?: "uri" | "uri-reference";
}

const MAX_DEPTH = 16;
const ANY_LENGTH = Number.MAX_SAFE_INTEGER;
const words = text(ANY_LENGTH, undefined, 0);
const type = oneOf(...(Object.keys(FITS) as ExtractSchemaType[]));
const limit = num(-Number.MAX_VALUE, Number.MAX_VALUE);
const KEYWORDS: Readonly<Record<keyof ExtractSchema, Check<unknown>>> = {
  type: either(type, list(type, ANY_LENGTH, 1)),
  description: words,
  title: words,
  properties: record,
  required: list(words, ANY_LENGTH),
  additionalProperties: bool,
  items: record,
  enum: (raw) => (Array.isArray(raw) ? raw : undefined),
  minItems: limit,
  maxItems: limit,
  minimum: limit,
  maximum: limit,
  minLength: limit,
  maxLength: limit,
  format: oneOf("uri", "uri-reference"),
};

/**
 * Refuses a schema that asks for more than is checked. Schema libraries say on top which JSON Schema they write; what is
 * used here means the same in all of them, and a model has no use for it.
 */
export function checkExtractSchema(given: unknown, path = "$", depth = 0): ExtractSchema {
  const bad = (why: string) => new AgentError("invalid_schema", `schema ${path}: ${why}`);
  if (!isPlainObject(given)) throw bad("must be an object");
  const { $schema: _, ...raw } = given;
  if (depth > MAX_DEPTH) throw bad(`nested deeper than ${MAX_DEPTH}`);
  for (const key of new Set(["type", ...Object.keys(raw)])) {
    const check = Object.hasOwn(KEYWORDS, key) && KEYWORDS[key as keyof ExtractSchema];
    if (!check) throw bad(`unsupported keyword "${key}"`);
    if (check(raw[key]) === undefined) throw bad(`${key} is not usable: ${JSON.stringify(raw[key])}`);
  }
  const schema = raw as unknown as ExtractSchema;
  for (const [key, child] of Object.entries(schema.properties ?? {}))
    checkExtractSchema(child, `${path}.${key}`, depth + 1);
  if (schema.items) checkExtractSchema(schema.items, `${path}[]`, depth + 1);
  return schema;
}

/** What about `value` does not fit, by its path. `hrefs` are the links of the page. */
export function validateExtracted(
  schema: ExtractSchema,
  value: unknown,
  hrefs: ReadonlySet<string>,
  path = "$",
): string[] {
  const { items, properties = {}, required = [], enum: values, format } = schema;
  const types = [schema.type].flat();
  if (!types.some((one) => FITS[one](value))) return [`${path} must be ${types.join(" or ")}`];
  const wrong: string[] = [];
  const within = (size: number, what: string, min = -Infinity, max = Infinity) => {
    if (size < min || size > max) wrong.push(`${path} ${what} ${size}, not ${min} to ${max}`);
  };
  if (values && !values.some((one) => one === value)) wrong.push(`${path} must be one of the enum values`);
  if (typeof value === "number") within(value, "is", schema.minimum, schema.maximum);
  if (typeof value === "string") {
    within(value.length, "has a length of", schema.minLength, schema.maxLength);
    if (format && !hrefs.has(value))
      wrong.push(`${path} is not a link on the page: ${JSON.stringify(value)}`);
  }
  if (Array.isArray(value)) {
    within(value.length, "has a length of", schema.minItems, schema.maxItems);
    for (const [i, item] of value.entries())
      if (items) wrong.push(...validateExtracted(items, item, hrefs, `${path}[${i}]`));
  }
  if (isPlainObject(value)) {
    for (const key of required) if (!Object.hasOwn(value, key)) wrong.push(`${path}.${key} is required`);
    for (const [key, child] of Object.entries(value)) {
      const known = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (known) wrong.push(...validateExtracted(known, child, hrefs, `${path}.${key}`));
      else if (!schema.additionalProperties) wrong.push(`${path}.${key} is not in the schema`);
    }
  }
  return wrong;
}
