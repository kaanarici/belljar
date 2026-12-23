// SPDX-License-Identifier: Apache-2.0
// Runs in the page. How the page and the target are before an input, which starts the watch for what it does.
import { attr, fieldValueOf, isChecked, roleOf, shownTextOf, tagOf } from "@belljar/engine/page";
import { type Activation, activationOf } from "./activation.ts";
import { paintOf } from "./drag.ts";
import { isInEditor } from "./editors.ts";
import { describeFocus, digest } from "./focus.ts";
import { ambientPaths, habits } from "./habits.ts";
import { startWatching, type Wanted } from "./watching.ts";

export interface Before extends Partial<Activation> {
  readonly url: string;
  readonly activeElementDesc: string;
  readonly targetValue: string;
  readonly targetChecked: boolean;
  readonly targetEditable: boolean;
  readonly targetIsCheckboxLike: boolean;
  readonly targetIsPassword: boolean;
  /** In a frame of this site. */
  readonly targetInSubframe?: boolean;
  /** What the page asked for while nobody acted. */
  readonly ambientResourcePaths?: readonly string[];
  readonly ambientNavSeen?: boolean;
  readonly domDigest: string;
  /** What was at the point. */
  readonly hit?: string;
  /** It went into a frame of another site, where nobody sees from here what it does. */
  readonly isOpaque?: boolean;
}

const NO_TEXT_TYPES = /^(?:button|submit|reset|checkbox|radio)$/;
export const isCheckboxLike = (role: string): boolean => /^(?:checkbox|radio|switch)$/.test(role);
/** All that is chosen, where several can be. */
export function chosenIn(el: Element): string {
  const { multiple, selectedOptions } = el as HTMLSelectElement;
  if (tagOf(el) !== "SELECT" || !multiple) return fieldValueOf(el);
  return JSON.stringify([...selectedOptions].map(({ value }) => value));
}

export function watch(el: Element | null, wanted?: Wanted): Before {
  const state = habits();
  const known = { ambientResourcePaths: ambientPaths(state), ambientNavSeen: state.ambientNavCount > 0 };
  const watched = startWatching(el, wanted);
  const page = { url: location.href, activeElementDesc: describeFocus(), ...known };
  if (!el)
    return {
      ...page,
      targetValue: "",
      targetChecked: false,
      targetEditable: false,
      targetIsCheckboxLike: false,
      targetIsPassword: false,
      domDigest: digest(),
    };
  const { targetRoot, targetDoc } = watched;
  const tag = tagOf(el);
  if (tag === "CANVAS") {
    const canvas = el as HTMLCanvasElement;
    watched.paint = new Map([[canvas, paintOf(canvas)]]);
  }
  const type = tag === "INPUT" ? (attr(el, "type") || "text").toLowerCase() : "";
  return {
    ...page,
    ...activationOf(el),
    targetValue: isInEditor(el) ? shownTextOf(el as HTMLElement) : chosenIn(el),
    targetChecked: isChecked(el),
    targetEditable:
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      attr(el, "contenteditable") === "true" ||
      (tag === "INPUT" && !NO_TEXT_TYPES.test(type)),
    targetIsCheckboxLike: isCheckboxLike(roleOf(el)) || type === "checkbox" || type === "radio",
    targetIsPassword: type === "password",
    targetInSubframe: targetDoc !== document,
    domDigest: digest(targetRoot !== document ? targetRoot : targetDoc),
  };
}
