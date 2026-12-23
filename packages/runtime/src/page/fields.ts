// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Gives fields the focus and writes to them.
import type { ActionRefusalReason } from "@belljar/contracts";
import {
  attempt,
  attr,
  fieldValueOf,
  isConnected,
  isDisabled,
  pristine,
  resolvePinned,
  roleOf,
  shownTextOf,
  tagOf,
  textOf,
} from "@belljar/engine/page";
import { focusEditor, isEditor, isInEditor, selectAllIn, writeInto } from "./editors.ts";
import { current } from "./watching.ts";

export interface Pinned {
  readonly target: string;
  readonly snapshotId?: number | null;
}
const resolve = ({ target, snapshotId = null }: Pinned) => resolvePinned(target, snapshotId);
/** All that is written to can be a text field, and is told apart by its tag. */
type Field = HTMLInputElement;

/** The step is about this element from now on. */
function retarget(el: Element): void {
  const watched = current();
  if (watched) watched.targetEl = el;
}
const tell = (el: Element, type: "input" | "change") =>
  el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));

export function isFocused(pinned: Pinned): boolean {
  const found = resolve(pinned);
  if (!found.ok) return false;
  let active = document.activeElement;
  for (;;) {
    const { shadowRoot, contentDocument } = (active ?? {}) as Partial<HTMLIFrameElement>;
    const inner = shadowRoot?.activeElement ?? contentDocument?.activeElement;
    if (!inner || inner === active) return active === found.entry.el;
    active = inner;
  }
}
export function takeFocus({ caretToEnd, ...pinned }: Pinned & { readonly caretToEnd?: boolean }): boolean {
  const found = resolve(pinned);
  if (!found.ok) return false;
  const el = found.entry.el as Field;
  el.focus();
  const { length } = fieldValueOf(el);
  // Not every field has a caret: one for a number does not.
  if (caretToEnd) attempt(() => el.setSelectionRange(length, length));
  return true;
}

/** Undefined when text can be written into it. Otherwise what it is, and what to do with it instead. */
export function notAField(pinned: Pinned): string | undefined {
  const found = resolve(pinned);
  if (!found.ok) return undefined;
  const { el } = found.entry;
  const tag = tagOf(el);
  const type = (attr(el, "type") || "text").toLowerCase();
  const role = roleOf(el);
  const what = /^[a-z]+$/.test(role) ? role : tag.toLowerCase();
  const one = `${/^[aeiou]/.test(what) ? "an" : "a"} ${what}`;
  if (tag === "TEXTAREA" || (el as HTMLElement).isContentEditable) return undefined;
  if (tag === "SELECT") return "That is a list of choices, not a text field; use select";
  if (tag !== "INPUT") return `That is ${one}, not a text field`;
  if (/^(checkbox|radio)$/.test(type)) return `That is ${one}, not a text field; use click`;
  if (type === "file") return "That takes files, not text; use upload";
  return /^(button|submit|reset|image|hidden)$/.test(type) ? `That is ${one}, not a text field` : undefined;
}

/** A field that has the focus, with what was in it selected. */
export interface Prepared {
  readonly ok: boolean;
  readonly isTextControl: boolean;
  /** Not a field, but text that can be edited: all of an editor, or a part of one. */
  readonly editor?: "whole" | "part";
  readonly hasValue: boolean;
}
export function prepareField(pinned: Pinned): Prepared {
  const found = resolve(pinned);
  if (!found.ok) return { ok: false, isTextControl: false, hasValue: false };
  const el = found.entry.el as Field;
  if (isInEditor(el)) {
    focusEditor(el);
    const watched = current();
    if (watched) watched.isEditor = true;
    const editor = isEditor(el) ? "whole" : "part";
    return { ok: true, isTextControl: false, editor, hasValue: shownTextOf(el).trim() !== "" };
  }
  el.focus();
  const isTextControl = /^(?:INPUT|TEXTAREA)$/.test(tagOf(el));
  const hasValue = fieldValueOf(el).length > 0;
  if (isTextControl) attempt(() => el.select());
  return { ok: true, isTextControl, hasValue };
}

export interface Written {
  readonly ok: boolean;
  readonly rerenderSurvived: boolean;
  readonly reason?: ActionRefusalReason;
  readonly detail?: string;
}
/** Confirms what the keyboard wrote. */
export function confirmField({ value, ...pinned }: Pinned & { readonly value: string }): Written {
  const found = resolve(pinned);
  if (!found.ok) return { ok: false, rerenderSurvived: false };
  const { entry, rerenderSurvived } = found;
  retarget(entry.el);
  const ok = fieldValueOf(entry.el) === value;
  if (ok) tell(entry.el, "change");
  return { ok, rerenderSurvived };
}
/** Selects all that is in an editor, so that what comes next replaces it. */
export async function selectAll(pinned: Pinned): Promise<boolean> {
  const found = resolve(pinned);
  if (found.ok) await selectAllIn(found.entry.el);
  return found.ok;
}
/** Writes through the setter of the browser, which a framework has not wrapped. */
export function writeField({
  value,
  append,
  ...pinned
}: Pinned & { readonly value: string; readonly append?: boolean }): Written {
  const found = resolve(pinned);
  if (!found.ok) return { ok: false, rerenderSurvived: false, reason: found.reason, detail: found.detail };
  const el = found.entry.el as Field;
  if (isInEditor(el)) {
    const ok = writeInto(el, value, append === true);
    return { ok, rerenderSurvived: found.rerenderSurvived };
  }
  el.focus();
  const text = (append ? fieldValueOf(el) : "") + value;
  const { prototype } = tagOf(el) === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter) setter.call(el, text);
  else el.value = text;
  tell(el, "input");
  tell(el, "change");
  if (isConnected(el)) {
    retarget(el);
    return { ok: true, rerenderSurvived: found.rerenderSurvived };
  }
  const again = resolve(pinned);
  if (!again.ok)
    return {
      ok: false,
      rerenderSurvived: found.rerenderSurvived,
      reason: again.reason,
      detail: again.detail,
    };
  retarget(again.entry.el);
  return { ok: true, rerenderSurvived: found.rerenderSurvived || again.rerenderSurvived };
}

export interface Selected {
  readonly ok: boolean;
  readonly error?: string;
  readonly selected?: string | readonly string[];
  readonly text?: string;
}
/** All or none: a person sees which choices there are before they make one. */
export function selectOptions({
  value,
  ...pinned
}: Pinned & { readonly value: string | readonly string[] }): Selected {
  const fail = (error: string): Selected => ({ ok: false, error });
  const found = resolve(pinned);
  if (!found.ok) return fail("target disappeared");
  if (tagOf(found.entry.el) !== "SELECT") return fail("target is not a <select>");
  const el = found.entry.el as HTMLSelectElement;
  const isList = typeof value !== "string";
  const wanted = isList ? value : [value];
  if (isList && !el.multiple && wanted.length !== 1)
    return fail(`this <select> takes one choice, not ${wanted.length}`);
  const options = [...(pristine.selectOptions ? pristine.selectOptions.call(el) : el.options)];
  const labelOf = (option: HTMLOptionElement) => textOf(option).trim();
  const chosen: HTMLOptionElement[] = [];
  for (const one of wanted) {
    const option = options.find((option) => option.value === one || labelOf(option) === one);
    if (!option) {
      const known = options.slice(0, 8).map((option) => JSON.stringify(labelOf(option) || option.value));
      const more = options.length > 8 ? ", ..." : "";
      return fail(`option not found: ${one}; there is ${known.join(", ") + more || "none"}`);
    }
    if (option.disabled || option.closest("optgroup")?.disabled) return fail(`option is disabled: ${one}`);
    chosen.push(option);
  }
  const values = chosen.map((option) => option.value);
  const [first] = values;
  if (el.multiple) for (const option of options) option.selected = chosen.includes(option);
  else if (first !== undefined) el.value = first;
  tell(el, "input");
  tell(el, "change");
  const inOrder = options.filter((one) => chosen.includes(one)).map((one) => one.value);
  return { ok: true, selected: isList ? values : first, text: el.multiple ? JSON.stringify(inOrder) : first };
}

const isFileInput = (el: Element) =>
  tagOf(el) === "INPUT" && (attr(el, "type") || "").toLowerCase() === "file";
/** A file input is often hidden behind a styled label, so only what it is gets checked. */
export function uploadCheck(pinned: Pinned): {
  readonly ok: boolean;
  readonly reason?: ActionRefusalReason;
  readonly detail?: string;
  readonly retry?: boolean;
} {
  const found = resolve(pinned);
  if (!found.ok) {
    const { reason, detail } = found;
    return { ok: false, reason, detail, retry: reason === "target_not_found" };
  }
  const { el } = found.entry;
  if (!isFileInput(el)) {
    const detail = `upload target is not an <input type=file>: ${pinned.target}`;
    return { ok: false, reason: "target_not_found", detail };
  }
  if (isDisabled(el))
    return { ok: false, reason: "target_disabled", detail: "upload target is disabled", retry: true };
  return { ok: true };
}
/** The file input itself, for whoever puts files into it. */
export function fileInput(pinned: Pinned): Element | null {
  const found = resolve(pinned);
  if (!found.ok || !isFileInput(found.entry.el)) return null;
  retarget(found.entry.el);
  return found.entry.el;
}
