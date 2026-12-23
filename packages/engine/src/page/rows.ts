// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Which row or card an element is in, so that a recycled one is never taken for another.
import { attempt } from "./attempt.ts";
import { FIELD_TAGS, SKIP_TAGS } from "./names.ts";
import {
  attr,
  childNodesOf,
  childrenOf,
  clean,
  findIn,
  isElement,
  nodeTypeOf,
  nodeValueOf,
  parentNodeOf,
  parentOf,
  shadowOf,
  tagOf,
} from "./pristine.ts";

const ROW_TAGS = new Set(["TR", "LI", "ARTICLE"]);
const ROW_ROLES = new Set(["row", "listitem", "option"]);
const CARD_TAGS = new Set(["DIV", "SECTION"]);
const PAGE_TAGS = new Set(["BODY", "HTML", "MAIN"]);

/** Which siblings hold a tag, and by which of their classes. */
interface Peers {
  count: number;
  plain: number;
  readonly tokens: Map<string, number>;
}
/** What one walk has found out about a node. */
interface Memo {
  readonly tags: Map<string, boolean>;
  shape?: string;
  shapes?: Map<string, number>;
  peers?: Map<string, Peers>;
}
export type ShapeCache = WeakMap<Node, Memo>;
export type RowCache = Map<Node, string>;

function memoOf(cache: ShapeCache, node: Node): Memo {
  let memo = cache.get(node);
  if (!memo) {
    memo = { tags: new Map() };
    cache.set(node, memo);
  }
  return memo;
}

/** A row's text nodes (open shadow trees, then light children) without form-control values or contenteditable text. */
export function rowTextNodesOf(node: Node, out: Node[] = []): Node[] {
  const shadow = isElement(node) ? shadowOf(node) : null;
  if (shadow) rowTextNodesOf(shadow, out);
  const children = childNodesOf(node);
  for (let i = 0; i < children.length; i++) {
    const child = children[i] as Node;
    const type = nodeTypeOf(child);
    if (type === 3) out.push(child);
    else if (type === 1 && !FIELD_TAGS.has(tagOf(child)) && !SKIP_TAGS.has(tagOf(child))) {
      if (attr(child, "contenteditable") !== "true") rowTextNodesOf(child, out);
    }
  }
  return out;
}
/** Length plus FNV-1a and djb2 over the whole string: two different rows never share a fingerprint by truncation. */
function fingerprint(text: string): string {
  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    fnv = Math.imul(fnv ^ code, 0x01000193);
    djb = (Math.imul(djb, 33) + code) | 0;
  }
  return `${text.length}:${(fnv >>> 0).toString(16)}:${(djb >>> 0).toString(16)}`;
}

function hasTag(node: Node, tag: string): boolean {
  // Not every tag can be searched for: `<fb:like>` is no selector.
  if (isElement(node) && attempt(() => findIn(node, tag))) return true;
  const shadow = isElement(node) ? shadowOf(node) : null;
  if (shadow && hasTag(shadow, tag)) return true;
  const children = childrenOf(node);
  for (let i = 0; i < children.length; i++) {
    const child = children[i] as Element;
    if (tagOf(child) === tag || hasTag(child, tag)) return true;
  }
  return false;
}
function hasTagMemo(el: Node, tag: string, cache: ShapeCache): boolean {
  const { tags } = memoOf(cache, el);
  let hit = tags.get(tag);
  if (hit === undefined) {
    hit = hasTag(el, tag);
    tags.set(tag, hit);
  }
  return hit;
}
function classTokensOf(el: Node): Set<string> | null {
  const given = (attr(el, "class") || "").trim();
  return given ? new Set(given.split(/\s+/)) : null;
}
function sharesClassOrPlain(a: Node, b: Node): boolean {
  const [own, other] = [classTokensOf(a), classTokensOf(b)];
  if (!own || !other) return own === other;
  return [...other].some((token) => own.has(token));
}
function shapeOf(el: Node): string {
  let shape = `${tagOf(el)}.${attr(el, "class") || ""}:`;
  const children = childrenOf(el);
  for (let i = 0; i < children.length; i++) shape += `${tagOf(children[i] as Element)},`;
  return shape;
}
/** Memoized shape keyed with the tag length, so equal keys mean equal tag and equal shape. */
function shapeKeyOf(el: Node, cache: ShapeCache): string {
  const memo = memoOf(cache, el);
  memo.shape ??= `${tagOf(el).length}|${shapeOf(el)}`;
  return memo.shape;
}
const increase = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) || 0) + 1);

/** The sibling scan of `isRepeatingCard` from per-parent shape counts and a class-token index of peers holding `target`. */
function hasCardPeer(el: Node, tag: string, parent: Node, target: string, cache: ShapeCache): boolean {
  const memo = memoOf(cache, parent);
  const siblings = childrenOf(parent);
  if (!memo.shapes) {
    memo.shapes = new Map();
    for (let i = 0; i < siblings.length; i++)
      increase(memo.shapes, shapeKeyOf(siblings[i] as Element, cache));
  }
  if ((memo.shapes.get(shapeKeyOf(el, cache)) ?? 0) > 1) return true;
  memo.peers ||= new Map();
  let peers = memo.peers.get(`${tag} ${target}`);
  if (!peers) {
    peers = { count: 0, plain: 0, tokens: new Map() };
    for (let i = 0; i < siblings.length; i++) {
      const sibling = siblings[i] as Element;
      if (tagOf(sibling) !== tag || !hasTagMemo(sibling, target, cache)) continue;
      peers.count++;
      const tokens = classTokensOf(sibling);
      if (!tokens) peers.plain++;
      else for (const token of tokens) increase(peers.tokens, token);
    }
    memo.peers.set(`${tag} ${target}`, peers);
  }
  const self = hasTagMemo(el, target, cache) ? 1 : 0;
  if (tag.includes("-")) return peers.count > self;
  const own = classTokensOf(el);
  if (!own) return peers.plain > self;
  for (const token of own) if ((peers.tokens.get(token) || 0) > self) return true;
  return false;
}
/** A card in a list: a div, section or custom element with a peer sibling outside the page frame. */
export function isRepeatingCard(el: Node, target: string, cache?: ShapeCache): boolean {
  const tag = tagOf(el);
  if (!CARD_TAGS.has(tag) && !tag.includes("-")) return false;
  const parent = parentNodeOf(el);
  if (!parent || (isElement(parent) && PAGE_TAGS.has(tagOf(parent)))) return false;
  if (parent instanceof Document) return false;
  if (cache) return hasCardPeer(el, tag, parent, target, cache);
  const shape = shapeOf(el);
  const siblings = childrenOf(parent);
  for (let i = 0; i < siblings.length; i++) {
    const sibling = siblings[i] as Element;
    if (sibling === el || tagOf(sibling) !== tag) continue;
    if (shapeOf(sibling) === shape) return true;
    if ((tag.includes("-") || sharesClassOrPlain(el, sibling)) && hasTag(sibling, target)) return true;
  }
  return false;
}
export const isRow = (el: Element): boolean =>
  ROW_TAGS.has(tagOf(el)) || ROW_ROLES.has((attr(el, "role") || "").toLowerCase());
/** The nearest semantic row or item across shadow boundaries, else the nearest repeating card, else null. */
export function rowContainerOf(el: Node, cache?: ShapeCache): Element | null {
  const target = tagOf(el);
  for (let at = parentOf(el); at && isElement(at); at = parentOf(at)) if (isRow(at)) return at;
  for (let at = parentOf(el); at && isElement(at); at = parentOf(at)) {
    if (PAGE_TAGS.has(tagOf(at))) return null;
    if (isRepeatingCard(at, target, cache)) return at;
  }
  return null;
}
/** Row or card text fingerprint, or "" outside any. The caches are those of one walk. */
export function rowContextOf(el: Node, rows?: RowCache, shapes?: ShapeCache): string {
  const container = rowContainerOf(el, shapes);
  if (!container) return "";
  const known = rows?.get(container);
  if (known !== undefined) return known;
  const said = rowTextNodesOf(container).map((node) => nodeValueOf(node) || "");
  const print = fingerprint(clean(said.join(" "), Number.POSITIVE_INFINITY));
  rows?.set(container, print);
  return print;
}
