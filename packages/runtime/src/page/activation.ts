// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What a click or a key on an element sets off: a handler in its markup, or something of the browser's own.
import { attr, parentOf, tagOf } from "@belljar/engine/page";

const INLINE_ATTRS = [
  ...["onclick", "ondblclick", "onauxclick", "oncontextmenu", "onmousedown", "onmouseup"],
  ...["onpointerdown", "onpointerup", "ontouchstart", "ontouchend"],
  ...["onsubmit", "onchange", "oninput", "onfocus", "onfocusin", "onkeydown", "onkeyup"],
];
const NATIVE_INPUT_TYPES = new Set([
  ...["reset", "checkbox", "radio", "file", "range", "color"],
  ...["date", "datetime-local", "month", "time", "week"],
]);
const MAX_DEPTH = 32;

/** The element and what is around it, from the inside. */
function* around(el: Element): Generator<Node, void, void> {
  let at: Node | null = el;
  for (let depth = 0; at && depth < MAX_DEPTH; depth++, at = parentOf(at)) yield at;
}
const isInForm = (el: Element) => around(el).some((at) => tagOf(at) === "FORM");

export interface Activation {
  readonly targetHasInlineHandler: boolean;
  readonly targetHasNativeAction: boolean;
  readonly targetIsAnchorLink: boolean;
  readonly targetIsFormSubmit: boolean;
}
export function activationOf(el: Element): Activation {
  let [hasInlineHandler, hasNativeAction, isAnchorLink, isFormSubmit] = [false, false, false, false];
  for (const at of around(el)) {
    if (at.nodeType !== 1) continue;
    hasInlineHandler ||= INLINE_ATTRS.some((name) => attr(at, name) !== null);
    const tag = tagOf(at);
    if ((tag === "A" || tag === "AREA") && attr(at, "href") !== null) {
      isAnchorLink = true;
      hasNativeAction = true;
    } else if (tag === "BUTTON") {
      const type = (attr(at, "type") || "submit").toLowerCase();
      if (type !== "submit" && type !== "reset") continue;
      if (attr(at, "form") === null && !isInForm(at as Element)) continue;
      hasNativeAction = true;
      if (type === "submit") isFormSubmit = true;
    } else if (tag === "INPUT") {
      const type = (attr(at, "type") || "text").toLowerCase();
      const isSubmit = type === "submit" || type === "image";
      if (isSubmit) isFormSubmit = true;
      if (isSubmit || NATIVE_INPUT_TYPES.has(type)) hasNativeAction = true;
    } else if (/^(?:LABEL|SUMMARY|SELECT|OPTION)$/.test(tag) || attr(at, "contenteditable") === "true") {
      hasNativeAction = true;
    }
  }
  return {
    targetHasInlineHandler: hasInlineHandler,
    targetHasNativeAction: hasNativeAction,
    targetIsAnchorLink: isAnchorLink,
    targetIsFormSubmit: isFormSubmit,
  };
}
