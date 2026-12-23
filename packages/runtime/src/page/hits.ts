// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What is at a point, and whether an element can be hit where it is.
import {
  attempt,
  attr,
  clean,
  type Entry,
  frameDocOf,
  frameOriginOf,
  hostOf,
  idOf,
  isInteractive,
  isShadowRoot,
  nameOf,
  ownerDocOf,
  parentNodeOf,
  parentOf,
  pristine,
  roleOf,
  shadowOf,
  tagOf,
  textOf,
  type ViewportRect,
} from "@belljar/engine/page";

const isFrame = (el: Node) => /^I?FRAME$/.test(tagOf(el));
/** A frame of another site: what happens in it cannot be seen from here. */
export const isOpaque = (el: Element): boolean => isFrame(el) && !frameDocOf(el);

function describe(node: Node | null): string {
  if (!node) return "none";
  const id = idOf(node);
  const classes = attr(node, "class") || "";
  const ofClasses = classes && `.${classes.trim().split(/\s+/).slice(0, 2).join(".")}`;
  return (tagOf(node).toLowerCase() || "node") + (id ? `#${id}` : "") + ofClasses;
}

/** The innermost element at a point of a document, through shadow trees. */
function drill(doc: Document, x: number, y: number): Element | null {
  let hit = attempt(() => pristine.docElementFromPoint.call(doc, x, y));
  for (let depth = 0; hit && depth < 12; depth++) {
    const tree = shadowOf(hit);
    const inner = tree && attempt(() => pristine.shadowElementFromPoint?.call(tree, x, y));
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}
/** One further out, through shadow trees and frames of this site. */
export const upFrom = (node: Node): Node | null =>
  parentOf(node) || (node.nodeType === 9 && (node as Document).defaultView?.frameElement) || null;

/** What is at a point of the window, through frames of this site. */
export function hitAt(px: number, py: number): Entry | null {
  let [doc, x, y] = [document, px, py];
  const frameChain: Element[] = [];
  for (;;) {
    const el = drill(doc, x, y);
    const inner = el && frameChain.length < 8 && isFrame(el) ? frameDocOf(el) : null;
    if (!el || !inner) return el && { el, frameChain };
    const origin = frameOriginOf(el);
    x -= origin.x;
    y -= origin.y;
    frameChain.push(el);
    doc = inner;
  }
}
/** As a person would call it: the control it belongs to, or else what it is and says. */
export function nameHit(el: Element): string {
  let at: Node | null = el;
  for (let i = 0; at && i < 6; at = upFrom(at), i++) {
    if (at.nodeType !== 1) continue;
    const control = at as Element;
    const role = roleOf(control);
    const label = isInteractive(control, role) && nameOf(control, 60);
    if (label) return `${role} ${JSON.stringify(label)}`;
  }
  const words = /^(HTML|BODY)$/.test(tagOf(el)) ? "" : clean(textOf(el), 60);
  return describe(el) + (words ? ` ${JSON.stringify(words)}` : "");
}

function isAround(outer: Node, inner: Node): boolean {
  let at: Node | null = inner;
  for (let guard = 0; at && guard < 64; guard++) {
    if (at === outer) return true;
    at = parentNodeOf(at) ?? (isShadowRoot(at) ? hostOf(at) : null);
  }
  return false;
}
/** What lies over an element, or over a frame it is in. Undefined when nothing does. */
export function coverOf({ el, frameChain }: Entry, { localCx, localCy }: ViewportRect): string | undefined {
  let [x, y] = [localCx, localCy];
  for (const frame of frameChain.toReversed()) {
    const origin = frameOriginOf(frame);
    x += origin.x;
    y += origin.y;
    const over = drill(ownerDocOf(frame) || document, x, y);
    if (over && !isAround(frame, over)) return `Target iframe occluded by ${describe(over)}`;
  }
  const hit = drill(ownerDocOf(el) || document, localCx, localCy);
  const isItsLabel = hit !== null && tagOf(hit) === "LABEL" && (hit as HTMLLabelElement).control === el;
  if (hit && (isAround(el, hit) || isItsLabel)) return undefined;
  return `Target occluded by ${describe(hit)}`;
}

/** The point must land on a frame, through frames of the same origin, and not on something above it. */
export function frameHit({ x, y }: { readonly x: number; readonly y: number }): boolean {
  let doc: Document | null = document;
  let [px, py] = [x, y];
  for (let depth = 0; depth < 8 && doc; depth++) {
    const hit: Element | null = pristine.docElementFromPoint.call(doc, px, py);
    if (!hit || !isFrame(hit)) return false;
    doc = frameDocOf(hit);
    if (!doc) return true;
    const origin = frameOriginOf(hit);
    px -= origin.x;
    py -= origin.y;
  }
  return false;
}
