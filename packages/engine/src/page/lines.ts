// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Text and the controls in it are gathered until the line ends for a person, too.
import { givenNameOf, isInteractive, labelTextOf, roleOf } from "./names.ts";
import { clean, findIn, isStrictlyVisible, styleOf } from "./pristine.ts";
import { CELL, type Control, type Line, type Part, take, type Walk } from "./walk.ts";
import { isTransparent } from "./words.ts";

/** More of one piece of text than this stays in the page. */
const MAX_CHARS = 100_000;
// Stand in for the line breaks and the indentation of a code sample, which other text does not keep.
const [NEW_LINE, INDENT] = ["\ue000", "\ue001"];

export function add(walk: Walk, part: Part, depth: number): void {
  if (!walk.run.length) walk.runDepth = depth;
  walk.run.push(part);
}
export const addCode = (walk: Walk, text: string, depth: number): void =>
  add(
    walk,
    text.replace(/\r?\n/g, NEW_LINE).replace(/\t| {2,}/g, (gap) => INDENT.repeat(Math.max(2, gap.length))),
    depth,
  );
/** Where a block begins or ends in something that is read as one piece. */
export function addGap(walk: Walk, depth: number): void {
  if (!walk.isCode) add(walk, " ", depth);
  else if (walk.run.length && !String(walk.run.at(-1)).endsWith(NEW_LINE)) add(walk, NEW_LINE, depth);
}

/** Text next to each other becomes one part, and ` | ` stands between the cells of a row. */
function join(run: readonly Part[]) {
  const parts: (string | Control)[] = [];
  let text = "";
  let isNewCell = false;
  let unread = 0;
  const endText = () => {
    const line = text.replace(/\s+/g, " ");
    const isCut = line.length > MAX_CHARS;
    if (line && (line !== " " || parts.length)) parts.push(isCut ? `${line.slice(0, MAX_CHARS)}…` : line);
    unread += Math.max(0, line.length - MAX_CHARS);
    text = "";
  };
  const startCell = () => {
    if (isNewCell && (parts.length || text.trim())) text = `${text.trimEnd()} | `;
    isNewCell = false;
  };
  for (const part of run) {
    if (part === CELL) isNewCell = true;
    else if (typeof part !== "string") {
      startCell();
      endText();
      parts.push(part);
    } else if (part.trim()) {
      startCell();
      text += part;
    } else if (!isNewCell) text += " ";
  }
  endText();
  const [first] = parts;
  if (typeof first === "string") parts[0] = first.replace(/^[\s\ue000]+/, "");
  const last = parts.at(-1);
  if (typeof last === "string") parts[parts.length - 1] = last.replace(/[\s\ue000\ue001]+$/, "");
  return { parts, unread };
}

export function endLine(walk: Walk): void {
  const { run, runDepth: depth, head } = walk;
  if (!run.length) return;
  walk.run = [];
  walk.head = "text";
  if (run.length === 1 && typeof run[0] === "string" && !run[0].trim()) return;
  const { parts, unread } = join(run);
  const controls = parts.filter((part) => typeof part !== "string");
  const texts = parts.filter((part) => typeof part === "string");
  // Links and buttons with nothing said between them are a menu, not a sentence: "a | b", but not "a, b (c)".
  // Only a calendar is read by its rows.
  const isSentence = texts.some((text) => /[\p{L}\p{N},;(，、]/u.test(text));
  if (!walk.hasText || (controls.length && !isSentence && head === "text" && !walk.isGridRow)) {
    for (const control of controls) walk.lines.push({ depth, control });
  } else if ((controls.length || texts.some((text) => text.trim())) && take(walk)) {
    walk.lines.push({
      depth,
      ...(head === "text" ? {} : { head }),
      parts: parts.filter(Boolean),
      ...(unread ? { unread } : {}),
    });
  }
}

const isSame = (one: string, other: string) => one.replace(/[\s:*]+$/, "") === other.replace(/[\s:*]+$/, "");
const onlyText = ({ head, parts }: Line): string | undefined =>
  !head && parts?.length === 1 && typeof parts[0] === "string" ? parts[0] : undefined;

/** A field has a line of its own, and its label is not said again before it. */
export function addField(walk: Walk, control: Control, name: string, depth: number): void {
  const { head } = walk;
  endLine(walk);
  const last = walk.lines.at(-1);
  const before = last && onlyText(last);
  if (before !== undefined && isSame(before, name)) {
    walk.lines.pop();
    walk.visited--;
  }
  walk.head = "text";
  add(walk, control, depth);
  endLine(walk);
  walk.head = head;
}
/** Whether the line of a field says all of this label. A heading stays one, whatever it labels. */
export function isSaidByField(walk: Walk, label: HTMLLabelElement): boolean {
  const { control: field } = label;
  if (!field || walk.head !== "text" || findIn(label, "h1,h2,h3,h4,h5,h6")) return false;
  if (!isStrictlyVisible(field) || isTransparent(field, styleOf(field))) return false;
  const said = clean(labelTextOf(label), walk.maxText);
  return said !== "" && isInteractive(field, roleOf(field)) && givenNameOf(field, walk.maxText) === said;
}

/**
 * A line for an element, and what is inside of it below. A single line of text goes on the same one. Whether there
 * was anything.
 */
export function around(walk: Walk, line: Line, readInside: () => void): boolean {
  endLine(walk);
  const at = walk.lines.push(line);
  readInside();
  endLine(walk);
  const [first, second] = walk.lines.slice(at, at + 2);
  const text = line.control?.words || second || !first ? undefined : onlyText(first);
  if (text === undefined) return Boolean(first);
  walk.lines.length = at;
  if (line.control) line.control.words = text;
  else line.parts = [text];
  return true;
}
