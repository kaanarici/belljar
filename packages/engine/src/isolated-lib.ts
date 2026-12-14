// SPDX-License-Identifier: Apache-2.0
import { ISOLATED_PRISTINE_DOM_HELPERS, SNAPSHOT_SOURCE } from "./dom-snapshot.ts";
import { READ_ONLY_PROBE_SOURCE } from "./read-only-probes.ts";

/**
 * Installed renderer library: each module's source runs once per isolated world (`Runtime.evaluate`
 * without `returnByValue`), its frozen helper object stays alive as a remote object, and every later call is a
 * tiny `Runtime.callFunctionOn` against that object. Never touches `Runtime.enable`.
 */
export const DOM_LIB_SYMBOL_KEY = "belljar.isolated.dom";

/** The 38-byte trampoline every module call sends instead of helper source. */
export const ISOLATED_CALL_FUNCTION = "function(op,arg){return this[op](arg)}";

/** Keys of the frozen `globalThis[Symbol.for(DOM_LIB_SYMBOL_KEY)]` object, besides `snapshot` and `readOnlyProbe`. */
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
  "__pRowContext",
  "__belljarViewportRect",
  "__belljarResolvePinned",
  "__belljarProbeTarget",
  "__belljarResolveAll",
  "__belljarTextIncludes",
  "__belljarWalkVisible",
] as const;

/** Installer for the canonical `"dom"` module: idempotent per world, evaluates to the frozen helper object. */
export const DOM_MODULE_SOURCE = `(() => {
  const KEY = Symbol.for(${JSON.stringify(DOM_LIB_SYMBOL_KEY)});
  if (globalThis[KEY]) return globalThis[KEY];
${ISOLATED_PRISTINE_DOM_HELPERS}
${SNAPSHOT_SOURCE}
${READ_ONLY_PROBE_SOURCE}
  const lib = Object.freeze({
    ${DOM_LIB_HELPERS.join(",\n    ")},
    snapshot: __belljarSnapshot,
    readOnlyProbe: __belljarReadOnlyProbe,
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

interface InstalledModule {
  contextId: number;
  objectId: string;
}

interface RemoteResponse {
  result?: { objectId?: string; value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

/** client -> `${sessionId}:${frameId}` -> moduleKey -> installed module. */
const installed = new WeakMap<IsolatedModuleHost, Map<string, Map<string, InstalledModule>>>();
/** client -> `${sessionId}:${frameId}|${moduleKey}|${contextId}` -> install in flight. */
const installing = new WeakMap<IsolatedModuleHost, Map<string, Promise<string>>>();

const frameKey = (sessionId: string, frameId: string) => `${sessionId}:${frameId}`;

export function clearIsolatedModulesForFrame(
  cdp: IsolatedModuleHost,
  sessionId: string,
  frameId: string,
): void {
  installed.get(cdp)?.delete(frameKey(sessionId, frameId));
}

export function clearIsolatedModulesForSession(cdp: IsolatedModuleHost, sessionId: string): void {
  const frames = installed.get(cdp);
  if (!frames) return;
  for (const key of frames.keys()) if (key.startsWith(`${sessionId}:`)) frames.delete(key);
}

export function clearAllIsolatedModules(cdp: IsolatedModuleHost): void {
  installed.delete(cdp);
  installing.delete(cdp);
}

function throwOnException(response: RemoteResponse, fallback: string): void {
  const details = response.exceptionDetails;
  if (details) throw new Error(details.exception?.description ?? details.text ?? fallback);
}

/** A world or remote object that vanished (navigation, renderer swap, GC) rather than a failing helper. */
function isLostWorld(error: unknown): boolean {
  if (!(error instanceof Error) || (error as { code?: unknown }).code !== "CDP_PROTOCOL_ERROR") return false;
  return error.message.includes("Cannot find context") || error.message.includes("Could not find object");
}

async function installModule(
  cdp: IsolatedModuleHost,
  sessionId: string,
  key: string,
  moduleKey: string,
  source: string,
  contextId: number,
): Promise<string> {
  const response = await cdp.send<RemoteResponse & Record<string, unknown>>(
    "Runtime.evaluate",
    { expression: source, contextId, returnByValue: false, awaitPromise: false },
    sessionId,
  );
  throwOnException(response, `Installing isolated module "${moduleKey}" failed`);
  const objectId = response.result?.objectId;
  if (!objectId) throw new Error(`Isolated module "${moduleKey}" did not evaluate to an object`);
  const frames = installed.get(cdp) ?? new Map<string, Map<string, InstalledModule>>();
  installed.set(cdp, frames);
  const modules = frames.get(key) ?? new Map<string, InstalledModule>();
  frames.set(key, modules);
  modules.set(moduleKey, { contextId, objectId });
  return objectId;
}

/** The module's remote object in `contextId`, installing it (once, even under concurrent callers) when missing. */
function ensureModule(
  cdp: IsolatedModuleHost,
  sessionId: string,
  key: string,
  moduleKey: string,
  source: string,
  contextId: number,
): Promise<string> {
  const cached = installed.get(cdp)?.get(key)?.get(moduleKey);
  if (cached && cached.contextId === contextId) return Promise.resolve(cached.objectId);
  const pending = installing.get(cdp) ?? new Map<string, Promise<string>>();
  installing.set(cdp, pending);
  const flightKey = `${key}|${moduleKey}|${contextId}`;
  const inFlight = pending.get(flightKey);
  if (inFlight) return inFlight;
  const flight = installModule(cdp, sessionId, key, moduleKey, source, contextId).finally(() => {
    if (installing.get(cdp)?.get(flightKey) === flight) installing.get(cdp)?.delete(flightKey);
  });
  pending.set(flightKey, flight);
  return flight;
}

async function callOnce<T>(
  cdp: IsolatedModuleHost,
  sessionId: string,
  frameId: string,
  moduleKey: string,
  moduleSource: string,
  op: string,
  args: unknown,
): Promise<T> {
  const contextId = await cdp.getOrCreateIsolatedWorld(sessionId, frameId);
  const key = frameKey(sessionId, frameId);
  if (moduleKey !== "dom") await ensureModule(cdp, sessionId, key, "dom", DOM_MODULE_SOURCE, contextId);
  const source = moduleKey === "dom" ? DOM_MODULE_SOURCE : moduleSource;
  const objectId = await ensureModule(cdp, sessionId, key, moduleKey, source, contextId);
  const response = await cdp.send<RemoteResponse & Record<string, unknown>>(
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration: ISOLATED_CALL_FUNCTION,
      arguments: [{ value: op }, { value: args }],
      returnByValue: true,
      awaitPromise: true,
    },
    sessionId,
  );
  throwOnException(response, `Isolated module call "${moduleKey}.${op}" failed`);
  return response.result?.value as T;
}

/**
 * Calls `op(args)` on the module `moduleKey` installed in the isolated world of `frameId` (default: main frame).
 * Non-`"dom"` modules get `"dom"` installed first so their source can read its helpers off the global symbol.
 * A lost world or remote object drops the frame's world and modules and retries once.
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
  try {
    return await callOnce<T>(cdp, sessionId, resolvedFrameId, moduleKey, moduleSource, op, args);
  } catch (error) {
    if (!isLostWorld(error)) throw error;
    cdp.clearIsolatedWorlds(sessionId, resolvedFrameId);
    clearIsolatedModulesForFrame(cdp, sessionId, resolvedFrameId);
    return callOnce<T>(cdp, sessionId, resolvedFrameId, moduleKey, moduleSource, op, args);
  }
}
