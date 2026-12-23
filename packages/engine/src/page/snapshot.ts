// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Reads it as a person does: its text in reading order, with the controls where they are.
import type { RawSnapshotResult, SnapshotRequest } from "../snapshot-result.ts";
import { placed, readControl } from "./controls.ts";
import { layoutState, watchLayout } from "./layout.ts";
import { add, addCode, addGap, around, endLine, isSaidByField } from "./lines.ts";
import { FIELD_TAGS, HEADING_TAGS, INTERACTIVE_TAGS, isInteractive, roleOf, SKIP_TAGS } from "./names.ts";
import { asPageLine, isOffScreen, isOnScreen, leaveOut, readTheRest } from "./order.ts";
import { findPopups, readPopups, shadowTrees } from "./popups.ts";
import {
  attr,
  bodyOf,
  childNodesOf,
  clean,
  findIn,
  frameDocOf,
  hasAttr,
  idOf,
  isHiddenFrom,
  nodeTypeOf,
  nodeValueOf,
  pristine,
  rectOf,
  rootElementOf,
  shadowOf,
  styleOf,
  tagOf,
  textOf,
} from "./pristine.ts";
import { keepLastRef, keepRefState, lastRefOf, refStateOf, refTableOf } from "./refs.ts";
import { readContextTools, readFormTool } from "./tools.ts";
import { CELL, type Line, type Place, startWalk, take, type Walk } from "./walk.ts";
import { addressWriter, inside, isGone, isInLine } from "./words.ts";

const LANDMARK_TAGS = new Set([
  "MAIN",
  "NAV",
  "FORM",
  "HEADER",
  "FOOTER",
  "SECTION",
  "ARTICLE",
  "ASIDE",
  "DIALOG",
  "TABLE",
  "UL",
  "OL",
]);
const ROLE_TAGS = new Set([...INTERACTIVE_TAGS, ...FIELD_TAGS]);
const EMPTY_LINE = /\n[^\S\n]*\n/;
const MAX_ROW = 300;
const MAX_SAMPLE = 4_000;

/** A code sample and a short table row are read as one piece, whatever they are made of. */
function isOnePiece(el: Element, tag: string, display = ""): boolean {
  if (tag === "PRE") return textOf(el).length <= MAX_SAMPLE;
  const isShort = display === "table-row" && textOf(el).length <= MAX_ROW;
  return isShort && !findIn(el, "table,h1,h2,h3,h4,h5,h6,ul,ol,iframe");
}

/** An element that is being read, and how. */
interface Inside {
  readonly node: Element;
  readonly tag: string;
  readonly style: CSSStyleDeclaration | null;
  readonly place: Place;
  readonly hidden: boolean;
}

function readInside(walk: Walk, { node: root, tag, style, place, hidden }: Inside, depth: number): void {
  const shadow = shadowOf(root);
  // The popups in it could not be found from outside.
  if (shadow) readPopups(walk, shadow, place);
  const nodes = shadow ? childNodesOf(shadow) : inside(root, tag);
  let breaks = 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i] as Node;
    const type = nodeTypeOf(node);
    if (walk.isCut) {
      if (type === 1 || type === 3) leaveOut(walk, node);
    } else if (type === 1) {
      const nodeTag = tagOf(node);
      if (nodeTag !== "BR") {
        breaks = 0;
        walk.visit(node as Element, depth, place, hidden, nodeTag);
      } else if (++breaks > 1 && !walk.solid) endLine(walk);
      else addGap(walk, depth);
    } else if (type === 3 && walk.hasText && !walk.silent) {
      if (readText(walk, nodeValueOf(node) ?? "", style, depth)) breaks = 0;
    }
  }
}
/** Whether it begins with something to read. */
function readText(walk: Walk, text: string, style: CSSStyleDeclaration | null, depth: number): boolean {
  if (walk.isCode) {
    addCode(walk, text, depth);
    return text.trim() !== "";
  }
  // An empty line ends a paragraph, whether it is written with tags or not.
  const isPre =
    !walk.solid &&
    EMPTY_LINE.test(text) &&
    text.trim() &&
    /^(?:pre|break-spaces)/.test(style?.whiteSpace ?? "");
  const [first = "", ...rest] = isPre ? text.split(EMPTY_LINE) : [text];
  add(walk, first, depth);
  for (const paragraph of rest) {
    endLine(walk);
    add(walk, paragraph, depth);
  }
  return first.trim() !== "";
}
function readInOnePiece(walk: Walk, on: Inside, depth: number): void {
  endLine(walk);
  walk.solid++;
  walk.isCode = on.tag === "PRE";
  walk.isGridRow = on.style?.display === "table-row" && on.node.closest("[role=grid]") !== null;
  readInside(walk, on, depth);
  walk.isCode = false;
  walk.solid--;
  endLine(walk);
  walk.isGridRow = false;
}

function readFrame(walk: Walk, { node: el, place }: Inside, depth: number): void {
  endLine(walk);
  if (!take(walk)) {
    leaveOut(walk, el);
    return;
  }
  const name = clean(
    attr(el, "title") || attr(el, "name") || idOf(el) || attr(el, "src") || "frame",
    walk.maxText,
  );
  walk.lines.push({ depth, head: "iframe", name });
  const doc = frameDocOf(el);
  const body = doc && bodyOf(doc);
  const { left, top } = rectOf(el);
  const framePath = place.framePath.concat(name);
  const [offsetX, offsetY] = [place.offsetX + left, place.offsetY + top];
  if (body) {
    const within = { framePath, frameChain: place.frameChain.concat(el), offsetX, offsetY };
    const hidden = isHiddenFrom(body);
    readInside(
      walk,
      { node: body, tag: tagOf(body), style: styleOf(body), place: within, hidden },
      depth + 1,
    );
    endLine(walk);
    return;
  }
  const { paddingLeft = "", paddingTop = "" } = styleOf(el) ?? {};
  const line: Line = { depth: depth + 1, head: "[cross-origin]" };
  walk.lines.push(line);
  walk.frames.push({
    line,
    depth: depth + 1,
    rect: placed(rectOf(el), place),
    content: {
      x: offsetX + (el.clientLeft || 0) + (Number.parseFloat(paddingLeft) || 0),
      y: offsetY + (el.clientTop || 0) + (Number.parseFloat(paddingTop) || 0),
    },
    framePath,
  });
}

function readElement(
  walk: Walk,
  el: Element,
  depth: number,
  place: Place,
  hiddenAbove: boolean,
  tag = tagOf(el),
): void {
  if (SKIP_TAGS.has(tag) || walk.popups.get(el) === "") return;
  const style = styleOf(el);
  const { display } = style ?? {};
  if (style && isGone(style)) return;
  const isInText = isInLine(display);
  const isBare = pristine.hasAttributes ? !pristine.hasAttributes.call(el) : false;
  const hidden = hiddenAbove || (!isBare && (hasAttr(el, "hidden") || attr(el, "aria-hidden") === "true"));
  if (walk.isScreenFirst && !walk.solid && !isInText && display !== "table-cell" && isOffScreen(el, place)) {
    endLine(walk);
    walk.lines.push({ depth, later: [el, depth, place, hiddenAbove] });
    return;
  }
  if (tag === "FORM" && hasAttr(el, "toolname")) readFormTool(walk, el);
  const on: Inside = { node: el, tag, style, place, hidden };
  if (tag === "IFRAME" || tag === "FRAME") {
    readFrame(walk, on, depth);
    return;
  }

  // Most elements without attributes only hold others.
  const role = isBare && !ROLE_TAGS.has(tag) ? "" : roleOf(el, tag);
  if (role !== "" && isInteractive(el, role, tag)) {
    const seen = { el, tag, role, style, depth, place, hidden };
    if (readControl(walk, seen, () => readInside(walk, on, depth + 1))) return;
  }

  const isBlock = !isInText && !walk.solid;
  const isHeading = walk.hasHeadings && !walk.solid && HEADING_TAGS.has(tag);
  if (tag === "LABEL" && walk.hasText && isSaidByField(walk, el as HTMLLabelElement)) {
    if (isBlock) endLine(walk);
    walk.silent++;
    readInside(walk, on, depth);
    walk.silent--;
    if (isBlock) endLine(walk);
    return;
  }
  const label = isBlock && LANDMARK_TAGS.has(tag) ? landmarkName(el, tag, walk.maxText) : "";
  if (label) {
    endLine(walk);
    if (!take(walk)) {
      leaveOut(walk, el);
      return;
    }
    around(walk, { depth, head: role, name: label }, () => readInside(walk, on, depth + 1));
  } else if (isHeading && !isInText) {
    endLine(walk);
    walk.head = tag.toLowerCase();
    readInOnePiece(walk, on, depth);
    walk.head = "text";
  } else if (isInText) {
    // The heading that a line starts with is what the line is.
    const isFirst = !walk.run.some((part) => typeof part !== "string" || part.trim());
    if (isHeading && isFirst) walk.head = tag.toLowerCase();
    readInside(walk, on, depth);
  } else if (walk.solid) {
    if (display === "table-cell") add(walk, CELL, depth);
    else addGap(walk, depth);
    readInside(walk, on, depth);
    if (display !== "table-cell") addGap(walk, depth);
  } else if (isOnePiece(el, tag, display)) {
    readInOnePiece(walk, on, depth);
  } else if (display === "table-cell") {
    add(walk, CELL, depth);
    readInside(walk, on, depth);
  } else {
    endLine(walk);
    readInside(walk, on, depth);
    endLine(walk);
  }
}
function landmarkName(el: Element, tag: string, maxLength: number): string {
  const ofForm = tag === "FORM" ? idOf(el) || attr(el, "name") : "";
  return clean(attr(el, "aria-label") || ofForm || "", maxLength);
}

/** Undefined when what a person sees now was cut: then it has to be read again, from the screen on. */
function read(request: SnapshotRequest, isScreenFirst: true): RawSnapshotResult;
function read(request: SnapshotRequest, isScreenFirst: false): RawSnapshotResult | undefined;
function read(request: SnapshotRequest, isScreenFirst: boolean): RawSnapshotResult | undefined {
  const { scope } = request;
  const table = refTableOf(scope.refs);
  const layout = layoutState();
  watchLayout(layout);
  const walk: Walk = startWalk(request, {
    table,
    // Read-only snapshots number themselves in-page; owner snapshots carry the session tracker's id.
    snapshotId: scope.refs === "owner" ? (scope.snapshotId ?? 1) : (refStateOf(table)?.snapshotId ?? 0) + 1,
    nextRefId: lastRefOf(table),
    layout,
    addressOf: addressWriter(),
    visit: (...about) => readElement(walk, ...about),
  });
  const url = location.href;
  const title = clean(pristine.docTitle ? pristine.docTitle.call(document) : document.title, walk.maxText);
  walk.lines.push({ depth: 0, head: "page", name: title, url });

  const start = bodyOf(document) || rootElementOf(document);
  const place: Place = { framePath: [], frameChain: [], offsetX: 0, offsetY: 0 };
  if (start) {
    readPopups(walk, document, place);
    if (isScreenFirst) for (const tree of shadowTrees(document)) readPopups(walk, tree, place);
    walk.isScreenFirst = isScreenFirst;
    const hidden = isHiddenFrom(start);
    readInside(walk, { node: start, tag: tagOf(start), style: styleOf(start), place, hidden }, 1);
    endLine(walk);
    readTheRest(walk);
  }
  keepLastRef(table, walk.nextRefId);
  const isMissed = () =>
    walk.lines.some(({ left }) => left?.some((node) => isOnScreen(walk, node, place))) ||
    shadowTrees(document).some((tree) => findPopups(tree).some((el) => !walk.popups.has(el)));
  if (walk.isCut && !isScreenFirst && isMissed()) return undefined;

  const { refs, sigCounts, rowSigCounts, compatScopeCounts } = walk;
  for (const record of refs.values()) {
    record.expectedCount = sigCounts.get(record.baseSig) || 1;
    record.expectedRowSigCount = rowSigCounts.get(record.rowSig) || 1;
    if (record.compatScopeKey)
      record.expectedCompatibleCount = compatScopeCounts.get(record.compatScopeKey) || 1;
  }
  keepRefState(table, { snapshotId: walk.snapshotId, url, refs, sigCounts });
  readContextTools(walk);

  const [first, ...rest] = walk.lines;
  const lines = [...(first ? [first] : []), ...walk.onTop, ...rest];
  return {
    url,
    title,
    lines: lines.map(asPageLine(walk)),
    documentId: pristine.documentId,
    nodes: walk.nodes,
    nodeCount: walk.visited,
    ...(walk.isCut ? { truncated: true } : {}),
    interactiveCount: walk.interactiveCount,
    webMcpTools: walk.tools,
    ...(walk.frames.length > 0
      ? { crossOriginFrames: walk.frames.map((frame) => ({ ...frame, line: lines.indexOf(frame.line) })) }
      : {}),
  };
}

export const snapshot = (request: SnapshotRequest): RawSnapshotResult =>
  read(request, false) ?? read(request, true);
