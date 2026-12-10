// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  decodeHumanizeInput,
  decodePersonaInput,
  decodeStealthInput,
  type HumanizeOptions,
  normalizeSessionStealth,
  PERSONA_PRESET_NAMES,
  type SessionStealthOptions,
} from "@belljar/contracts";
import { isLoopbackIp, parseTargetUrl } from "@belljar/engine";
import {
  type ActionStep,
  type BatchActionReceipt,
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  type EgressPolicy,
  type ExportedApiEndpoint,
  type NetworkRequestPart,
  replayApiEndpoint,
  validateRemoteEndpointUrl,
  type WebMcpToolDescriptor,
} from "@belljar/sdk";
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
interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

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

class ToolArgs {
  constructor(private readonly raw: Record<string, unknown>) {}
  str(key: string): string | undefined {
    const v = this.raw[key];
    return typeof v === "string" ? v : undefined;
  }
  need(key: string): string {
    const v = this.str(key);
    if (v === undefined) throw new ToolError(`Missing required string "${key}"`);
    return v;
  }
  num(key: string): number | undefined {
    const v = this.raw[key];
    return typeof v === "number" ? v : undefined;
  }
  bool(key: string): boolean | undefined {
    const v = this.raw[key];
    return typeof v === "boolean" ? v : undefined;
  }
  list(key: string): unknown[] | undefined {
    const v = this.raw[key];
    return Array.isArray(v) ? v : undefined;
  }
  get(key: string): unknown {
    return this.raw[key];
  }
}

function checkSingleType(path: string, type: JsonSchemaType, schema: JsonSchema, v: unknown): string | null {
  switch (type) {
    case "string":
      if (typeof v !== "string") return `${path} must be a string`;
      if (schema.enum && !schema.enum.includes(v)) return `${path} must be one of ${schema.enum.join(", ")}`;
      return null;
    case "boolean":
      return typeof v === "boolean" ? null : `${path} must be a boolean`;
    case "integer":
    case "number": {
      if (typeof v !== "number" || !Number.isFinite(v)) return `${path} must be a number`;
      if (type === "integer" && !Number.isSafeInteger(v)) return `${path} must be an integer`;
      if (schema.minimum !== undefined && v < schema.minimum) return `${path} must be >= ${schema.minimum}`;
      if (schema.maximum !== undefined && v > schema.maximum) return `${path} must be <= ${schema.maximum}`;
      return null;
    }
    case "array": {
      if (!Array.isArray(v)) return `${path} must be an array`;
      if (schema.minItems !== undefined && v.length < schema.minItems) {
        return `${path} must have at least ${schema.minItems} item(s)`;
      }
      // Object items are validated by the owning tool's dedicated parser.
      if (schema.items?.type === "object") return null;
      for (const [i, item] of v.entries()) {
        const err = schema.items ? checkValue(`${path}[${i}]`, schema.items, item) : null;
        if (err) return err;
      }
      return null;
    }
    case "object":
      return isRecord(v) ? null : `${path} must be an object`;
  }
}

function checkValue(path: string, schema: JsonSchema, v: unknown): string | null {
  if (Array.isArray(schema.type)) {
    for (const candidate of schema.type) {
      if (checkSingleType(path, candidate, schema, v) === null) return null;
    }
    return `${path} must be one of types: ${schema.type.join(" | ")}`;
  }
  return checkSingleType(path, schema.type as JsonSchemaType, schema, v);
}

function validateArgs(schema: JsonSchema, raw: unknown): ToolArgs {
  const args = raw === undefined ? {} : raw;
  if (!isRecord(args)) throw new ToolError("arguments must be an object");
  const props = schema.properties ?? {};
  for (const key of Object.keys(args)) {
    if (!(key in props)) throw new ToolError(`Unknown argument "${key}"`);
  }
  for (const key of schema.required ?? []) {
    if (args[key] === undefined) throw new ToolError(`Missing required argument "${key}"`);
  }
  for (const [key, propSchema] of Object.entries(props)) {
    if (args[key] === undefined) continue;
    const err = checkValue(key, propSchema, args[key]);
    if (err) throw new ToolError(err);
  }
  return new ToolArgs(args);
}

/** Per-op fields and the one-line guidance models see in the step schema. */
const STEP_OPS: Readonly<Record<ActionStep["op"], { fields: readonly string[]; doc: string }>> = {
  goto: { fields: ["url", "waitUntil", "timeoutMs"], doc: "url (required), waitUntil?" },
  click: { fields: ["target", "snapshotId", "timeoutMs"], doc: "target" },
  hover: { fields: ["target", "snapshotId", "timeoutMs"], doc: "target" },
  fill: {
    fields: ["target", "value", "secret", "snapshotId", "timeoutMs"],
    doc: "target + value, or target + secret (vault secret name)",
  },
  type: {
    fields: ["target", "text", "secret", "delayMs", "snapshotId", "timeoutMs"],
    doc: "target + text (or secret), delayMs?",
  },
  press: { fields: ["key", "target", "snapshotId", "timeoutMs"], doc: 'key (e.g. "Enter"), target?' },
  select: { fields: ["target", "value", "snapshotId", "timeoutMs"], doc: "target + value (option value)" },
  scroll: {
    fields: ["target", "y", "deltaY", "snapshotId", "timeoutMs"],
    doc: "deltaY (relative px) or y (absolute), target?",
  },
  back: { fields: ["timeoutMs"], doc: "no fields (history back)" },
  forward: { fields: ["timeoutMs"], doc: "no fields (history forward)" },
  upload: {
    fields: ["target", "files", "snapshotId", "timeoutMs"],
    doc: "target (file input) + files (absolute paths inside an allowed upload root)",
  },
  waitFor: {
    fields: ["selector", "text", "networkIdle", "idleMs", "timeoutMs"],
    doc: "one of selector, text, networkIdle; idleMs?",
  },
  extract: { fields: ["selector", "all"], doc: "selector?, all? (text of matching nodes)" },
  eval: { fields: ["fn"], doc: "fn (JS function source; needs --allow-eval)" },
};
const STEP_FIELDS = Object.fromEntries(Object.entries(STEP_OPS).map(([op, v]) => [op, v.fields])) as Readonly<
  Record<ActionStep["op"], readonly string[]>
>;
const isStepOp = (v: unknown): v is ActionStep["op"] => typeof v === "string" && v in STEP_FIELDS;

function parseStep(raw: unknown, index: number, allowEval: boolean): ActionStep {
  const where = `steps[${index}]`;
  if (!isRecord(raw)) throw new ToolError(`${where} must be an object`);
  const op = raw.op;
  if (!isStepOp(op)) throw new ToolError(`${where}.op must be one of ${Object.keys(STEP_FIELDS).join(", ")}`);
  if (op === "eval" && !allowEval) {
    throw new ToolError(`${where}: op "eval" is disabled; start the server with --allow-eval to enable it`);
  }
  const allowed = STEP_FIELDS[op];
  for (const key of Object.keys(raw)) {
    if (key !== "op" && !allowed.includes(key))
      throw new ToolError(`${where}: unknown field "${key}" for op "${op}"`);
  }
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
  const n = (k: string, integer = true): number | undefined => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || (integer && (!Number.isSafeInteger(v) || v < 0))) {
      throw new ToolError(`${where}.${k} must be ${integer ? "a non-negative integer" : "a number"}`);
    }
    return v;
  };
  const b = (k: string): boolean | undefined => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v !== "boolean") throw new ToolError(`${where}.${k} must be a boolean`);
    return v;
  };
  const opt = <T>(k: string, v: T | undefined): Record<string, T> => (v === undefined ? {} : { [k]: v });
  const common = { ...opt("snapshotId", n("snapshotId")), ...opt("timeoutMs", n("timeoutMs")) };
  /** fill/type take literal text or a vault secret name, never both. */
  const literalOrSecret = (k: "value" | "text"): { literal: string } | { secret: string } => {
    const literal = s(k);
    const secret = s("secret");
    if ((literal === undefined) === (secret === undefined)) {
      throw new ToolError(`${where}: op "${op}" needs exactly one of "${k}" or "secret"`);
    }
    return secret !== undefined ? { secret } : { literal: literal as string };
  };

  switch (op) {
    case "goto": {
      const waitUntil = s("waitUntil");
      if (
        waitUntil !== undefined &&
        waitUntil !== "commit" &&
        waitUntil !== "domcontentloaded" &&
        waitUntil !== "load"
      ) {
        throw new ToolError(`${where}.waitUntil must be commit, domcontentloaded, or load`);
      }
      return {
        op,
        url: req("url"),
        ...(waitUntil ? { waitUntil } : {}),
        ...opt("timeoutMs", n("timeoutMs")),
      };
    }
    case "click":
    case "hover":
      return { op, target: req("target"), ...common };
    case "back":
    case "forward":
      return { op, ...opt("timeoutMs", n("timeoutMs")) };
    case "upload": {
      const files = raw.files;
      if (
        !Array.isArray(files) ||
        files.length === 0 ||
        !files.every((f): f is string => typeof f === "string" && f.length > 0)
      ) {
        throw new ToolError(`${where}.files must be a non-empty array of absolute paths`);
      }
      return { op, target: req("target"), files, ...common };
    }
    case "select":
      return { op, target: req("target"), value: req("value"), ...common };
    case "fill": {
      const v = literalOrSecret("value");
      const target = req("target");
      return "secret" in v
        ? { op, target, secret: v.secret, ...common }
        : { op, target, value: v.literal, ...common };
    }
    case "type": {
      const v = literalOrSecret("text");
      const target = req("target");
      const delay = opt("delayMs", n("delayMs"));
      return "secret" in v
        ? { op, target, secret: v.secret, ...delay, ...common }
        : { op, target, text: v.literal, ...delay, ...common };
    }
    case "press":
      return { op, key: req("key"), ...opt("target", s("target")), ...common };
    case "scroll":
      return {
        op,
        ...opt("target", s("target")),
        ...opt("y", n("y", false)),
        ...opt("deltaY", n("deltaY", false)),
        ...common,
      };
    case "waitFor":
      return {
        op,
        ...opt("selector", s("selector")),
        ...opt("text", s("text")),
        ...opt("networkIdle", b("networkIdle")),
        ...opt("idleMs", n("idleMs")),
        ...opt("timeoutMs", n("timeoutMs")),
      };
    case "extract":
      return { op, ...opt("selector", s("selector")), ...opt("all", b("all")) };
    case "eval":
      return { op, fn: req("fn") };
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || isLoopbackIp(h);
}

const dynamicSummary = (entry: SessionEntry): { dynamicTools?: string[] } =>
  entry.dynamic.length > 0 ? { dynamicTools: entry.dynamic.map((t) => t.name) } : {};

function compactRun(receipt: BatchActionReceipt): Record<string, unknown> {
  return {
    ok: receipt.ok,
    outcome: receipt.outcome,
    url: receipt.url,
    title: receipt.title,
    ...(receipt.detail ? { detail: receipt.detail } : {}),
    steps: receipt.steps.map((step) => ({
      index: step.index,
      op: step.op,
      ok: step.ok,
      ...(step.target !== undefined ? { target: step.target } : {}),
      ...(step.effect !== undefined ? { effect: step.effect } : {}),
      ...(step.outcome !== undefined ? { outcome: step.outcome } : {}),
      ...(step.error !== undefined ? { error: step.error } : {}),
      ...(step.value !== undefined ? { value: step.value } : {}),
    })),
    ...(receipt.extracted ? { extracted: receipt.extracted } : {}),
    ...(receipt.handoff?.needed ? { handoff: receipt.handoff } : {}),
  };
}

const sessionIdSchema: JsonSchema = { type: "string", description: "Session id from browser_open" };
const objectSchema = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

function stepItemSchema(allowEval: boolean): JsonSchema {
  const ops = (Object.keys(STEP_OPS) as ActionStep["op"][]).filter((op) => allowEval || op !== "eval");
  const guide = ops.map((op) => `${op}: ${STEP_OPS[op].doc}`).join("; ");
  const forOps = (...names: string[]): string => `Used by ${names.join(", ")}.`;
  const str = (description: string): JsonSchema => ({ type: "string", description });
  return {
    type: "object",
    description: `One action; set op plus only that op's fields. ${guide}. Targets are @eN refs from browser_snapshot (or CSS selectors). snapshotId and timeoutMs are optional on every targeted op.`,
    properties: {
      op: { type: "string", enum: ops },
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
      waitUntil: {
        type: "string",
        enum: ["commit", "domcontentloaded", "load"],
        description: forOps("goto"),
      },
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
      delayMs: { type: "integer", minimum: 0, description: `Per-key delay. ${forOps("type")}` },
      networkIdle: { type: "boolean", description: forOps("waitFor") },
      idleMs: { type: "integer", minimum: 0, description: forOps("waitFor") },
      all: { type: "boolean", description: `Return every match. ${forOps("extract")}` },
      ...(allowEval ? { fn: str(`JS function source. ${forOps("eval")}`) } : {}),
      snapshotId: { type: "integer", minimum: 0, description: "Snapshot the @eN refs came from" },
      timeoutMs: { type: "integer", minimum: 0 },
    },
    required: ["op"],
    additionalProperties: false,
  };
}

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

/** Mirrors the SDK's allow-list merge so replays get exactly the session's egress grant. */
function sessionPolicy(allow: readonly string[], base: EgressPolicy): EgressPolicy {
  const allowedOrigins: string[] = [];
  const allowLoopbackOrigins: string[] = [];
  let allowPublicInternet = false;
  for (const entry of allow) {
    const parsed = entry === "*" ? null : parseTargetUrl(entry);
    if (entry === "*") allowPublicInternet = true;
    else if (parsed && (parsed.hostname === "localhost" || isLoopbackIp(parsed.hostname))) {
      allowLoopbackOrigins.push(parsed.origin);
    } else allowedOrigins.push(parsed ? parsed.origin : entry);
  }
  return {
    ...base,
    ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
    ...(allowLoopbackOrigins.length > 0 ? { allowLoopbackOrigins } : {}),
    ...(allowPublicInternet ? { allowPublicInternet } : {}),
  };
}

/** Null when the endpoint's path params cannot be exposed safely; unsafe or excess query keys are dropped. */
function apiTool(
  name: string,
  sessionId: string,
  entry: SessionEntry,
  ep: ExportedApiEndpoint,
): ToolDef | null {
  if (ep.pathParams.length > MAX_DYNAMIC_PARAMS || !ep.pathParams.every((p) => SAFE_PARAM_IDENT.test(p))) {
    return null;
  }
  const path = pageText(ep.urlTemplate.slice(ep.origin.length) || "/");
  const queryKeys = Object.keys(ep.queryParams)
    .filter((k) => !ep.pathParams.includes(k) && SAFE_PARAM_IDENT.test(k))
    .slice(0, MAX_DYNAMIC_PARAMS - ep.pathParams.length);
  const properties: Record<string, JsonSchema> = {};
  for (const p of ep.pathParams) properties[p] = { type: "string", description: `Path parameter {${p}}` };
  for (const q of queryKeys) properties[q] = { type: "string", description: "Query parameter" };
  const pick = (keys: readonly string[], args: ToolArgs): Record<string, string> =>
    Object.fromEntries(
      keys.flatMap((k) => {
        const v = args.str(k);
        return v === undefined ? [] : [[k, v] as const];
      }),
    );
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
    .filter((v): v is string => typeof v === "string")
    .filter((v) => v.length <= MAX_ENUM_OPTION_CHARS && !UNSAFE_TEXT.test(v))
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
  const normalizeAllow = (entry: string): string =>
    entry === "*" ? "*" : (parseTargetUrl(entry)?.origin ?? entry);
  const ceiling = options.allowCeiling?.length ? options.allowCeiling.map(normalizeAllow) : null;
  const withinCeiling = (entry: string): boolean => {
    if (!ceiling) return true;
    const norm = normalizeAllow(entry);
    if (ceiling.includes(norm)) return true;
    const host = norm === "*" ? null : parseTargetUrl(norm)?.hostname;
    return host !== null && host !== undefined && !isLoopbackHostname(host) && ceiling.includes("*");
  };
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

  const dropSession = (id: string, entry: SessionEntry): void => {
    if (!sessions.delete(id)) return;
    if (entry.dynamic.length > 0) toolsChanged();
  };
  const liveEntry = async (id: string): Promise<SessionEntry> => {
    const entry = sessions.get(id);
    if (!entry) throw new ToolError(`Unknown sessionId "${id}" (see browser_sessions)`, "unknown_session");
    if (entry.session.lease.deadlineMs <= Date.now()) {
      dropSession(id, entry);
      await entry.session.close("completed").catch(() => {});
      throw new ToolError(`Session "${id}" expired; open a new one`, "session_expired");
    }
    return entry;
  };
  const getEntry = (args: ToolArgs): Promise<SessionEntry> => liveEntry(args.need("sessionId"));
  const getSession = async (args: ToolArgs): Promise<BrowserSession> => (await getEntry(args)).session;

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
    const target = parseTargetUrl(url);
    if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) {
      throw new ToolError(`url must be an absolute http(s) URL: ${url}`);
    }
    const requested = (args.list("allow") ?? []).filter(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    );
    if (requested.length === 0 && !ceiling) {
      throw new ToolError(
        'allow must list at least one origin (or "*" for the public internet); egress is deny-by-default',
        "allow_required",
      );
    }
    const outside = requested.filter((e) => !withinCeiling(e));
    if (ceiling && outside.length > 0) {
      throw new ToolError(
        `allow entries ${outside.join(", ")} exceed the operator --allow ceiling (${ceiling.join(", ")})`,
        "allow_outside_ceiling",
      );
    }
    const allow = requested.length > 0 ? requested : [...(ceiling ?? [])];
    for (const entry of allow) {
      const parsed = entry === "*" ? null : parseTargetUrl(entry);
      if (parsed && isLoopbackHostname(parsed.hostname) && !allowLoopbackEgress) {
        throw new ToolError(
          `Loopback origin ${parsed.origin} refused; start the server with --allow-loopback-egress`,
          "loopback_refused",
        );
      }
    }
    const now = Date.now();
    for (const [id, entry] of sessions) {
      if (entry.session.lease.deadlineMs > now) continue;
      dropSession(id, entry);
      await entry.session.close("completed").catch(() => {});
    }
    if (sessions.size + pendingOpens.size >= maxSessions) {
      throw new ToolError(
        `Session cap reached (${maxSessions}); close one with browser_close`,
        "session_cap_reached",
      );
    }
    browser ??= makeBrowser();
    const egressPolicy: EgressPolicy = {
      ...(args.bool("stripResources") ? { stripResourceTypes: ["image", "media", "font"] } : {}),
      ...(args.num("maxBytes") !== undefined ? { maxBytes: args.num("maxBytes") } : {}),
    };
    const rawStealth = args.get("stealth");
    const rawPersona = args.get("persona");
    const rawHumanize = args.get("humanize");
    const argStealth: SessionStealthOptions = {};
    if (rawStealth !== undefined) {
      const decoded = decodeStealthInput(rawStealth);
      if (!decoded.ok) throw new ToolError(`Invalid stealth: ${decoded.reason}`);
      argStealth.stealth = decoded.value;
    }
    if (rawPersona !== undefined) {
      const decoded = decodePersonaInput(rawPersona);
      if (!decoded.ok) throw new ToolError(`Invalid persona: ${decoded.reason}`);
      argStealth.persona = decoded.value;
    }
    if (rawHumanize !== undefined) {
      const decoded = decodeHumanizeInput(rawHumanize);
      if (!decoded.ok) throw new ToolError(`Invalid humanize: ${decoded.reason}`);
      argStealth.humanize = decoded.value;
    }
    const baseStealth = options.defaultStealth ? normalizeSessionStealth(options.defaultStealth) : {};
    const reqStealth = normalizeSessionStealth(argStealth);
    const mergedPersona =
      reqStealth.persona !== undefined
        ? reqStealth.persona
        : argStealth.stealth === false
          ? undefined
          : baseStealth.persona;
    const mergedHumanize =
      reqStealth.humanize !== undefined
        ? reqStealth.humanize
        : argStealth.stealth === false
          ? undefined
          : baseStealth.humanize;
    const stealthOpenOpts: SessionStealthOptions = {
      ...(mergedPersona !== undefined ? { persona: mergedPersona } : {}),
      ...(mergedHumanize !== undefined ? { humanize: mergedHumanize } : {}),
    };
    const policy = sessionPolicy(allow, egressPolicy);
    const opening = browser.open({
      allow,
      egressPolicy,
      ttlMs: args.num("ttlMs") ?? DEFAULT_MCP_TTL_MS,
      ...stealthOpenOpts,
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
        policy,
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
      return treeResult(
        {
          sessionId,
          url: snap.url,
          title: snap.title,
          ...(nav.status !== undefined ? { status: nav.status } : {}),
          snapshotId: snap.snapshotId,
          refCount: Object.keys(snap.nodes).length,
          expiresInMs: expiresInMs(entry),
          ...(session.persona
            ? {
                persona: {
                  id: session.persona.id,
                  preset: session.persona.preset,
                  geo: session.persona.geo,
                },
              }
            : {}),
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
          url: { type: "string", description: "Absolute http(s) URL" },
          allow: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description: 'Allowed origins, or ["*"]',
          },
          stripResources: { type: "boolean", description: "Block images, media, and fonts" },
          maxBytes: { type: "integer", minimum: 1, description: "Egress byte budget for the session" },
          ttlMs: {
            type: "integer",
            minimum: 1_000,
            maximum: MAX_TTL_MS,
            description: `Session lifetime (default ${DEFAULT_MCP_TTL_MS})`,
          },
          stealth: {
            type: ["boolean", "object"],
            description:
              "Enable host-coherent persona ('auto') plus humanized input physics (true, false, or { persona, humanize })",
          },
          persona: {
            type: ["string", "object"],
            description: `Persona preset (${PERSONA_PRESET_NAMES.join("|")}) or PersonaOptions object ({ preset?, geo?, seed?, locale?, timeZone?, colorScheme?, viewport?, screen?, windowPosition?, hardwareConcurrency? })`,
          },
          humanize: {
            type: ["boolean", "object"],
            description:
              "Default human input physics for this session (boolean or { speed?, seed?, pointer?, keyboard?, scroll? })",
          },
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
      inputSchema: objectSchema(
        {
          sessionId: sessionIdSchema,
          search: { type: "string", description: "Case-insensitive text to find" },
          contextLines: { type: "integer", minimum: 0, maximum: 20 },
          diffOnly: { type: "boolean", description: "Only lines changed since the previous snapshot" },
          maxNodes: { type: "integer", minimum: 1 },
        },
        ["sessionId"],
      ),
      annotations: { title: "Snapshot page", readOnlyHint: true, openWorldHint: false },
      run: async (args) => {
        const entry = await getEntry(args);
        const { session } = entry;
        const search = args.str("search");
        const maxNodes = args.num("maxNodes");
        if (search !== undefined) {
          const contextLines = args.num("contextLines");
          const found = await session.searchSnapshot(search, {
            ...(contextLines !== undefined ? { contextLines } : {}),
            ...(maxNodes !== undefined ? { snapshotOptions: { maxNodes } } : {}),
          });
          await refreshDynamic(args.need("sessionId"), entry);
          const { matchText, ...meta } = found;
          return treeResult({ ...meta, expiresInMs: expiresInMs(entry) }, matchText);
        }
        const snap = await session.snapshot({
          diff: args.bool("diffOnly") === true,
          ...(maxNodes !== undefined ? { maxNodes } : {}),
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
      },
    },
    {
      name: "browser_act",
      description:
        "Optionally navigate (gotoUrl), then run action steps (click, hover, fill, type, press, select, scroll, back, forward, upload, waitFor, extract, goto). Returns per-step receipts as JSON, then the snapshot diff as a raw text block.",
      inputSchema: objectSchema(
        {
          sessionId: sessionIdSchema,
          gotoUrl: { type: "string", description: "Navigate here before running steps" },
          steps: { type: "array", items: stepItemSchema(allowEval) },
          humanize: {
            type: ["boolean", "object"],
            description:
              "Override session human input physics for this call (boolean or { speed?, seed?, pointer?, keyboard?, scroll? })",
          },
        },
        ["sessionId"],
      ),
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
        const navigation = gotoUrl
          ? await session.goto(gotoUrl, { waitUntil: "load", timeoutMs: 30_000 })
          : undefined;
        const navSummary = navigation && {
          url: navigation.url,
          outcome: navigation.receipt.outcome,
          ...(navigation.status !== undefined ? { status: navigation.status } : {}),
        };
        const sessionId = args.need("sessionId");
        if (steps.length === 0) {
          const snap = await session.snapshot({ diff: true });
          entry.url = snap.url;
          await refreshDynamic(sessionId, entry, snap.webMcpTools);
          return treeResult(
            {
              ...dynamicSummary(entry),
              ok: navigation?.receipt.outcome === "ok",
              navigation: navSummary,
              snapshot: { snapshotId: snap.snapshotId, diffMode: snap.diffMode },
              expiresInMs: expiresInMs(entry),
            },
            snap.tree,
          );
        }
        const rawHumanize = args.get("humanize");
        let humanize: boolean | HumanizeOptions | undefined;
        if (rawHumanize !== undefined) {
          const decoded = decodeHumanizeInput(rawHumanize);
          if (!decoded.ok) throw new ToolError(`Invalid humanize: ${decoded.reason}`);
          humanize = decoded.value;
        }
        const receipt = await session.run(steps, {
          returnSnapshot: "diff",
          throwOnRefusal: false,
          ...(humanize !== undefined ? { humanize } : {}),
        });
        entry.url = receipt.url;
        await refreshDynamic(sessionId, entry, receipt.snapshot?.webMcpTools);
        return treeResult(
          {
            ...compactRun(receipt),
            ...dynamicSummary(entry),
            ...(navSummary ? { navigation: navSummary } : {}),
            ...(receipt.snapshot
              ? { snapshot: { snapshotId: receipt.snapshot.snapshotId, diffMode: receipt.snapshot.diffMode } }
              : {}),
            expiresInMs: expiresInMs(entry),
          },
          receipt.snapshot?.tree,
        );
      },
    },
    {
      name: "browser_screenshot",
      description: "Capture a PNG screenshot of the current viewport.",
      inputSchema: objectSchema({ sessionId: sessionIdSchema }, ["sessionId"]),
      annotations: { title: "Screenshot", readOnlyHint: true, openWorldHint: false },
      run: async (args) => {
        const png = await (await getSession(args)).screenshot();
        return {
          content: [{ type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" }],
        };
      },
    },
    {
      name: "browser_tabs",
      description:
        "Manage tabs: list (default), new (optional url), switch (targetId), or close (targetId). Returns the tab list afterwards.",
      inputSchema: objectSchema(
        {
          sessionId: sessionIdSchema,
          action: { type: "string", enum: ["list", "new", "switch", "close"] },
          url: { type: "string", description: "For new: URL to open (must be allowed by the session)" },
          targetId: { type: "string", description: "For switch/close: tab targetId from list" },
        },
        ["sessionId"],
      ),
      annotations: { title: "Manage tabs", destructiveHint: false, openWorldHint: true },
      run: async (args) => {
        const entry = await getEntry(args);
        const { session } = entry;
        const action = args.str("action") ?? "list";
        const targetId = (): string => {
          const id = args.str("targetId");
          if (!id) throw new ToolError(`action "${action}" requires targetId`);
          return id;
        };
        if (action === "new") await session.newTab(args.str("url"));
        else if (action === "switch") await session.switchTab(targetId());
        else if (action === "close") await session.closeTab(targetId());
        const tabs = await session.tabs();
        entry.url = tabs.find((t) => t.active)?.url ?? entry.url;
        return textResult({ action, tabs, expiresInMs: expiresInMs(entry) });
      },
    },
    {
      name: "browser_network_requests",
      description:
        "List captured network requests as compact summaries. Use browser_network_request for details.",
      inputSchema: objectSchema(
        {
          sessionId: sessionIdSchema,
          urlPattern: { type: "string", description: "Case-insensitive URL substring" },
          resourceType: { type: "string", description: "e.g. document, xhr, fetch, image, script" },
          statusMin: { type: "integer", minimum: 0 },
          statusMax: { type: "integer", minimum: 0 },
          onlyFailed: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 500 },
        },
        ["sessionId"],
      ),
      annotations: { title: "List network requests", readOnlyHint: true, openWorldHint: false },
      run: async (args) => {
        const session = await getSession(args);
        const pick = <T>(k: string, v: T | undefined): Record<string, T> =>
          v === undefined ? {} : { [k]: v };
        return textResult(
          session.listNetworkRequests({
            ...pick("urlPattern", args.str("urlPattern")),
            ...pick("resourceType", args.str("resourceType")),
            ...pick("statusMin", args.num("statusMin")),
            ...pick("statusMax", args.num("statusMax")),
            ...pick("onlyFailed", args.bool("onlyFailed")),
            ...pick("limit", args.num("limit")),
          }),
        );
      },
    },
    {
      name: "browser_network_request",
      description:
        "Read one part of a captured request: summary, request_headers, response_headers, or response_body.",
      inputSchema: objectSchema(
        {
          sessionId: sessionIdSchema,
          requestId: { type: "string" },
          part: { type: "string", enum: ["summary", "request_headers", "response_headers", "response_body"] },
          maxBodyChars: { type: "integer", minimum: 0, maximum: 1_000_000 },
        },
        ["sessionId", "requestId", "part"],
      ),
      annotations: { title: "Inspect network request", readOnlyHint: true, openWorldHint: false },
      run: async (args) => {
        const session = await getSession(args);
        const requestId = args.need("requestId");
        const part = args.need("part");
        if (
          part !== "summary" &&
          part !== "request_headers" &&
          part !== "response_headers" &&
          part !== "response_body"
        ) {
          throw new ToolError(`Invalid part "${part}"`);
        }
        const partName: NetworkRequestPart = part;
        const maxBodyChars = args.num("maxBodyChars");
        const detail = session.inspectNetworkRequest(
          requestId,
          partName,
          maxBodyChars !== undefined ? { maxBodyChars } : {},
        );
        if (!detail) throw new ToolError(`Unknown requestId "${requestId}" (see browser_network_requests)`);
        return textResult(detail);
      },
    },
    {
      name: "browser_detect_handoff",
      description:
        "Classify whether the page is a challenge, login wall, or block that needs a human handoff.",
      inputSchema: objectSchema({ sessionId: sessionIdSchema }, ["sessionId"]),
      annotations: { title: "Detect handoff", readOnlyHint: true, openWorldHint: false },
      run: async (args) => textResult(await (await getSession(args)).detectHandoff()),
    },
    {
      name: "browser_sessions",
      description: "List active browser sessions.",
      inputSchema: objectSchema({}),
      annotations: { title: "List sessions", readOnlyHint: true, openWorldHint: false },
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
      inputSchema: objectSchema({ sessionId: sessionIdSchema }, ["sessionId"]),
      annotations: { title: "Close session", idempotentHint: true, openWorldHint: false },
      run: async (args) => {
        const sessionId = args.need("sessionId");
        const entry = sessions.get(sessionId);
        if (!entry) return textResult({ sessionId, closed: false, reason: "unknown_session" });
        dropSession(sessionId, entry);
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
    const rawId = msg.id;
    const id: JsonRpcId = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    if (typeof msg.method !== "string") {
      // Responses from the client (we never send requests) are ignored.
      return "result" in msg || "error" in msg ? null : rpcError(id, -32600, "Invalid Request");
    }
    if (!hasId) return null; // notifications: initialized, cancelled, etc.
    const params = isRecord(msg.params) ? msg.params : {};
    switch (msg.method) {
      case "initialize": {
        const requested = params.protocolVersion;
        return rpcResult(id, {
          protocolVersion:
            typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
              ? requested
              : MCP_PROTOCOL_VERSION,
          // Only claim list_changed when there is a channel to send it on (stdio, not --http).
          capabilities: { tools: options.onNotification ? { listChanged: true } : {} },
          serverInfo: { name: "belljar", version: "0.1.0" },
          instructions: `Start with browser_open (${ceiling ? "allow defaults to the operator ceiling" : "allow-list required"}). Use browser_snapshot with search to find @eN refs, then browser_act. Snapshots arrive as a metadata JSON block followed by the raw tree. Sessions expire after ${DEFAULT_MCP_TTL_MS / 60_000} minutes by default; close them with browser_close.`,
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list": {
        const now = Date.now();
        const live = [...sessions.values()].filter((e) => e.session.lease.deadlineMs > now);
        return rpcResult(id, {
          tools: [...tools, ...live.flatMap((e) => e.dynamic)].map(
            ({ name, description, inputSchema, annotations }) => ({
              name,
              description,
              inputSchema,
              annotations,
            }),
          ),
        });
      }
      case "tools/call": {
        const out = await callTool(params);
        return "code" in out ? rpcError(id, out.code, out.message) : rpcResult(id, out);
      }
      default:
        return rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  };

  return {
    async handle(message) {
      if (!Array.isArray(message)) return handleOne(message);
      if (message.length === 0) return rpcError(null, -32600, "Invalid Request: empty batch");
      const replies = (await Promise.all(message.map(handleOne))).filter(
        (r): r is JsonRpcResponse => r !== null,
      );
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
        await Promise.allSettled(entries.map((e) => e.session.close("pool_shutdown")));
        await browser?.close();
      })();
      return closing;
    },
  };
}

interface JsonRpcErrorShape {
  code: number;
  message: string;
}
const rpcResult = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const log = (line: string): void => {
  process.stderr.write(`[belljar mcp] ${line}\n`);
};

async function serveStdio(handler: McpHandler, stop: Promise<void>): Promise<void> {
  // stdout carries JSON-RPC only; route any stray console output to stderr.
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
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

interface HttpServeOptions {
  host: string;
  port: number;
  token: string | null;
  allowedHosts: readonly string[];
}

function sameToken(header: string | undefined, token: string): boolean {
  const presented = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b) && presented.length > 0;
}

function headerHostname(value: string): string | null {
  return (
    URL.parse(`http://${value}`)
      ?.hostname.replace(/^\[|\]$/g, "")
      .toLowerCase() ?? null
  );
}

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
  const allowed = new Set(
    [opts.host, ...opts.allowedHosts].map((h) => h.toLowerCase().replace(/^\[|\]$/g, "")),
  );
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
    if (!hostAllowed(headerHostname(req.headers.host ?? ""))) return httpError(res, 403, "Host not allowed");
    const origin = req.headers.origin;
    if (origin !== undefined && !hostAllowed(URL.parse(origin)?.hostname.replace(/^\[|\]$/g, "") ?? null)) {
      return httpError(res, 403, "Origin not allowed");
    }
    if (opts.token !== null && !sameToken(req.headers.authorization, opts.token)) {
      return httpError(res, 401, "Unauthorized", { "www-authenticate": "Bearer" });
    }
    if (req.method !== "POST") return httpError(res, 405, "Only POST is supported", { allow: "POST" });
    if (Number(req.headers["content-length"] ?? 0) > MAX_HTTP_BODY_BYTES) {
      return httpError(res, 413, "Request body exceeds 1 MiB", { connection: "close" });
    }
    const body = await readBody(req);
    if (body === null) return httpError(res, 413, "Request body exceeds 1 MiB", { connection: "close" });
    const parsed = parseJson(body);
    if (!parsed.ok) return sendJson(res, 400, rpcError(null, -32700, "Parse error"));
    const reply = await handler.handle(parsed.value);
    if (reply === null) {
      res.writeHead(202).end();
      return;
    }
    sendJson(res, 200, reply, { "mcp-tools-revision": String(handler.toolsRevision) });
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
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function readSecret(name: string, file: string | undefined, rawEnv: string | undefined): string | null {
  if (file !== undefined) {
    const value = readFileSync(file, "utf8").trim();
    if (value === "") throw new Error(`${name} file ${file} is empty`);
    return value;
  }
  const raw = rawEnv?.trim();
  return raw ? raw : null;
}

export const MCP_COMMAND: CliCommandSpec = {
  name: "mcp",
  usageLine: "mcp [options]",
  summary:
    "Serve Belljar as an MCP server: stdio by default, or loopback Streamable HTTP (POST /mcp) with --http.",
  allowPositionals: false,
  options: {
    http: { type: "boolean", help: "Serve Streamable HTTP instead of stdio" },
    host: { type: "string", valueName: "<host>", help: "HTTP bind host (default: 127.0.0.1)" },
    port: {
      type: "string",
      valueName: "<n>",
      help: `HTTP port (default: ${DEFAULT_HTTP_PORT}; 0 = any free port)`,
    },
    "auth-token-file": {
      type: "string",
      valueName: "<path>",
      help: "Require this bearer token over HTTP (or BELLJAR_MCP_AUTH_TOKEN_FILE / BELLJAR_MCP_AUTH_TOKEN)",
    },
    "allowed-hosts": {
      type: "string",
      valueName: "<h1,h2>",
      help: "Extra Host/Origin hostnames accepted over HTTP besides loopback and --host (or BELLJAR_MCP_ALLOWED_HOSTS)",
    },
    endpoint: {
      type: "string",
      valueName: "<url>",
      help: "Remote daemon or router instead of local Chrome (or BELLJAR_ENDPOINT)",
    },
    "api-key-file": {
      type: "string",
      valueName: "<path>",
      help: "API key for --endpoint (or BELLJAR_API_KEY_FILE / BELLJAR_API_KEY)",
    },
    "max-sessions": {
      type: "string",
      valueName: "<n>",
      help: `Concurrent session cap (default: ${DEFAULT_MAX_SESSIONS})`,
    },
    allow: {
      type: "string",
      multiple: true,
      valueName: "<origin>",
      help: "Operator egress ceiling (repeatable; '*' = public internet). browser_open may then omit allow",
    },
    "allow-loopback-egress": {
      type: "boolean",
      help: "Let browser_open allow-lists include loopback origins",
    },
    "allow-eval": { type: "boolean", help: 'Let browser_act run "eval" steps' },
    "allow-dynamic-mutations": {
      type: "boolean",
      help: "Expose session-born page form tools (readOnlyHint: false) that submit forms",
    },
    ...STEALTH_SESSION_CLI_OPTIONS,
    "print-config": {
      type: "boolean",
      help: "Print a Claude Desktop / Cursor mcpServers JSON snippet for these flags and exit",
    },
  },
};

/** `mcpServers` snippet that relaunches this exact server (absolute bun + cli.ts) with the given flags. */
export function mcpClientConfig(forwardArgs: readonly string[]): Record<string, unknown> {
  return {
    mcpServers: {
      belljar: {
        command: process.execPath,
        args: [resolve(import.meta.dir, "cli.ts"), "mcp", ...forwardArgs],
      },
    },
  };
}

const ARGV_SECRET_FLAGS = new Map([
  ["--auth-token", "--auth-token-file or BELLJAR_MCP_AUTH_TOKEN_FILE"],
  ["--api-key", "--api-key-file or BELLJAR_API_KEY_FILE"],
]);

export async function runMcpCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  for (const arg of argv) {
    const flag = arg.split("=", 1)[0] ?? "";
    const alternative = ARGV_SECRET_FLAGS.get(flag);
    if (alternative) {
      log(`${flag} is refused so secrets never appear in argv; use ${alternative}`);
      return 1;
    }
  }
  const usageText = formatCommandUsage(MCP_COMMAND);
  const parsed = parseCommandArgs(argv, MCP_COMMAND.options, false, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return 0;
  }
  if (parsed.kind === "error") {
    log(parsed.message);
    return 1;
  }
  const v = parsed.values;
  const useHttp = v.http === true;
  const ceiling = getStringList(v.allow).map((e) => e.trim());
  for (const entry of ceiling) {
    const target = entry === "*" ? null : parseTargetUrl(entry);
    if (entry !== "*" && (!target || (target.protocol !== "http:" && target.protocol !== "https:"))) {
      log(`Invalid --allow: "${entry}" (expected an http(s) origin or "*")`);
      return 1;
    }
    if (target && isLoopbackHostname(target.hostname) && v["allow-loopback-egress"] !== true) {
      log(`--allow ${target.origin} is loopback; add --allow-loopback-egress`);
      return 1;
    }
  }
  if (v["print-config"] === true) {
    if (useHttp) {
      log("--print-config describes the stdio server; drop --http");
      return 1;
    }
    console.log(JSON.stringify(mcpClientConfig(argv.filter((a) => a !== "--print-config")), null, 2));
    return 0;
  }
  const host = getTrimmedString(v.host) ?? "127.0.0.1";
  const portCheck = parsePositiveIntOption("--port", typeof v.port === "string" ? v.port : undefined, 0);
  const sessionsCheck = parsePositiveIntOption(
    "--max-sessions",
    typeof v["max-sessions"] === "string" ? v["max-sessions"] : undefined,
  );
  if (!portCheck.ok || !sessionsCheck.ok) {
    log(portCheck.ok ? (sessionsCheck.ok ? "" : sessionsCheck.error) : portCheck.error);
    return 1;
  }
  const port = portCheck.value ?? DEFAULT_HTTP_PORT;
  if (port > 65_535) {
    log(`Invalid --port: ${port}`);
    return 1;
  }
  if (
    !useHttp &&
    (v.host !== undefined ||
      v.port !== undefined ||
      v["auth-token-file"] !== undefined ||
      v["allowed-hosts"] !== undefined)
  ) {
    log("--host, --port, --auth-token-file, and --allowed-hosts require --http");
    return 1;
  }
  const allowedHosts = (
    getTrimmedString(v["allowed-hosts"]) ??
    getTrimmedString(env.BELLJAR_MCP_ALLOWED_HOSTS) ??
    ""
  )
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h !== "");

  let token: string | null;
  let endpoint: string | undefined;
  let apiKey: string | null = null;
  try {
    token = useHttp
      ? readSecret(
          "auth token",
          getTrimmedString(v["auth-token-file"]) ?? getTrimmedString(env.BELLJAR_MCP_AUTH_TOKEN_FILE),
          env.BELLJAR_MCP_AUTH_TOKEN,
        )
      : null;
    endpoint = getTrimmedString(v.endpoint) ?? getTrimmedString(env.BELLJAR_ENDPOINT);
    if (endpoint !== undefined) {
      validateRemoteEndpointUrl(endpoint);
      apiKey = readSecret(
        "API key",
        getTrimmedString(v["api-key-file"]) ?? getTrimmedString(env.BELLJAR_API_KEY_FILE),
        env.BELLJAR_API_KEY,
      );
      if (apiKey === null)
        throw new Error("--endpoint requires --api-key-file, BELLJAR_API_KEY_FILE, or BELLJAR_API_KEY");
    }
  } catch (error) {
    log(errorMessage(error));
    return 1;
  }
  if (useHttp && !isLoopbackHostname(host) && token === null) {
    log(`Refusing to bind non-loopback host ${host} without an auth token (set --auth-token-file)`);
    return 1;
  }

  const stealthCheck = parseSessionStealthFlags(v);
  if (!stealthCheck.ok) {
    log(stealthCheck.error);
    return 1;
  }
  const hasDefaultStealth =
    stealthCheck.value.stealth !== undefined ||
    stealthCheck.value.persona !== undefined ||
    stealthCheck.value.humanize !== undefined;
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

  let signalStop = (): void => {};
  const stop = new Promise<void>((resolve) => {
    signalStop = resolve;
  });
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
    log(errorMessage(error));
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await handler.close();
  }
}
