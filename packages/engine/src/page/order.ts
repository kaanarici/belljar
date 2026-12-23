// SPDX-License-Identifier: Apache-2.0
// Runs in the page. When a page has to be cut, what is on the screen is read first, then what is below it, and what
// is above it last.
import type { PageLine } from "../snapshot-result.ts";
import { endLine } from "./lines.ts";
import { HEADING_TAGS, SKIP_TAGS } from "./names.ts";
import { clean, findIn, isElement, isVisible, nodeValueOf, pristine, rectOf, tagOf } from "./pristine.ts";
import type { Line, Place, Walk } from "./walk.ts";
import { inside, wordsOn } from "./words.ts";

export const CONTROLS = "a[href],button,input,select,textarea";

export function isOffScreen(el: Node, { offsetX, offsetY }: Place): boolean {
  const { left, top, width, height } = rectOf(el);
  if (!(width > 0 && height > 0)) return false;
  const [x, y] = [left + offsetX, top + offsetY];
  return y >= innerHeight || y + height <= 0 || x >= innerWidth || x + width <= 0;
}
const isUnreadable = ({ popups }: Walk, node: Node) =>
  popups.has(node) || SKIP_TAGS.has(tagOf(node)) || !isVisible(node);
function firstWords(walk: Walk, node: Node): string {
  if (!isElement(node)) return (nodeValueOf(node) || "").trim();
  if (isUnreadable(walk, node)) return "";
  const children = inside(node, tagOf(node));
  for (let i = 0; i < children.length; i++) {
    const words = firstWords(walk, children[i] as Node);
    if (words) return words;
  }
  return "";
}
const hasContent = (walk: Walk, node: Node): boolean =>
  Boolean(firstWords(walk, node)) ||
  (isElement(node) && !isUnreadable(walk, node) && findIn(node, CONTROLS) !== null);
export function isOnScreen(walk: Walk, node: Node, place: Place): boolean {
  if (!isElement(node) || isUnreadable(walk, node)) return false;
  const { width, height } = rectOf(node);
  // What has no size of its own may hold something that has.
  if (!(width > 0 && height > 0))
    return [...inside(node, tagOf(node))].some((child) => isOnScreen(walk, child, place));
  return !isOffScreen(node, place) && hasContent(walk, node);
}

/** Keeps what is not read. Parts next to each other are one. */
export function leaveOut(walk: Walk, node: Node): void {
  const { left } = walk.lines.at(-1) ?? {};
  if (left) left.push(node);
  else if (hasContent(walk, node)) walk.lines.push({ depth: 1, left: [node] });
}
/** Reads what was put off, for as long as there is room. */
export function readTheRest(walk: Walk): void {
  walk.isScreenFirst = false;
  const waiting = walk.lines.flatMap((line) => (line.later ? [{ line, later: line.later }] : []));
  const isAbove = ({ later: [el] }: (typeof waiting)[number]) => rectOf(el).bottom <= 0;
  for (const { line, later } of [...waiting.filter((one) => !isAbove(one)), ...waiting.filter(isAbove)]) {
    const page = walk.lines;
    walk.lines = [];
    if (walk.isCut) leaveOut(walk, later[0]);
    else walk.visit(...later);
    endLine(walk);
    line.lines = walk.lines;
    walk.lines = page;
  }
  const all = walk.lines.flatMap((line) => line.lines ?? line);
  walk.lines = [];
  for (const line of all) {
    const { left } = walk.lines.at(-1) ?? {};
    if (line.left && left) left.push(...line.left);
    else walk.lines.push(line);
  }
}

const MAX_NAMED = 5;
/** What comes where the page was cut: its first headings, or else its first words. */
export function cutLine(walk: Walk, left: readonly Node[]): PageLine {
  const all = left
    .filter(isElement)
    .flatMap((el) =>
      HEADING_TAGS.has(tagOf(el)) ? [el] : [...pristine.querySelectorAll.call(el, "h1,h2,h3")],
    );
  const headings: string[] = [];
  for (const el of all) {
    if (headings.length === MAX_NAMED) break;
    const words = isVisible(el) ? clean(wordsOn(el, tagOf(el)), 60) : "";
    if (words) headings.push(words);
  }
  let words = "";
  for (const node of headings.length ? [] : left) {
    words = clean(firstWords(walk, node), 60);
    if (words) break;
  }
  const hasMore = headings.length === MAX_NAMED && all.length > MAX_NAMED;
  return { depth: 1, cut: { headings, hasMore, words } };
}
export const asPageLine =
  (walk: Walk) =>
  (line: Line): PageLine =>
    line.left ? cutLine(walk, line.left) : (line as PageLine);
