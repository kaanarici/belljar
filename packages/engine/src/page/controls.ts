// SPDX-License-Identifier: Apache-2.0
// Runs in the page. A link, a button or a field: its ref, its name, and its place in the line.
import { formScopeOf } from "./forms.ts";
import { add, addField, around, endLine } from "./lines.ts";
import {
  FIELD_TAGS,
  givenNameOf,
  INTERACTIVE_ROLES,
  INTERACTIVE_TAGS,
  labelTextOf,
  nameOf,
  shadowDepthOf,
} from "./names.ts";
import { CONTROLS, leaveOut } from "./order.ts";
import { attr, clean, fieldValueOf, findIn, isChecked, isDisabled, type Rect, rectOf } from "./pristine.ts";
import { mark, markOf, type SnapshotRect } from "./refs.ts";
import { rowContextOf } from "./rows.ts";
import { COMPATIBLE_INPUT_ROLES } from "./targets.ts";
import { type Control, count, type Place, take, type Walk } from "./walk.ts";
import { isInLine, isTransparent, wordsOn } from "./words.ts";

/** What holds other things is named by their words, but not by all of them. */
const MAX_GROUP_NAME = 500;
const HAS_WORD = /[\p{L}\p{N}]/u;

export const placed = ({ left, top, width, height }: Rect, { offsetX, offsetY }: Place): SnapshotRect => ({
  x: Math.round(left + offsetX),
  y: Math.round(top + offsetY),
  width: Math.round(width),
  height: Math.round(height),
});

/** The ref an element had, so that it keeps it from one snapshot to the next, or a new one. */
function refFor(walk: Walk, el: Element): string {
  const { table, usedRefs } = walk;
  const before = markOf(el, table.refSymbol)?.ref;
  let ref: string;
  if (typeof before === "string" && /^@e\d+$/.test(before) && !usedRefs.has(before)) {
    ref = before;
    walk.nextRefId = Math.max(walk.nextRefId, Number.parseInt(before.slice(2), 10));
  } else {
    walk.nextRefId++;
    ref = `@e${walk.nextRefId}`;
  }
  usedRefs.add(ref);
  walk.interactiveCount++;
  return ref;
}

export interface Seen {
  readonly el: Element;
  readonly tag: string;
  readonly role: string;
  readonly style: CSSStyleDeclaration | null;
  readonly depth: number;
  readonly place: Place;
  readonly hidden: boolean;
}
/** Everything by which it is found again, however the page changes meanwhile. */
function remember(walk: Walk, { el, role, place }: Seen, ref: string, name: string, rect: SnapshotRect) {
  const { framePath, frameChain } = place;
  const baseSig = `${role}::${name}`;
  const nth = count(walk.sigCounts, baseSig);
  const signature = `${baseSig}::${nth}`;
  const rowContext = rowContextOf(el, walk.rows, walk.shapes);
  const rowSig = `${baseSig}||${rowContext}`;
  count(walk.rowSigCounts, rowSig);
  const formScope = COMPATIBLE_INPUT_ROLES.has(role) ? formScopeOf(el, walk.forms) : null;
  const form = formScope?.hasForm ? `f${formScope.formIndex}` : "nof";
  const compatScopeKey = formScope && name ? `${framePath.join("/")}::${form}::${name}` : "";
  if (compatScopeKey) count(walk.compatScopeCounts, compatScopeKey);
  walk.refs.set(ref, {
    el,
    frameChain,
    role,
    name,
    nameMax: walk.maxText,
    baseSig,
    nth,
    signature,
    formScope,
    compatScopeKey,
    rowContext,
    rowSig,
    rect,
    expectedCount: 0,
    expectedRowSigCount: 0,
    expectedCompatibleCount: 0,
  });
  walk.layout.rects.set(el, rect);
  mark(el, walk.table.refSymbol, { snapshotId: walk.snapshotId, ref, signature });
  return signature;
}

/**
 * Reads a control. False when nobody can use it but what it says may still be there to read, or fade in with what
 * is around it. `readInside` reads what is in it.
 */
export function readControl(walk: Walk, seen: Seen, readInside: () => void): boolean {
  const { el, tag, role, style, depth, place, hidden } = seen;
  const isField = FIELD_TAGS.has(tag);
  const isLeaf =
    INTERACTIVE_TAGS.has(tag) ||
    (!/^(?:listbox|combobox|textbox|searchbox)$/.test(role) && INTERACTIVE_ROLES.has(role));
  // Same verdict as isStrictlyVisible(el): ancestors and self came down the walk, only the box is left.
  const isClear = isTransparent(el, style);
  const box = !hidden && !isClear ? rectOf(el) : null;
  if (!box || !(box.width > 0 && box.height > 0))
    return isField || (isLeaf && isClear && Number.parseFloat(style?.opacity ?? "") <= 0);
  if (!take(walk)) {
    leaveOut(walk, el);
    return true;
  }
  const { maxText } = walk;
  const ref = refFor(walk, el);
  const called = givenNameOf(el, maxText);
  const name = nameOf(el, maxText, called, tag);
  const given = isField ? name : called;
  const label = called ? (el as HTMLInputElement).labels?.[0] : undefined;
  const isLabelled = label !== undefined && clean(labelTextOf(label), maxText) === called;
  const read = isField ? (isLabelled ? wordsOn(label, "LABEL") : "") : wordsOn(el, tag);
  const words = clean(read, Number.POSITIVE_INFINITY);
  const isWord = HAS_WORD.test(words);
  const rect = placed(box, place);
  const signature = remember(walk, seen, ref, name, rect);

  const node: Walk["nodes"][string] = { ref, role, tag: tag.toLowerCase(), signature, rect };
  // What is chosen in a list that is no <select> is its value, not its name.
  const isValue =
    !isField &&
    isWord &&
    given !== "" &&
    given !== words &&
    words.length <= maxText &&
    /^(?:combobox|spinbutton|slider)$/.test(role);
  const said = isWord && !isValue && (isLeaf ? words : clean(words, MAX_GROUP_NAME));
  node.name = said || given || name || words || undefined;
  if (isValue) node.value = clean(words, maxText);
  else if (!isField && given && given !== node.name) node.label = given;
  const shadowDepth = shadowDepthOf(el);
  if (shadowDepth > 0) node.shadowDepth = shadowDepth;
  if (place.framePath.length > 0) node.framePath = place.framePath;
  if (isField) {
    const value = fieldValueOf(el);
    const isPassword = (attr(el, "type") || "").toLowerCase() === "password";
    if (value !== "") node.value = isPassword ? "[REDACTED]" : clean(value, maxText);
    const placeholder = attr(el, "placeholder");
    if (placeholder) node.placeholder = clean(placeholder, maxText);
  }
  const href = tag === "A" ? attr(el, "href") : null;
  if (href) node.href = href;
  if (isDisabled(el)) node.disabled = true;
  if (role === "checkbox" || role === "radio" || role === "switch") node.checked = isChecked(el);
  const [expanded, selected] = [attr(el, "aria-expanded"), attr(el, "aria-selected")];
  if (expanded !== null) node.expanded = expanded === "true";
  if (selected !== null) node.selected = selected === "true";
  walk.nodes[ref] = node;

  const control: Control = { ref };
  const address = href ? walk.addressOf(el, href) : "";
  if (address !== (href || "")) control.address = address;
  const isBlock = !isInLine(style?.display) && !walk.solid;
  if ((isLeaf || isValue) && role !== "link" && role !== "button" && !findIn(el, CONTROLS)) {
    addField(walk, control, node.name || "", depth);
  } else if (isLeaf) {
    if (isBlock) endLine(walk);
    add(walk, control, depth);
    if (isBlock) endLine(walk);
  } else {
    // What it says is below, with the controls in it, or if that is one line of text, on its own.
    if (given) {
      node.name = given;
      delete node.label;
    }
    if (walk.hasText) control.words = given;
    const before = walk.interactiveCount;
    const hasMore = around(walk, { depth, control }, readInside);
    if (!hasMore || control.words === node.name) delete control.words;
    // Words of a control inside are the name of that one.
    if (!given && walk.interactiveCount > before) delete node.name;
  }
  return true;
}
