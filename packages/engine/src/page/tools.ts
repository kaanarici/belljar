// SPDX-License-Identifier: Apache-2.0
// Runs in the page. The tools that a page offers to agents itself: forms with a `toolname`, and `modelContext`.

import type { WebMcpJsonSchema, WebMcpToolDescriptor } from "@belljar/contracts";
import { attempt } from "./attempt.ts";
import { nameOf } from "./names.ts";
import { attr, clean, fieldValueOf, hasAttr, idOf, pristine, tagOf, textOf } from "./pristine.ts";
import type { Walk } from "./walk.ts";

type Found = Pick<Walk, "tools" | "toolNames">;

/** A name that no tool had yet, or nothing. */
function newName({ toolNames }: Found, given: string | null): string {
  const name = given?.trim() ? clean(given, 120) : "";
  if (!name || toolNames.has(name)) return "";
  toolNames.add(name);
  return name;
}

const SENDS = new Set(["submit", "button", "reset", "image"]);

export function readFormTool(walk: Walk, form: Element): void {
  const name = newName(walk, attr(form, "toolname"));
  if (!name) return;
  const description = clean(
    attr(form, "tooldescription") || attr(form, "aria-label") || attr(form, "title") || "",
    240,
  );
  const action = attr(form, "action") || undefined;
  const properties: Record<string, WebMcpJsonSchema> = {};
  const required = new Set<string>();
  const radios = new Map<string, string[]>();
  for (const field of pristine.querySelectorAll.call(form, "input, textarea, select")) {
    const tag = tagOf(field);
    const type = tag === "INPUT" ? (attr(field, "type") || "text").toLowerCase() : "";
    const isTold = hasAttr(field, "toolparamtitle") || hasAttr(field, "toolparamdescription");
    if (SENDS.has(type) || (type === "hidden" && !isTold)) continue;
    const key = clean(attr(field, "toolparamtitle") || attr(field, "name") || idOf(field) || "", 80);
    if (!key) continue;
    const told = clean(
      attr(field, "toolparamdescription") || nameOf(field, walk.maxText) || attr(field, "placeholder") || "",
      160,
    );
    const about = told ? { description: told } : {};
    if (hasAttr(field, "required") || attr(field, "aria-required") === "true") required.add(key);

    if (type === "radio") {
      const values = radios.get(key) ?? [];
      radios.set(key, values);
      const value = fieldValueOf(field);
      if (value && !values.includes(value)) values.push(value);
      if (!properties[key]) properties[key] = { type: "string", ...about, enum: values };
    } else if (tag === "SELECT") {
      const select = field as HTMLSelectElement;
      const options = pristine.selectOptions ? pristine.selectOptions.call(select) : select.options;
      const values = new Set([...options].map((one) => attr(one, "value") ?? textOf(one).trim()));
      values.delete("");
      properties[key] = { type: "string", ...about, ...(values.size > 0 ? { enum: [...values] } : {}) };
    } else {
      const isNumber = type === "number" || type === "range";
      properties[key] = { type: isNumber ? "number" : type === "checkbox" ? "boolean" : "string", ...about };
    }
  }
  walk.tools.push({
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      ...(required.size > 0 ? { required: [...required] } : {}),
    },
    source: "declarative_form",
    method: (attr(form, "method") || "GET").toUpperCase(),
    ...(action ? { action } : {}),
  });
}

/** Whatever a page has put there. */
type Unknown = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Unknown => typeof value === "object" && value !== null;

function readTools(found: Found): void {
  const context =
    (document as { modelContext?: unknown }).modelContext ||
    (navigator as { modelContext?: unknown }).modelContext;
  if (!isObject(context)) return;
  const { tools } = context;
  let given: unknown[] = [];
  if (typeof context.getTools === "function") {
    const list: unknown = context.getTools();
    if (Array.isArray(list)) given = list;
  } else if (Array.isArray(tools)) given = tools;
  else if (isObject(tools) && typeof tools.values === "function")
    given = Array.from(tools.values() as Iterable<unknown>);
  for (const tool of given) {
    if (!isObject(tool) || typeof tool.name !== "string") continue;
    const name = newName(found, tool.name);
    if (!name) continue;
    const { description, inputSchema, annotations } = tool;
    const isReadOnly = isObject(annotations) ? annotations.readOnlyHint : undefined;
    found.tools.push({
      name,
      description: typeof description === "string" ? clean(description, 240) : "",
      // Told as it is: whoever calls the tool checks it.
      inputSchema: isObject(inputSchema)
        ? (inputSchema as unknown as WebMcpJsonSchema)
        : { type: "object", properties: {} },
      source: "model_context",
      ...(typeof isReadOnly === "boolean" ? { readOnlyHint: isReadOnly } : {}),
    } satisfies WebMcpToolDescriptor);
  }
}
/** Passive WebMCP inspection of native document.modelContext / navigator.modelContext (zero writes/globals). */
export function readContextTools(found: Found): void {
  attempt(() => readTools(found));
}
