// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Elements that can be edited and are no form fields, such as rich text and code editors. What they
// hold is in scripts of the page, which follow the selection and the input that Chrome tells them about.
import { attempt, attr, ownerDocOf, parentOf, shownTextOf } from "@belljar/engine/page";

const NOTICE_MS = 20;

/** It is edited itself, and not as a part of something. */
export const isEditor = (el: Element): boolean =>
  /^(?:|true|plaintext-only)$/i.test(attr(el, "contenteditable") ?? "no");
export const isInEditor = (el: Element): boolean => (el as HTMLElement).isContentEditable === true;
export function focusEditor(el: Element): void {
  let at: Node | null = el;
  while (at && !(at.nodeType === 1 && isEditor(at as Element))) at = parentOf(at);
  ((at ?? el) as HTMLElement).focus();
}

const inLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** An editor may show line breaks its own way, and of a long text only what is in view. */
export function holds(el: Element, wanted: string): boolean {
  const shown = shownTextOf(el as HTMLElement);
  if (inLine(shown) === inLine(wanted)) return true;
  const [lines, known] = [shown, wanted].map((text) => text.split("\n").map(inLine).filter(Boolean));
  if (!lines?.length || !known || lines.length >= known.length) return false;
  const all = new Set(known);
  return lines.every((line) => all.has(line));
}

const textIn = (root: Node, from: "firstChild" | "lastChild"): Node => {
  let at = root;
  for (let next = at[from]; next; next = at[from]) at = next;
  return at;
};
function isAllSelected(el: Element, selection: Selection): boolean {
  if (!shownTextOf(el as HTMLElement).trim()) return true;
  if (!selection.rangeCount) return false;
  const range = selection.getRangeAt(0);
  const [first, last] = [textIn(el, "firstChild"), textIn(el, "lastChild")];
  if (first !== last && range.intersectsNode(first) && range.intersectsNode(last)) return true;
  const said = (text: string) => text.replace(/\s+/g, "");
  return said(selection.toString()) === said(shownTextOf(el as HTMLElement));
}
/** Selects all of it, if the keys for that have not done so, and lets the page take notice. */
export async function selectAllIn(el: Element): Promise<void> {
  const selection = (ownerDocOf(el) ?? document).getSelection();
  if (selection && !isAllSelected(el, selection)) attempt(() => selection.selectAllChildren(el));
  await new Promise((resolve) => setTimeout(resolve, NOTICE_MS));
}
/** Without keys, which go to whatever has the focus. */
export function writeInto(el: Element, text: string, isAppended: boolean): boolean {
  const doc = ownerDocOf(el) ?? document;
  focusEditor(el);
  const selection = doc.getSelection();
  selection?.selectAllChildren(el);
  if (isAppended) selection?.collapseToEnd();
  return text ? doc.execCommand("insertText", false, text) : isAppended || doc.execCommand("delete");
}
