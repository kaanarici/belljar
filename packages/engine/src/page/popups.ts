// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What is open on top of the page is what a person looks at first, wherever it is in the document.
import { around } from "./lines.ts";
import { givenNameOf, isInteractive, roleOf } from "./names.ts";
import { CONTROLS, leaveOut } from "./order.ts";
import {
  attr,
  childrenOf,
  findIn,
  hasAttr,
  isElement,
  isHiddenFrom,
  parentOf,
  type Root,
  rectOf,
  shadowOf,
  styleOf,
  tagOf,
  textOf,
} from "./pristine.ts";
import { type Place, take, type Walk } from "./walk.ts";

const POPUP_ROLES = /^(?:dialog|alertdialog|alert|status|menu|listbox|grid|tree|tooltip)$/;
const LIFTED = /^(?:absolute|fixed)$/;

const isLifted = (el: Node) => LIFTED.test(styleOf(el)?.position ?? "");
function isOnTop(el: Element): boolean {
  for (let at: Node | null = el; at && isElement(at) && tagOf(at) !== "BODY"; at = parentOf(at))
    if (isLifted(at)) return true;
  return false;
}
function isDrawn(el: Element): boolean {
  const { width, height } = rectOf(el);
  return width > 1 && height > 1 && !isHiddenFrom(el);
}
function isOpenPopup(el: Element): boolean {
  const role = attr(el, "role");
  if (hasAttr(el, "popover") && !el.matches(":popover-open")) return false;
  const isAlways =
    role === "alert" || role === "alertdialog" || tagOf(el) === "DIALOG" || attr(el, "aria-modal") === "true";
  return isDrawn(el) && (isAlways || isOnTop(el)) && Boolean(textOf(el).trim() || findIn(el, CONTROLS));
}
/** Many date pickers and menus do not say what they are, but are put on top of the page at the end of it. */
function isUnnamedPopup(el: Element): boolean {
  if (/^(?:HEADER|NAV|MAIN|FOOTER|A|BUTTON|IFRAME)$/.test(tagOf(el)) || !isLifted(el)) return false;
  if (!(Number(styleOf(el)?.zIndex) > 0) || !isDrawn(el)) return false;
  const { width, height, top, left, right, bottom } = rectOf(el);
  const isInView = top < innerHeight && left < innerWidth && bottom > 0 && right > 0;
  return isInView && width * height < 0.5 * innerWidth * innerHeight && !findIn(el, "h1,main,nav,header");
}

export function findPopups(root: Root): Element[] {
  const found: Element[] = [];
  for (const el of root.querySelectorAll("[role],dialog,[popover],[aria-modal],[aria-expanded=true]")) {
    const isPopup =
      POPUP_ROLES.test(attr(el, "role") || "") ||
      tagOf(el) === "DIALOG" ||
      hasAttr(el, "popover") ||
      attr(el, "aria-modal") === "true";
    if (isPopup) found.push(el);
    if (attr(el, "aria-expanded") !== "true") continue;
    const ids = (attr(el, "aria-controls") || attr(el, "aria-owns") || "").split(/\s+/).filter(Boolean);
    const opened = ids.length ? ids.map((id) => root.getElementById(id)) : [el.nextElementSibling];
    for (const one of opened) if (one && isLifted(one)) found.push(one);
  }
  const open = found.filter(isOpenPopup);
  if (root === document && document.body) open.push(...[...childrenOf(document.body)].filter(isUnnamedPopup));
  return open;
}
/** Popups in shadow trees can only be found one tree after the other. */
export function shadowTrees(root: Root): ShadowRoot[] {
  const trees: ShadowRoot[] = [];
  for (const el of root.querySelectorAll("*")) {
    const tree = shadowOf(el);
    if (tree) trees.push(tree, ...shadowTrees(tree));
  }
  return trees;
}

export function readPopups(walk: Walk, root: Root, place: Place): void {
  const { popups } = walk;
  const found = findPopups(root);
  if (!found.length) return;
  const isInAnother = (el: Element) => {
    for (let at = parentOf(el); at; at = parentOf(at))
      if (popups.has(at) || found.includes(at as Element)) return true;
    return false;
  };
  const open = [...new Set(found)].filter((el) => !popups.has(el) && !isInAnother(el));
  for (const el of open) popups.set(el, "");
  // They are written apart from the line that is being read.
  const { lines, run, head, isScreenFirst, solid } = walk;
  walk.lines = walk.onTop;
  walk.run = [];
  walk.head = "text";
  walk.isScreenFirst = false;
  walk.solid = 0;
  for (const el of open) {
    if (!take(walk)) {
      leaveOut(walk, el);
      continue;
    }
    popups.set(el, "now");
    const own = roleOf(el);
    // A list that is a control says so itself, on the next line.
    const role = (hasAttr(el, "role") || own === "dialog") && !isInteractive(el, own) ? own : "";
    const line = { depth: 1, head: role ? `popup ${role}` : "popup", name: givenNameOf(el, walk.maxText) };
    around(walk, line, () => walk.visit(el, 2, place, false));
    popups.set(el, "");
  }
  walk.onTop = walk.lines;
  walk.lines = lines;
  walk.run = run;
  walk.head = head;
  walk.isScreenFirst = isScreenFirst;
  walk.solid = solid;
}
