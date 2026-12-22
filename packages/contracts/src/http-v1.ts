import { CATALOG_VERSION } from "./catalog.ts";
import { CATALOG_OP_NAMES, isCatalogOpName } from "./generated/catalog-types.ts";
import { validateCatalogOpInput } from "./generated/catalog-validators.ts";
import {
  HTTP_V1_ROUTES as BASE_HTTP_V1_ROUTES,
  type CdpCompatibilityMode,
  type ControlRequest,
  checkAllowedKeys,
  type DecodeResult,
  fail,
  isIntIn,
  isNonEmptyStr,
  isNumIn,
  isPlainObject,
  type OpName,
  type OpRequest,
  WIRE_LIMITS,
} from "./http-types.ts";
import * as LeaseDecoder from "./lease-decoder.ts";
import { decodePdfOptions } from "./pdf-types.ts";
import type { ActionRequestExpectation, ReturnSnapshotMode } from "./runtime.ts";
import type { HandoffInputEvent } from "./session-state.ts";
import type { ControlCapability, RetirementReason } from "./types.ts";

export type { CreateLeaseEgress } from "./http-types.ts";
export { decodeCreateLease } from "./lease-decoder.ts";

const graduatedRead = (planId: string) => `/v1/graduated-reads/${encodeURIComponent(planId)}`;

export const HTTP_V1_ROUTES = {
  ...BASE_HTTP_V1_ROUTES,
  graduatedReads: "/v1/graduated-reads",
  graduatedReadRun: "/v1/graduated-reads/run",
  graduatedRead,
  graduatedReadExecute: (planId: string) => `${graduatedRead(planId)}/execute`,
} as const;

const VALID_OP_NAMES = new Set<string>([
  ...CATALOG_OP_NAMES,
  "goto",
  "act",
  "run",
  "exportApiSpec",
  "prepareReceipt",
  "handoffDetect",
  "handoffPause",
  "handoffResume",
  "handoffCancel",
  "handoffStop",
  "handoffExport",
  "handoffImport",
  "controlEvaluateIsolated",
  "controlWaitForSelector",
  "controlQueryText",
  "controlScreenshot",
  "controlPdf",
  "controlTrace",
  "tabList",
  "tabOpen",
  "tabSwitch",
  "tabClose",
  "dialogs",
  "setDialogPolicy",
]);

const ATTACH_KEYS = new Set(["op", "capability"]);
const ISSUE_KEYS = new Set([
  "op",
  "scope",
  "ttlMs",
  "compatibility",
  "extensions",
  "ticketTtlMs",
  "mode",
  "fps",
]);
const REVOKE_KEYS = new Set(["op", "grantId"]);
const VALID_CDP_COMPATIBILITY = new Set<CdpCompatibilityMode>(["quiet", "playwright"]);
export const MIN_CDP_TICKET_TTL_MS = 50;
export const MAX_CDP_TICKET_TTL_MS = 60_000;

export function decodeControlRequest(raw: unknown): DecodeResult<ControlRequest> {
  if (!isPlainObject(raw)) return fail("body_must_be_object");
  const op = raw.op;
  if (op === "attach") {
    const unknown = checkAllowedKeys(raw, ATTACH_KEYS);
    if (unknown) return fail(unknown);
    if (typeof raw.capability !== "string" || !LeaseDecoder.VALID_CAPABILITIES.has(raw.capability)) {
      return fail("invalid_capability");
    }
    return { ok: true, value: { op: "attach", capability: raw.capability as ControlCapability } };
  }
  if (op === "issue") {
    const unknown = checkAllowedKeys(raw, ISSUE_KEYS);
    if (unknown) return fail(unknown);
    const scope = raw.scope;
    if (raw.ttlMs !== undefined && !isNumIn(raw.ttlMs, 1_000, Number.POSITIVE_INFINITY)) {
      return fail("invalid_ttlMs");
    }
    if (scope !== "cdp_owner" && raw.compatibility !== undefined)
      return fail("compatibility_requires_cdp_owner");
    if (scope !== "cdp_owner" && raw.extensions !== undefined) return fail("extensions_requires_cdp_owner");
    if (scope !== "cdp_owner" && scope !== "cdp_observer" && raw.ticketTtlMs !== undefined) {
      return fail("ticket_requires_cdp_scope");
    }
    if (
      raw.ticketTtlMs !== undefined &&
      !isNumIn(raw.ticketTtlMs, MIN_CDP_TICKET_TTL_MS, MAX_CDP_TICKET_TTL_MS)
    ) {
      return fail("invalid_ticketTtlMs");
    }
    if (scope !== "live_view" && (raw.mode !== undefined || raw.fps !== undefined)) {
      return fail("mode_requires_live_view");
    }
    const ttl = raw.ttlMs !== undefined ? { ttlMs: Math.floor(raw.ttlMs) } : {};
    const ticketTtl = raw.ticketTtlMs !== undefined ? { ticketTtlMs: Math.floor(raw.ticketTtlMs) } : {};
    if (scope === "cdp_owner") {
      if (
        raw.compatibility !== undefined &&
        (typeof raw.compatibility !== "string" ||
          !VALID_CDP_COMPATIBILITY.has(raw.compatibility as CdpCompatibilityMode))
      ) {
        return fail("invalid_compatibility");
      }
      if (raw.extensions !== undefined) {
        if (
          !Array.isArray(raw.extensions) ||
          raw.extensions.length === 0 ||
          raw.extensions.length > 16 ||
          !raw.extensions.every((item) => isNonEmptyStr(item, 128))
        ) {
          return fail("invalid_extensions");
        }
      }
      return {
        ok: true,
        value: {
          op: "issue",
          scope,
          ...ttl,
          ...ticketTtl,
          ...(raw.compatibility !== undefined
            ? { compatibility: raw.compatibility as CdpCompatibilityMode }
            : {}),
          ...(raw.extensions !== undefined ? { extensions: raw.extensions as readonly string[] } : {}),
        },
      };
    }
    if (scope === "live_view") {
      if (raw.mode !== undefined && raw.mode !== "watch" && raw.mode !== "interactive")
        return fail("invalid_mode");
      if (raw.fps !== undefined && !isNumIn(raw.fps, 1, 60)) return fail("invalid_fps");
      return {
        ok: true,
        value: {
          op: "issue",
          scope,
          ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
          ...ttl,
          ...(raw.fps !== undefined ? { fps: Math.floor(raw.fps) } : {}),
        },
      };
    }
    if (scope === "cdp_observer") return { ok: true, value: { op: "issue", scope, ...ttl, ...ticketTtl } };
    return fail("invalid_scope");
  }
  if (op === "revoke") {
    const unknown = checkAllowedKeys(raw, REVOKE_KEYS);
    if (unknown) return fail(unknown);
    if (!isNonEmptyStr(raw.grantId, 256)) return fail("invalid_grantId");
    return { ok: true, value: { op: "revoke", grantId: raw.grantId } };
  }
  return fail("invalid_control_op");
}

const VALID_RETURN_SNAPSHOT_MODES = new Set<ReturnSnapshotMode>(["none", "diff", "full"]);

export const MAX_EXPECT_PATH_PATTERN_CHARS = 500;

/** The `expect.request` path as a `RegExp` (local `path`, or wire `pathPattern`), or null if none/invalid. */
export function expectationPathRegExp(req: ActionRequestExpectation): RegExp | null {
  if (req.path instanceof RegExp) return req.path;
  if (req.pathPattern === undefined || req.pathPattern.length > MAX_EXPECT_PATH_PATTERN_CHARS) return null;
  try {
    return new RegExp(req.pathPattern, req.pathFlags);
  } catch {
    return null;
  }
}

/** `JSON.stringify` replacer: JSON turns a `RegExp` into `{}`, so send `path` patterns as `pathPattern`/`pathFlags`. */
export function wireJsonReplacer(_key: string, value: unknown): unknown {
  if (!isPlainObject(value) || !(value.path instanceof RegExp)) return value;
  const { path, ...rest } = value;
  return { ...rest, pathPattern: path.source, pathFlags: path.flags };
}

function checkWireExpectation(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) return "invalid_expect";
  const req = raw.request;
  if (req === undefined) return null;
  if (!isPlainObject(req)) return "invalid_expect_request";
  if (req.path !== undefined && typeof req.path !== "string") return "invalid_expect_path";
  if (req.pathFlags !== undefined && typeof req.pathFlags !== "string") return "invalid_expect_path_pattern";
  if (req.pathPattern === undefined)
    return req.pathFlags === undefined ? null : "invalid_expect_path_pattern";
  if (typeof req.pathPattern !== "string") return "invalid_expect_path_pattern";
  const flags = typeof req.pathFlags === "string" ? { pathFlags: req.pathFlags } : {};
  return expectationPathRegExp({ pathPattern: req.pathPattern, ...flags })
    ? null
    : "invalid_expect_path_pattern";
}

function checkActOrRunOptions(options: unknown): string | null {
  if (!isPlainObject(options)) return null;
  if (
    options.returnSnapshot !== undefined &&
    (typeof options.returnSnapshot !== "string" ||
      !VALID_RETURN_SNAPSHOT_MODES.has(options.returnSnapshot as ReturnSnapshotMode))
  ) {
    return "invalid_returnSnapshot";
  }
  if (options.humanize !== undefined) {
    const decoded = LeaseDecoder.decodeHumanizeInput(options.humanize);
    if (!decoded.ok) return decoded.reason;
  }
  return null;
}

const OP_REQUEST_KEYS = new Set(["op", "args", "stateCursor"]);
const STATE_CURSOR_KEYS = ["actions", "networkReceipts", "flightNetwork", "apiExchanges"] as const;

function isStateCursor(value: unknown): boolean {
  if (!isPlainObject(value) || Object.keys(value).length !== STATE_CURSOR_KEYS.length) return false;
  return STATE_CURSOR_KEYS.every((key) => isIntIn(value[key], 0, Number.MAX_SAFE_INTEGER));
}
const OP_ALLOWED_ARGS: Partial<Record<OpName, ReadonlySet<string>>> = {
  prepareReceipt: new Set(["includeRecording", "settleTimeoutMs"]),
  handoffPause: new Set(["reason", "review"]),
  handoffResume: new Set(["updatedState", "reviewed"]),
  handoffImport: new Set(["state"]),
  controlEvaluateIsolated: new Set(["expression"]),
  controlWaitForSelector: new Set(["selector", "timeoutMs"]),
  tabOpen: new Set(["url"]),
  tabSwitch: new Set(["targetId"]),
  tabClose: new Set(["targetId"]),
  controlQueryText: new Set(["selector"]),
  setDialogPolicy: new Set(["policy"]),
};
const MAX_DIALOG_PROMPT_CHARS = 8192;
const DIALOG_DECISION_KEYS = new Set(["accept", "promptText", "once"]);

function checkDialogPolicy(policy: unknown): string | null {
  if (policy === "dismiss" || policy === "accept") return null;
  if (!isPlainObject(policy) || typeof policy.accept !== "boolean") return "invalid_dialog_policy";
  if (checkAllowedKeys(policy, DIALOG_DECISION_KEYS)) return "invalid_dialog_policy";
  if (policy.once !== undefined && typeof policy.once !== "boolean") return "invalid_dialog_policy";
  const text = policy.promptText;
  if (text !== undefined && (typeof text !== "string" || text.length > MAX_DIALOG_PROMPT_CHARS))
    return "invalid_dialog_prompt_text";
  return null;
}

export function decodeOpRequest(
  raw: unknown,
  clientVersion: string = CATALOG_VERSION,
): DecodeResult<OpRequest> {
  if (!isPlainObject(raw)) return fail("body_must_be_object");
  const unknown = checkAllowedKeys(raw, OP_REQUEST_KEYS);
  if (unknown) return fail(unknown);
  if (typeof raw.op !== "string" || !VALID_OP_NAMES.has(raw.op)) return fail("unknown_op");
  if (raw.stateCursor !== undefined && !isStateCursor(raw.stateCursor)) return fail("invalid_stateCursor");
  const args = raw.args;
  if (!isPlainObject(args)) return fail("args_must_be_object");

  const op = raw.op as OpName;
  if (isCatalogOpName(op)) {
    const validated = validateCatalogOpInput(op, args, clientVersion);
    if (!validated.ok) return fail(validated.reason);
    return {
      ok: true,
      value: {
        op,
        args: validated.value,
        ...(raw.stateCursor !== undefined
          ? { stateCursor: raw.stateCursor as OpRequest["stateCursor"] }
          : {}),
      } as OpRequest,
    };
  }
  const allowedArgs = OP_ALLOWED_ARGS[op];
  if (allowedArgs) {
    const unknownArg = checkAllowedKeys(args, allowedArgs);
    if (unknownArg) return fail(unknownArg);
  }

  switch (op) {
    case "goto":
      if (!isNonEmptyStr(args.url, 8192)) return fail("invalid_goto_url");
      break;
    case "handoffResume":
      if (args.reviewed !== undefined && typeof args.reviewed !== "boolean") return fail("invalid_reviewed");
      break;
    case "act": {
      if (!isPlainObject(args.step) || typeof args.step.op !== "string") return fail("invalid_act_step");
      const bad = checkActOrRunOptions(args.options);
      if (bad) return fail(bad);
      break;
    }
    case "run": {
      if (!Array.isArray(args.steps) || args.steps.length === 0) return fail("invalid_run_steps");
      if (args.steps.length > WIRE_LIMITS.MAX_BATCH_STEPS) return fail("batch_steps_limit_exceeded");
      const bad = checkActOrRunOptions(args.options);
      if (bad) return fail(bad);
      break;
    }
    case "exportApiSpec":
    case "handoffDetect":
    case "handoffCancel":
    case "handoffStop":
    case "handoffExport":
    case "controlScreenshot":
    case "controlTrace":
    case "tabList":
    case "dialogs":
      if (Object.keys(args).length > 0) return fail(`unknown_field:${Object.keys(args)[0]}`);
      break;
    case "handoffPause":
      if (typeof args.reason === "string" && !LeaseDecoder.VALID_HANDOFF_REASONS.has(args.reason))
        return fail("invalid_handoff_reason");
      if (args.reason !== undefined && typeof args.reason !== "string") return fail("invalid_handoff_reason");
      if (args.review !== undefined && typeof args.review !== "boolean") return fail("invalid_review");
      break;
    case "handoffImport":
      if (!isPlainObject(args.state)) return fail("invalid_handoff_state");
      break;
    case "controlEvaluateIsolated":
      if (typeof args.expression !== "string" || args.expression.length === 0)
        return fail("invalid_expression");
      break;
    case "controlWaitForSelector":
    case "controlQueryText":
      if (typeof args.selector !== "string" || args.selector.length === 0) return fail("invalid_selector");
      break;
    case "tabOpen":
      if (args.url !== undefined && (typeof args.url !== "string" || args.url.length > 8192)) {
        return fail("invalid_tab_url");
      }
      break;
    case "tabSwitch":
    case "tabClose":
      if (!isNonEmptyStr(args.targetId, 256)) return fail("invalid_targetId");
      break;
    case "setDialogPolicy": {
      const bad = checkDialogPolicy(args.policy);
      if (bad) return fail(bad);
      break;
    }
    case "controlPdf": {
      const pdf = decodePdfOptions(args);
      if (!pdf.ok) return pdf;
    }
  }

  const steps = op === "act" ? [args.step] : op === "run" && Array.isArray(args.steps) ? args.steps : [];
  for (const step of steps) {
    const bad = isPlainObject(step) ? checkWireExpectation(step.expect) : null;
    if (bad) return fail(bad);
  }
  if (steps.length > 0 && isPlainObject(args.options)) {
    const bad = checkWireExpectation(args.options.expect);
    if (bad) return fail(bad);
  }
  return { ok: true, value: raw as unknown as OpRequest };
}

const MAX_LIVE_COORD = 16_384;
const MAX_LIVE_SCROLL = 10_000;
const isLiveCoord = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_LIVE_COORD;
const isLiveScroll = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_LIVE_SCROLL;

/** The writer turn a live-view client says it saw, sent as an optional `turn` beside the input event. */
export function liveInputTurn(raw: unknown): number | undefined {
  const turn = isPlainObject(raw) ? raw.turn : undefined;
  return typeof turn === "number" && Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined;
}

export function decodeLiveViewInput(raw: unknown): DecodeResult<HandoffInputEvent> {
  if (!isPlainObject(raw)) return { ok: false, reason: "body_must_be_object" };
  switch (raw.type) {
    case "click": {
      const button = raw.button ?? "left";
      const clickCount = raw.clickCount ?? 1;
      if (!isLiveCoord(raw.x) || !isLiveCoord(raw.y)) return { ok: false, reason: "invalid_coordinates" };
      if (button !== "left" && button !== "right" && button !== "middle") {
        return { ok: false, reason: "invalid_mouse_button" };
      }
      if (clickCount !== 1 && clickCount !== 2 && clickCount !== 3) {
        return { ok: false, reason: "invalid_click_count" };
      }
      return {
        ok: true,
        value: { type: "click", x: Math.round(raw.x), y: Math.round(raw.y), button, clickCount },
      };
    }
    case "move":
      if (!isLiveCoord(raw.x) || !isLiveCoord(raw.y)) return { ok: false, reason: "invalid_coordinates" };
      return { ok: true, value: { type: "move", x: Math.round(raw.x), y: Math.round(raw.y) } };
    case "scroll": {
      const deltaX = raw.deltaX ?? 0;
      if (!isLiveScroll(raw.deltaY) || !isLiveScroll(deltaX)) return { ok: false, reason: "invalid_scroll" };
      if ((raw.x !== undefined && !isLiveCoord(raw.x)) || (raw.y !== undefined && !isLiveCoord(raw.y))) {
        return { ok: false, reason: "invalid_coordinates" };
      }
      return {
        ok: true,
        value: {
          type: "scroll",
          deltaX,
          deltaY: raw.deltaY,
          ...(raw.x !== undefined ? { x: Math.round(raw.x) } : {}),
          ...(raw.y !== undefined ? { y: Math.round(raw.y) } : {}),
        },
      };
    }
    case "type":
      if (typeof raw.text !== "string" || raw.text.length === 0 || raw.text.length > 4096) {
        return { ok: false, reason: "invalid_text" };
      }
      return { ok: true, value: { type: "type", text: raw.text } };
    case "key":
      if (typeof raw.key !== "string" || raw.key.length === 0 || raw.key.length > 32) {
        return { ok: false, reason: "invalid_key" };
      }
      return { ok: true, value: { type: "key", key: raw.key } };
    case "navigate":
      if (raw.action !== "back" && raw.action !== "forward" && raw.action !== "reload") {
        return { ok: false, reason: "invalid_navigate_action" };
      }
      return { ok: true, value: { type: "navigate", action: raw.action } };
    default:
      return { ok: false, reason: "invalid_input_type" };
  }
}

export function decodeRetirementReason(raw: string | null | undefined): DecodeResult<RetirementReason> {
  if (!raw) return { ok: true, value: "client_ended" };
  if (LeaseDecoder.VALID_RETIREMENT_REASONS.has(raw)) return { ok: true, value: raw as RetirementReason };
  return { ok: false, reason: "invalid_retirement_reason" };
}

export function formatGenerationEtag(generation: number): string {
  return `"g${generation}"`;
}

export function parseIfMatchGeneration(header: string | null | undefined): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  const match = trimmed.match(/^"g(\d+)"$/);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

// A blocked Bun TCP write never pulls a Web stream's close/error. Bound the write itself.
export function liveStreamBody(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const cancel = () => reader.cancel("viewer_disconnected");
  const DirectStream = ReadableStream as unknown as new (
    source: Bun.DirectUnderlyingSource<Uint8Array>,
  ) => ReadableStream<Uint8Array>;
  return new DirectStream({
    type: "direct",
    cancel,
    async pull(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          const written = controller.write(value);
          if (written === 0) return;
          const drain = typeof written === "number" ? controller.flush(true) : written;
          if (typeof drain === "number") continue;
          const timer = setTimeout(() => {
            controller.close(new Error("slow_viewer_shed"));
          }, WIRE_LIMITS.MAX_LIVE_VIEW_STALL_MS);
          await drain.finally(() => clearTimeout(timer));
        }
      } finally {
        await cancel();
      }
    },
  });
}
