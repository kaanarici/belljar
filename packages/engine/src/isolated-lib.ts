// SPDX-License-Identifier: Apache-2.0
import { ISOLATED_PRISTINE_DOM_HELPERS, SNAPSHOT_SOURCE } from "./dom-snapshot.ts";
import {
  PROBE_KINDS_NEEDING_DOM,
  PROBE_MODULE_KEY,
  PROBE_MODULE_SOURCE,
  type ReadOnlyDomProbe,
} from "./read-only-probes.ts";

/**
 * Installed renderer library: each module lives on `globalThis[Symbol.for("belljar.isolated." + key)]` of an
 * isolated world. The first call in a world installs the missing modules and runs the op in one `Runtime.evaluate`;
 * every later call is one tiny `Runtime.evaluate` that dispatches by name. Never touches `Runtime.enable`.
 */
export const DOM_LIB_SYMBOL_KEY = "belljar.isolated.dom";

/** Keys of the frozen `globalThis[Symbol.for(DOM_LIB_SYMBOL_KEY)]` object, besides `snapshot`. */
export const DOM_LIB_HELPERS = [
  "__belljarP",
  "__belljarSnapshotSlot",
  "__pTag",
  "__pId",
  "__pAttr",
  "__pHasAttr",
  "__pConnected",
  "__pText",
  "__pChildren",
  "__pChildNodes",
  "__pShadow",
  "__pOwnerDoc",
  "__pRootNode",
  "__pRect",
  "__pIframeDoc",
  "__pVal",
  "__pChecked",
  "__pDisabled",
  "__pClean",
  "__pStyle",
  "__pVisible",
  "__pStrictlyVisible",
  "__pInferRole",
  "__pIsInteractive",
  "__pLabelFor",
  "__pNodeValue",
  "__pRowTextNodes",
  "__pRowContainer",
  "__pRowContext",
  "__pFrameInset",
  "__belljarViewportRect",
  "__belljarResolvePinned",
  "__belljarProbeTarget",
  "__belljarResolveAll",
  "__belljarTextIncludes",
  "__belljarWalkVisible",
] as const;

/** Installer for the lean `"dom"` module (pristine helpers + snapshot): idempotent, evaluates to the helper object. */
export const DOM_MODULE_SOURCE = `(() => {
  const KEY = Symbol.for(${JSON.stringify(DOM_LIB_SYMBOL_KEY)});
  if (globalThis[KEY]) return globalThis[KEY];
${ISOLATED_PRISTINE_DOM_HELPERS}
${SNAPSHOT_SOURCE}
  const lib = Object.freeze({
    ${DOM_LIB_HELPERS.join(",\n    ")},
    snapshot: __belljarSnapshot,
  });
  Object.defineProperty(globalThis, KEY, { value: lib });
  return lib;
})()`;

/** The slice of `QuietCdpClient` the library needs; structural so this file never imports `cdp.ts`. */
export interface IsolatedModuleHost {
  send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T>;
  getMainFrameId(sessionId: string): Promise<string>;
  getOrCreateIsolatedWorld(sessionId: string, frameId?: string): Promise<number>;
  clearIsolatedWorlds(sessionId: string, frameId?: string): void;
}

interface RemoteResponse {
  result?: { value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

/** Modules known present in one frame's current isolated world, plus cold installs still in flight. */
interface FrameModules {
  contextId: number;
  installed: Set<string>;
  pending: Map<string, Promise<unknown>>;
}

/** client -> `${sessionId}:${frameId}` -> modules of that frame's current world. */
const frames = new WeakMap<IsolatedModuleHost, Map<string, FrameModules>>();

const frameKey = (sessionId: string, frameId: string) => `${sessionId}:${frameId}`;
const OP_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PAGE_LOCATION_EXPRESSION = `({ url: location.href, title: document.title || "" })`;

export function clearIsolatedModulesForFrame(
  cdp: IsolatedModuleHost,
  sessionId: string,
  frameId: string,
): void {
  frames.get(cdp)?.delete(frameKey(sessionId, frameId));
}

export function clearIsolatedModulesForSession(cdp: IsolatedModuleHost, sessionId: string): void {
  const byFrame = frames.get(cdp);
  if (!byFrame) return;
  for (const key of byFrame.keys()) if (key.startsWith(`${sessionId}:`)) byFrame.delete(key);
}

export function clearAllIsolatedModules(cdp: IsolatedModuleHost): void {
  frames.delete(cdp);
}

function frameModules(cdp: IsolatedModuleHost, key: string, contextId: number): FrameModules {
  const byFrame = frames.get(cdp) ?? new Map<string, FrameModules>();
  frames.set(cdp, byFrame);
  const current = byFrame.get(key);
  if (current && current.contextId === contextId) return current;
  const fresh: FrameModules = { contextId, installed: new Set(), pending: new Map() };
  byFrame.set(key, fresh);
  return fresh;
}

/** A JS expression evaluating to `args`: JSON is parsed in-page, so no caller value is ever compiled as code. */
export function safeJsonArg(args: unknown): string {
  if (args === undefined) return "undefined";
  return `JSON.parse(${JSON.stringify(JSON.stringify(args))})`
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

const symbolOf = (moduleKey: string) => `Symbol.for(${JSON.stringify(`belljar.isolated.${moduleKey}`)})`;

/** One eval that installs each of `installs` (in order, unless already present) and then runs `target[op](arg)`. */
function coldExpression(
  installs: Array<[string, string]>,
  target: string,
  op: string,
  argJs: string,
): string {
  const steps = installs.map(
    ([key, source]) =>
      `{const K=${symbolOf(key)};if(!g[K]){const m=${source};if(!g[K])Object.defineProperty(g,K,{value:m});}}`,
  );
  return `(async()=>{const g=globalThis;${steps.join("")}return{__bjV:await g[${symbolOf(target)}][${JSON.stringify(op)}](${argJs})}})()`;
}

/** The warm dispatch: reports `{ __bjM: 1 }` instead of throwing when the module is gone from the world. */
function warmExpression(target: string, op: string, argJs: string): string {
  return `(async()=>{const m=globalThis[${symbolOf(target)}];if(!m)return{__bjM:1};return{__bjV:await m[${JSON.stringify(op)}](${argJs})}})()`;
}

/** A world that vanished (navigation, renderer swap) rather than a failing helper. */
function isLostWorld(error: unknown): boolean {
  if (!(error instanceof Error) || (error as { code?: unknown }).code !== "CDP_PROTOCOL_ERROR") return false;
  return error.message.includes("Cannot find context");
}

async function evaluateInWorld(
  cdp: IsolatedModuleHost,
  sessionId: string,
  contextId: number,
  expression: string,
  label: string,
): Promise<unknown> {
  const response = await cdp.send<RemoteResponse & Record<string, unknown>>(
    "Runtime.evaluate",
    { expression, contextId, returnByValue: true, awaitPromise: true },
    sessionId,
  );
  const details = response.exceptionDetails;
  if (details) throw new Error(details.exception?.description ?? details.text ?? label);
  return response.result?.value;
}

interface ModuleCall {
  /** Modules to have installed, dependencies first; the last one runs `op`. */
  modules: Array<[string, string]>;
  op: string;
  argJs: string;
}

/** Installs `missing` and runs the op in one round trip, registering the install so concurrent callers wait on it. */
async function coldCall(
  cdp: IsolatedModuleHost,
  sessionId: string,
  state: FrameModules,
  missing: Array<[string, string]>,
  call: ModuleCall,
): Promise<unknown> {
  const target = call.modules.at(-1)?.[0] ?? "dom";
  const flight = evaluateInWorld(
    cdp,
    sessionId,
    state.contextId,
    coldExpression(missing, target, call.op, call.argJs),
    `Isolated module call "${target}.${call.op}" failed`,
  );
  for (const [key] of missing) state.pending.set(key, flight);
  try {
    const value = (await flight) as { __bjV?: unknown } | undefined;
    for (const [key] of missing) state.installed.add(key);
    return value?.__bjV;
  } finally {
    for (const [key] of missing) if (state.pending.get(key) === flight) state.pending.delete(key);
  }
}

async function callOnce(
  cdp: IsolatedModuleHost,
  sessionId: string,
  frameId: string,
  call: ModuleCall,
): Promise<unknown> {
  const contextId = await cdp.getOrCreateIsolatedWorld(sessionId, frameId);
  const key = frameKey(sessionId, frameId);
  let state = frameModules(cdp, key, contextId);
  const inFlight = call.modules.flatMap(([k]) => (state.installed.has(k) ? [] : [state.pending.get(k)]));
  const waits = inFlight.filter((p): p is Promise<unknown> => p !== undefined);
  if (waits.length > 0) {
    await Promise.allSettled(waits);
    state = frameModules(cdp, key, contextId);
  }
  const missing = call.modules.filter(([k]) => !state.installed.has(k));
  if (missing.length > 0) return coldCall(cdp, sessionId, state, missing, call);
  const target = call.modules.at(-1)?.[0] ?? "dom";
  const label = `Isolated module call "${target}.${call.op}" failed`;
  const warm = (await evaluateInWorld(
    cdp,
    sessionId,
    contextId,
    warmExpression(target, call.op, call.argJs),
    label,
  )) as { __bjV?: unknown; __bjM?: number } | undefined;
  if (!warm?.__bjM) return warm?.__bjV;
  // Same-context reload or a navigation that beat `Page.frameNavigated`: reinstall in one round trip.
  clearIsolatedModulesForFrame(cdp, sessionId, frameId);
  return coldCall(cdp, sessionId, frameModules(cdp, key, contextId), call.modules, call);
}

/** Runs `attempt` in the frame's world; a lost world drops the frame's world and modules and retries once. */
async function inWorld<T>(
  cdp: IsolatedModuleHost,
  sessionId: string,
  frameId: string,
  attempt: () => Promise<unknown>,
): Promise<T> {
  try {
    return (await attempt()) as T;
  } catch (error) {
    if (!isLostWorld(error)) throw error;
    cdp.clearIsolatedWorlds(sessionId, frameId);
    clearIsolatedModulesForFrame(cdp, sessionId, frameId);
    return (await attempt()) as T;
  }
}

function moduleCall(moduleKey: string, moduleSource: string, op: string, args: unknown): ModuleCall {
  if (!OP_NAME.test(op)) throw new Error(`Invalid isolated module op name: ${JSON.stringify(op)}`);
  const dom: [string, string] = ["dom", DOM_MODULE_SOURCE];
  const argJs = safeJsonArg(args);
  if (moduleKey === "dom" && op === "readOnlyProbe") {
    const probe = args as { kind?: unknown } | null | undefined;
    const needsDom = PROBE_KINDS_NEEDING_DOM.has(String(probe?.kind));
    const probeModule: [string, string] = [PROBE_MODULE_KEY, PROBE_MODULE_SOURCE];
    return { modules: needsDom ? [dom, probeModule] : [probeModule], op, argJs };
  }
  if (moduleKey === "dom") return { modules: [dom], op, argJs };
  return { modules: [dom, [moduleKey, moduleSource]], op, argJs };
}

/**
 * Calls `op(args)` on the module `moduleKey` installed in the isolated world of `frameId` (default: main frame).
 * Non-`"dom"` modules get `"dom"` installed first, in the same round trip. `"dom".readOnlyProbe` routes by kind:
 * `page_location` is a bare eval, `snapshot` runs on `"dom"`, the rest run on the lazy `"probe"` module.
 */
export async function callIsolatedModule<T = unknown>(
  cdp: IsolatedModuleHost,
  sessionId: string,
  moduleKey: string,
  moduleSource: string,
  op: string,
  args?: unknown,
  frameId?: string,
): Promise<T> {
  const resolvedFrameId = frameId ?? (await cdp.getMainFrameId(sessionId));
  const probe =
    moduleKey === "dom" && op === "readOnlyProbe" ? (args as ReadOnlyDomProbe | undefined) : undefined;
  if (probe?.kind === "page_location") {
    return inWorld<T>(cdp, sessionId, resolvedFrameId, async () => {
      const contextId = await cdp.getOrCreateIsolatedWorld(sessionId, resolvedFrameId);
      return evaluateInWorld(
        cdp,
        sessionId,
        contextId,
        PAGE_LOCATION_EXPRESSION,
        "page_location probe failed",
      );
    });
  }
  const call =
    probe?.kind === "snapshot"
      ? moduleCall("dom", "", "snapshot", { options: probe.options ?? {}, scope: { refs: "read_only" } })
      : moduleCall(moduleKey, moduleSource, op, args);
  return inWorld<T>(cdp, sessionId, resolvedFrameId, () => callOnce(cdp, sessionId, resolvedFrameId, call));
}
