import type { ActionStep, NetworkRequestPart } from "@belljar/sdk";
import {
  isRecord,
  type JsonSchema,
  objectSchema,
  opt,
  str,
  type ToolAnnotations,
  ToolError,
} from "./mcp-tools.ts";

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

export function parseStep(raw: unknown, index: number, allowEval: boolean): ActionStep {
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

export const enumStr = (values: readonly string[], description?: string): JsonSchema => ({
  type: "string",
  enum: [...values],
  ...opt("description", description),
});
export const integer = (minimum: number, maximum?: number, description?: string): JsonSchema => ({
  type: "integer",
  minimum,
  ...opt("maximum", maximum),
  ...opt("description", description),
});
export const toggle = (description: string): JsonSchema => ({ type: ["boolean", "object"], description });
export const bool = (description: string): JsonSchema => ({ type: "boolean", description });
export const interactive = bool("Only show controls and their ancestors. Omit to read status text.");
const sessionIdSchema: JsonSchema = str("Session id from browser_open");
export const sessionSchema = (properties: Record<string, JsonSchema> = {}, ...required: string[]) =>
  objectSchema({ sessionId: sessionIdSchema, ...properties }, ["sessionId", ...required]);
export const networkParts: NetworkRequestPart[] = [
  "summary",
  "request_headers",
  "response_headers",
  "response_body",
];
export const readOnly = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: true,
  openWorldHint: false,
});

export function stepItemSchema(allowEval: boolean): JsonSchema {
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
