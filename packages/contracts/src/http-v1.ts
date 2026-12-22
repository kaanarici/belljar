// SPDX-License-Identifier: Apache-2.0
import {
  type ControlRequest,
  type ControlStateCursor,
  type OpMap,
  type OpName,
  type OpRequest,
  WIRE_LIMITS,
} from "./http-types.ts";
import { PAGE_OP_NAMES, snapshotInput, watchInput } from "./page-ops.ts";
import { pdfOptions } from "./pdf-types.ts";
import { humanize } from "./render-profile.ts";
import type { ActionRequestExpectation, ActionStep } from "./runtime.ts";
import type { HandoffInputEvent } from "./session-state.ts";
import {
  bool,
  type Check,
  type DecodeResult,
  decode,
  either,
  int,
  isPlainObject,
  list,
  map,
  num,
  object,
  oneOf,
  record,
  refuse,
  text,
} from "./shape.ts";
import type { RetirementReason } from "./types.ts";

export const controlCapability = oneOf("read", "interact", "full");
const ttlMs = map(num(1_000, Number.MAX_VALUE), Math.floor);
export const MIN_CDP_TICKET_TTL_MS = 50;
export const MAX_CDP_TICKET_TTL_MS = 60_000;
const ticketTtlMs = map(num(MIN_CDP_TICKET_TTL_MS, MAX_CDP_TICKET_TTL_MS), Math.floor);

type Control<S> = Extract<ControlRequest, { scope: S }>;
type ControlOp<O> = Extract<ControlRequest, { op: O }>;
const op = { op: oneOf("issue") };

const CONTROL_REQUESTS: Record<string, Check<ControlRequest>> = {
  attach: object<ControlOp<"attach">>(
    { op: oneOf("attach"), capability: controlCapability },
    { required: ["capability"] },
  ),
  revoke: object<ControlOp<"revoke">>({ op: oneOf("revoke"), grantId: text(256) }, { required: ["grantId"] }),
  cdp_owner: object<Control<"cdp_owner">>({
    ...op,
    scope: oneOf("cdp_owner"),
    ttlMs,
    ticketTtlMs,
    compatibility: oneOf("quiet", "playwright"),
    extensions: list(text(128), 16, 1),
  }),
  cdp_observer: object<Extract<ControlRequest, { scope: "cdp_observer" }>>({
    ...op,
    scope: oneOf("cdp_observer"),
    ttlMs,
    ticketTtlMs,
  }),
  live_view: object<Control<"live_view">>({
    ...op,
    scope: oneOf("live_view"),
    ttlMs,
    mode: oneOf("watch", "interactive"),
    fps: map(num(1, 60), Math.floor),
  }),
};

export const decodeControlRequest = (raw: unknown): DecodeResult<ControlRequest> =>
  decode((body) => {
    if (!isPlainObject(body)) return undefined;
    const kind = String(body.op === "issue" ? body.scope : body.op);
    if (!Object.hasOwn(CONTROL_REQUESTS, kind))
      refuse(body.op === "issue" ? "invalid_scope" : "invalid_control_op");
    return CONTROL_REQUESTS[kind]?.(body);
  }, raw);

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

/** `expect` on a step or call: a `RegExp` path crosses the wire as `pathPattern` and `pathFlags`. */
const expectation = object<{ request?: ActionRequestExpectation }>(
  {
    request: (raw) => {
      if (!isPlainObject(raw) || !(raw.path === undefined || typeof raw.path === "string")) return undefined;
      const { pathPattern, pathFlags } = raw;
      if (pathPattern === undefined && pathFlags === undefined) return raw;
      const pattern = { pathPattern: String(pathPattern), pathFlags: String(pathFlags ?? "") };
      if (typeof pathPattern !== "string" || !expectationPathRegExp(pattern))
        refuse("invalid_expect_path_pattern");
      return raw;
    },
  },
  { name: "expect", unknown: "keep" },
);

const step = object<{ op: string; expect?: object }>(
  { op: text(64), expect: expectation },
  { required: ["op"], unknown: "keep" },
) as Check<ActionStep>;
const actOptions = object(
  { returnSnapshot: oneOf("none", "diff", "full"), humanize, expect: expectation },
  { unknown: "keep" },
);

const steps: Check<ActionStep[]> = (raw) => {
  if (Array.isArray(raw) && raw.length > WIRE_LIMITS.MAX_BATCH_STEPS) refuse("batch_steps_limit_exceeded");
  return list(step, WIRE_LIMITS.MAX_BATCH_STEPS, 1)(raw);
};
const none = object<Record<string, never>>({});
const selector = text(Number.POSITIVE_INFINITY);
const targetId = object<{ targetId: string }>({ targetId: text(256) }, { required: ["targetId"] });
export const handoffReason = oneOf("interactive_challenge", "auth_required", "security_block", "manual");

/** The arguments of every operation; `goto`, `act` and `run` pass unlisted fields on. */
const OP_ARGS: { readonly [K in OpName]: Check<OpMap[K]["args"]> } = {
  snapshot: snapshotInput,
  watch: watchInput,
  goto: object({ url: text(8192), options: record }, { required: ["url"], unknown: "keep" }),
  act: object({ step, options: actOptions }, { required: ["step"], unknown: "keep" }),
  run: object({ steps, options: actOptions }, { required: ["steps"], unknown: "keep" }),
  exportApiSpec: none,
  prepareReceipt: object({ includeRecording: bool, settleTimeoutMs: num(0, Number.MAX_VALUE) }),
  handoffDetect: none,
  handoffPause: object({ reason: handoffReason, review: bool }),
  handoffResume: object({ updatedState: record as Check<never>, reviewed: bool }),
  handoffStop: none,
  handoffCancel: none,
  handoffExport: none,
  handoffImport: object({ state: record as Check<never> }, { required: ["state"] }),
  controlEvaluateIsolated: object({ expression: selector }, { required: ["expression"] }),
  controlWaitForSelector: object(
    { selector, timeoutMs: num(0, Number.MAX_VALUE) },
    { required: ["selector"] },
  ),
  controlQueryText: object({ selector }, { required: ["selector"] }),
  controlScreenshot: none,
  controlPdf: pdfOptions,
  controlTrace: none,
  tabList: none,
  tabOpen: object({ url: text(8192, undefined, 0) }),
  tabSwitch: targetId,
  tabClose: targetId,
  dialogs: none,
  setDialogPolicy: object(
    {
      policy: either(
        oneOf("dismiss", "accept"),
        object(
          { accept: bool, promptText: text(8192, undefined, 0), once: bool },
          { name: "dialog", required: ["accept"] },
        ),
      ),
    },
    { required: ["policy"] },
  ),
};

const count = int(0, Number.MAX_SAFE_INTEGER);
const stateCursor = object<ControlStateCursor>(
  { actions: count, networkReceipts: count, flightNetwork: count, apiExchanges: count },
  { required: ["actions", "networkReceipts", "flightNetwork", "apiExchanges"] },
);
const opRequest = object<{ op: OpName; args: object; stateCursor?: ControlStateCursor }>(
  {
    op: (raw) => (Object.hasOwn(OP_ARGS, String(raw)) ? (raw as OpName) : refuse("unknown_op")),
    args: (raw) => record(raw) ?? refuse("args_must_be_object"),
    stateCursor: (raw) => {
      const cursor = decode(stateCursor, raw);
      return cursor.ok ? cursor.value : undefined;
    },
  },
  { required: ["op", "args"] },
);

export const isPageOp = (name: unknown): boolean => (PAGE_OP_NAMES as readonly unknown[]).includes(name);

export const decodeOpRequest = (raw: unknown): DecodeResult<OpRequest> =>
  decode((body) => {
    const request = opRequest(body);
    return request && ({ ...request, args: OP_ARGS[request.op](request.args) } as OpRequest);
  }, raw);

/** The writer turn a live-view client says it saw, sent as an optional `turn` beside the input event. */
export function liveInputTurn(raw: unknown): number | undefined {
  const turn = isPlainObject(raw) ? raw.turn : undefined;
  return typeof turn === "number" && Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined;
}

const coordinate = map(num(0, 16_384), Math.round);
const wheel = num(-10_000, 10_000);
/** Fields beside the event, such as `turn`, are read elsewhere. */
const beside = { unknown: "drop" } as const;
type LiveInput<T> = Extract<HandoffInputEvent, { type: T }>;

const LIVE_INPUTS: { readonly [K in HandoffInputEvent["type"]]: Check<HandoffInputEvent> } = {
  click: map(
    object<LiveInput<"click">>(
      {
        type: oneOf("click"),
        x: coordinate,
        y: coordinate,
        button: oneOf("left", "right", "middle"),
        clickCount: oneOf(1, 2, 3),
      },
      { ...beside, required: ["x", "y"] },
    ),
    (click) => ({ button: "left", clickCount: 1, ...click }),
  ),
  move: object<LiveInput<"move">>(
    { type: oneOf("move"), x: coordinate, y: coordinate },
    { ...beside, required: ["x", "y"] },
  ),
  scroll: map(
    object<LiveInput<"scroll">>(
      { type: oneOf("scroll"), x: coordinate, y: coordinate, deltaX: wheel, deltaY: wheel },
      { ...beside, required: ["deltaY"] },
    ),
    (scroll) => ({ deltaX: 0, ...scroll }),
  ),
  type: object<LiveInput<"type">>(
    { type: oneOf("type"), text: text(4096) },
    { ...beside, required: ["text"] },
  ),
  key: object<LiveInput<"key">>({ type: oneOf("key"), key: text(32) }, { ...beside, required: ["key"] }),
  navigate: object<LiveInput<"navigate">>(
    { type: oneOf("navigate"), action: oneOf("back", "forward", "reload") },
    { ...beside, required: ["action"] },
  ),
};

export const decodeLiveViewInput = (raw: unknown): DecodeResult<HandoffInputEvent> =>
  decode((body) => {
    if (!isPlainObject(body)) return undefined;
    const type = String(body.type);
    if (!Object.hasOwn(LIVE_INPUTS, type)) refuse("invalid_input_type");
    return LIVE_INPUTS[type as HandoffInputEvent["type"]](body);
  }, raw);

const retirementReason = oneOf("completed", "client_ended", "engine_crash", "pool_shutdown");
export const decodeRetirementReason = (raw: string | null | undefined): DecodeResult<RetirementReason> =>
  decode(retirementReason, raw || "client_ended", "invalid_retirement_reason");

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
