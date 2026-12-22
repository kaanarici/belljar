// SPDX-License-Identifier: Apache-2.0
// The reply formats as JSON schemas, sent with each model call. Servers that support structured output then
// cannot answer in prose or name an element that is not on the page. Replies are still fully validated.
import type { SemanticPage } from "./plan.ts";
import type { ExtractSchema } from "./schema.ts";

export type ReplySchema = Readonly<Record<string, unknown>>;

const text = { type: "string" } as const;
const oneOf = (...values: string[]) => ({ type: "string", enum: values });
const yes = { type: "boolean", enum: [true] } as const;
const object = (properties: Record<string, unknown>, optional: readonly string[] = []): ReplySchema => ({
  type: "object",
  properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  additionalProperties: false,
});

/** One step on an element of this page. */
function stepSchemas(page: SemanticPage, extra: Record<string, unknown> = {}): ReplySchema[] {
  const refs = Object.keys(page.nodes);
  const press = object({ op: oneOf("press"), key: text, ...extra });
  if (refs.length === 0) return [press];
  const ref = oneOf(...refs);
  return [
    object({ op: oneOf("click", "hover"), ref, ...extra }),
    object({ op: oneOf("fill", "type", "select"), ref, value: text, ...extra }),
    object({ op: oneOf("press"), key: text, ref, ...extra }),
    press,
  ];
}

const refusal = object({
  refusal: oneOf("ambiguous", "not_found"),
  refs: { type: "array", items: text },
  reason: text,
});

export const actReply = (page: SemanticPage): ReplySchema => ({ anyOf: [...stepSchemas(page), refusal] });

export const observeReply = (page: SemanticPage): ReplySchema => ({
  anyOf: [
    object({ candidates: { type: "array", items: { anyOf: stepSchemas(page, { description: text }) } } }),
    refusal,
  ],
});

export const extractReply = (schema: ExtractSchema): ReplySchema => ({
  anyOf: [object({ data: schema }), refusal],
});

export const agentReply = (page: SemanticPage, output: ExtractSchema | undefined): ReplySchema => ({
  anyOf: [
    object({ action: { anyOf: stepSchemas(page) } }),
    object({ done: yes, ...(output ? { output } : {}), summary: text }, ["summary"]),
    object({ blocked: yes, reason: text }),
    refusal,
  ],
});
