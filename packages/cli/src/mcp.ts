// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  decodeHumanizeInput,
  decodePersonaInput,
  decodeStealthInput,
  type HandoffReason,
  normalizeSessionStealth,
  PERSONA_PRESET_NAMES,
  readSecretFile,
  type SessionStealthOptions,
} from "@belljar/contracts";
import {
  type ActionStep,
  type BatchActionReceipt,
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  type EgressPolicy,
  type ExportedApiEndpoint,
  type HandoffEndpoint,
  type LiveViewEndpoint,
  type NetworkRequestPart,
  replayApiEndpoint,
  UnsupportedRemoteOperationError,
  validateRemoteEndpointUrl,
  type WebMcpToolDescriptor,
} from "@belljar/sdk";
import { buildCliEgressPolicy, isLoopbackHostname, normalizeAllowOrigin, parseAllowList } from "./allow.ts";
import {
  type CliCommandSpec,
  formatCommandUsage,
  getStringList,
  getTrimmedString,
  parseCommandArgs,
  parsePositiveIntOption,
} from "./args.ts";
import { parseSessionStealthFlags, STEALTH_SESSION_CLI_OPTIONS } from "./stealth-flags.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([MCP_PROTOCOL_VERSION, "2024-11-05"]);
const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_HTTP_PORT = 8795;
const MAX_TTL_MS = 60 * 60_000;
/** Matches the SDK and `belljar browse` lease default. */
export const DEFAULT_MCP_TTL_MS = 5 * 60_000;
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
const TOOLS_LIST_CHANGED = { jsonrpc: "2.0", method: "notifications/tools/list_changed" } as const;

type JsonRpcId = string | number | null;
type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };
export type McpReply = JsonRpcResponse | JsonRpcResponse[] | null;
export type McpNotification = typeof TOOLS_LIST_CHANGED;

type JsonSchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean";

interface JsonSchema {
  type: JsonSchemaType | readonly JsonSchemaType[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minItems?: number;
  additionalProperties?: boolean;
}

interface ToolAnnotations {
  title: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: "image/png" };
type ToolResult = { content: ToolContent[]; isError?: boolean };
interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: ToolAnnotations;
  run(args: ToolArgs): Promise<ToolResult>;
}
class ToolError extends Error {
  constructor(
    message: string,
    readonly code = "invalid_arguments",
  ) {
    super(message);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** Stable machine code for an error: ToolError codes, then egress refusal reasons, then `code` fields. */
function errorCode(e: unknown): string {
  if (e instanceof ToolError) return e.code;
  if (isRecord(e) || e instanceof Error) {
    const { reason, code } = e as { reason?: unknown; code?: unknown };
    if (typeof reason === "string" && reason !== "") return reason;
    if (typeof code === "string" && code !== "") return code.toLowerCase();
  }
  return "tool_failed";
}
const jsonBlock = (payload: unknown): ToolContent => ({ type: "text", text: JSON.stringify(payload) });
const textResult = (payload: unknown): ToolResult => ({ content: [jsonBlock(payload)] });
const errorResult = (code: string, message: string): ToolResult => ({
  content: [jsonBlock({ error: { code, message } })],
  isError: true,
});
/** Compact metadata JSON first, then the accessibility tree as its own raw text block (never JSON-escaped). */
const treeResult = (meta: Record<string, unknown>, tree: string | undefined): ToolResult =>
  tree === undefined
    ? textResult(meta)
    : { content: [jsonBlock({ ...meta, treeChars: tree.length }), { type: "text", text: tree }] };

const opt = <T>(k: string, v: T | undefined): Record<string, T> => (v === undefined ? {} : { [k]: v });
class ToolArgs {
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
}

function checkSingleType(path: string, type: JsonSchemaType, schema: JsonSchema, v: unknown): string | null {
  if (type === "string") {
    if (typeof v !== "string") return `${path} must be a string`;
    return schema.enum && !schema.enum.includes(v)
      ? `${path} must be one of ${schema.enum.join(", ")}`
      : null;
  }
  if (type === "boolean") return typeof v === "boolean" ? null : `${path} must be a boolean`;
  if (type === "object") return isRecord(v) ? null : `${path} must be an object`;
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

function validateArgs(schema: JsonSchema, raw: unknown): ToolArgs {
  const args = raw === undefined ? {} : raw;
  if (!isRecord(args)) throw new ToolError("arguments must be an object");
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

const waitModes = ["commit", "domcontentloaded", "load"] as const;
const step = (doc: string, ...fields: string[]) => ({ fields, doc });
const targeted = (doc: string, ...fields: string[]) =>
  step(doc, "target", ...fields, "snapshotId", "timeoutMs");
/** Per-op fields and the one-line guidance models see in the step schema. */
const STEP_OPS = {
  goto: step("url (required), waitUntil?", "url", "waitUntil", "timeoutMs"),
  click: targeted("target"),
  hover: targeted("target"),
  fill: targeted("target + value, or target + secret (vault secret name)", "value", "secret"),
  type: targeted("target + text (or secret), delayMs?", "text", "secret", "delayMs"),
  press: targeted('key (e.g. "Enter"), target?', "key"),
  select: targeted("target + value (option value)", "value"),
  scroll: targeted("deltaY (relative px) or y (absolute), target?", "y", "deltaY"),
  back: step("no fields (history back)", "timeoutMs"),
  forward: step("no fields (history forward)", "timeoutMs"),
  upload: targeted("target (file input) + files (absolute paths inside an allowed upload root)", "files"),
  waitFor: step(
    "one of selector, text, networkIdle; idleMs?",
    "selector",
    "text",
    "networkIdle",
    "idleMs",
    "timeoutMs",
  ),
  extract: step("selector?, all? (text of matching nodes)", "selector", "all"),
  eval: step("fn (JS function source; needs --allow-eval)", "fn"),
} satisfies Record<ActionStep["op"], ReturnType<typeof step>>;
const isStepOp = (v: unknown): v is ActionStep["op"] => typeof v === "string" && v in STEP_OPS;

function parseStep(raw: unknown, index: number, allowEval: boolean): ActionStep {
  const where = `steps[${index}]`;
  if (!isRecord(raw)) throw new ToolError(`${where} must be an object`);
  const op = raw.op;
  if (!isStepOp(op)) throw new ToolError(`${where}.op must be one of ${Object.keys(STEP_OPS).join(", ")}`);
  if (op === "eval" && !allowEval)
    throw new ToolError(`${where}: op "eval" is disabled; start the server with --allow-eval to enable it`);
  for (const key of Object.keys(raw))
    if (key !== "op" && !STEP_OPS[op].fields.includes(key))
      throw new ToolError(`${where}: unknown field "${key}" for op "${op}"`);
  const s = (k: string): string | undefined => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.length === 0)
      throw new ToolError(`${where}.${k} must be a non-empty string`);
    return v;
  };
  const req = (k: string): string => {
    const v = s(k);
    if (v === undefined) throw new ToolError(`${where}.${k} is required for op "${op}"`);
    return v;
  };
  const n = (k: string, int = true): number | undefined => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || (int && (!Number.isSafeInteger(v) || v < 0)))
      throw new ToolError(`${where}.${k} must be ${int ? "a non-negative integer" : "a number"}`);
    return v;
  };
  const b = (k: string): boolean | undefined => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v !== "boolean") throw new ToolError(`${where}.${k} must be a boolean`);
    return v;
  };
  const timeout = opt("timeoutMs", n("timeoutMs"));
  const common = { ...opt("snapshotId", n("snapshotId")), ...timeout };
  /** fill/type take literal text or a vault secret name, never both. */
  const literalOrSecret = (k: "value" | "text"): { literal: string } | { secret: string } => {
    const [literal, secret] = [s(k), s("secret")];
    if ((literal === undefined) === (secret === undefined))
      throw new ToolError(`${where}: op "${op}" needs exactly one of "${k}" or "secret"`);
    return secret !== undefined ? { secret } : { literal: literal as string };
  };
  if (op === "goto") {
    const rawWait = s("waitUntil");
    const waitUntil = waitModes.find((m) => m === rawWait);
    if (rawWait !== undefined && !waitUntil)
      throw new ToolError(`${where}.waitUntil must be commit, domcontentloaded, or load`);
    return { op, url: req("url"), ...opt("waitUntil", waitUntil), ...timeout };
  }
  if (op === "click" || op === "hover") return { op, target: req("target"), ...common };
  if (op === "back" || op === "forward") return { op, ...timeout };
  if (op === "select") return { op, target: req("target"), value: req("value"), ...common };
  if (op === "press") return { op, key: req("key"), ...opt("target", s("target")), ...common };
  if (op === "extract") return { op, ...opt("selector", s("selector")), ...opt("all", b("all")) };
  if (op === "eval") return { op, fn: req("fn") };
  if (op === "upload") {
    const files = raw.files;
    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      !files.every((f): f is string => typeof f === "string" && f.length > 0)
    )
      throw new ToolError(`${where}.files must be a non-empty array of absolute paths`);
    return { op, target: req("target"), files, ...common };
  }
  if (op === "fill") {
    const v = literalOrSecret("value");
    return "secret" in v
      ? { op, target: req("target"), secret: v.secret, ...common }
      : { op, target: req("target"), value: v.literal, ...common };
  }
  if (op === "type") {
    const v = literalOrSecret("text");
    const delay = opt("delayMs", n("delayMs"));
    return "secret" in v
      ? { op, target: req("target"), secret: v.secret, ...delay, ...common }
      : { op, target: req("target"), text: v.literal, ...delay, ...common };
  }
  if (op === "scroll")
    return {
      op,
      ...opt("target", s("target")),
      ...opt("y", n("y", false)),
      ...opt("deltaY", n("deltaY", false)),
      ...common,
    };
  return {
    op,
    ...opt("selector", s("selector")),
    ...opt("text", s("text")),
    ...opt("networkIdle", b("networkIdle")),
    ...opt("idleMs", n("idleMs")),
    ...timeout,
  };
}

const dynamicSummary = (entry: SessionEntry): { dynamicTools?: string[] } =>
  entry.dynamic.length > 0 ? { dynamicTools: entry.dynamic.map((t) => t.name) } : {};

const compactRun = (r: BatchActionReceipt): Record<string, unknown> => ({
  ok: r.ok,
  outcome: r.outcome,
  url: r.url,
  title: r.title,
  ...opt("detail", r.detail || undefined),
  steps: r.steps.map((st) => ({
    index: st.index,
    op: st.op,
    ok: st.ok,
    ...opt("target", st.target),
    ...opt("effect", st.effect),
    ...opt("outcome", st.outcome),
    ...opt("error", st.error),
    ...opt("value", st.value),
  })),
  ...opt("extracted", r.extracted),
  ...(r.handoff?.needed ? { handoff: r.handoff } : {}),
});

const str = (description: string): JsonSchema => ({ type: "string", description });
const enumStr = (values: readonly string[], description?: string): JsonSchema => ({
  type: "string",
  enum: [...values],
  ...opt("description", description),
});
const integer = (minimum: number, maximum?: number, description?: string): JsonSchema => ({
  type: "integer",
  minimum,
  ...opt("maximum", maximum),
  ...opt("description", description),
});
const toggle = (description: string): JsonSchema => ({ type: ["boolean", "object"], description });
const bool = (description: string): JsonSchema => ({ type: "boolean", description });
const sessionIdSchema: JsonSchema = str("Session id from browser_open");
const objectSchema = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

const sessionSchema = (properties: Record<string, JsonSchema> = {}, ...required: string[]) =>
  objectSchema({ sessionId: sessionIdSchema, ...properties }, ["sessionId", ...required]);
const HANDOFF_REASONS: readonly HandoffReason[] = [
  "manual",
  "auth_required",
  "interactive_challenge",
  "security_block",
];
const networkParts: NetworkRequestPart[] = [
  "summary",
  "request_headers",
  "response_headers",
  "response_body",
];
const readOnly = (title: string): ToolAnnotations => ({ title, readOnlyHint: true, openWorldHint: false });

function stepItemSchema(allowEval: boolean): JsonSchema {
  const ops = (Object.keys(STEP_OPS) as ActionStep["op"][]).filter((op) => allowEval || op !== "eval");
  const guide = ops.map((op) => `${op}: ${STEP_OPS[op].doc}`).join("; ");
  const forOps = (...names: string[]): string => `Used by ${names.join(", ")}.`;
  return {
    type: "object",
    description: `One action; set op plus only that op's fields. ${guide}. Targets are @eN refs from browser_snapshot (or CSS selectors). snapshotId and timeoutMs are optional on every targeted op.`,
    properties: {
      op: enumStr(ops),
      target: str(
        `@eN ref or CSS selector. ${forOps("click", "hover", "fill", "type", "select", "upload", "press", "scroll")}`,
      ),
      value: str(`Literal value. ${forOps("fill", "select")}`),
      secret: str(
        `Vault secret name, resolved only on its allowed origin; never echoed. ${forOps("fill", "type")}`,
      ),
      text: str(`Text to type, or text to wait for. ${forOps("type", "waitFor")}`),
      key: str(`Key name such as Enter, Tab, ArrowDown. ${forOps("press")}`),
      url: str(`Absolute URL. ${forOps("goto")}`),
      waitUntil: enumStr(waitModes, forOps("goto")),
      selector: str(`CSS selector. ${forOps("waitFor", "extract")}`),
      files: {
        type: "array",
        items: { type: "string" },
        description: `Absolute file paths inside an allowed upload root. ${forOps("upload")}`,
      },
      deltaY: {
        type: "number",
        description: `Relative scroll in px (negative scrolls up). ${forOps("scroll")}`,
      },
      y: { type: "number", description: `Absolute scroll position in px. ${forOps("scroll")}` },
      delayMs: integer(0, undefined, `Per-key delay. ${forOps("type")}`),
      networkIdle: bool(forOps("waitFor")),
      idleMs: integer(0, undefined, forOps("waitFor")),
      all: bool(`Return every match. ${forOps("extract")}`),
      ...(allowEval ? { fn: str(`JS function source. ${forOps("eval")}`) } : {}),
      snapshotId: integer(0, undefined, "Snapshot the @eN refs came from"),
      timeoutMs: integer(0),
    },
    required: ["op"],
    additionalProperties: false,
  };
}

type ActiveHandoff =
  | { readonly kind: "endpoint"; readonly endpoint: HandoffEndpoint; readonly reason: HandoffReason }
  | { readonly kind: "live_view"; readonly view: LiveViewEndpoint; readonly reason: HandoffReason };

interface SessionEntry {
  readonly session: BrowserSession;
  readonly createdAtMs: number;
  /** The egress policy the session was opened with; dynamic API replays run under it. */
  readonly policy: EgressPolicy;
  url: string;
  webTools: readonly WebMcpToolDescriptor[];
  dynamic: ToolDef[];
  /** Observed GET endpoints, recomputed only when the session's exchange count moves. */
  api?: { exchanges: number; endpoints: readonly ExportedApiEndpoint[] };
  handoff?: ActiveHandoff;
}

const slug = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "tool";

/** Dynamic tools are namespaced `<sessionId>__<name>` so sessions on the same site never shadow each other. */
const DYNAMIC_SEPARATOR = "__";
function claimName(sessionId: string, raw: string, taken: Set<string>): string {
  const base = `${sessionId}${DYNAMIC_SEPARATOR}${slug(raw)}`.slice(0, 60);
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base.slice(0, 63 - String(i).length)}_${i}`;
  taken.add(name);
  return name;
}

/** Null when the endpoint's path params cannot be exposed safely; unsafe or excess query keys are dropped. */
function apiTool(
  name: string,
  sessionId: string,
  entry: SessionEntry,
  ep: ExportedApiEndpoint,
): ToolDef | null {
  if (ep.pathParams.length > MAX_DYNAMIC_PARAMS || !ep.pathParams.every((p) => SAFE_PARAM_IDENT.test(p)))
    return null;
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
  entry: SessionEntry,
  tool: WebMcpToolDescriptor,
  refresh: (webTools?: readonly WebMcpToolDescriptor[]) => Promise<void>,
): ToolDef {
  const fields = Object.entries(tool.inputSchema.properties ?? {});
  const properties: Record<string, JsonSchema> = {};
  for (const [key, s] of fields) {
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

export interface McpHandlerOptions {
  /** Browser factory, invoked lazily on the first browser_open. Defaults to local Chrome with no warm pool. */
  createBrowser?: () => BelljarBrowser;
  maxSessions?: number;
  /** Lets browser_open allow-lists name loopback origins. Off by default. */
  allowLoopbackEgress?: boolean;
  /** Lets browser_act run `eval` steps. Off by default. */
  allowEval?: boolean;
  /** Lists and runs session-born page form tools (readOnlyHint: false). Off by default. */
  allowDynamicMutations?: boolean;
  /**
   * Operator egress ceiling (`belljar mcp --allow`). When set, browser_open may omit `allow` and inherit it,
   * and any `allow` it does pass must stay inside it.
   */
  allowCeiling?: readonly string[];
  /** Default stealth/persona/humanize options applied to browser_open unless overridden by tool arguments. */
  defaultStealth?: SessionStealthOptions;
  /** Receives server-initiated notifications (`notifications/tools/list_changed`). */
  onNotification?: (notification: McpNotification) => void;
}

export interface McpHandler {
  handle(message: unknown): Promise<McpReply>;
  readonly activeSessionCount: number;
  /** Bumped whenever the dynamic tool set changes (also signalled via `onNotification`). */
  readonly toolsRevision: number;
  readonly toolNames: readonly string[];
  close(): Promise<void>;
}

export function createMcpHandler(options: McpHandlerOptions = {}): McpHandler {
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const allowLoopbackEgress = options.allowLoopbackEgress === true;
  const allowEval = options.allowEval === true;
  const allowDynamicMutations = options.allowDynamicMutations === true;
  const ceiling = options.allowCeiling?.length
    ? options.allowCeiling.map((e) => normalizeAllowOrigin(e) ?? e.trim())
    : null;
  const expiresInMs = (entry: SessionEntry): number =>
    Math.max(0, entry.session.lease.deadlineMs - Date.now());
  const notify = options.onNotification ?? (() => {});
  let toolsRevision = 0;
  const toolsChanged = (): void => {
    toolsRevision += 1;
    notify(TOOLS_LIST_CHANGED);
  };
  const makeBrowser =
    options.createBrowser ?? (() => createBrowser({ warmPoolSize: 0, maxConcurrent: maxSessions }));
  const sessions = new Map<string, SessionEntry>();
  const pendingOpens = new Set<Promise<unknown>>();
  let browser: BelljarBrowser | null = null;
  let closing: Promise<void> | null = null;

  const closeActiveHandoff = async (entry: SessionEntry): Promise<void> => {
    const active = entry.handoff;
    entry.handoff = undefined;
    if (active)
      await (active.kind === "endpoint" ? active.endpoint.close() : active.view.close()).catch(() => {});
  };
  const dropSession = (id: string, entry: SessionEntry): void => {
    if (sessions.delete(id) && entry.dynamic.length > 0) toolsChanged();
  };
  const retireExpired = async (id: string, entry: SessionEntry): Promise<void> => {
    dropSession(id, entry);
    await closeActiveHandoff(entry);
    await entry.session.close("completed").catch(() => {});
  };
  const liveEntry = async (id: string): Promise<SessionEntry> => {
    const entry = sessions.get(id);
    if (!entry) throw new ToolError(`Unknown sessionId "${id}" (see browser_sessions)`, "unknown_session");
    if (entry.session.lease.deadlineMs <= Date.now()) {
      await retireExpired(id, entry);
      throw new ToolError(`Session "${id}" expired; open a new one`, "session_expired");
    }
    return entry;
  };
  const getEntry = (args: ToolArgs): Promise<SessionEntry> => liveEntry(args.need("sessionId"));
  const withSession =
    (
      run: (session: BrowserSession, args: ToolArgs, entry: SessionEntry) => Promise<ToolResult>,
    ): ToolDef["run"] =>
    async (args) => {
      const entry = await getEntry(args);
      return run(entry.session, args, entry);
    };

  /** Rebuilds a session's dynamic tools from observed JSON GETs and page forms; notifies on change. */
  const refreshDynamic = async (
    id: string,
    entry: SessionEntry,
    webTools?: readonly WebMcpToolDescriptor[],
  ): Promise<void> => {
    if (webTools) entry.webTools = webTools;
    const exchanges = entry.session.apiExchanges().length;
    if (entry.api?.exchanges !== exchanges) {
      const spec = await entry.session.exportApiSpec().catch(() => null);
      if (sessions.get(id) !== entry) return;
      if (spec) entry.api = { exchanges, endpoints: spec.endpoints };
    }
    const taken = new Set<string>();
    const seen = new Set<string>();
    const next: ToolDef[] = [];
    for (const ep of entry.api?.endpoints ?? []) {
      if (next.length >= DYNAMIC_TOOL_CAP) break;
      if (ep.method !== "GET" || seen.has(ep.urlTemplate)) continue;
      seen.add(ep.urlTemplate);
      const path = ep.urlTemplate.slice(ep.origin.length);
      const tool = apiTool(claimName(id, `get ${path}`, taken), id, entry, ep);
      if (tool) next.push(tool);
    }
    // Form tools mutate page state, so they are only advertised when they could actually run.
    for (const tool of allowDynamicMutations ? entry.webTools.filter(isFormTool) : []) {
      if (next.length >= DYNAMIC_TOOL_CAP) break;
      next.push(
        formTool(claimName(id, tool.name, taken), id, entry, tool, (w) => refreshDynamic(id, entry, w)),
      );
    }
    const signature = (list: readonly ToolDef[]): string =>
      list.map((t) => `${t.name}\n${t.description}\n${JSON.stringify(t.inputSchema)}`).join("\n");
    const changed = signature(next) !== signature(entry.dynamic);
    entry.dynamic = next;
    if (changed) toolsChanged();
  };

  const openSession = async (args: ToolArgs): Promise<ToolResult> => {
    const url = args.need("url");
    const target = URL.parse(url);
    if (!target || (target.protocol !== "http:" && target.protocol !== "https:") || !target.hostname)
      throw new ToolError(`url must be an absolute http(s) URL: ${url}`);
    const requested = (args.list("allow") ?? []).map((v) => String(v));
    const allowCheck = parseAllowList(requested, {
      allowLoopback: allowLoopbackEgress,
      requireNonEmpty: true,
      ...(ceiling ? { ceiling } : {}),
      flagName: "allow",
      loopbackHint: "start the server with --allow-loopback-egress",
    });
    if (!allowCheck.ok) throw new ToolError(allowCheck.message, allowCheck.code);
    const allow = [...allowCheck.value.entries];
    const now = Date.now();
    for (const [id, entry] of sessions)
      if (entry.session.lease.deadlineMs <= now) await retireExpired(id, entry);
    if (sessions.size + pendingOpens.size >= maxSessions)
      throw new ToolError(
        `Session cap reached (${maxSessions}); close one with browser_close`,
        "session_cap_reached",
      );
    browser ??= makeBrowser();
    const egressPolicy: EgressPolicy = {
      ...(args.bool("stripResources") ? { stripResourceTypes: ["image", "media", "font"] } : {}),
      ...(args.num("maxBytes") !== undefined ? { maxBytes: args.num("maxBytes") } : {}),
    };
    const stealth = args.decode("stealth", decodeStealthInput);
    const persona = args.decode("persona", decodePersonaInput);
    const humanize = args.decode("humanize", decodeHumanizeInput);
    const defaults = stealth === false ? {} : normalizeSessionStealth(options.defaultStealth ?? {});
    const requestedOptions = normalizeSessionStealth({
      ...opt("stealth", stealth),
      ...opt("persona", persona),
      ...opt("humanize", humanize),
    });
    const opening = browser.open({
      allow,
      egressPolicy,
      ttlMs: args.num("ttlMs") ?? DEFAULT_MCP_TTL_MS,
      ...defaults,
      ...requestedOptions,
    });
    pendingOpens.add(opening);
    let session: BrowserSession;
    try {
      session = await opening;
    } finally {
      pendingOpens.delete(opening);
    }
    if (closing) {
      await session.close("pool_shutdown");
      throw new ToolError("MCP server is shutting down", "shutting_down");
    }
    try {
      const nav = await session.goto(url, { waitUntil: "load", timeoutMs: 30_000 });
      const snap = await session.snapshot({ diff: false });
      let sessionId: string;
      do sessionId = `s${randomBytes(6).toString("hex")}`;
      while (sessions.has(sessionId));
      const entry: SessionEntry = {
        session,
        createdAtMs: Date.now(),
        policy: buildCliEgressPolicy(allowCheck.value, egressPolicy),
        url: snap.url,
        webTools: [],
        dynamic: [],
      };
      sessions.set(sessionId, entry);
      try {
        await refreshDynamic(sessionId, entry, snap.webMcpTools);
      } catch (error) {
        dropSession(sessionId, entry);
        throw error;
      }
      const p = session.persona;
      return treeResult(
        {
          sessionId,
          url: snap.url,
          title: snap.title,
          ...opt("status", nav.status),
          snapshotId: snap.snapshotId,
          refCount: Object.keys(snap.nodes).length,
          expiresInMs: expiresInMs(entry),
          ...(p ? { persona: { id: p.id, preset: p.preset, geo: p.geo } } : {}),
          ...dynamicSummary(entry),
        },
        snap.tree,
      );
    } catch (error) {
      await session.close("completed").catch(() => {});
      throw error;
    }
  };

  const tools: ToolDef[] = [
    {
      name: "browser_open",
      description: `Open a fresh, isolated Chrome session, navigate to url, and return metadata JSON followed by the raw accessibility tree as a second text block. Egress is deny-by-default: ${
        ceiling
          ? `allow defaults to the operator ceiling (${ceiling.join(", ")}) and may only narrow it`
          : 'allow must list origins (or "*" for public internet)'
      }; private, loopback, and metadata IPs stay blocked.`,
      inputSchema: objectSchema(
        {
          url: str("Absolute http(s) URL"),
          allow: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description: 'Allowed origins, or ["*"]',
          },
          stripResources: bool("Block images, media, and fonts"),
          maxBytes: integer(1, undefined, "Egress byte budget for the session"),
          ttlMs: integer(1_000, MAX_TTL_MS, `Session lifetime (default ${DEFAULT_MCP_TTL_MS})`),
          stealth: toggle(
            "Enable host-coherent persona ('auto') plus humanized input physics (true, false, or { persona, humanize })",
          ),
          persona: {
            type: ["string", "object"],
            description: `Persona preset (${PERSONA_PRESET_NAMES.join("|")}) or PersonaOptions object ({ preset?, geo?, seed?, locale?, timeZone?, colorScheme?, viewport?, screen?, windowPosition?, hardwareConcurrency? })`,
          },
          humanize: toggle(
            "Default human input physics for this session (boolean or { speed?, seed?, pointer?, keyboard?, scroll? })",
          ),
        },
        ceiling ? ["url"] : ["url", "allow"],
      ),
      annotations: { title: "Open browser session", destructiveHint: false, openWorldHint: true },
      run: openSession,
    },
    {
      name: "browser_snapshot",
      description:
        "Return metadata JSON, then the page's accessibility tree (stable @eN refs) as a raw text block. With search, the second block holds only matching lines plus their ancestors (refs are not renumbered).",
      inputSchema: sessionSchema({
        search: str("Case-insensitive text to find"),
        contextLines: integer(0, 20),
        diffOnly: bool("Only lines changed since the previous snapshot"),
        maxNodes: integer(1),
      }),
      annotations: readOnly("Snapshot page"),
      run: withSession(async (session, args, entry) => {
        const search = args.str("search");
        const maxNodes = args.num("maxNodes");
        if (search !== undefined) {
          const found = await session.searchSnapshot(search, {
            ...opt("contextLines", args.num("contextLines")),
            ...(maxNodes !== undefined ? { snapshotOptions: { maxNodes } } : {}),
          });
          await refreshDynamic(args.need("sessionId"), entry);
          const { matchText, ...meta } = found;
          return treeResult({ ...meta, expiresInMs: expiresInMs(entry) }, matchText);
        }
        const snap = await session.snapshot({
          diff: args.bool("diffOnly") === true,
          ...opt("maxNodes", maxNodes),
        });
        entry.url = snap.url;
        await refreshDynamic(args.need("sessionId"), entry, snap.webMcpTools);
        return treeResult(
          {
            ...dynamicSummary(entry),
            snapshotId: snap.snapshotId,
            url: snap.url,
            title: snap.title,
            diffMode: snap.diffMode,
            refCount: Object.keys(snap.nodes).length,
            expiresInMs: expiresInMs(entry),
          },
          snap.tree,
        );
      }),
    },
    {
      name: "browser_act",
      description:
        "Optionally navigate (gotoUrl), then run action steps (click, hover, fill, type, press, select, scroll, back, forward, upload, waitFor, extract, goto). Returns per-step receipts as JSON, then the snapshot diff as a raw text block.",
      inputSchema: sessionSchema({
        gotoUrl: str("Navigate here before running steps"),
        steps: { type: "array", items: stepItemSchema(allowEval) },
        humanize: toggle(
          "Override session human input physics for this call (boolean or { speed?, seed?, pointer?, keyboard?, scroll? })",
        ),
      }),
      annotations: {
        title: "Act on page",
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      run: async (args) => {
        const steps = (args.list("steps") ?? []).map((raw, i) => parseStep(raw, i, allowEval));
        const gotoUrl = args.str("gotoUrl");
        if (steps.length === 0 && gotoUrl === undefined) throw new ToolError("Provide steps and/or gotoUrl");
        const entry = await getEntry(args);
        const { session } = entry;
        const nav = gotoUrl
          ? await session.goto(gotoUrl, { waitUntil: "load", timeoutMs: 30_000 })
          : undefined;
        const navSummary = nav && {
          url: nav.url,
          outcome: nav.receipt.outcome,
          ...opt("status", nav.status),
        };
        const sessionId = args.need("sessionId");
        if (steps.length === 0) {
          const snap = await session.snapshot({ diff: true });
          entry.url = snap.url;
          await refreshDynamic(sessionId, entry, snap.webMcpTools);
          return treeResult(
            {
              ...dynamicSummary(entry),
              ok: nav?.receipt.outcome === "ok",
              navigation: navSummary,
              snapshot: { snapshotId: snap.snapshotId, diffMode: snap.diffMode },
              expiresInMs: expiresInMs(entry),
            },
            snap.tree,
          );
        }
        const humanize = args.decode("humanize", decodeHumanizeInput);
        const receipt = await session.run(steps, {
          returnSnapshot: "diff",
          throwOnRefusal: false,
          ...opt("humanize", humanize),
        });
        entry.url = receipt.url;
        await refreshDynamic(sessionId, entry, receipt.snapshot?.webMcpTools);
        const snap = receipt.snapshot;
        return treeResult(
          {
            ...compactRun(receipt),
            ...dynamicSummary(entry),
            ...opt("navigation", navSummary),
            ...(snap ? { snapshot: { snapshotId: snap.snapshotId, diffMode: snap.diffMode } } : {}),
            expiresInMs: expiresInMs(entry),
          },
          snap?.tree,
        );
      },
    },
    {
      name: "browser_screenshot",
      description: "Capture a PNG screenshot of the current viewport.",
      inputSchema: sessionSchema(),
      annotations: readOnly("Screenshot"),
      run: withSession(async (session) => ({
        content: [
          {
            type: "image",
            data: Buffer.from(await session.screenshot()).toString("base64"),
            mimeType: "image/png",
          },
        ],
      })),
    },
    {
      name: "browser_tabs",
      description:
        "Manage tabs: list (default), new (optional url), switch (targetId), or close (targetId). Returns the tab list afterwards.",
      inputSchema: sessionSchema({
        action: enumStr(["list", "new", "switch", "close"]),
        url: str("For new: URL to open (must be allowed by the session)"),
        targetId: str("For switch/close: tab targetId from list"),
      }),
      annotations: { title: "Manage tabs", destructiveHint: false, openWorldHint: true },
      run: withSession(async (session, args, entry) => {
        const action = args.str("action") ?? "list";
        const needTarget = (): string => {
          const id = args.str("targetId");
          if (!id) throw new ToolError(`action "${action}" requires targetId`);
          return id;
        };
        if (action === "new") await session.newTab(args.str("url"));
        else if (action === "switch") await session.switchTab(needTarget());
        else if (action === "close") await session.closeTab(needTarget());
        const tabs = await session.tabs();
        entry.url = tabs.find((t) => t.active)?.url ?? entry.url;
        return textResult({ action, tabs, expiresInMs: expiresInMs(entry) });
      }),
    },
    {
      name: "browser_network_requests",
      description:
        "List captured network requests as compact summaries. Use browser_network_request for details.",
      inputSchema: sessionSchema({
        urlPattern: str("Case-insensitive URL substring"),
        resourceType: str("e.g. document, xhr, fetch, image, script"),
        statusMin: integer(0),
        statusMax: integer(0),
        onlyFailed: { type: "boolean" },
        limit: integer(1, 500),
      }),
      annotations: readOnly("List network requests"),
      run: withSession(async (session, args) =>
        textResult(
          session.listNetworkRequests({
            ...opt("urlPattern", args.str("urlPattern")),
            ...opt("resourceType", args.str("resourceType")),
            ...opt("statusMin", args.num("statusMin")),
            ...opt("statusMax", args.num("statusMax")),
            ...opt("onlyFailed", args.bool("onlyFailed")),
            ...opt("limit", args.num("limit")),
          }),
        ),
      ),
    },
    {
      name: "browser_network_request",
      description:
        "Read one part of a captured request: summary, request_headers, response_headers, or response_body.",
      inputSchema: sessionSchema(
        { requestId: { type: "string" }, part: enumStr(networkParts), maxBodyChars: integer(0, 1_000_000) },
        "requestId",
        "part",
      ),
      annotations: readOnly("Inspect network request"),
      run: withSession(async (session, args) => {
        const requestId = args.need("requestId");
        const raw = args.need("part");
        const part = networkParts.find((value) => value === raw);
        if (!part) throw new ToolError(`Invalid part "${raw}"`);
        const detail = session.inspectNetworkRequest(
          requestId,
          part,
          opt("maxBodyChars", args.num("maxBodyChars")),
        );
        if (!detail) throw new ToolError(`Unknown requestId "${requestId}" (see browser_network_requests)`);
        return textResult(detail);
      }),
    },
    {
      name: "browser_detect_handoff",
      description:
        "Classify whether the page is a challenge, login wall, or block that needs a human handoff.",
      inputSchema: sessionSchema(),
      annotations: readOnly("Detect handoff"),
      run: withSession(async (session) => textResult(await session.detectHandoff())),
    },
    {
      name: "browser_yield",
      description:
        "Pause automation for human-in-the-loop gate resolution (CAPTCHA, login, 2FA, payment) and return a viewer URL, or inspect status, resume, or cancel an active handoff.",
      inputSchema: sessionSchema({
        action: enumStr(["start", "status", "resume", "cancel"], 'Handoff action (default: "start")'),
        reason: enumStr(HANDOFF_REASONS, 'Pause reason for start (default: "manual")'),
        ttlMs: integer(1_000, MAX_TTL_MS, "Viewer URL lifetime in ms"),
      }),
      annotations: { title: "Human handoff", destructiveHint: false, openWorldHint: false },
      run: withSession(async (session, args, entry) => {
        const sessionId = args.need("sessionId");
        const action = args.str("action") ?? "start";
        const handoff = session.handoff();
        if (action === "status") {
          const active = entry.handoff;
          if (!active)
            return textResult({
              sessionId,
              state: handoff.state,
              active: false,
              expiresInMs: expiresInMs(entry),
            });
          const snap = describeActiveHandoff(sessionId, active, expiresInMs(entry));
          if (snap.closed) entry.handoff = undefined;
          return textResult({ ...snap.payload, state: handoff.state, active: snap.paused });
        }
        if (action === "resume" || action === "cancel") {
          await closeActiveHandoff(entry);
          if (handoff.state === "paused_for_human")
            await (action === "resume" ? handoff.resume() : handoff.cancel());
          const status = action === "resume" ? "resumed" : "cancelled";
          return textResult({ sessionId, status, state: handoff.state, expiresInMs: expiresInMs(entry) });
        }
        if (entry.handoff) {
          const snap = describeActiveHandoff(sessionId, entry.handoff, expiresInMs(entry));
          if (snap.paused)
            return textResult({ ...snap.payload, status: "paused", handoffState: handoff.state });
          entry.handoff = undefined;
        }
        const reason = HANDOFF_REASONS.find((r) => r === args.str("reason")) ?? "manual";
        const ttlOpt = opt("ttlMs", args.num("ttlMs"));
        try {
          const endpoint = await session.openHandoffEndpoint({ reason, includeViewerUrl: true, ...ttlOpt });
          entry.handoff = { kind: "endpoint", endpoint, reason };
        } catch (error) {
          if (!(error instanceof UnsupportedRemoteOperationError)) throw error;
          await handoff.pause(reason);
          try {
            const view = await session.openLiveView({ mode: "interactive", ...ttlOpt });
            entry.handoff = { kind: "live_view", view, reason };
          } catch (viewError) {
            await handoff.cancel().catch(() => {});
            throw viewError;
          }
        }
        const snap = describeActiveHandoff(sessionId, entry.handoff, expiresInMs(entry));
        return textResult({ ...snap.payload, status: "paused", handoffState: handoff.state });
      }),
    },
    {
      name: "browser_call",
      description:
        "Invoke a discovered site API or WebMCP form tool by short name or <sessionId>__<tool> from dynamicTools without requiring dynamic tool list reloads.",
      inputSchema: sessionSchema(
        {
          tool: str("Discovered tool name (short name or <sessionId>__<tool> from dynamicTools)"),
          args: { type: "object", description: "Arguments for the discovered tool" },
        },
        "tool",
      ),
      annotations: { title: "Call site tool", destructiveHint: true, openWorldHint: true },
      run: withSession(async (_session, args, entry) => {
        const sessionId = args.need("sessionId");
        const requested = args.need("tool").trim();
        const prefix = `${sessionId}${DYNAMIC_SEPARATOR}`;
        const found = entry.dynamic.find(
          (t) =>
            t.name === requested ||
            t.name === `${prefix}${requested}` ||
            t.name === `${prefix}${slug(requested)}`,
        );
        if (!found) {
          const stripped = requested.startsWith(prefix) ? requested.slice(prefix.length) : requested;
          const hidden =
            !allowDynamicMutations &&
            entry.webTools.some(
              (w) => isFormTool(w) && (w.name === stripped || slug(w.name) === slug(stripped)),
            );
          throw hidden
            ? new ToolError(
                `Mutating site tool "${requested}" is disabled; start the server with --allow-dynamic-mutations`,
                "dynamic_mutations_disabled",
              )
            : new ToolError(`Unknown site tool "${requested}" for session "${sessionId}"`, "unknown_tool");
        }
        return found.run(validateArgs(found.inputSchema, args.get("args") ?? {}));
      }),
    },
    {
      name: "browser_sessions",
      description: "List active browser sessions.",
      inputSchema: objectSchema({}),
      annotations: readOnly("List sessions"),
      run: async () =>
        textResult(
          [...sessions].map(([sessionId, entry]) => ({
            sessionId,
            url: entry.url,
            createdAtMs: entry.createdAtMs,
            expiresInMs: expiresInMs(entry),
          })),
        ),
    },
    {
      name: "browser_close",
      description: "Close a session and reap its Chrome process. Closing an unknown session is a no-op.",
      inputSchema: sessionSchema(),
      annotations: { title: "Close session", idempotentHint: true, openWorldHint: false },
      run: async (args) => {
        const sessionId = args.need("sessionId");
        const entry = sessions.get(sessionId);
        if (!entry) return textResult({ sessionId, closed: false, reason: "unknown_session" });
        dropSession(sessionId, entry);
        await closeActiveHandoff(entry);
        const { outcome } = await entry.session.close("completed");
        return textResult({ sessionId, closed: true, outcome });
      },
    },
  ];
  const toolsByName = new Map(tools.map((t) => [t.name, t]));
  const dynamicOwner = (name: string): { id: string; tool: ToolDef } | undefined => {
    const sep = name.indexOf(DYNAMIC_SEPARATOR);
    if (sep <= 0) return undefined;
    const id = name.slice(0, sep);
    const tool = sessions.get(id)?.dynamic.find((t) => t.name === name);
    return tool ? { id, tool } : undefined;
  };

  const callTool = async (params: Record<string, unknown>): Promise<ToolResult | JsonRpcErrorShape> => {
    const name = params.name;
    const owner = typeof name === "string" && !toolsByName.has(name) ? dynamicOwner(name) : undefined;
    const tool = typeof name === "string" ? (toolsByName.get(name) ?? owner?.tool) : undefined;
    if (!tool) return { code: -32602, message: `Unknown tool: ${String(name)}` };
    if (closing) return errorResult("shutting_down", "MCP server is shutting down");
    try {
      if (owner) await liveEntry(owner.id);
      return await tool.run(validateArgs(tool.inputSchema, params.arguments));
    } catch (error) {
      return errorResult(errorCode(error), errorMessage(error));
    }
  };

  const handleOne = async (msg: unknown): Promise<JsonRpcResponse | null> => {
    if (!isRecord(msg) || msg.jsonrpc !== "2.0") return rpcError(null, -32600, "Invalid Request");
    const hasId = "id" in msg;
    const id: JsonRpcId = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;
    if (typeof msg.method !== "string")
      return "result" in msg || "error" in msg ? null : rpcError(id, -32600, "Invalid Request");
    if (!hasId) return null; // notifications: initialized, cancelled, etc.
    const params = isRecord(msg.params) ? msg.params : {};
    if (msg.method === "ping") return rpcResult(id, {});
    if (msg.method === "initialize") {
      const req = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion:
          typeof req === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(req) ? req : MCP_PROTOCOL_VERSION,
        capabilities: { tools: options.onNotification ? { listChanged: true } : {} },
        serverInfo: { name: "belljar", version: "0.1.0" },
        instructions: `Start with browser_open (${ceiling ? "allow defaults to the operator ceiling" : "allow-list required"}). Use browser_snapshot with search to find @eN refs, then browser_act. Snapshots arrive as a metadata JSON block followed by the raw tree. Sessions expire after ${DEFAULT_MCP_TTL_MS / 60_000} minutes by default; close them with browser_close.`,
      });
    }
    if (msg.method === "tools/list") {
      const now = Date.now();
      const live = [...sessions.values()].filter((e) => e.session.lease.deadlineMs > now);
      return rpcResult(id, {
        tools: [...tools, ...live.flatMap((entry) => entry.dynamic)].map(({ run: _run, ...def }) => def),
      });
    }
    if (msg.method === "tools/call") {
      const out = await callTool(params);
      return "code" in out ? rpcError(id, out.code, out.message) : rpcResult(id, out);
    }
    return rpcError(id, -32601, `Method not found: ${msg.method}`);
  };

  return {
    async handle(message) {
      if (!Array.isArray(message)) return handleOne(message);
      if (message.length === 0) return rpcError(null, -32600, "Invalid Request: empty batch");
      const replies = (await Promise.all(message.map(handleOne))).filter((reply) => reply !== null);
      return replies.length > 0 ? replies : null;
    },
    get activeSessionCount() {
      return sessions.size;
    },
    get toolsRevision() {
      return toolsRevision;
    },
    toolNames: tools.map((t) => t.name),
    close() {
      closing ??= (async () => {
        await Promise.allSettled([...pendingOpens]);
        const entries = [...sessions.values()];
        sessions.clear();
        await Promise.allSettled(
          entries.map((e) => closeActiveHandoff(e).then(() => e.session.close("pool_shutdown"))),
        );
        await browser?.close();
      })();
      return closing;
    },
  };
}

function describeActiveHandoff(sessionId: string, active: ActiveHandoff, expiresInMs: number) {
  const ep = active.kind === "endpoint" ? active.endpoint : null;
  const view = active.kind === "live_view" ? active.view : null;
  const expired = view !== null && Date.now() >= view.expiresAtMs;
  const closed = ep ? ep.isClosed : Boolean(view?.isClosed || expired);
  const endpointStatus = ep ? ep.status : view?.isClosed ? "cancelled" : expired ? "expired" : "paused";
  const url = ep ? ep.url : (view?.url ?? "");
  return {
    paused: !closed && endpointStatus === "paused",
    closed,
    payload: {
      sessionId,
      reason: active.reason,
      ...(ep ? { handoffId: ep.handoffId, activeViewers: ep.activeViewers } : {}),
      url,
      viewerUrl: ep ? (ep.viewerUrl ?? url) : url,
      expiresAtMs: ep ? ep.expiresAtMs : (view?.expiresAtMs ?? 0),
      endpointStatus,
      expiresInMs,
    },
  };
}

type JsonRpcErrorShape = { code: number; message: string };
const rpcResult = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});
const parseJson = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};
const log = (line: string): void => {
  process.stderr.write(`[belljar mcp] ${line}\n`);
};

async function serveStdio(handler: McpHandler, stop: Promise<void>): Promise<void> {
  // stdout carries JSON-RPC only; route any stray console output to stderr.
  console.log = console.info = console.debug = console.error;
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  const inflight = new Set<Promise<void>>();
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    const parsed = parseJson(line);
    const task = (
      parsed.ok ? handler.handle(parsed.value) : Promise.resolve(rpcError(null, -32700, "Parse error"))
    )
      .then((reply) => {
        if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
      })
      .catch((error: unknown) => log(`request failed: ${errorMessage(error)}`))
      .finally(() => inflight.delete(task));
    inflight.add(task);
  });
  await Promise.race([once(rl, "close"), stop]);
  rl.close();
  await Promise.allSettled([...inflight]);
}

type HttpServeOptions = { host: string; port: number; token: string | null; allowedHosts: readonly string[] };
function sameToken(header: string | undefined, token: string): boolean {
  const presented = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const hash = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(hash(presented), hash(token)) && presented.length > 0;
}

const stripBrackets = (host: string): string => host.replace(/^\[|\]$/g, "").toLowerCase();
const urlHostname = (raw: string): string | null => {
  const host = URL.parse(raw)?.hostname;
  return host ? stripBrackets(host) : null;
};

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > MAX_HTTP_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...extra });
  res.end(JSON.stringify(body));
}

async function serveHttp(handler: McpHandler, opts: HttpServeOptions, stop: Promise<void>): Promise<void> {
  const allowed = new Set([opts.host, ...opts.allowedHosts].map(stripBrackets));
  const hostAllowed = (h: string | null): boolean => h !== null && (isLoopbackHostname(h) || allowed.has(h));
  const httpError = (
    res: ServerResponse,
    status: number,
    message: string,
    extra: Record<string, string> = {},
  ) => sendJson(res, status, rpcError(null, -32000, message), extra);

  const onRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (URL.parse(req.url ?? "/", "http://localhost")?.pathname !== "/mcp")
      return httpError(res, 404, "Not found");
    if (!hostAllowed(urlHostname(`http://${req.headers.host ?? ""}`)))
      return httpError(res, 403, "Host not allowed");
    if (req.headers.origin !== undefined && !hostAllowed(urlHostname(req.headers.origin)))
      return httpError(res, 403, "Origin not allowed");
    if (opts.token !== null && !sameToken(req.headers.authorization, opts.token))
      return httpError(res, 401, "Unauthorized", { "www-authenticate": "Bearer" });
    if (req.method !== "POST") return httpError(res, 405, "Only POST is supported", { allow: "POST" });
    if (Number(req.headers["content-length"] ?? 0) > MAX_HTTP_BODY_BYTES)
      return httpError(res, 413, "Request body exceeds 1 MiB", { connection: "close" });
    const body = await readBody(req);
    if (body === null) return httpError(res, 413, "Request body exceeds 1 MiB", { connection: "close" });
    const parsed = parseJson(body);
    if (!parsed.ok) return sendJson(res, 400, rpcError(null, -32700, "Parse error"));
    const reply = await handler.handle(parsed.value);
    if (reply === null) res.writeHead(202).end();
    else sendJson(res, 200, reply, { "mcp-tools-revision": String(handler.toolsRevision) });
  };

  const server = createServer((req, res) => {
    onRequest(req, res).catch((error: unknown) => {
      log(`HTTP request failed: ${errorMessage(error)}`);
      if (!res.headersSent) httpError(res, 500, "Internal error");
      else res.end();
    });
  });
  server.listen(opts.port, opts.host);
  await Promise.race([once(server, "listening"), once(server, "error").then(([e]) => Promise.reject(e))]);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : opts.port;
  const shownHost = opts.host.includes(":") ? `[${opts.host}]` : opts.host;
  log(`listening on http://${shownHost}:${port}/mcp${opts.token ? " (bearer auth required)" : ""}`);
  await stop;
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

const readSecret = (name: string, file: string | undefined, rawEnv: string | undefined): string | null =>
  file !== undefined ? readSecretFile(file, { label: name }).trim() : rawEnv?.trim() || null;
const option = (valueName: string, help: string) => ({ type: "string" as const, valueName, help });
const flag = (help: string) => ({ type: "boolean" as const, help });

export const MCP_COMMAND: CliCommandSpec = {
  name: "mcp",
  usageLine: "mcp [options]",
  summary:
    "Serve Belljar as an MCP server: stdio by default, or loopback Streamable HTTP (POST /mcp) with --http.",
  allowPositionals: false,
  options: {
    http: flag("Serve Streamable HTTP instead of stdio"),
    host: option("<host>", "HTTP bind host (default: 127.0.0.1)"),
    port: option("<n>", `HTTP port (default: ${DEFAULT_HTTP_PORT}; 0 = any free port)`),
    "auth-token-file": option(
      "<path>",
      "Require this bearer token over HTTP (or BELLJAR_MCP_AUTH_TOKEN_FILE / BELLJAR_MCP_AUTH_TOKEN)",
    ),
    "allowed-hosts": option(
      "<h1,h2>",
      "Extra Host/Origin hostnames accepted over HTTP besides loopback and --host (or BELLJAR_MCP_ALLOWED_HOSTS)",
    ),
    endpoint: option("<url>", "Remote daemon or router instead of local Chrome (or BELLJAR_ENDPOINT)"),
    "api-key-file": option("<path>", "API key for --endpoint (or BELLJAR_API_KEY_FILE / BELLJAR_API_KEY)"),
    "max-sessions": option("<n>", `Concurrent session cap (default: ${DEFAULT_MAX_SESSIONS})`),
    allow: {
      type: "string",
      multiple: true,
      valueName: "<origin>",
      help: "Operator egress ceiling (repeatable; '*' = public internet). browser_open may then omit allow",
    },
    "allow-loopback-egress": flag("Let browser_open allow-lists include loopback origins"),
    "allow-eval": flag('Let browser_act run "eval" steps'),
    "allow-dynamic-mutations": flag(
      "Expose session-born page form tools (readOnlyHint: false) that submit forms",
    ),
    ...STEALTH_SESSION_CLI_OPTIONS,
    "print-config": flag("Print a Claude Desktop / Cursor mcpServers JSON snippet for these flags and exit"),
  },
};

/** `mcpServers` snippet that relaunches this exact server (absolute bun + cli.ts) with the given flags. */
export const mcpClientConfig = (forwardArgs: readonly string[]): Record<string, unknown> => ({
  mcpServers: {
    belljar: { command: process.execPath, args: [resolve(import.meta.dir, "cli.ts"), "mcp", ...forwardArgs] },
  },
});

const ARGV_SECRET_FLAGS = new Map([
  ["--auth-token", "--auth-token-file or BELLJAR_MCP_AUTH_TOKEN_FILE"],
  ["--api-key", "--api-key-file or BELLJAR_API_KEY_FILE"],
]);

export async function runMcpCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const reject = (message: string) => {
    log(message);
    return 1;
  };
  for (const arg of argv) {
    const flagName = arg.split("=", 1)[0] ?? "";
    const alt = ARGV_SECRET_FLAGS.get(flagName);
    if (alt) return reject(`${flagName} is refused so secrets never appear in argv; use ${alt}`);
  }
  const usageText = formatCommandUsage(MCP_COMMAND);
  const parsed = parseCommandArgs(argv, MCP_COMMAND.options, false, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return 0;
  }
  if (parsed.kind === "error") return reject(parsed.message);
  const v = parsed.values;
  const useHttp = v.http === true;
  const ceilingCheck = parseAllowList(getStringList(v.allow), {
    allowLoopback: v["allow-loopback-egress"] === true,
    flagName: "--allow",
    loopbackHint: "add --allow-loopback-egress",
  });
  if (!ceilingCheck.ok) return reject(ceilingCheck.message);
  const ceiling = ceilingCheck.value.entries;
  if (v["print-config"] === true) {
    if (useHttp) return reject("--print-config describes the stdio server; drop --http");
    console.log(JSON.stringify(mcpClientConfig(argv.filter((a) => a !== "--print-config")), null, 2));
    return 0;
  }
  const host = getTrimmedString(v.host) ?? "127.0.0.1";
  const numberFlag = (name: string, min = 1) =>
    parsePositiveIntOption(`--${name}`, typeof v[name] === "string" ? v[name] : undefined, min);
  const portCheck = numberFlag("port", 0);
  if (!portCheck.ok) return reject(portCheck.error);
  const sessionsCheck = numberFlag("max-sessions");
  if (!sessionsCheck.ok) return reject(sessionsCheck.error);
  const port = portCheck.value ?? DEFAULT_HTTP_PORT;
  if (port > 65_535) return reject(`Invalid --port: ${port}`);
  if (!useHttp && ["host", "port", "auth-token-file", "allowed-hosts"].some((name) => v[name] !== undefined))
    return reject("--host, --port, --auth-token-file, and --allowed-hosts require --http");
  const setting = (name: string, fallback: string | undefined) =>
    getTrimmedString(v[name]) ?? getTrimmedString(fallback);
  const allowedHosts = (setting("allowed-hosts", env.BELLJAR_MCP_ALLOWED_HOSTS) ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);

  let token: string | null;
  let endpoint: string | undefined;
  let apiKey: string | null = null;
  try {
    token = useHttp
      ? readSecret(
          "auth token",
          setting("auth-token-file", env.BELLJAR_MCP_AUTH_TOKEN_FILE),
          env.BELLJAR_MCP_AUTH_TOKEN,
        )
      : null;
    endpoint = setting("endpoint", env.BELLJAR_ENDPOINT);
    if (endpoint !== undefined) {
      validateRemoteEndpointUrl(endpoint);
      apiKey = readSecret("API key", setting("api-key-file", env.BELLJAR_API_KEY_FILE), env.BELLJAR_API_KEY);
      if (apiKey === null)
        throw new Error("--endpoint requires --api-key-file, BELLJAR_API_KEY_FILE, or BELLJAR_API_KEY");
    }
  } catch (error) {
    return reject(errorMessage(error));
  }
  if (useHttp && !isLoopbackHostname(host) && token === null)
    return reject(`Refusing to bind non-loopback host ${host} without an auth token (set --auth-token-file)`);
  const stealthCheck = parseSessionStealthFlags(v);
  if (!stealthCheck.ok) return reject(stealthCheck.error);
  const hasDefaultStealth = Object.values(stealthCheck.value).some((value) => value !== undefined);
  const remote = endpoint !== undefined && apiKey !== null ? { endpoint, apiKey } : null;
  const handler = createMcpHandler({
    maxSessions: sessionsCheck.value ?? DEFAULT_MAX_SESSIONS,
    allowLoopbackEgress: v["allow-loopback-egress"] === true,
    allowEval: v["allow-eval"] === true,
    allowDynamicMutations: v["allow-dynamic-mutations"] === true,
    ...(ceiling.length > 0 ? { allowCeiling: ceiling } : {}),
    ...(hasDefaultStealth ? { defaultStealth: stealthCheck.value } : {}),
    ...(useHttp ? {} : { onNotification: (n) => process.stdout.write(`${JSON.stringify(n)}\n`) }),
    ...(remote ? { createBrowser: () => createBrowser(remote) } : {}),
  });

  const { promise: stop, resolve: signalStop } = Promise.withResolvers<void>();
  const onSignal = (signal: NodeJS.Signals): void => {
    log(`received ${signal}, shutting down`);
    signalStop();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    if (useHttp) await serveHttp(handler, { host, port, token, allowedHosts }, stop);
    else await serveStdio(handler, stop);
    return 0;
  } catch (error) {
    return reject(errorMessage(error));
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await handler.close();
  }
}
