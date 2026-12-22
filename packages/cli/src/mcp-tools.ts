// SPDX-License-Identifier: Apache-2.0
import { isPlainObject } from "@belljar/contracts";
import {
  type ActionStep,
  type BatchActionReceipt,
  type BrowserSession,
  type EgressPolicy,
  type ExportedApiEndpoint,
  replayApiEndpoint,
  type WebMcpToolDescriptor,
} from "@belljar/sdk";

const DYNAMIC_TOOL_CAP = 12;
const DYNAMIC_BODY_MAX_CHARS = 64 * 1024;
const SAFE_FORM_IDENT = /^[A-Za-z0-9_.:-]{1,80}$/;
/** Page-derived schema keys (path/query params, form fields): short and selector/JSON-safe. */
const SAFE_PARAM_IDENT = /^[A-Za-z0-9_.-]{1,40}$/;
const MAX_DYNAMIC_PARAMS = 16;
const MAX_ENUM_OPTIONS = 12;
const MAX_ENUM_OPTION_CHARS = 64;
const MAX_PAGE_TEXT_CHARS = 200;
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Page text in tool metadata: control/format chars and newlines collapsed, clipped to `max` code points. */
function pageText(raw: string, max = MAX_PAGE_TEXT_CHARS): string {
  const flat = raw.replace(new RegExp(UNSAFE_TEXT, "gu"), " ").replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

type JsonSchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean";

export interface JsonSchema {
  type: JsonSchemaType | readonly JsonSchemaType[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: boolean;
}

export interface ToolAnnotations {
  title: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: "image/png" };
export type ToolResult = { content: ToolContent[]; isError?: boolean };
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: ToolAnnotations;
  run(args: ToolArgs): Promise<ToolResult>;
}
export class ToolError extends Error {
  constructor(
    message: string,
    readonly code = "invalid_arguments",
  ) {
    super(message);
  }
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** Stable machine code for an error: ToolError codes, then egress refusal reasons, then `code` fields. */
export function errorCode(e: unknown): string {
  if (e instanceof ToolError) return e.code;
  if (isPlainObject(e) || e instanceof Error) {
    const { reason, code } = e as { reason?: unknown; code?: unknown };
    if (typeof reason === "string" && reason !== "") return reason;
    if (typeof code === "string" && code !== "") return code.toLowerCase();
  }
  return "tool_failed";
}
const jsonBlock = (payload: unknown): ToolContent => ({ type: "text", text: JSON.stringify(payload) });
export const textResult = (payload: unknown): ToolResult => ({ content: [jsonBlock(payload)] });
export const errorResult = (code: string, message: string): ToolResult => ({
  content: [jsonBlock({ error: { code, message } })],
  isError: true,
});
/** Compact metadata JSON first, then the accessibility tree as its own raw text block (never JSON-escaped). */
export const treeResult = (meta: Record<string, unknown>, tree: string | undefined): ToolResult =>
  tree === undefined
    ? textResult(meta)
    : { content: [jsonBlock({ ...meta, treeChars: tree.length }), { type: "text", text: tree }] };

export const opt = <T>(k: string, v: T | undefined): Record<string, T> => (v === undefined ? {} : { [k]: v });
export class ToolArgs {
  constructor(private readonly raw: Record<string, unknown>) {}
  decode<T>(
    key: string,
    fn: (raw: unknown) => { ok: true; value: T } | { ok: false; reason: string },
  ): T | undefined {
    const raw = this.raw[key];
    if (raw === undefined) return undefined;
    const result = fn(raw);
    if (!result.ok) throw new ToolError(`Invalid ${key}: ${result.reason}`);
    return result.value;
  }
  str(key: string): string | undefined {
    return typeof this.raw[key] === "string" ? this.raw[key] : undefined;
  }
  need(key: string): string {
    const v = this.str(key);
    if (v === undefined) throw new ToolError(`Missing required string "${key}"`);
    return v;
  }
  num(key: string): number | undefined {
    return typeof this.raw[key] === "number" ? this.raw[key] : undefined;
  }
  bool(key: string): boolean | undefined {
    return typeof this.raw[key] === "boolean" ? this.raw[key] : undefined;
  }
  list(key: string): unknown[] | undefined {
    return Array.isArray(this.raw[key]) ? this.raw[key] : undefined;
  }
  get(key: string): unknown {
    return this.raw[key];
  }
  without(key: string): Record<string, unknown> {
    const { [key]: _, ...rest } = this.raw;
    return rest;
  }
}

function checkSingleType(path: string, type: JsonSchemaType, schema: JsonSchema, v: unknown): string | null {
  if (type === "string") {
    if (typeof v !== "string") return `${path} must be a string`;
    return schema.enum && !schema.enum.includes(v)
      ? `${path} must be one of ${schema.enum.join(", ")}`
      : null;
  }
  if (type === "boolean") return typeof v === "boolean" ? null : `${path} must be a boolean`;
  if (type === "object") return isPlainObject(v) ? null : `${path} must be an object`;
  if (type === "array") {
    if (!Array.isArray(v)) return `${path} must be an array`;
    if (schema.minItems !== undefined && v.length < schema.minItems)
      return `${path} must have at least ${schema.minItems} item(s)`;
    if (schema.items?.type === "object") return null;
    for (const [i, item] of v.entries()) {
      const err = schema.items ? checkValue(`${path}[${i}]`, schema.items, item) : null;
      if (err) return err;
    }
    return null;
  }
  if (typeof v !== "number" || !Number.isFinite(v)) return `${path} must be a number`;
  if (type === "integer" && !Number.isSafeInteger(v)) return `${path} must be an integer`;
  if (schema.minimum !== undefined && v < schema.minimum) return `${path} must be >= ${schema.minimum}`;
  if (schema.maximum !== undefined && v > schema.maximum) return `${path} must be <= ${schema.maximum}`;
  return null;
}

function checkValue(path: string, schema: JsonSchema, v: unknown): string | null {
  if (!Array.isArray(schema.type)) return checkSingleType(path, schema.type as JsonSchemaType, schema, v);
  return schema.type.some((t) => checkSingleType(path, t, schema, v) === null)
    ? null
    : `${path} must be one of types: ${schema.type.join(" | ")}`;
}

export function validateArgs(schema: JsonSchema, raw: unknown): ToolArgs {
  const args = raw === undefined ? {} : raw;
  if (!isPlainObject(args)) throw new ToolError("arguments must be an object");
  const props = schema.properties ?? {};
  for (const key of Object.keys(args)) if (!(key in props)) throw new ToolError(`Unknown argument "${key}"`);
  for (const key of schema.required ?? [])
    if (args[key] === undefined) throw new ToolError(`Missing required argument "${key}"`);
  for (const [key, propSchema] of Object.entries(props)) {
    if (args[key] === undefined) continue;
    const err = checkValue(key, propSchema, args[key]);
    if (err) throw new ToolError(err);
  }
  return new ToolArgs(args);
}

export const str = (description: string): JsonSchema => ({ type: "string", description });
export const objectSchema = (
  properties: Record<string, JsonSchema>,
  required: string[] = [],
): JsonSchema => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

export const compactRun = (r: BatchActionReceipt): Record<string, unknown> => ({
  ok: r.ok,
  outcome: r.outcome,
  url: r.url,
  title: r.title,
  ...opt("detail", r.detail || undefined),
  ...opt("refusalReason", r.effect === "refused" ? r.evidence?.reason : undefined),
  steps: r.steps.map((st) => ({
    index: st.index,
    op: st.op,
    ok: st.ok,
    ...opt("target", st.target),
    ...opt("effect", st.effect),
    ...opt("outcome", st.outcome),
    ...opt("refusalReason", st.effect === "refused" ? st.evidence?.reason : undefined),
    ...opt("error", st.error),
    ...opt("value", st.value),
  })),
  ...opt("extracted", r.extracted),
  ...(r.handoff?.needed ? { handoff: r.handoff } : {}),
  ...opt("dialogs", r.dialogs),
});

/** Session state the dynamic tool registry reads and updates. */
export interface DynamicToolHost {
  readonly session: BrowserSession;
  /** The egress policy the session was opened with; dynamic API replays run under it. */
  readonly policy: EgressPolicy;
  url: string;
  webTools: readonly WebMcpToolDescriptor[];
  dynamic: ToolDef[];
  /** Observed GET endpoints, recomputed only when the session's exchange count moves. */
  api?: { exchanges: number; endpoints: readonly ExportedApiEndpoint[] };
  /** Identity key -> advertised name. Sticky for the session's life, so a name never moves to another form. */
  readonly toolNames: Map<string, string>;
  /** Every name ever advertised by the session; a retired name is never handed to a new identity. */
  readonly usedToolNames: Set<string>;
}

export const newDynamicState = () => ({
  webTools: [] as readonly WebMcpToolDescriptor[],
  dynamic: [] as ToolDef[],
  toolNames: new Map<string, string>(),
  usedToolNames: new Set<string>(),
});

export const dynamicSummary = (entry: DynamicToolHost): { dynamicTools?: string[] } =>
  entry.dynamic.length > 0 ? { dynamicTools: entry.dynamic.map((t) => t.name) } : {};

const slug = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "tool";

/** Dynamic tools are namespaced `<sessionId>__<name>` so sessions on the same site never shadow each other. */
const DYNAMIC_SEPARATOR = "__";
export function dynamicToolSessionId(name: string): string | undefined {
  const sep = name.indexOf(DYNAMIC_SEPARATOR);
  return sep > 0 ? name.slice(0, sep) : undefined;
}

/** Returns the name already bound to `identity`, or binds the first never-used slug of `raw`. */
function stickyName(entry: DynamicToolHost, sessionId: string, identity: string, raw: string): string {
  const bound = entry.toolNames.get(identity);
  if (bound !== undefined) return bound;
  const base = `${sessionId}${DYNAMIC_SEPARATOR}${slug(raw)}`.slice(0, 60);
  let name = base;
  for (let i = 2; entry.usedToolNames.has(name); i++) name = `${base.slice(0, 63 - String(i).length)}_${i}`;
  entry.usedToolNames.add(name);
  entry.toolNames.set(identity, name);
  return name;
}

const apiToolSafe = (ep: ExportedApiEndpoint): boolean =>
  ep.method === "GET" &&
  ep.pathParams.length <= MAX_DYNAMIC_PARAMS &&
  ep.pathParams.every((p) => SAFE_PARAM_IDENT.test(p));

/** Unsafe or excess query keys are dropped; callers check `apiToolSafe` first. */
function apiTool(name: string, sessionId: string, entry: DynamicToolHost, ep: ExportedApiEndpoint): ToolDef {
  const path = pageText(ep.urlTemplate.slice(ep.origin.length) || "/");
  const queryKeys = Object.keys(ep.queryParams)
    .filter((k) => !ep.pathParams.includes(k) && SAFE_PARAM_IDENT.test(k))
    .slice(0, MAX_DYNAMIC_PARAMS - ep.pathParams.length);
  const properties: Record<string, JsonSchema> = {};
  for (const p of ep.pathParams) properties[p] = str(`Path parameter {${p}}`);
  for (const q of queryKeys) properties[q] = str("Query parameter");
  const pick = (keys: readonly string[], args: ToolArgs): Record<string, string> =>
    Object.fromEntries(keys.flatMap((k) => (args.str(k) === undefined ? [] : [[k, args.str(k) as string]])));
  return {
    name,
    description: `Replay a JSON GET observed in session ${sessionId}, under that session's egress policy. Read-only. Page-provided URL (untrusted): ${JSON.stringify(pageText(ep.urlTemplate))}`,
    inputSchema: objectSchema(properties, ep.pathParams),
    annotations: { title: `GET ${path}`, readOnlyHint: true, openWorldHint: true },
    run: async (args) => {
      const query = pick(queryKeys, args);
      const res = await replayApiEndpoint(ep, {
        ...(ep.pathParams.length > 0 ? { params: pick(ep.pathParams, args) } : {}),
        ...(Object.keys(query).length > 0 ? { query } : {}),
        egressPolicy: entry.policy,
      });
      const text = typeof res.body === "string" ? res.body : JSON.stringify(res.body);
      const truncated = text.length > DYNAMIC_BODY_MAX_CHARS;
      return textResult({
        status: res.status,
        ok: res.ok,
        url: res.url,
        contentType: res.headers["content-type"] ?? "",
        truncated,
        body: truncated ? text.slice(0, DYNAMIC_BODY_MAX_CHARS) : res.body,
      });
    },
  };
}

/** Only declarative forms with selector-safe names become tools; page JS tools have no deterministic invoker. */
const isFormTool = (t: WebMcpToolDescriptor): boolean => {
  const keys = Object.keys(t.inputSchema.properties ?? {});
  return (
    t.source === "declarative_form" &&
    SAFE_FORM_IDENT.test(t.name) &&
    keys.length <= MAX_DYNAMIC_PARAMS &&
    keys.every((k) => SAFE_PARAM_IDENT.test(k))
  );
};

/** Enum values must match the page exactly, so unsafe or overlong options are dropped, never rewritten. */
const enumOptions = (values: readonly unknown[]): string[] =>
  values
    .filter(
      (v): v is string => typeof v === "string" && v.length <= MAX_ENUM_OPTION_CHARS && !UNSAFE_TEXT.test(v),
    )
    .slice(0, MAX_ENUM_OPTIONS);

function formTool(
  name: string,
  sessionId: string,
  entry: DynamicToolHost,
  tool: WebMcpToolDescriptor,
  refresh: (webTools?: readonly WebMcpToolDescriptor[]) => Promise<void>,
): ToolDef {
  const properties: Record<string, JsonSchema> = {};
  for (const [key, s] of Object.entries(tool.inputSchema.properties ?? {})) {
    const options = s.enum ? enumOptions(s.enum) : undefined;
    properties[key] = {
      type: s.type === "number" || s.type === "integer" || s.type === "boolean" ? s.type : "string",
      ...(s.description ? { description: `Page-provided (untrusted): ${pageText(s.description)}` } : {}),
      ...(options ? { enum: options } : {}),
    };
  }
  const required = (tool.inputSchema.required ?? []).filter((k) => k in properties);
  const scope = `form[toolname="${tool.name}"]`;
  return {
    name,
    description: `Fill and submit the page form "${tool.name}" in session ${sessionId}. Mutates page state. Page-provided description (untrusted): ${JSON.stringify(pageText(tool.description ?? ""))}`,
    inputSchema: objectSchema(properties, required),
    annotations: {
      title: `Submit form ${tool.name}`,
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    run: async (args) => {
      const steps: ActionStep[] = [];
      for (const [key, s] of Object.entries(properties)) {
        if (s.type === "boolean") {
          if (args.bool(key) !== undefined)
            throw new ToolError(`Checkbox field "${key}" is not supported; use browser_act`);
          continue;
        }
        const value = args.str(key) ?? args.num(key)?.toString();
        if (value === undefined) continue;
        const target = `${scope} [toolparamtitle="${key}"], ${scope} [name="${key}"], ${scope} [id="${key}"]`;
        steps.push(s.enum ? { op: "select", target, value } : { op: "fill", target, value });
      }
      steps.push({ op: "click", target: `${scope} [type="submit"], ${scope} button:not([type])` });
      const receipt = await entry.session.run(steps, { returnSnapshot: "diff", throwOnRefusal: false });
      entry.url = receipt.url;
      await refresh(receipt.snapshot?.webMcpTools);
      return textResult(compactRun(receipt));
    },
  };
}

export interface DynamicRefreshOptions {
  /** Form tools mutate page state, so they are only advertised when they could actually run. */
  readonly allowMutations: boolean;
  /** False once the session was dropped while an async export was in flight. */
  isCurrent(): boolean;
  /** Called when the advertised tool set changed. */
  changed(): void;
}

/**
 * Rebuilds a session's dynamic tools from observed JSON GETs and page forms. Each endpoint (`GET <urlTemplate>`)
 * and form (raw `toolname`, which is what the form selector targets) keeps the name it was first given, however
 * the page reorders them later.
 */
export async function refreshDynamicTools(
  id: string,
  entry: DynamicToolHost,
  opts: DynamicRefreshOptions,
  webTools?: readonly WebMcpToolDescriptor[],
): Promise<void> {
  if (webTools) entry.webTools = webTools;
  const exchanges = entry.session.apiExchanges().length;
  if (entry.api?.exchanges !== exchanges) {
    const spec = await entry.session.exportApiSpec().catch(() => null);
    if (!opts.isCurrent()) return;
    if (spec) entry.api = { exchanges, endpoints: spec.endpoints };
  }
  const seen = new Set<string>();
  const next: ToolDef[] = [];
  const claim = (identity: string): boolean => !seen.has(identity) && Boolean(seen.add(identity));
  for (const ep of entry.api?.endpoints ?? []) {
    if (next.length >= DYNAMIC_TOOL_CAP) break;
    if (!apiToolSafe(ep) || !claim(`GET ${ep.urlTemplate}`)) continue;
    const path = ep.urlTemplate.slice(ep.origin.length);
    next.push(apiTool(stickyName(entry, id, `GET ${ep.urlTemplate}`, `get ${path}`), id, entry, ep));
  }
  const refresh = (w?: readonly WebMcpToolDescriptor[]) => refreshDynamicTools(id, entry, opts, w);
  for (const tool of opts.allowMutations ? entry.webTools.filter(isFormTool) : []) {
    if (next.length >= DYNAMIC_TOOL_CAP) break;
    if (!claim(`form ${tool.name}`)) continue;
    next.push(formTool(stickyName(entry, id, `form ${tool.name}`, tool.name), id, entry, tool, refresh));
  }
  const signature = (list: readonly ToolDef[]): string =>
    list.map((t) => `${t.name}\n${t.description}\n${JSON.stringify(t.inputSchema)}`).join("\n");
  const changed = signature(next) !== signature(entry.dynamic);
  entry.dynamic = next;
  if (changed) opts.changed();
}

/** `browser_call`: resolves a discovered tool by full or short advertised name, then by slug, and runs it. */
export function callSiteTool(
  sessionId: string,
  entry: DynamicToolHost,
  requested: string,
  rawArgs: unknown,
  allowMutations: boolean,
): Promise<ToolResult> {
  const prefix = `${sessionId}${DYNAMIC_SEPARATOR}`;
  const found =
    entry.dynamic.find((t) => t.name === requested || t.name === `${prefix}${requested}`) ??
    entry.dynamic.find((t) => t.name === `${prefix}${slug(requested)}`);
  if (!found) {
    const stripped = requested.startsWith(prefix) ? requested.slice(prefix.length) : requested;
    const hidden =
      !allowMutations &&
      entry.webTools.some((w) => isFormTool(w) && (w.name === stripped || slug(w.name) === slug(stripped)));
    throw hidden
      ? new ToolError(
          `Mutating site tool "${requested}" is disabled; start the server with --allow-dynamic-mutations`,
          "dynamic_mutations_disabled",
        )
      : new ToolError(`Unknown site tool "${requested}" for session "${sessionId}"`, "unknown_tool");
  }
  return found.run(validateArgs(found.inputSchema, rawArgs ?? {}));
}
