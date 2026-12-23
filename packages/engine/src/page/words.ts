// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What a person reads on an element, and where a link goes.
import { FIELD_TAGS, SKIP_TAGS } from "./names.ts";
import {
  childNodesOf,
  childrenOf,
  hasAttr,
  nodeTypeOf,
  nodeValueOf,
  pristine,
  shadowOf,
  styleOf,
  tagOf,
  textOf,
} from "./pristine.ts";

/** What is drawn inside a node: the page's own nodes are in the slots of its shadow tree. */
export function inside(node: Node, tag: string): ArrayLike<Node> & Iterable<Node> {
  const shadow = tag ? shadowOf(node) : null;
  if (shadow) return childNodesOf(shadow);
  if (tag === "SLOT") {
    const given = (node as HTMLSlotElement).assignedNodes();
    if (given.length) return given;
  }
  if (tag === "DETAILS" && !hasAttr(node, "open"))
    return [...childrenOf(node)].filter((el) => tagOf(el) === "SUMMARY").slice(0, 1);
  return childNodesOf(node);
}

export const isInLine = (display = ""): boolean => /^(?:inline|contents|ruby)/.test(display);
export const isGone = ({ display, visibility }: Partial<CSSStyleDeclaration>): boolean =>
  display === "none" || visibility === "hidden" || visibility === "collapse";

/** The words a person reads on a control. */
export function wordsOn(node: Node, tag: string): string {
  if (!childrenOf(node).length && !shadowOf(node)) return textOf(node);
  let out = "";
  const children = inside(node, tag);
  for (let i = 0; i < children.length; i++) {
    const child = children[i] as Node;
    const type = nodeTypeOf(child);
    if (type === 3) out += nodeValueOf(child);
    if (type !== 1) continue;
    const childTag = tagOf(child);
    if (childTag === "BR") out += " ";
    if (SKIP_TAGS.has(childTag) || FIELD_TAGS.has(childTag)) continue;
    const style: Partial<CSSStyleDeclaration> = styleOf(child) ?? {};
    if (isGone(style)) continue;
    const gap = isInLine(style.display) ? "" : " ";
    out += gap + wordsOn(child, childTag) + gap;
  }
  return out;
}
/** Whether it, or something around it, is drawn with no opacity at all. */
export const isTransparent = (el: Element, style: CSSStyleDeclaration | null): boolean =>
  pristine.checkVisibility
    ? !pristine.checkVisibility.call(el, { opacityProperty: true })
    : Number.parseFloat(style?.opacity ?? "") <= 0;

/** Writes the addresses of links: whole, but without what the page's own address already says. */
export function addressWriter(): (link: Element, written: string) => string {
  const [page = ""] = location.href.split("#");
  const isPlainBase = document.baseURI?.split("#")[0] === page;
  const site = `${location.origin}/`;
  return (link, written) => {
    // Most are written that way already.
    const isPlain = /^(?:#|\/(?!\/))[\w\-./?=&#%:;,+~!$'()*]*$/.test(written);
    if (isPlainBase && link.ownerDocument === document && isPlain) return written;
    const { href } = link as HTMLAnchorElement;
    if (typeof href !== "string" || /^javascript:/i.test(href)) return "";
    if (href.startsWith(page) && href[page.length] === "#") return href.slice(page.length);
    return href.startsWith(site) ? href.slice(site.length - 1) : href;
  };
}
