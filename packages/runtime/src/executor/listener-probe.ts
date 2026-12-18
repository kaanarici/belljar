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
         if (hit && hit.tagName === "IFRAME") {
           try {
             const idoc = hit.contentDocument;
             if (idoc) {
               const r = Element.prototype.getBoundingClientRect.call(hit);
               px -= r.left; py -= r.top; doc = idoc; continue;
             }
           } catch {}
         }
         break;
       }`
    : `let hit = document.activeElement;
       for (let d = 0; d < 12 && hit; d++) {
         const sr = hit.shadowRoot;
         if (sr && sr.activeElement && sr.activeElement !== hit) { hit = sr.activeElement; continue; }
         if (hit.tagName === "IFRAME") {
           try {
             const inner = hit.contentDocument && hit.contentDocument.activeElement;
             if (inner && inner !== hit) { hit = inner; continue; }
           } catch {}
         }
         break;
       }`;
  return `(() => {
    ${drill}
    const out = [];
    let cur = hit;
    while (cur && out.length < 40) {
      out.push(cur);
      const p = cur.parentNode;
      if (p) { cur = p; continue; }
      if (typeof ShadowRoot !== "undefined" && cur instanceof ShadowRoot) { cur = cur.host; continue; }
      if (cur.nodeType === 9 && cur.defaultView && cur.defaultView.frameElement) {
        cur = cur.defaultView.frameElement;
        continue;
      }
      break;
    }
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

export function clearProbeWorldCache(bridge: CdpSessionBridge | null): void {
  if (bridge) probeWorlds.delete(bridge);
}

function buildInvalidControlsExpression(point: { x: number; y: number }): string {
  return `(() => {
    let doc = document, px = ${Math.round(point.x)}, py = ${Math.round(point.y)}, hit = null;
    for (let d = 0; d < 8 && doc; d++) {
      hit = Document.prototype.elementFromPoint.call(doc, px, py);
      if (!hit) break;
      for (let sd = 0; sd < 12 && hit && hit.shadowRoot; sd++) {
        const inner = hit.shadowRoot.elementFromPoint ? hit.shadowRoot.elementFromPoint(px, py) : null;
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (hit && hit.tagName === "IFRAME") {
        try {
          const idoc = hit.contentDocument;
          if (idoc) {
            const r = Element.prototype.getBoundingClientRect.call(hit);
            px -= r.left; py -= r.top; doc = idoc; continue;
          }
        } catch {}
      }
      break;
    }
    let form = null;
    for (let cur = hit, d = 0; cur && d < 32; d++, cur = cur.parentNode) {
      if (cur.nodeType === 1) {
        if (cur.form) { form = cur.form; break; }
        if (cur.tagName === "FORM") { form = cur; break; }
      }
    }
    if (!form || typeof form.querySelectorAll !== "function") return [];
    const controls = Array.from(form.querySelectorAll(":invalid")).slice(0, 20);
    for (const c of controls) {
      if (c.getAttribute("oninvalid") !== null || c.getAttribute("onfocus") !== null || c.getAttribute("onfocusin") !== null) {
        return "inline";
      }
    }
    return controls;
  })()`;
}

async function resolveNodeListeners(
  bridge: CdpSessionBridge,
  nodeObjIds: readonly string[],
  objectGroup: string,
  extraObjIds: readonly string[] = [],
): Promise<Array<{ listeners?: Array<{ type?: string }> }>> {
  const described = await Promise.all(
    nodeObjIds.map((objectId) =>
      bridge
        .send<{ node?: { backendNodeId?: number } }>("DOM.describeNode", { objectId, depth: 0 })
        .catch(() => ({ node: undefined })),
    ),
  );
  const backendIds = described
    .map((d) => d.node?.backendNodeId)
    .filter((id): id is number => typeof id === "number");
  const resolvedNodes = await Promise.all(
    backendIds.map((backendNodeId) =>
      bridge
        .send<{ object?: { objectId?: string } }>("DOM.resolveNode", { backendNodeId, objectGroup })
        .catch(() => ({ object: undefined })),
    ),
  );
  const mainObjIds = resolvedNodes
    .map((r) => r.object?.objectId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  mainObjIds.push(...extraObjIds);
  return Promise.all(
    mainObjIds.map((objectId) =>
      bridge
        .send<{ listeners?: Array<{ type?: string }> }>("DOMDebugger.getEventListeners", {
          objectId,
          depth: 1,
        })
        .catch(() => ({ listeners: undefined })),
    ),
  );
}

async function collectArrayObjectIds(bridge: CdpSessionBridge, arrayObjId: string): Promise<string[]> {
  const props = await bridge.send<{ result?: Array<{ name?: string; value?: { objectId?: string } }> }>(
    "Runtime.getProperties",
    { objectId: arrayObjId, ownProperties: true },
  );
  const out: string[] = [];
  for (const p of props.result ?? []) {
    if (typeof p.name === "string" && /^\d+$/.test(p.name) && p.value?.objectId) {
      out.push(p.value.objectId);
    }
  }
  return out;
}

async function hasInvalidControlListener(
  bridge: CdpSessionBridge,
  point: { x: number; y: number },
  mainFrameId: string | undefined,
  objectGroup: string,
): Promise<boolean> {
  const { contextId } = await getProbeContextId(bridge, mainFrameId);
  const res = await bridge.send<{ result?: { value?: unknown; objectId?: string } }>("Runtime.evaluate", {
    expression: buildInvalidControlsExpression(point),
    contextId,
    returnByValue: false,
    objectGroup,
  });
  if (res.result?.value === "inline") return true;
  if (!res.result?.objectId) return false;
  const controlObjIds = await collectArrayObjectIds(bridge, res.result.objectId);
  if (controlObjIds.length === 0) return false;
  const listenerResults = await resolveNodeListeners(bridge, controlObjIds, objectGroup);
  return listenerResults.some((entry) => hasMatchingListener(entry.listeners, INVALID_CONTROL_EVENT_TYPES));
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
  if (!bridge || bridge.isClosed) return { known: false, hasListener: true };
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
        return await bridge.send<{ result?: { objectId?: string } }>("Runtime.evaluate", {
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
      bridge.send<{ result?: { objectId?: string } }>("Runtime.evaluate", {
        expression: "window",
        returnByValue: false,
        objectGroup,
      }),
    ]);

    const pathObjId = pathEv.result?.objectId;
    if (!pathObjId) return { known: false, hasListener: true };

    const nodeObjIds = await collectArrayObjectIds(bridge, pathObjId);
    if (nodeObjIds.length === 0) return { known: false, hasListener: true };

    const listenerResults = await resolveNodeListeners(
      bridge,
      nodeObjIds,
      objectGroup,
      winEv.result?.objectId ? [winEv.result.objectId] : [],
    );
    let found = listenerResults.some((res) => hasMatchingListener(res.listeners, wanted));
    if (!found && op === "blocked_submit" && point) {
      found = await hasInvalidControlListener(bridge, point, detectedFrameId, objectGroup);
    }
    return { known: true, hasListener: found, ...(detectedFrameId ? { frameId: detectedFrameId } : {}) };
  } catch (err) {
    debuglog("belljar")(
      `listener-probe: Activation listener inspection failed (${err instanceof Error ? err.message : String(err)})`,
    );
    return { known: false, hasListener: true };
  } finally {
    void bridge
      .send("Runtime.releaseObjectGroup", { objectGroup })
      .catch(() => debuglog("belljar")("listener-probe: releaseObjectGroup failed"));
  }
}
