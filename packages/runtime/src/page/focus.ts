// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Where the focus is, through shadow trees and frames of this site, and what the page looks like in short.
import { attr, frameDocOf, idOf, markOf, pristine, shadowOf, tagOf, textOf } from "@belljar/engine/page";

const MAX_DEPTH = 10;
const focusOf = (doc: Document): Element | null =>
  pristine.docActiveElement ? pristine.docActiveElement.call(doc) : doc.activeElement;
const focusIn = (tree: ShadowRoot): Element | null =>
  pristine.shadowActiveElement ? pristine.shadowActiveElement.call(tree) : tree.activeElement;

export function activeElement(): Element | null {
  let active = focusOf(document);
  for (let depth = 0; active && depth < MAX_DEPTH; depth++) {
    const tree = shadowOf(active);
    const doc = /^I?FRAME$/.test(tagOf(active)) ? frameDocOf(active) : null;
    const inTree: Element | null = tree && focusIn(tree);
    const inner: Element | null = inTree && inTree !== active ? inTree : doc && focusOf(doc);
    if (!inner || inner === active) break;
    active = inner;
  }
  return active;
}
/** Enough to tell whether the focus has moved. */
export function describeFocus(): string {
  try {
    const active = activeElement();
    if (!active) return "";
    const ref = markOf(active, pristine.refSymbol)?.ref || "";
    return `${tagOf(active)}#${idOf(active)}@${attr(active, "name") || ""}:${ref}`;
  } catch {
    return "";
  }
}

const inShort = (count: number, text: string) =>
  `${count}:${text.length}:${text.slice(0, 120)}:${text.slice(-120)}`;
/** Enough to tell whether the page has changed. `other` is a tree of its own that the target is in. */
export function digest(other?: Node | null): string {
  try {
    const body = pristine.docBody ? pristine.docBody.call(document) : document.body;
    const page = inShort(document.querySelectorAll("*").length, body ? textOf(body) : "");
    if (!other || other === document) return page;
    const { body: otherBody } = other as Document;
    const { length } = (other as ParentNode & Node).querySelectorAll("*");
    return `${page}|${inShort(length, textOf(otherBody ?? other))}`;
  } catch {
    return "";
  }
}
