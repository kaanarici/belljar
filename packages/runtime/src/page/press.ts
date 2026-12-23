// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Keeps our own press from the page once its target has lost its place: a list can move, or be drawn
// again, between the check of the target and the press, which would then land on whatever is there now. Only on proof.
// Either the target's row has another place in its list and the press lands on a control of another entry that leads
// elsewhere, or the row now shows something else while another row shows what it said.
import {
  attr,
  type Entry,
  fieldValueOf,
  isConnected,
  isInteractive,
  isRepeatingCard,
  isRow,
  nodeValueOf,
  roleOf,
  rowContainerOf,
  rowTextNodesOf,
  tagOf,
  type ViewportRect,
  viewportRectOf,
} from "@belljar/engine/page";

export const PRESS_EVENTS = [
  ...["pointerdown", "mousedown", "pointerup", "mouseup"],
  ...["click", "dblclick", "auxclick", "contextmenu"],
];
/** What a page may act on. Until then the target can still lose its place. */
const ACTED_ON = ["pointerdown", "click", "auxclick", "contextmenu"];
/** So many rows on each side are looked at. */
const NEAR = 10;
const SAME_POINT_PX = 2;

export interface Press {
  /** Says where in the window of this page the press will land. */
  aim: (x: number, y: number) => void;
  /** Why the page never got it, or "". */
  heldBack: () => string;
  handle: (event: Event) => void;
}
type Path = readonly EventTarget[];
/** Says why a press is not for a row, or "". */
type RowGuard = (path: Path, isPress: boolean) => string;

const isElementNode = (node: EventTarget | null | undefined): node is Element =>
  (node as Node | null | undefined)?.nodeType === 1;
const isEntry = (node: EventTarget): node is Element =>
  isElementNode(node) && (isRow(node) || isRepeatingCard(node, tagOf(node)));
const addressOf = (el: Element) => el.closest<HTMLAnchorElement>("a[href]")?.href;

/** The texts, field values and image addresses of a row. */
function saidIn(row: Element): ReadonlySet<string> {
  const found = rowTextNodesOf(row).map((node) => (nodeValueOf(node) || "").trim());
  for (const img of row.querySelectorAll("img")) found.push(attr(img, "src") || "");
  for (const field of row.querySelectorAll("input:not([type=password]),textarea"))
    found.push(fieldValueOf(field));
  return new Set(found.filter(Boolean));
}
/** The rows around a row, each as what it says. */
function readRows(row: Element) {
  const others: ReadonlySet<string>[] = [];
  for (const next of ["previousElementSibling", "nextElementSibling"] as const)
    for (let at = row[next], i = 0; at && i < NEAR; at = at[next], i++) others.push(saidIn(at));
  return { own: saidIn(row), others };
}

/** `find`: the row that is in its place now, on the way of the event. The page may have put another one there. */
function guardRow(target: Element, row: Element, find: (path: Path) => Element | null | undefined): RowGuard {
  const before = readRows(row);
  const unique = [...before.own].filter((text) => !before.others.some((other) => other.has(text)));
  const list = row.parentNode;
  const address = addressOf(target);
  const placeOf = (el: Element) => (list ? [...list.children].indexOf(el) : -1);
  const place = placeOf(row);
  const landsInAnother = (path: Path) => {
    if (row.parentNode !== list || placeOf(row) === place) return false;
    const at = path.findIndex((node) => (node as Node).parentNode === list);
    const there = path[at];
    if (!isElementNode(there) || there === row) return false;
    const control =
      row === target
        ? there
        : path.slice(0, at + 1).find((node) => isElementNode(node) && isInteractive(node, roleOf(node)));
    return isElementNode(control) && (!address || addressOf(control) !== address);
  };
  // A number or a time may well move on to the next row, so it proves nothing.
  const showsAnother = (path: Path) => {
    if (!unique.length) return false;
    // Where the list was built anew, the row that is there now is another one.
    const there = isConnected(row) ? row : find(path);
    if (!there) return false;
    const now = readRows(there);
    return (
      !unique.some((text) => now.own.has(text)) &&
      unique.some((text) => /\p{L}{2}/u.test(text) && now.others.some((other) => other.has(text)))
    );
  };
  return (path, isPress) => {
    if (isPress && landsInAnother(path)) return "another row is in its place";
    return showsAnother(path) ? "its place now shows another row" : "";
  };
}

/** Lets `presses` presses at the target through, unless the target is not there any more. */
export function guardPress(entry: Entry, { cx, cy }: ViewportRect, presses: number): Press {
  const { el } = entry;
  const around = rowContainerOf(el);
  const guards: RowGuard[] = [];
  if (isEntry(el)) guards.push(guardRow(el, el, (path) => path.find(isEntry)));
  if (around) guards.push(guardRow(el, around, ([at]) => (isElementNode(at) ? rowContainerOf(at) : null)));

  let aimedAt = { x: cx, y: cy };
  const isAimed = ({ currentTarget, clientX, clientY }: MouseEvent) => {
    let [x, y] = [clientX, clientY];
    if (currentTarget !== window) {
      // In a frame, which may have moved since.
      const box = viewportRectOf(entry);
      x += box.cx - box.localCx;
      y += box.cy - box.localCy;
    }
    return Math.abs(x - aimedAt.x) < SAME_POINT_PX && Math.abs(y - aimedAt.y) < SAME_POINT_PX;
  };
  let left = presses;
  let isOwn = false;
  let heldBack = "";
  return {
    aim: (x, y) => {
      aimedAt = { x, y };
    },
    heldBack: () => heldBack,
    handle: (event) => {
      if (!event.isTrusted || !isAimed(event as MouseEvent)) return;
      const isPress = event.type === "pointerdown";
      // Somebody else may press there as well, but only later.
      if (isPress) isOwn = left-- > 0;
      if (!isOwn) return;
      if (!heldBack && ACTED_ON.includes(event.type)) {
        const path = event.composedPath();
        for (const why of guards) heldBack ||= why(path, isPress);
      }
      if (!heldBack) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
  };
}
