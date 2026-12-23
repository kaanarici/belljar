// SPDX-License-Identifier: Apache-2.0
// Whether anything on the page listens for an input. Asked quietly: the page's own world is neither run nor touched.
import { ignored } from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";

import type { Point } from "./hand.ts";

const POINTER = [
  "click",
  "dblclick",
  "auxclick",
  "mousedown",
  "mouseup",
  "pointerdown",
  "pointerup",
  "touchstart",
  "touchend",
  "change",
  "input",
  "focus",
  "focusin",
  "contextmenu",
];
const LISTENED = {
  click: [...POINTER, "submit"],
  right_click: [
    "contextmenu",
    "auxclick",
    "mousedown",
    "mouseup",
    "pointerdown",
    "pointerup",
    "focus",
    "focusin",
  ],
  press: ["keydown", "keyup", "keypress", "beforeinput", "input", "change", "submit", "click"],
  /** What still fires when the browser refuses to submit a form. */
  blocked_submit: [...POINTER, "invalid"],
};
const ON_INVALID = ["invalid", "focus", "focusin"];
const MAX_INVALID = 20;

/**
 * Finds the element an input goes to. The getters come from the prototypes, since a form shows its fields as
 * properties: with a field called `parentNode`, `form.parentNode` is not the form's parent.
 */
const FIND = `
  const getter = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
  const parentOf = getter(Node.prototype, "parentNode");
  const nodeTypeOf = getter(Node.prototype, "nodeType");
  const viewOf = getter(Document.prototype, "defaultView");
  const tagOf = getter(Element.prototype, "tagName");
  const isFrame = (el) => el.tagName === "IFRAME" || el.tagName === "FRAME";
  /** One step out, from a shadow root to its host. */
  const outOf = (node) =>
    parentOf.call(node) || (typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot ? node.host : null);
  /** The element at a point or, without one, the focused one: through shadow roots and frames of this origin. */
  const find = (point) => {
    let doc = document;
    let [x, y] = point || [0, 0];
    for (let depth = 0; depth < 12; depth++) {
      let hit = point ? Document.prototype.elementFromPoint.call(doc, x, y) : doc.activeElement;
      for (let i = 0; i < 12 && hit && hit.shadowRoot; i++) {
        const root = hit.shadowRoot;
        const inner = point ? root.elementFromPoint && root.elementFromPoint(x, y) : root.activeElement;
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (!hit || !isFrame(hit)) return hit;
      // Throws for a frame of another origin, and then nobody knows.
      const next = hit.contentDocument;
      if (!next) throw new Error("another origin");
      if (point) {
        const box = Element.prototype.getBoundingClientRect.call(hit);
        x -= box.left;
        y -= box.top;
      } else if (!next.activeElement) return hit;
      doc = next;
    }
    throw new Error("too deep");
  };`;

/** Everything an event passes on its way out: the element, what is around it, and the frames it is in. */
const pathTo = (point: string) => `(() => {${FIND}
  const path = [];
  for (let node = find(${point}); node; ) {
    if (path.push(node) > 40) throw new Error("too long");
    const view = nodeTypeOf.call(node) === 9 ? viewOf.call(node) : null;
    node = outOf(node) || (view && view.frameElement);
  }
  if (!path.length) throw new Error("nothing there");
  return path;
})()`;

/** The fields a refused submit points out. "inline" if one of them has a handler in its markup. */
const invalidFields = (point: string) => `(() => {${FIND}
  let form = null;
  for (let node = find(${point}); node && !form; node = outOf(node))
    if (nodeTypeOf.call(node) === 1) form = tagOf.call(node) === "FORM" ? node : node.form || null;
  const view = form.ownerDocument.defaultView;
  const fields = Object.getOwnPropertyDescriptor(view.HTMLFormElement.prototype, "elements").get.call(form);
  const { matches, getAttribute } = view.Element.prototype;
  const invalid = Array.from(fields).filter((field) => matches.call(field, ":invalid"));
  const isInline = (field) =>
    ["oninvalid", "onfocus", "onfocusin"].some((name) => getAttribute.call(field, name) !== null);
  if (invalid.some(isInline)) return "inline";
  if (invalid.length > ${MAX_INVALID}) throw new Error("too many");
  return invalid;
})()`;

interface Listeners {
  readonly listeners: readonly { readonly type: string }[];
}

/** Undefined means that it could not be told. */
export async function isHeard(
  control: QuietBrowserControl,
  input: keyof typeof LISTENED,
  point?: Point,
): Promise<{ isHeard?: boolean; frameId?: string }> {
  const objectGroup = `belljar_listeners_${Math.random().toString(36).slice(2)}`;
  let frameId: string | undefined;
  const isListening = async (objectId: string | undefined, types: readonly string[]) => {
    const { listeners } = await control.send<Listeners>("DOMDebugger.getEventListeners", {
      objectId,
      depth: 1,
    });
    return listeners.some(({ type }) => types.includes(type));
  };
  /** A node as the page's own scripts have it: only there are their listeners. */
  const inPage = async (backendNodeId: number | undefined) => {
    const { object } = await control.send<{ object: { objectId: string } }>("DOM.resolveNode", {
      backendNodeId,
      objectGroup,
    });
    return object.objectId;
  };
  const anyListens = async (expression: string, types: readonly string[]) => {
    const nodes = await control.evaluateHandle(expression, objectGroup);
    if (nodes?.value === "inline") return true;
    const { result } = await control.send<{
      result: readonly { readonly name: string; readonly value?: { readonly objectId?: string } }[];
    }>("Runtime.getProperties", { objectId: nodes?.objectId, ownProperties: true });
    const found = await Promise.all(
      result
        .filter(({ name }) => /^\d+$/.test(name))
        .map(async ({ value }) => {
          const { node } = await control.send<{ node: { backendNodeId: number } }>("DOM.describeNode", {
            objectId: value?.objectId,
          });
          return isListening(await inPage(node.backendNodeId), types);
        }),
    );
    return found.includes(true);
  };
  const types = LISTENED[input];
  const at = point && { x: Math.round(point.x), y: Math.round(point.y) };
  const place = JSON.stringify(at ? [at.x, at.y] : null);
  try {
    if (at) {
      const hit = await control.send<{ backendNodeId?: number; frameId?: string }>(
        "DOM.getNodeForLocation",
        at,
      );
      frameId = hit.frameId;
      // Most often the element itself listens, and then nobody has to walk the page.
      if (hit.backendNodeId && (await isListening(await inPage(hit.backendNodeId), types)))
        return { isHeard: true, frameId };
    }
    const window = { expression: "window", objectGroup };
    const { result } = await control.send<{ result: { objectId: string } }>("Runtime.evaluate", window);
    const heard =
      (await Promise.all([anyListens(pathTo(place), types), isListening(result.objectId, types)])).includes(
        true,
      ) ||
      (input === "blocked_submit" && (await anyListens(invalidFields(place), ON_INVALID)));
    return { isHeard: heard, frameId };
  } catch (error) {
    ignored("listeners")(error);
    return { frameId };
  } finally {
    control.send("Runtime.releaseObjectGroup", { objectGroup }).catch(ignored("listeners: release"));
  }
}
