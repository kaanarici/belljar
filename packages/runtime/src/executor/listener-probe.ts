// SPDX-License-Identifier: Apache-2.0
// Quiet-CDP inspection of main-world activation listeners on a target's event propagation path.
// Uses DOM.getNodeForLocation + DOM.resolveNode + DOMDebugger.getEventListeners (zero Runtime.enable,
// zero main-world tampering).
import { debuglog } from "node:util";
import type { CdpSessionBridge } from "../cdp-bridge.ts";

const CLICK_EVENT_TYPES = new Set([
  "click",
  "dblclick",
  "auxclick",
  "mousedown",
  "mouseup",
  "pointerdown",
  "pointerup",
  "touchstart",
  "touchend",
  "submit",
  "change",
  "input",
  "focus",
  "focusin",
  "contextmenu",
]);

const PRESS_EVENT_TYPES = new Set([
  "keydown",
  "keyup",
  "keypress",
  "beforeinput",
  "input",
  "change",
  "submit",
  "click",
]);

/** Activation listeners that can still fire when HTML5 constraint validation blocks `submit`. */
const BLOCKED_SUBMIT_EVENT_TYPES = new Set([
  ...[...CLICK_EVENT_TYPES].filter((t) => t !== "submit"),
  "invalid",
]);

const INVALID_CONTROL_EVENT_TYPES = new Set(["invalid", "focus", "focusin"]);
const MAX_INVALID_CONTROLS = 20;
const UNKNOWN_PROBE: ActivationListenerProbe = { known: false, hasListener: false };

export interface ActivationListenerProbe {
  /** True only when inspection completed cleanly; false falls back conservatively to unknown. */
  readonly known: boolean;
  readonly hasListener: boolean;
  readonly frameId?: string;
}

interface ProbeWorldEntry {
  sessionId: string;
  frameId: string;
  contextId: number;
}

const probeWorlds = new WeakMap<CdpSessionBridge, ProbeWorldEntry>();

/**
 * Prototype getters for the walks below. A form (or document) exposes named children as properties, so
 * `<input name="parentNode" form="f">` would make `form.parentNode` skip the form's real ancestors.
 */
const SAFE_GETTERS = `const getter = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
     const parentOf = getter(Node.prototype, "parentNode");
     const nodeTypeOf = getter(Node.prototype, "nodeType");
     const viewOf = getter(Document.prototype, "defaultView");`;

type EvaluateReply = { result?: { value?: unknown; objectId?: string }; exceptionDetails?: unknown };

function buildEventPathExpression(point: { x: number; y: number } | undefined): string {
  const drill = point
    ? `let doc = document, px = ${Math.round(point.x)}, py = ${Math.round(point.y)}, hit = null;
       for (let d = 0; d < 8 && doc; d++) {
         hit = Document.prototype.elementFromPoint.call(doc, px, py);
         if (!hit) break;
         for (let sd = 0; sd < 12 && hit && hit.shadowRoot; sd++) {
           const inner = hit.shadowRoot.elementFromPoint ? hit.shadowRoot.elementFromPoint(px, py) : null;
           if (!inner || inner === hit) break;
           hit = inner;
         }
         if (hit && (hit.tagName === "IFRAME" || hit.tagName === "FRAME")) {
           try {
             const idoc = hit.contentDocument;
             if (idoc) {
               const r = Element.prototype.getBoundingClientRect.call(hit);
               px -= r.left; py -= r.top; doc = idoc; continue;
             }
             return "uninspectable";
           } catch {
             return "uninspectable";
           }
         }
         break;
       }`
    : `let hit = document.activeElement;
       for (let d = 0; d < 12 && hit; d++) {
         const sr = hit.shadowRoot;
         if (sr && sr.activeElement && sr.activeElement !== hit) { hit = sr.activeElement; continue; }
         if (hit.tagName === "IFRAME" || hit.tagName === "FRAME") {
           try {
             const inner = hit.contentDocument && hit.contentDocument.activeElement;
             if (inner && inner !== hit) { hit = inner; continue; }
             if (!hit.contentDocument) return "uninspectable";
           } catch {
             return "uninspectable";
           }
         }
         break;
       }`;
  return `(() => {
    ${SAFE_GETTERS}
    ${drill}
    const out = [];
    let cur = hit;
    let truncated = false;
    while (cur) {
      if (out.length >= 40) { truncated = true; break; }
      out.push(cur);
      const p = parentOf.call(cur);
      if (p) { cur = p; continue; }
      if (typeof ShadowRoot !== "undefined" && cur instanceof ShadowRoot) { cur = cur.host; continue; }
      const view = nodeTypeOf.call(cur) === 9 ? viewOf.call(cur) : null;
      if (view && view.frameElement) {
        cur = view.frameElement;
        continue;
      }
      break;
    }
    if (truncated) return "truncated";
    return out;
  })()`;
}

function hasMatchingListener(
  listeners: ReadonlyArray<{ type?: string }> | undefined,
  wanted: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(listeners)) return false;
  for (let i = 0; i < listeners.length; i++) {
    const t = listeners[i]?.type;
    if (typeof t === "string" && wanted.has(t)) return true;
  }
  return false;
}

async function getProbeContextId(
  bridge: CdpSessionBridge,
  preferredFrameId: string | undefined,
): Promise<{ contextId: number; frameId: string }> {
  const cached = probeWorlds.get(bridge);
  if (
    cached &&
    cached.sessionId === bridge.sessionId &&
    (!preferredFrameId || cached.frameId === preferredFrameId)
  ) {
    return { contextId: cached.contextId, frameId: cached.frameId };
  }
  let frameId = preferredFrameId;
  if (!frameId) {
    const tree = await bridge.send<{ frameTree?: { frame?: { id?: string } } }>("Page.getFrameTree");
    frameId = tree.frameTree?.frame?.id;
  }
  if (!frameId) throw new Error("main frame unavailable");
  const created = await bridge.send<{ executionContextId?: number }>("Page.createIsolatedWorld", {
    frameId,
    worldName: "belljar_listener_probe",
    grantUniveralAccess: false,
  });
  if (typeof created.executionContextId !== "number") throw new Error("isolated world unavailable");
  probeWorlds.set(bridge, { sessionId: bridge.sessionId, frameId, contextId: created.executionContextId });
  return { contextId: created.executionContextId, frameId };
}

function buildInvalidControlsExpression(point: { x: number; y: number }): string {
  return `(() => {
    ${SAFE_GETTERS}
    const tagOf = getter(Element.prototype, "tagName");
    let doc = document, px = ${Math.round(point.x)}, py = ${Math.round(point.y)}, hit = null;
    for (let d = 0; d < 8 && doc; d++) {
      hit = Document.prototype.elementFromPoint.call(doc, px, py);
      if (!hit) break;
      for (let sd = 0; sd < 12 && hit && hit.shadowRoot; sd++) {
        const inner = hit.shadowRoot.elementFromPoint ? hit.shadowRoot.elementFromPoint(px, py) : null;
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (hit && (hit.tagName === "IFRAME" || hit.tagName === "FRAME")) {
        try {
          const idoc = hit.contentDocument;
          if (idoc) {
            const r = Element.prototype.getBoundingClientRect.call(hit);
            px -= r.left; py -= r.top; doc = idoc; continue;
          }
          return "uninspectable";
        } catch {
          return "uninspectable";
        }
      }
      break;
    }
    let form = null;
    for (let cur = hit, d = 0; cur && d < 32; d++) {
      if (nodeTypeOf.call(cur) === 1) {
        if (tagOf.call(cur) === "FORM") { form = cur; break; }
        if (cur.form) { form = cur.form; break; }
      }
      const p = parentOf.call(cur);
      if (p) { cur = p; continue; }
      if (typeof ShadowRoot !== "undefined" && cur instanceof ShadowRoot) { cur = cur.host; continue; }
      break;
    }
    if (!form) return "uninspectable";
    const win = doc && doc.defaultView ? doc.defaultView : window;
    const formProto = (win && win.HTMLFormElement ? win.HTMLFormElement : HTMLFormElement).prototype;
    const elProto = (win && win.Element ? win.Element : Element).prototype;
    const elementsGetter = Object.getOwnPropertyDescriptor(formProto, "elements")?.get;
    const rawElements = elementsGetter ? elementsGetter.call(form) : form.elements;
    if (!rawElements || typeof rawElements.length !== "number") return "uninspectable";
    const controls = [];
    let truncated = false;
    for (let i = 0; i < rawElements.length; i++) {
      const c = rawElements[i];
      if (!c || c.nodeType !== 1 || !elProto.matches.call(c, ":invalid")) continue;
      if (
        elProto.getAttribute.call(c, "oninvalid") !== null ||
        elProto.getAttribute.call(c, "onfocus") !== null ||
        elProto.getAttribute.call(c, "onfocusin") !== null
      ) {
        return "inline";
      }
      if (controls.length >= ${MAX_INVALID_CONTROLS}) {
        truncated = true;
        continue;
      }
      controls.push(c);
    }
    if (truncated) return "truncated";
    return controls;
  })()`;
}

/** Resolves every node and returns its listeners; returns null if any node cannot be fully inspected. */
async function resolveNodeListeners(
  bridge: CdpSessionBridge,
  nodeObjIds: readonly string[],
  objectGroup: string,
  extraObjIds: readonly string[] = [],
): Promise<Array<ReadonlyArray<{ type?: string }>> | null> {
  const described = await Promise.all(
    nodeObjIds.map((objectId) =>
      bridge.send<{ node?: { backendNodeId?: number } }>("DOM.describeNode", { objectId, depth: 0 }),
    ),
  );
  const backendIds: number[] = [];
  for (const d of described) {
    if (typeof d.node?.backendNodeId !== "number") return null;
    backendIds.push(d.node.backendNodeId);
  }
  const resolvedNodes = await Promise.all(
    backendIds.map((backendNodeId) =>
      bridge.send<{ object?: { objectId?: string } }>("DOM.resolveNode", { backendNodeId, objectGroup }),
    ),
  );
  const mainObjIds: string[] = [];
  for (const r of resolvedNodes) {
    if (typeof r.object?.objectId !== "string" || r.object.objectId.length === 0) return null;
    mainObjIds.push(r.object.objectId);
  }
  mainObjIds.push(...extraObjIds);
  const listenerReplies = await Promise.all(
    mainObjIds.map((objectId) =>
      bridge.send<{ listeners?: Array<{ type?: string }> }>("DOMDebugger.getEventListeners", {
        objectId,
        depth: 1,
      }),
    ),
  );
  const out: Array<ReadonlyArray<{ type?: string }>> = [];
  for (const entry of listenerReplies) {
    if (!Array.isArray(entry.listeners)) return null;
    out.push(entry.listeners);
  }
  return out;
}

async function collectArrayObjectIds(bridge: CdpSessionBridge, arrayObjId: string): Promise<string[] | null> {
  const props = await bridge.send<{
    result?: Array<{ name?: string; value?: { value?: unknown; objectId?: string } }>;
  }>("Runtime.getProperties", { objectId: arrayObjId, ownProperties: true });
  if (!Array.isArray(props.result)) return null;
  let expectedLength: number | undefined;
  const out: string[] = [];
  for (const p of props.result) {
    if (p.name === "length" && typeof p.value?.value === "number") {
      expectedLength = p.value.value;
    } else if (typeof p.name === "string" && /^\d+$/.test(p.name)) {
      if (!p.value?.objectId) return null;
      out.push(p.value.objectId);
    }
  }
  if (expectedLength === undefined || out.length !== expectedLength) return null;
  return out;
}

async function probeInvalidControlListeners(
  bridge: CdpSessionBridge,
  point: { x: number; y: number },
  mainFrameId: string | undefined,
  objectGroup: string,
): Promise<{ known: boolean; hasListener: boolean }> {
  const { contextId } = await getProbeContextId(bridge, mainFrameId);
  const res = await bridge.send<EvaluateReply>("Runtime.evaluate", {
    expression: buildInvalidControlsExpression(point),
    contextId,
    returnByValue: false,
    objectGroup,
  });
  if (res.exceptionDetails) return { known: false, hasListener: false };
  if (res.result?.value === "inline") return { known: true, hasListener: true };
  if (res.result?.value === "truncated" || res.result?.value === "uninspectable") {
    return { known: false, hasListener: false };
  }
  if (!res.result?.objectId) return { known: false, hasListener: false };
  const controlObjIds = await collectArrayObjectIds(bridge, res.result.objectId);
  if (controlObjIds === null) return { known: false, hasListener: false };
  if (controlObjIds.length === 0) return { known: true, hasListener: false };
  const listenerSets = await resolveNodeListeners(bridge, controlObjIds, objectGroup);
  if (listenerSets === null) return { known: false, hasListener: false };
  return {
    known: true,
    hasListener: listenerSets.some((listeners) =>
      hasMatchingListener(listeners, INVALID_CONTROL_EVENT_TYPES),
    ),
  };
}

/**
 * Inspects main-world event listeners on the target's propagation path (`target -> ancestors -> document -> window`).
 * Fast path checks the hit node alone in 3 CDP calls; only walks ancestors when the leaf node has no matching listener.
 */
export async function probeTargetActivationListeners(
  bridge: CdpSessionBridge | null,
  op: "click" | "press" | "blocked_submit",
  point: { x: number; y: number } | undefined,
  mainFrameId: string | undefined,
): Promise<ActivationListenerProbe> {
  if (!bridge || bridge.isClosed) return UNKNOWN_PROBE;
  if (op === "blocked_submit" && !point) return UNKNOWN_PROBE;
  const wanted =
    op === "press"
      ? PRESS_EVENT_TYPES
      : op === "blocked_submit"
        ? BLOCKED_SUBMIT_EVENT_TYPES
        : CLICK_EVENT_TYPES;
  const objectGroup = `belljar_lp_${Math.random().toString(36).slice(2, 8)}`;
  let detectedFrameId: string | undefined = mainFrameId;

  try {
    // Fast path for clicks: inspect the hit node directly in 3 CDP calls before walking ancestors.
    if (point) {
      const loc = await bridge.send<{ backendNodeId?: number; frameId?: string }>("DOM.getNodeForLocation", {
        x: Math.round(point.x),
        y: Math.round(point.y),
      });
      if (typeof loc.frameId === "string" && loc.frameId.length > 0) detectedFrameId = loc.frameId;
      if (typeof loc.backendNodeId === "number") {
        const resolved = await bridge.send<{ object?: { objectId?: string } }>("DOM.resolveNode", {
          backendNodeId: loc.backendNodeId,
          objectGroup,
        });
        const leafObjId = resolved.object?.objectId;
        if (leafObjId) {
          const leafLs = await bridge.send<{ listeners?: Array<{ type?: string }> }>(
            "DOMDebugger.getEventListeners",
            { objectId: leafObjId, depth: 1 },
          );
          if (hasMatchingListener(leafLs.listeners, wanted)) {
            return {
              known: true,
              hasListener: true,
              ...(detectedFrameId ? { frameId: detectedFrameId } : {}),
            };
          }
        }
      }
    }

    const evalPath = async (retry: boolean) => {
      const { contextId, frameId } = await getProbeContextId(bridge, mainFrameId);
      if (!detectedFrameId) detectedFrameId = frameId;
      try {
        return await bridge.send<EvaluateReply>("Runtime.evaluate", {
          expression: buildEventPathExpression(point),
          contextId,
          returnByValue: false,
          objectGroup,
        });
      } catch (err) {
        if (!retry) throw err;
        probeWorlds.delete(bridge);
        return evalPath(false);
      }
    };

    const [pathEv, winEv] = await Promise.all([
      evalPath(true),
      bridge.send<EvaluateReply>("Runtime.evaluate", {
        expression: "window",
        returnByValue: false,
        objectGroup,
      }),
    ]);
    // A thrown value comes back as `result` too: never walk it as if it were the path.
    if (pathEv.exceptionDetails || winEv.exceptionDetails) return UNKNOWN_PROBE;

    const pathObjId = pathEv.result?.objectId;
    const winObjId = winEv.result?.objectId;
    if (!pathObjId || !winObjId) return UNKNOWN_PROBE;

    const nodeObjIds = await collectArrayObjectIds(bridge, pathObjId);
    if (!nodeObjIds || nodeObjIds.length === 0) return UNKNOWN_PROBE;

    const listenerSets = await resolveNodeListeners(bridge, nodeObjIds, objectGroup, [winObjId]);
    if (listenerSets === null) return UNKNOWN_PROBE;
    const foundOnPath = listenerSets.some((listeners) => hasMatchingListener(listeners, wanted));
    if (foundOnPath) {
      return { known: true, hasListener: true, ...(detectedFrameId ? { frameId: detectedFrameId } : {}) };
    }
    if (op === "blocked_submit" && point) {
      const invalid = await probeInvalidControlListeners(bridge, point, detectedFrameId, objectGroup);
      return { ...invalid, ...(detectedFrameId ? { frameId: detectedFrameId } : {}) };
    }
    return { known: true, hasListener: false, ...(detectedFrameId ? { frameId: detectedFrameId } : {}) };
  } catch (err) {
    debuglog("belljar")(
      `listener-probe: Activation listener inspection failed (${err instanceof Error ? err.message : String(err)})`,
    );
    return UNKNOWN_PROBE;
  } finally {
    void bridge
      .send("Runtime.releaseObjectGroup", { objectGroup })
      .catch(() => debuglog("belljar")("listener-probe: releaseObjectGroup failed"));
  }
}

/**
 * Whether the page's top window may have capture listeners that hear a press before our guard does. Anything
 * short of a clean "no" counts as yes. Call it after the guard is removed.
 */
export async function windowMayHearPressFirst(bridge: CdpSessionBridge | null): Promise<boolean> {
  if (!bridge || bridge.isClosed) return true;
  try {
    const { result } = await bridge.send<EvaluateReply>("Runtime.evaluate", { expression: "window" });
    if (!result?.objectId) return true;
    const { listeners } = await bridge.send<{ listeners?: Array<{ type?: string; useCapture?: boolean }> }>(
      "DOMDebugger.getEventListeners",
      { objectId: result.objectId, depth: 1 },
    );
    void bridge.send("Runtime.releaseObject", { objectId: result.objectId }).catch((err) => {
      debuglog("belljar")(`listener-probe: releaseObject failed (${err})`);
    });
    if (!listeners) return true;
    return hasMatchingListener(
      listeners.filter((l) => l.useCapture),
      CLICK_EVENT_TYPES,
    );
  } catch (err) {
    debuglog("belljar")(`listener-probe: window inspection failed (${err})`);
    return true;
  }
}
