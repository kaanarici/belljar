// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What an element is, and what it is called.
import { attempt } from "./attempt.ts";
import {
  attr,
  childNodesOf,
  clean,
  elementById,
  fieldValueOf,
  findIn,
  firstMatch,
  hasAttr,
  hostOf,
  idOf,
  isShadowRoot,
  nodeTypeOf,
  nodeValueOf,
  parentNodeOf,
  rootOf,
  tagOf,
  textOf,
} from "./pristine.ts";

export const SKIP_TAGS: ReadonlySet<string> = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "META",
  "LINK",
  "HEAD",
  "SVG",
  "PATH",
]);
export const INTERACTIVE_TAGS: ReadonlySet<string> = new Set([
  "A",
  "BUTTON",
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "OPTION",
  "SUMMARY",
]);
export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  ...["button", "link", "textbox", "searchbox", "checkbox", "radio", "switch"],
  ...["combobox", "listbox", "option", "tab", "menuitem", "slider", "spinbutton"],
]);
export const HEADING_TAGS: ReadonlySet<string> = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);
/** Their values are not what they are called. */
export const FIELD_TAGS: ReadonlySet<string> = new Set(["INPUT", "SELECT", "TEXTAREA"]);

// Maps, not objects: a page may call a type `constructor`.
const ROLES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    BUTTON: "button",
    TEXTAREA: "textbox",
    SELECT: "combobox",
    MAIN: "main",
    NAV: "navigation",
    FORM: "form",
    DIALOG: "dialog",
    UL: "list",
    OL: "list",
    LI: "listitem",
    IMG: "img",
  }),
);
const INPUT_ROLES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    checkbox: "checkbox",
    radio: "radio",
    submit: "button",
    button: "button",
    reset: "button",
    search: "searchbox",
    range: "slider",
  }),
);
export function roleOf(el: Node, tag = tagOf(el)): string {
  // The first of several, and never text that could pass for something else.
  const given = attr(el, "role");
  const [, explicit] = (given && /^\s*([a-z-]+)(?:\s|$)/i.exec(given)) || [];
  if (explicit) return explicit.toLowerCase();
  if (tag === "A" && hasAttr(el, "href")) return "link";
  if (tag === "INPUT") return INPUT_ROLES.get((attr(el, "type") || "text").toLowerCase()) ?? "textbox";
  if (HEADING_TAGS.has(tag)) return "heading";
  return ROLES.get(tag) ?? tag.toLowerCase();
}

const HOLDS_MORE =
  "a[href],button,input,textarea,select,[role=button],[role=link],h1,h2,h3,article,main,nav,table,ul,ol,iframe,frame";
export function isInteractive(el: Element, role: string, tag = tagOf(el)): boolean {
  if (INTERACTIVE_ROLES.has(role)) return true;
  if (INTERACTIVE_TAGS.has(tag)) {
    if (tag === "A") return hasAttr(el, "href");
    return !(tag === "INPUT" && (attr(el, "type") || "").toLowerCase() === "hidden");
  }
  if (attr(el, "contenteditable") === "true" || hasAttr(el, "onclick")) return true;
  const tabIndex = attr(el, "tabindex");
  return tabIndex !== null && tabIndex !== "-1" && !findIn(el, HOLDS_MORE);
}

/** A label's own text: nested form controls contribute nothing (their values are not the label). */
export function labelTextOf(node: Node): string {
  let out = "";
  const children = childNodesOf(node);
  for (let i = 0; i < children.length; i++) {
    const child = children[i] as Node;
    const type = nodeTypeOf(child);
    if (type === 3) out += ` ${nodeValueOf(child) || ""}`;
    else if (type === 1 && !FIELD_TAGS.has(tagOf(child))) out += ` ${labelTextOf(child)}`;
  }
  return out;
}
/** The nearest enclosing label of a text-entry control (HTML implicit labelling), or null. */
function wrappingLabelOf(el: Node): Node | null {
  const tag = tagOf(el);
  if (!FIELD_TAGS.has(tag)) return null;
  if (tag === "INPUT" && /^(hidden|submit|button|reset|image)$/i.test(attr(el, "type") || "")) return null;
  for (let at = parentNodeOf(el); at && nodeTypeOf(at) === 1; at = parentNodeOf(at))
    if (tagOf(at) === "LABEL") return at;
  return null;
}
/** The name the page gives an element apart from what is written on it. */
export function givenNameOf(el: Node, maxLength = 120): string {
  const aria = attr(el, "aria-label");
  if (aria) return clean(aria, maxLength);
  const labelledBy = attr(el, "aria-labelledby");
  const target = labelledBy ? attempt(() => elementById(rootOf(el), labelledBy)) : null;
  const written = target && textOf(target);
  if (written) return clean(written, maxLength);
  // No label is for a link, and looking for one goes through the whole document.
  const id = tagOf(el) === "A" ? "" : idOf(el);
  const label = id ? attempt(() => firstMatch(rootOf(el), `label[for="${id.replace(/"/g, '\\"')}"]`)) : null;
  const said = label && clean(labelTextOf(label), maxLength);
  if (said) return said;
  const wrapping = wrappingLabelOf(el);
  return wrapping ? clean(labelTextOf(wrapping), maxLength) : "";
}
/** What an element is called: the name it is given, else what is written on it, and its tooltip only then. */
export function nameOf(
  el: Element,
  maxLength = 120,
  given = givenNameOf(el, maxLength),
  tag = tagOf(el),
): string {
  if (given) return given;
  const text = FIELD_TAGS.has(tag) ? "" : textOf(el);
  if (/[\p{L}\p{N}]/u.test(text)) return clean(text, maxLength);
  const told = attr(el, "placeholder") || attr(el, "title") || attr(el, "alt");
  if (told) return clean(told, maxLength);
  if (!FIELD_TAGS.has(tag)) {
    const image = findIn(el, "img[alt]:not([alt=''])");
    return clean((image && attr(image, "alt")) || text, maxLength);
  }
  if (tag !== "INPUT") return clean(textOf(el), maxLength);
  const type = (attr(el, "type") || "text").toLowerCase();
  const value = fieldValueOf(el);
  if ((type === "submit" || type === "button") && value) return clean(value, maxLength);
  return clean(attr(el, "name") || "", maxLength);
}
/** How many shadow trees an element is inside of. */
export function shadowDepthOf(el: Node): number {
  let depth = 0;
  for (let root = rootOf(el); isShadowRoot(root); root = rootOf(hostOf(root))) depth++;
  return depth;
}
