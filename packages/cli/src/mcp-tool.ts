// SPDX-License-Identifier: Apache-2.0
// An MCP tool: its fields, which are a schema for the model, a type for the code and a check in between.
import { type AdviceWords, isPlainObject } from "@belljar/contracts";
import { CliError, endOf } from "./command.ts";

export interface JsonSchema {
  readonly type: string | readonly string[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
}

declare const as: unique symbol;
/** A schema whose values are a `T`. */
export type Field<T> = JsonSchema & { readonly [as]?: T };
export type Fields = Readonly<Record<string, Field<unknown>>>;
type ValueOf<F> = F extends Field<infer T> ? T : never;
export type Args<F extends Fields, Needed extends string> = {
  readonly [K in keyof F & Needed]: ValueOf<F[K]>;
} & { readonly [K in Exclude<keyof F, Needed>]?: ValueOf<F[K]> };

export const text = (description?: string): Field<string> => ({ type: "string", description });
export const bool = (description?: string): Field<boolean> => ({ type: "boolean", description });
export const whole = (minimum: number, maximum?: number, description?: string): Field<number> => ({
  type: "integer",
  minimum,
  maximum,
  description,
});
export const oneOf = <const T extends string>(values: readonly T[], description?: string): Field<T> => ({
  type: "string",
  enum: values,
  description,
});
export const texts = (description: string, limits: Partial<JsonSchema> = {}): Field<string[]> => ({
  type: "array",
  items: { type: "string" },
  description,
  ...limits,
});
/** Checked by whoever uses it. */
export const loose = <T = unknown>(description: string, ...types: string[]): Field<T> => ({
  type: types.length ? types : "object",
  description,
});

export type ToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };
export interface ToolResult {
  readonly content: readonly ToolContent[];
  readonly isError?: true;
}
/** JSON, and then long text as it is, which costs a model less than text inside JSON. */
export const answer = (payload: unknown, ...long: (string | undefined)[]): ToolResult => ({
  content: [JSON.stringify(payload), ...long].flatMap((said) =>
    said === undefined ? [] : [{ type: "text", text: said }],
  ),
});

/** What clients go by when they ask a person first. What the protocol takes for granted is left out. */
export interface Hints {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
}
export const LOOKING: Hints = { readOnlyHint: true };
/** Does something, but takes nothing away. */
export const ADDING: Hints = { destructiveHint: false };
/** May take something away: that is what the protocol expects of a tool that says nothing. */
export const CHANGING: Hints = {};

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly annotations?: Hints;
  /** `signal` tells that the client no longer wants to know. */
  call(args: unknown, signal: AbortSignal): Promise<ToolResult>;
}

/**
 * A schema as an agent gets it, which has all of them in its context on every turn. Limits are left out:
 * `call` checks them, and says what they are when one is not kept.
 */
export function briefly({
  type,
  description,
  properties,
  required,
  items,
  enum: values,
}: JsonSchema): object {
  const fields = properties && Object.entries(properties).map(([name, field]) => [name, briefly(field)]);
  return {
    type,
    description: description || undefined,
    properties: fields && Object.fromEntries(fields),
    required,
    items: items && briefly(items),
    enum: values,
  };
}

/** What to do next, as tools and their fields. */
export const FIELDS_OF_TOOLS: AdviceWords = {
  byName: (name) => `"target": { "name": ${JSON.stringify(name)} }`,
  look: "browser_snapshot shows what is on the page",
  allow: (origin) => `To allow it, call browser_open with ${JSON.stringify(origin)} in "allow"`,
  takeBack: `browser_yield with "action": "resume" works once the person has returned control`,
  review:
    "The program that lent this session to the driver can take it back. Otherwise go on in a new one with browser_open",
  giveFile: "browser_upload gives it one, and returns the path to use",
};

/** An answer about steps. It is an error when one was refused or failed, and not when nobody can say. */
export const answerOf = (hasFailed: boolean, { content }: ToolResult): ToolResult =>
  hasFailed ? { content, isError: true } : { content };

export const invalid = (message: string) => new CliError("invalid_arguments", message);
export function failure(error: unknown): ToolResult {
  const { code, message } = endOf(error, "tool_failed", FIELDS_OF_TOOLS);
  const { candidates, limit, remaining, requested, cap } = Object(error) as Record<string, unknown>;
  const refs = (candidates as unknown[] | undefined)?.length ? candidates : undefined;
  const about = { code: code.toLowerCase(), message, candidates: refs, limit, remaining, requested, cap };
  return { ...answer({ error: about }), isError: true };
}

/** What is wrong with a value, if anything is. */
export function misfit(at: string, schema: JsonSchema, value: unknown): string | undefined {
  const { items, minimum, maximum, minItems = 0, maxItems = Number.POSITIVE_INFINITY } = schema;
  const types = [schema.type].flat();
  const isWhole = Number.isSafeInteger(value) && types.includes("integer");
  const kind = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (!isWhole && !types.includes(kind))
    return types.length > 1
      ? `${at} must be one of types: ${types.join(" | ")}`
      : `${at} must be ${/^[aio]/.test(types[0] ?? "") ? "an" : "a"} ${types[0]}`;
  if (schema.enum && !schema.enum.includes(value as string))
    return `${at} must be one of ${schema.enum.join(", ")}`;
  if (minimum !== undefined && Number(value) < minimum) return `${at} must be >= ${minimum}`;
  if (maximum !== undefined && Number(value) > maximum) return `${at} must be <= ${maximum}`;
  if (!Array.isArray(value)) return undefined;
  if (value.length < minItems) return `${at} must have at least ${minItems} item(s)`;
  if (value.length > maxItems) return `${at} must have at most ${maxItems} item(s)`;
  // Steps are checked one by one later, against what each of them takes.
  const whys = value.map(
    (item, i) => items?.type !== "object" && items && misfit(`${at}[${i}]`, items, item),
  );
  return whys.find((why) => typeof why === "string") || undefined;
}

export interface ToolSpec<F extends Fields, Needed extends string, On extends unknown[] = []> {
  readonly name: string;
  readonly description: string;
  readonly fields?: F;
  readonly needs?: readonly Needed[];
  readonly hints: Hints;
  run(...given: [...On, args: Args<F, Needed>, signal: AbortSignal]): Promise<ToolResult>;
}

export function tool<F extends Fields = Record<never, never>, Needed extends keyof F & string = never>({
  name,
  description,
  fields = {} as F,
  needs = [],
  hints: annotations,
  run,
}: ToolSpec<F, Needed>): Tool {
  const required = needs.length ? needs : undefined;
  return {
    name,
    description,
    inputSchema: { type: "object", properties: fields, required },
    annotations: Object.keys(annotations).length ? annotations : undefined,
    async call(args = {}, signal) {
      if (!isPlainObject(args)) throw invalid("arguments must be an object");
      for (const [field, value] of Object.entries(args)) {
        const schema = Object.hasOwn(fields, field) ? fields[field] : undefined;
        if (!schema)
          throw invalid(`Unknown argument "${field}". ${name} takes ${Object.keys(fields).join(", ")}`);
        const why = value === undefined ? undefined : misfit(field, schema, value);
        if (why) throw invalid(why);
      }
      const missing = needs.find((field) => args[field] === undefined);
      if (missing) throw invalid(`Missing required argument "${missing}"`);
      return run(args as Args<F, Needed>, signal);
    },
  };
}
