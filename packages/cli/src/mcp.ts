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
  normalizeSessionStealth,
  PERSONA_PRESET_NAMES,
  readSecretFile,
  type SessionStealthOptions,
} from "@belljar/contracts";
import {
  type ActionStep,
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  type EgressPolicy,
  type NetworkRequestPart,
  type PageSnapshot,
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
import {
  callSiteTool,
  compactRun,
  type DynamicToolHost,
  dynamicSummary,
  dynamicToolSessionId,
  errorCode,
  errorMessage,
  errorResult,
  isRecord,
  type JsonSchema,
  newDynamicState,
  objectSchema,
  opt,
  refreshDynamicTools,
  str,
  type ToolAnnotations,
  type ToolArgs,
  type ToolDef,
  ToolError,
  type ToolResult,
  textResult,
  treeResult,
  validateArgs,
} from "./mcp-tools.ts";
import { closeActiveHandoff, HANDOFF_REASONS, runBrowserYield, type YieldHost } from "./mcp-yield.ts";
import { parseSessionStealthFlags, STEALTH_SESSION_CLI_OPTIONS } from "./stealth-flags.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([MCP_PROTOCOL_VERSION, "2024-11-05"]);
const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_HTTP_PORT = 8795;
const MAX_TTL_MS = 60 * 60_000;
/** Matches the SDK and `belljar browse` lease default. */
export const DEFAULT_MCP_TTL_MS = 5 * 60_000;
const TOOLS_LIST_CHANGED = { jsonrpc: "2.0", method: "notifications/tools/list_changed" } as const;

type JsonRpcId = string | number | null;
type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };
export type McpReply = JsonRpcResponse | JsonRpcResponse[] | null;
export type McpNotification = typeof TOOLS_LIST_CHANGED;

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
const interactive = bool("Only show controls and their ancestors. Omit to read status text.");
const sessionIdSchema: JsonSchema = str("Session id from browser_open");
const sessionSchema = (properties: Record<string, JsonSchema> = {}, ...required: string[]) =>
  objectSchema({ sessionId: sessionIdSchema, ...properties }, ["sessionId", ...required]);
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

interface SessionEntry extends DynamicToolHost, YieldHost {
  readonly session: BrowserSession;
  readonly createdAtMs: number;
}

function snapshotMeta(entry: SessionEntry, { url, title, snapshotId, nodes }: PageSnapshot) {
  return {
    url,
    title,
    snapshotId,
    refCount: Object.keys(nodes).length,
    expiresInMs: expiresInMs(entry),
    ...dynamicSummary(entry),
  };
}

const expiresInMs = (entry: SessionEntry): number => Math.max(0, entry.session.lease.deadlineMs - Date.now());

interface SessionRegistry {
  readonly sessions: Map<string, SessionEntry>;
  readonly ceiling: string[] | null;
  liveEntry(id: string): Promise<SessionEntry>;
  withSession(
    run: (session: BrowserSession, args: ToolArgs, entry: SessionEntry) => Promise<ToolResult>,
  ): ToolDef["run"];
  refreshDynamic(id: string, entry: SessionEntry, webTools?: readonly WebMcpToolDescriptor[]): Promise<void>;
  openSession(args: ToolArgs): Promise<ToolResult>;
  closeSession(id: string, entry: SessionEntry): Promise<{ outcome: string }>;
  readonly isClosing: boolean;
  close(): Promise<void>;
}

/** Owns live sessions, the session cap (with in-flight opens reserved), and shutdown. */
function parseOpenAllow(args: ToolArgs, options: McpHandlerOptions, ceiling: string[] | null) {
  const allowCheck = parseAllowList((args.list("allow") ?? []).map(String), {
    allowLoopback: options.allowLoopbackEgress === true,
    requireNonEmpty: true,
    ...(ceiling ? { ceiling } : {}),
    flagName: "allow",
    loopbackHint: "start the server with --allow-loopback-egress",
  });
  if (!allowCheck.ok) throw new ToolError(allowCheck.message, allowCheck.code);
  return allowCheck.value;
}
function sessionLifecycle(sessions: Map<string, SessionEntry>, toolsChanged: () => void) {
  const dropSession = (id: string, entry: SessionEntry): void => {
    if (sessions.delete(id) && entry.dynamic.length > 0) toolsChanged();
  };
  const closeSession = async (id: string, entry: SessionEntry) => {
    dropSession(id, entry);
    await closeActiveHandoff(entry);
    return entry.session.close("completed");
  };
  const liveEntry = async (id: string): Promise<SessionEntry> => {
    const entry = sessions.get(id);
    if (!entry) throw new ToolError(`Unknown sessionId "${id}" (see browser_sessions)`, "unknown_session");
    if (entry.session.lease.deadlineMs <= Date.now()) {
      await closeSession(id, entry).catch(() => {});
      throw new ToolError(`Session "${id}" expired; open a new one`, "session_expired");
    }
    return entry;
  };
  return { closeSession, liveEntry, dropSession };
}
function createSessionRegistry(options: McpHandlerOptions, toolsChanged: () => void): SessionRegistry {
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const ceiling = options.allowCeiling?.length
    ? options.allowCeiling.map((e) => normalizeAllowOrigin(e) ?? e.trim())
    : null;
  const makeBrowser =
    options.createBrowser ?? (() => createBrowser({ warmPoolSize: 0, maxConcurrent: maxSessions }));
  const sessions = new Map<string, SessionEntry>();
  /** Whole open flows (open, goto, snapshot, register); each holds one session-cap slot until it settles. */
  const pendingOpens = new Set<Promise<unknown>>();
  let browser: BelljarBrowser | null = null;
  let closing: Promise<void> | null = null;

  const { closeSession, liveEntry, dropSession } = sessionLifecycle(sessions, toolsChanged);
  const refreshDynamic = (id: string, entry: SessionEntry, webTools?: readonly WebMcpToolDescriptor[]) =>
    refreshDynamicTools(
      id,
      entry,
      {
        allowMutations: options.allowDynamicMutations === true,
        isCurrent: () => sessions.get(id) === entry,
        changed: toolsChanged,
      },
      webTools,
    );

  const openReserved = async (url: string, args: ToolArgs, allow: ReturnType<typeof parseOpenAllow>) => {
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
    const session = await browser.open({
      allow: [...allow.entries],
      egressPolicy,
      ttlMs: args.num("ttlMs") ?? DEFAULT_MCP_TTL_MS,
      ...defaults,
      ...requestedOptions,
    });
    try {
      if (closing) throw new ToolError("MCP server is shutting down", "shutting_down");
      const nav = await session.goto(url, { waitUntil: "load", timeoutMs: 30_000 });
      const snap = await session.snapshot({ diff: false, interactive: args.bool("interactive") });
      if (closing) throw new ToolError("MCP server is shutting down", "shutting_down");
      let sessionId: string;
      do sessionId = `s${randomBytes(6).toString("hex")}`;
      while (sessions.has(sessionId));
      const entry: SessionEntry = {
        session,
        createdAtMs: Date.now(),
        policy: buildCliEgressPolicy(allow, egressPolicy),
        url: snap.url,
        ...newDynamicState(),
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
          ...snapshotMeta(entry, snap),
          ...opt("status", nav.status),
          ...(p ? { persona: { id: p.id, preset: p.preset, geo: p.geo } } : {}),
        },
        snap.tree,
      );
    } catch (error) {
      await session.close(closing ? "pool_shutdown" : "completed").catch(() => {});
      throw error;
    }
  };

  return {
    sessions,
    ceiling,
    liveEntry,
    withSession: (run) => async (args) => {
      const entry = await liveEntry(args.need("sessionId"));
      return run(entry.session, args, entry);
    },
    refreshDynamic,
    closeSession,
    get isClosing() {
      return closing !== null;
    },
    async openSession(args) {
      const url = args.need("url");
      const target = URL.parse(url);
      if (!target || (target.protocol !== "http:" && target.protocol !== "https:") || !target.hostname)
        throw new ToolError(`url must be an absolute http(s) URL: ${url}`);
      const allow = parseOpenAllow(args, options, ceiling);
      const now = Date.now();
      for (const [id, entry] of sessions)
        if (entry.session.lease.deadlineMs <= now) await closeSession(id, entry).catch(() => {});
      // Checked and reserved with no await in between, so concurrent opens cannot both pass the cap.
      if (sessions.size + pendingOpens.size >= maxSessions)
        throw new ToolError(
          `Session cap reached (${maxSessions}); close one with browser_close`,
          "session_cap_reached",
        );
      const opening = openReserved(url, args, allow);
      pendingOpens.add(opening);
      try {
        return await opening;
      } finally {
        pendingOpens.delete(opening);
      }
    },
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

function openTool(reg: SessionRegistry): ToolDef {
  const { ceiling } = reg;
  return {
    name: "browser_open",
    description: `Open a fresh, isolated Chrome session, navigate to url, and return metadata JSON followed by the raw accessibility tree as a second text block. Egress is deny-by-default: ${
      ceiling
        ? `allow defaults to the operator ceiling (${ceiling.join(", ")}) and may only narrow it`
        : 'allow must list origins (or "*" for public internet)'
    }; private, loopback, and metadata IPs stay blocked.`,
    inputSchema: objectSchema(
      {
        url: str("Absolute http(s) URL"),
        interactive,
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
    run: (args) => reg.openSession(args),
  };
}

function pageTools(reg: SessionRegistry, allowEval: boolean): ToolDef[] {
  const { withSession, refreshDynamic } = reg;
  return [
    {
      name: "browser_snapshot",
      description:
        "Return metadata JSON, then the page's accessibility tree (stable @eN refs) as a raw text block. With search, the second block holds only matching lines plus their ancestors (refs are not renumbered).",
      inputSchema: sessionSchema({
        interactive,
        search: str("Case-insensitive text to find"),
        contextLines: integer(0, 20),
        diffOnly: bool("Only lines changed since the previous snapshot"),
        maxNodes: integer(1),
      }),
      annotations: readOnly("Snapshot page"),
      run: withSession(async (session, args, entry) => {
        const search = args.str("search");
        const snapshotOptions = { maxNodes: args.num("maxNodes"), interactive: args.bool("interactive") };
        if (search !== undefined) {
          const found = await session.searchSnapshot(search, {
            ...opt("contextLines", args.num("contextLines")),
            snapshotOptions,
          });
          await refreshDynamic(args.need("sessionId"), entry);
          const { matchText, ...meta } = found;
          return treeResult({ ...meta, expiresInMs: expiresInMs(entry) }, matchText);
        }
        const snap = await session.snapshot({ ...snapshotOptions, diff: args.bool("diffOnly") === true });
        entry.url = snap.url;
        await refreshDynamic(args.need("sessionId"), entry, snap.webMcpTools);
        return treeResult({ ...snapshotMeta(entry, snap), diffMode: snap.diffMode }, snap.tree);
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
        const sessionId = args.need("sessionId");
        const entry = await reg.liveEntry(sessionId);
        const { session } = entry;
        const nav = gotoUrl
          ? await session.goto(gotoUrl, { waitUntil: "load", timeoutMs: 30_000 })
          : undefined;
        const navSummary = nav && {
          url: nav.url,
          outcome: nav.receipt.outcome,
          ...opt("status", nav.status),
        };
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
  ];
}

function inspectAndHandoffTools(reg: SessionRegistry, allowDynamicMutations: boolean): ToolDef[] {
  const { withSession } = reg;
  return [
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
      run: withSession((_session, args, entry) =>
        runBrowserYield(
          args.need("sessionId"),
          entry,
          { action: args.str("action") ?? "start", reason: args.str("reason"), ttlMs: args.num("ttlMs") },
          () => expiresInMs(entry),
        ),
      ),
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
      run: withSession((_session, args, entry) =>
        callSiteTool(
          args.need("sessionId"),
          entry,
          args.need("tool").trim(),
          args.get("args"),
          allowDynamicMutations,
        ),
      ),
    },
  ];
}

function sessionListTools(reg: SessionRegistry): ToolDef[] {
  return [
    {
      name: "browser_sessions",
      description: "List active browser sessions.",
      inputSchema: objectSchema({}),
      annotations: readOnly("List sessions"),
      run: async () =>
        textResult(
          [...reg.sessions].map(([sessionId, entry]) => ({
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
        const entry = reg.sessions.get(sessionId);
        if (!entry) return textResult({ sessionId, closed: false, reason: "unknown_session" });
        const { outcome } = await reg.closeSession(sessionId, entry);
        return textResult({ sessionId, closed: true, outcome });
      },
    },
  ];
}

export function createMcpHandler(options: McpHandlerOptions = {}): McpHandler {
  const notify = options.onNotification ?? (() => {});
  let toolsRevision = 0;
  const reg = createSessionRegistry(options, () => {
    toolsRevision += 1;
    notify(TOOLS_LIST_CHANGED);
  });
  const tools: ToolDef[] = [
    openTool(reg),
    ...pageTools(reg, options.allowEval === true),
    ...inspectAndHandoffTools(reg, options.allowDynamicMutations === true),
    ...sessionListTools(reg),
  ];
  const toolsByName = new Map(tools.map((t) => [t.name, t]));

  const callTool = async (params: Record<string, unknown>): Promise<ToolResult | JsonRpcErrorShape> => {
    const name = params.name;
    if (typeof name !== "string") return { code: -32602, message: `Unknown tool: ${String(name)}` };
    const ownerId = toolsByName.has(name) ? undefined : dynamicToolSessionId(name);
    const tool =
      toolsByName.get(name) ??
      (ownerId ? reg.sessions.get(ownerId)?.dynamic.find((t) => t.name === name) : undefined);
    if (!tool) return { code: -32602, message: `Unknown tool: ${name}` };
    if (reg.isClosing) return errorResult("shutting_down", "MCP server is shutting down");
    try {
      if (ownerId) await reg.liveEntry(ownerId);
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
        instructions: `Start with browser_open (${reg.ceiling ? "allow defaults to the operator ceiling" : "allow-list required"}). Use browser_snapshot with search to find @eN refs, then browser_act. Snapshots arrive as a metadata JSON block followed by the raw tree. Sessions expire after ${DEFAULT_MCP_TTL_MS / 60_000} minutes by default; close them with browser_close.`,
      });
    }
    if (msg.method === "tools/list") {
      const now = Date.now();
      const live = [...reg.sessions.values()].filter((e) => e.session.lease.deadlineMs > now);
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
      return reg.sessions.size;
    },
    get toolsRevision() {
      return toolsRevision;
    },
    toolNames: tools.map((t) => t.name),
    close: () => reg.close(),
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
